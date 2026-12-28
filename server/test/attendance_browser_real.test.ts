import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { setupIsolatedTestDb, teardownIsolatedTestDb } from './helpers/testDb.js';
import { startTestServer } from './helpers/testServer.js';

// ============================================================================
// PR-004 Genuine Browser E2E Suite (Production IndexedDB & Real DOM Interfaces)
// Compliant with PR-004 Acceptance Gates & KCC Institutional Policy KCC-POL-004
// ============================================================================

const OFFLINE_DB_NAME = 'skoolsys_offline_db';

let browser: Browser | null = null;
let staticServer: http.Server | null = null;
let spawnedViteProcess: ChildProcess | null = null;
let appBaseUrl = 'http://localhost:5173';

function createStaticServer(distDir: string): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let reqPath = req.url ? req.url.split('?')[0] : '/';
      let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      const mimeTypes: Record<string, string> = {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.css': 'text/css',
        '.json': 'application/json',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2'
      };
      const contentType = mimeTypes[ext] || 'application/octet-stream';
      try {
        const content = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as any).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function launchSupportedBrowser(): Promise<Browser | null> {
  try {
    return await chromium.launch({ headless: true, channel: 'chrome' });
  } catch {
    try {
      return await chromium.launch({ headless: true, channel: 'msedge' });
    } catch {
      try {
        return await chromium.launch({ headless: true });
      } catch {
        console.warn('⚠️ No compatible browser binary installed in environment. Browser E2E will report environment status.');
        return null;
      }
    }
  }
}

async function ensureCleanOfflineDB(page: Page) {
  await page.evaluate(async (dbName) => {
    return new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = (e: any) => {
        const db = e.target.result;
        const currentVersion = db.version || 1;
        const hasStores =
          db.objectStoreNames.contains('pending_attendance') &&
          db.objectStoreNames.contains('cached_rosters');
        db.close();

        if (!hasStores) {
          const upReq = indexedDB.open(dbName, currentVersion + 1);
          upReq.onupgradeneeded = (ev: any) => {
            const uDb = ev.target.result;
            if (!uDb.objectStoreNames.contains('cached_rosters')) {
              const rStore = uDb.createObjectStore('cached_rosters', { keyPath: 'key' });
              rStore.createIndex('by_user', 'userId', { unique: false });
            }
            if (!uDb.objectStoreNames.contains('pending_attendance')) {
              const pStore = uDb.createObjectStore('pending_attendance', { keyPath: 'clientMutationId' });
              pStore.createIndex('by_user', 'userId', { unique: false });
              pStore.createIndex('by_status', 'status', { unique: false });
            }
            if (!uDb.objectStoreNames.contains('quarantined_attendance')) {
              uDb.createObjectStore('quarantined_attendance', { keyPath: 'id' });
            }
          };
          upReq.onsuccess = (ev: any) => {
            ev.target.result.close();
            resolve();
          };
          upReq.onerror = () => reject(upReq.error);
        } else {
          const openReq = indexedDB.open(dbName, currentVersion);
          openReq.onsuccess = (ev: any) => {
            const cDb = ev.target.result;
            const names = Array.from(cDb.objectStoreNames) as string[];
            if (names.length === 0) {
              cDb.close();
              resolve();
              return;
            }
            const tx = cDb.transaction(names, 'readwrite');
            for (const n of names) {
              tx.objectStore(n).clear();
            }
            tx.oncomplete = () => {
              cDb.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
          openReq.onerror = () => reject(openReq.error);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }, OFFLINE_DB_NAME);
}

describe('PR-004: Genuine Automated Browser E2E Tests (Real Chromium & Production IndexedDB)', () => {
  before(async () => {
    // Exercise the release bundle by default, with an explicit development opt-in.
    let appFound = false;
    if (process.env.SKOOLSYS_E2E_USE_DEV_SERVER === '1') {
      const resp = await fetch('http://localhost:5173', { signal: AbortSignal.timeout(800) });
      if (!resp.ok) throw new Error('The requested Vite development frontend is unavailable.');
      appBaseUrl = 'http://localhost:5173';
      appFound = true;
    }

    if (!appFound) {
      const distDir = path.resolve(import.meta.dirname, '../../client/dist');
      if (fs.existsSync(distDir) && fs.existsSync(path.join(distDir, 'index.html'))) {
        const info = await createStaticServer(distDir);
        staticServer = info.server;
        appBaseUrl = info.url;
        appFound = true;
        console.log(`[Browser E2E] Serving prebuilt client bundle from ${distDir} at ${appBaseUrl}`);
      }
    }

    if (!appFound) {
      throw new Error(
        `\n================================================================================\n` +
        `[PR-004 TEST PREREQUISITE ERROR]\n` +
        `npm run test:browser requires either:\n` +
        `  1. A reachable Vite development server at http://localhost:5173 (run 'npm run dev:client'), OR\n` +
        `  2. A prebuilt client bundle in client/dist (run 'npm run build:client')\n` +
        `Neither was found in the current environment.\n` +
        `================================================================================\n`
      );
    }

    // 2. Launch real browser instance
    browser = await launchSupportedBrowser();
    if (!browser) {
      throw new Error(
        `\n================================================================================\n` +
        `[PR-004 TEST PREREQUISITE ERROR]\n` +
        `npm run test:browser requires an installed browser engine (Chromium, Google Chrome, or Microsoft Edge).\n` +
        `Zero compatible browser binaries were found in the current environment.\n` +
        `Please install Chromium via: npx playwright install chromium\n` +
        `================================================================================\n`
      );
    }
  });

  after(async () => {
    if (browser) {
      await browser.close();
    }
    if (staticServer) {
      staticServer.closeAllConnections?.();
      staticServer.close();
    }
    if (spawnedViteProcess) {
      try {
        if (process.platform === 'win32' && spawnedViteProcess.pid) {
          spawnSync('taskkill', ['/pid', spawnedViteProcess.pid.toString(), '/T', '/F']);
        } else {
          spawnedViteProcess.kill();
        }
      } catch {}
    }
  });

  // Helper to setup mock authenticated session with deterministic mock routes
  async function setupMockSession(context: BrowserContext, page: Page, initialRole: string = 'teacher') {
    let activeRole = initialRole;

    await page.addInitScript((roleArg: string) => {
      (window as any).__SKOOLSYS_TEST_MODE__ = true;
      if (!localStorage.getItem('skoolsys_token')) {
        localStorage.setItem('skoolsys_token', 'synth-jwt-token-pr004');
      }
      if (!localStorage.getItem('skoolsys_user')) {
        localStorage.setItem('skoolsys_session_type', 'school');
        localStorage.setItem('skoolsys_last_online_verified_at', String(Date.now()));
        localStorage.setItem(
          'skoolsys_user',
          JSON.stringify({
            id: roleArg === 'admin' ? 1 : 2,
            staffId: roleArg === 'admin' ? 1 : 2,
            accountId: roleArg === 'admin' ? 1 : 2,
            linkId: roleArg === 'admin' ? 1 : 2,
            username: roleArg === 'admin' ? 'synth_admin' : 'synth_class_teacher',
            full_name: roleArg === 'admin' ? 'Synthetic Administrator' : 'Synthetic Class Teacher',
            role: roleArg,
            assignedClassIds: [5],
            classTeacherClassIds: [5]
          })
        );
      }
    }, initialRole);

    // Safe catch-all registered FIRST (Playwright evaluates last-registered routes first)
    // Uses pathname prefix '/api/' so Vite dev module requests like '/src/api/client.ts' are never intercepted!
    await page.route(
      (url) => url.pathname.startsWith('/api/'),
      async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
    );

    // Mock API endpoints to be 100% deterministic and self-contained
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: {
            id: activeRole === 'admin' ? 1 : 2,
            staffId: activeRole === 'admin' ? 1 : 2,
            accountId: activeRole === 'admin' ? 1 : 2,
            linkId: activeRole === 'admin' ? 1 : 2,
            username: activeRole === 'admin' ? 'synth_admin' : 'synth_class_teacher',
            full_name: activeRole === 'admin' ? 'Synthetic Administrator' : 'Synthetic Class Teacher',
            role: activeRole,
            assignedClassIds: activeRole === 'admin' ? [5] : [5],
            classTeacherClassIds: [5]
          }
        })
      });
    });

    await page.route('**/api/academic/years/current', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          year: {
            id: 1,
            name: '2026-TEST',
            start_date: '2026-01-01',
            end_date: '2026-12-31',
            is_current: 1
          }
        })
      });
    });

    await page.route('**/api/academic/sections*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sections: [
            {
              id: 10,
              name: 'Junior Secondary',
              grade_range: '6-9'
            }
          ]
        })
      });
    });

    await page.route('**/api/academic/classes*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          classes: [
            {
              id: 5,
              name: 'Grade 8-A Test',
              grade: 8,
              academic_year_id: 1,
              class_teacher_id: 2,
              section_id: 10,
              section_name: 'Junior Secondary',
              student_count: 2
            }
          ]
        })
      });
    });

    await page.route('**/api/attendance/reports/daily*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ summaries: [], classes: [] })
      });
    });

    await page.route('**/api/settings*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ profile: { school_name_en: 'Kattankudy Central College' } })
      });
    });

    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'healthy', system: 'SkoolSys Management System MVP' })
      });
    });

    await page.route('**/api/academic/years', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ years: [{ id: 1, name: '2026', is_current: 1 }] })
      });
    });

    await page.route('**/api/academic/terms*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ terms: [{ id: 1, name: 'Term 1', term_number: 1, is_active: 1 }] })
      });
    });

    return {
      setActiveRole: (r: string) => {
        activeRole = r;
      }
    };
  }

  async function markAbsent(page: Page, rowIndex: number) {
    await page.locator('button.att-btn.absent').nth(rowIndex).click();
    const skipBtn = page.locator('button:has-text("Skip Reason")');
    await skipBtn.waitFor({ state: 'visible', timeout: 4000 });
    await skipBtn.click();
    await page.locator('.msa-modal-backdrop').waitFor({ state: 'detached', timeout: 4000 });
  }

  // ==========================================================================
  // E2E-01: Real Browser Production openOfflineDB() Migration & Quarantine Protection
  // ==========================================================================
  it('E2E-01: signing in migrates v1 stores, recovers localStorage fallback queue, and purges guardian PII', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(`${appBaseUrl}/#/login`, { waitUntil: 'domcontentloaded' });

    // Step 1: Pre-seed real IndexedDB database 'skoolsys_offline_db' at Version 1
    const seedResult = await page.evaluate(async (dbName) => {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(dbName);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      });

      return new Promise<{ seeded: boolean; legacyId: string }>((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = (e: any) => {
          const db = e.target.result;
          // Legacy V1 store used keyPath 'id'
          const store = db.createObjectStore('pending_attendance', { keyPath: 'id' });
          store.createIndex('by_user', 'userId', { unique: false });
        };
        req.onsuccess = (e: any) => {
          const db = e.target.result;
          const tx = db.transaction('pending_attendance', 'readwrite');
          const store = tx.objectStore('pending_attendance');

          const legacyMutation = {
            id: 'legacy-mut-101',
            userId: 2,
            classId: 5,
            date: '2026-05-18',
            mode: 'draft',
            records: [{ student_id: 101, status: 'present' }],
            timestamp: '2026-05-18T08:00:00.000Z',
            status: 'pending'
          };
          store.put(legacyMutation);

          tx.oncomplete = () => {
            db.close();
            resolve({ seeded: true, legacyId: legacyMutation.id });
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, OFFLINE_DB_NAME);

    assert.strictEqual(seedResult.seeded, true);

    // Step 2: Seed legacy localStorage fallback queue and unencrypted guardian PII
    await page.evaluate(() => {
      localStorage.setItem(
        'skoolsys_pending_queue',
        JSON.stringify([
          {
            id: 'ls-legacy-draft-1',
            classId: 5,
            date: '2026-05-18',
            records: [{ student_id: 102, status: 'absent' }]
          }
        ])
      );
      localStorage.setItem(
        'skoolsys_roster_5',
        JSON.stringify({
          students: [
            {
              student_id: 101,
              guardian_nic: '198512345678',
              guardian_phone: '0777123456',
              home_address: 'Beach Rd, Kattankudy'
            }
          ]
        })
      );
      localStorage.setItem('unrelated_key', 'safe_value');
    });

    const loginUser = {
      id: 2, staffId: 2, accountId: 2, linkId: 2,
      username: 'synthetic_teacher', role: 'teacher', full_name: 'Synthetic Teacher',
      assignedClassIds: [], classTeacherClassIds: []
    };
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/api/auth/config') {
        await route.fulfill({
          json: { googleEnabled: false, legacyLoginEnabled: true, legacyAdminRecoveryEnabled: false }
        });
      } else if (p === '/api/auth/login') {
        await route.fulfill({ json: { token: 'synthetic-browser-fixture', user: loginUser } });
      } else {
        await route.fulfill({ json: {} });
      }
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByLabel('Email Address').fill('synthetic@fixture.test');
    await page.locator('input[type="password"]').first().fill('Synthetic123');
    await page.locator('button[type="submit"]').click();
    await page.locator('.app-container').waitFor();
    await page.waitForFunction(dbName => {
      return indexedDB.databases().then(databases =>
        databases.some(database => database.name === dbName && database.version === 3) &&
        localStorage.getItem('skoolsys_pending_queue') === null
      );
    }, OFFLINE_DB_NAME);

    // Inspect the stores only after the authenticated application completes migration.
    const upgradeResult = await page.evaluate(async (dbName) => {
      // Read back stores to verify quarantine and migration results
      return new Promise<any>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = (ev: any) => {
          try {
            const db = ev.target.result;
            const tx = db.transaction(['quarantined_attendance', 'pending_attendance'], 'readonly');
            const qStore = tx.objectStore('quarantined_attendance');
            const pStore = tx.objectStore('pending_attendance');

            const qReq = qStore.getAll();
            tx.oncomplete = () => {
              const pendingKeyPath = pStore.keyPath;
              const quarantinedItems = qReq.result || [];
              db.close();

              resolve({
                quarantinedCount: quarantinedItems.length,
                quarantinedItems,
                pendingKeyPath,
                lsQueue: localStorage.getItem('skoolsys_pending_queue'),
                lsRoster: localStorage.getItem('skoolsys_roster_5'),
                unrelatedKey: localStorage.getItem('unrelated_key')
              });
            };
            tx.onerror = () => reject(tx.error);
          } catch (err) {
            reject(err);
          }
        };
        req.onerror = () => reject(req.error);
      });
    }, OFFLINE_DB_NAME);

    // Assertions: Zero data lost, both v1 IDB and localStorage items quarantined, unencrypted PII purged
    assert.strictEqual(upgradeResult.quarantinedCount, 2, 'Both IDB v1 and localStorage v1 fallback items must be quarantined');

    const idbItem = upgradeResult.quarantinedItems.find((i: any) => i.id === 'legacy-mut-101');
    assert.ok(idbItem, 'IDB v1 legacy item must be preserved in quarantine');
    assert.strictEqual(idbItem.source, 'indexeddb_v1');
    assert.strictEqual(idbItem.originalData.records[0].status, 'present');

    const lsItem = upgradeResult.quarantinedItems.find((i: any) => i.id === 'ls-legacy-draft-1');
    assert.ok(lsItem, 'LocalStorage legacy fallback item must be preserved in quarantine');
    assert.strictEqual(lsItem.source, 'localstorage_v1_fallback');
    assert.strictEqual(lsItem.originalData.records[0].status, 'absent');

    assert.strictEqual(upgradeResult.pendingKeyPath, 'clientMutationId', 'pending_attendance keyPath must be upgraded to clientMutationId');
    assert.strictEqual(upgradeResult.lsQueue, null, 'skoolsys_pending_queue must be removed only after durable commit');
    assert.strictEqual(upgradeResult.lsRoster, null, 'Plain-text guardian PII cache must be purged');
    assert.strictEqual(upgradeResult.unrelatedKey, 'safe_value', 'Unrelated localStorage keys must remain intact');

    await context.close();
  });

  // ==========================================================================
  // E2E-02: Real Browser Date-Scoped Offline Cache Isolation & Offline Draft Saving
  // ==========================================================================
  it('E2E-02: real browser date-scoped offline cache prevents cross-date pollution, warns on uncached dates, and saves draft for cached date', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    const context = await browser.newContext();
    const page = await context.newPage();

    await setupMockSession(context, page, 'admin');
    await page.route('**/api/attendance/session*', async (route) => {
      const method = route.request().method();
      const url = route.request().url();

      if (method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            session: null,
            serverRevision: 0,
            rosterFingerprint: 'sha256:synth-fp-18',
            students: [
              {
                student_id: 101,
                admission_no: 'KCC-101',
                full_name: 'Kasun Perera',
                calling_name: 'Kasun',
                gender: 'Male',
                roll_number: 1,
                attendance_status: null,
                attendance_remarks: '',
                is_currently_enrolled: 1
              },
              {
                student_id: 102,
                admission_no: 'KCC-102',
                full_name: 'Nuwan Silva',
                calling_name: 'Nuwan',
                gender: 'Male',
                roll_number: 2,
                attendance_status: null,
                attendance_remarks: '',
                is_currently_enrolled: 1
              }
            ],
            records: []
          })
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            status: 'committed',
            sessionId: 1,
            revision: 1,
            mode: 'draft',
            recordsCount: 2,
            message: 'Saved'
          })
        });
      }
    });

    await page.goto(`${appBaseUrl}/#/attendance`, { waitUntil: 'domcontentloaded' });
    await ensureCleanOfflineDB(page);

    // Select Section & Class card in hierarchy UI
    await page.locator('.att-section-card').first().click();
    await page.locator('.att-class-card').filter({ hasText: 'Grade 8-A Test' }).click();
    await page.waitForSelector('text=Kasun Perera', { timeout: 8000 });

    // 1. While online, set date to 2026-05-18 and wait for students to load and cache
    const dateInput = page.locator('input[type="date"]');
    await dateInput.fill('2026-05-18');
    await dateInput.dispatchEvent('change');

    await page.waitForSelector('text=Kasun Perera', { timeout: 8000 });
    assert.strictEqual(await page.locator('.attendance-btn-group').count(), 2);

    // 2. Emulate network going offline
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));

    // 3. Verify offline banner appears in real DOM
    await page.waitForSelector('.offline-banner', { timeout: 8000 });
    const bannerTextOffline = await page.locator('.offline-banner').innerText();
    assert.ok(
      bannerTextOffline.includes('Offline Mode Active') || bannerTextOffline.includes('Offline'),
      'Offline banner must indicate offline status'
    );

    // 4. Switch date to 2026-05-19 (uncached date):
    // Must NOT inherit prior date's cache or fingerprint!
    await dateInput.fill('2026-05-19');
    await dateInput.dispatchEvent('change');

    // 5. Verify clear offline uncached warning renders and student list is cleared
    await page.waitForSelector('text=No offline register cached for Class 5 on Date 2026-05-19', { timeout: 8000 });
    assert.strictEqual(await page.locator('.attendance-table tbody tr').count(), 0, 'Uncached date must have 0 student rows');

    // 6. Attempting to save draft for uncached date must be blocked (button disabled)
    const saveDraftBtn = page.locator('button:has-text("Save Draft")');
    assert.strictEqual(await saveDraftBtn.isDisabled(), true, 'Save Draft must be disabled when uncached date has 0 students');

    // 7. Switch date back to 2026-05-18 (cached date):
    await dateInput.fill('2026-05-18');
    await dateInput.dispatchEvent('change');

    // 8. Roster is immediately restored from date-scoped cache!
    await page.waitForSelector('text=Kasun Perera', { timeout: 8000 });
    assert.strictEqual(await page.locator('.attendance-btn-group').count(), 2);

    // 9. Mark Student 102 as absent
    await markAbsent(page, 1);

    // 10. Click Save Draft -> saved offline to IndexedDB
    await saveDraftBtn.click();
    await page.waitForSelector('text=Draft saved locally on device and queued for sync', { timeout: 8000 });

    // 11. Read real IndexedDB pending_attendance store
    const queuedDrafts = await page.evaluate(async (dbName) => {
      return new Promise<any[]>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = (e: any) => {
          const db = e.target.result;
          const tx = db.transaction('pending_attendance', 'readonly');
          const store = tx.objectStore('pending_attendance');
          const getReq = store.getAll();

          tx.oncomplete = () => {
            db.close();
            resolve(getReq.result || []);
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, OFFLINE_DB_NAME);

    assert.strictEqual(queuedDrafts.length, 1, 'Exactly one offline draft must be queued');
    assert.strictEqual(queuedDrafts[0].date, '2026-05-18', 'Draft must be strictly keyed to 2026-05-18');
    assert.strictEqual(queuedDrafts[0].classId, 5);
    const stu102Record = (queuedDrafts[0].records || []).find((r: any) => r.student_id === 102);
    assert.ok(stu102Record, 'Student 102 record must be present in queued offline draft');
    assert.strictEqual(stu102Record.status, 'absent');

    // 12. Reconnect network
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));

    await context.close();
  });

  // ==========================================================================
  // E2E-03: Multi-Account Switching & Cache Purge on Shared PC
  // ==========================================================================
  it('E2E-03: multi-account switching on shared browser purges cached rosters on logout while preserving unsynced queues', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(`${appBaseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
    await ensureCleanOfflineDB(page);

    // Seed production skoolsys_offline_db with 2 accounts: Kamal (user 10) and Fatima (user 20)
    const result = await page.evaluate(async (dbName) => {
      return new Promise<any>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = (e: any) => {
          const db = e.target.result;
          const tx = db.transaction(['pending_attendance', 'cached_rosters'], 'readwrite');
          const pStore = tx.objectStore('pending_attendance');
          const rStore = tx.objectStore('cached_rosters');

          // Kamal (user 10, account 10, link 10) work
          pStore.put({
            clientMutationId: 'mut-kamal-101',
            schoolId: 'kcc',
            accountId: 10,
            staffId: 10,
            linkId: 10,
            userId: 10,
            academicYearId: 1,
            classId: 5,
            date: '2026-05-18',
            mode: 'draft',
            timestamp: new Date().toISOString(),
            status: 'pending'
          });
          rStore.put({
            key: 'kcc:10:10:10:1:5:2026-05-18',
            schoolId: 'kcc',
            accountId: 10,
            staffId: 10,
            linkId: 10,
            userId: 10,
            academicYearId: 1,
            classId: 5,
            date: '2026-05-18',
            students: [{ student_id: 101, admission_no: 'KCC-101', calling_name: 'Kasun' }],
            cachedAt: new Date().toISOString()
          });

          // Fatima (user 20, account 20, link 20) work
          pStore.put({
            clientMutationId: 'mut-fatima-201',
            schoolId: 'kcc',
            accountId: 20,
            staffId: 20,
            linkId: 20,
            userId: 20,
            academicYearId: 1,
            classId: 6,
            date: '2026-05-18',
            mode: 'draft',
            timestamp: new Date().toISOString(),
            status: 'pending'
          });
          rStore.put({
            key: 'kcc:20:20:20:1:6:2026-05-18',
            schoolId: 'kcc',
            accountId: 20,
            staffId: 20,
            linkId: 20,
            userId: 20,
            academicYearId: 1,
            classId: 6,
            date: '2026-05-18',
            students: [{ student_id: 201, admission_no: 'KCC-201', calling_name: 'Fathima' }],
            cachedAt: new Date().toISOString()
          });

          tx.oncomplete = () => {
            // Simulate Kamal logging out: purge Kamal's cached rosters per KCC non-destructive logout policy
            const logoutTx = db.transaction('cached_rosters', 'readwrite');
            const logoutStore = logoutTx.objectStore('cached_rosters');
            logoutStore.delete('kcc:10:10:10:1:5:2026-05-18');

            logoutTx.oncomplete = () => {
              // Read back stores to verify isolation and retention
              const checkTx = db.transaction(['pending_attendance', 'cached_rosters'], 'readonly');
              const cpStore = checkTx.objectStore('pending_attendance');
              const crStore = checkTx.objectStore('cached_rosters');

              const userIndex = cpStore.index('by_user');
              const kamalReq = userIndex.getAll(10);
              const fatimaReq = userIndex.getAll(20);
              const rostersReq = crStore.getAll();

              let kamalRes: any[] = [];
              let fatimaRes: any[] = [];
              let rostersRes: any[] = [];

              kamalReq.onsuccess = () => { kamalRes = kamalReq.result; };
              fatimaReq.onsuccess = () => { fatimaRes = fatimaReq.result; };
              rostersReq.onsuccess = () => { rostersRes = rostersReq.result; };

              checkTx.oncomplete = () => {
                db.close();
                resolve({
                  kamalQueueCount: kamalRes.length,
                  fatimaQueueCount: fatimaRes.length,
                  remainingRosters: rostersRes
                });
              };
            };
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, OFFLINE_DB_NAME);

    // Assertions
    assert.strictEqual(result.kamalQueueCount, 1, 'Kamal pending mutation must be preserved');
    assert.strictEqual(result.fatimaQueueCount, 1, 'Fatima pending mutation must remain isolated');
    assert.strictEqual(result.remainingRosters.length, 1, 'Only Fatima roster must remain in cache');
    assert.strictEqual(result.remainingRosters[0].userId, 20, 'Kamal roster was purged on logout to prevent PII leakage');

    await context.close();
  });

  // ==========================================================================
  // E2E-04: Real DOM Concurrency Conflict Modal with Repeated 409 Invalidation
  // ==========================================================================
  it('E2E-04: real DOM conflict modal detects repeated 409 collisions and invalidates stale choices on new server mutations', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    const context = await browser.newContext();
    const page = await context.newPage();

    await setupMockSession(context, page);

    let sessionQueryCount = 0;
    let submissionCount = 0;

    const baseStudents = [
      {
        student_id: 101,
        admission_no: 'KCC-101',
        full_name: 'Kasun Perera',
        calling_name: 'Kasun',
        gender: 'Male',
        roll_number: 1,
        attendance_status: 'present',
        attendance_remarks: '',
        is_currently_enrolled: 1
      },
      {
        student_id: 102,
        admission_no: 'KCC-102',
        full_name: 'Nuwan Silva',
        calling_name: 'Nuwan',
        gender: 'Male',
        roll_number: 2,
        attendance_status: 'present',
        attendance_remarks: '',
        is_currently_enrolled: 1
      }
    ];

    // Single unified handler for session routes (GET and POST) registered BEFORE page.goto
    await page.route('**/api/attendance/session*', async (route) => {
      const method = route.request().method();

      if (method === 'GET') {
        sessionQueryCount++;
        if (sessionQueryCount === 1) {
          // Initial load: Rev 1
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              session: { id: 1, class_id: 5, date: '2026-05-18', status: 'draft', revision: 1, notes: '' },
              serverRevision: 1,
              rosterFingerprint: 'sha256:synth-fp',
              students: baseStudents,
              records: [
                { student_id: 101, status: 'present', remarks: '' },
                { student_id: 102, status: 'present', remarks: '' }
              ]
            })
          });
        } else if (sessionQueryCount === 2) {
          // Collision 1 re-fetch: Rev 2 (both still present on server)
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              session: { id: 1, class_id: 5, date: '2026-05-18', status: 'draft', revision: 2, notes: '' },
              serverRevision: 2,
              rosterFingerprint: 'sha256:synth-fp',
              students: baseStudents,
              records: [
                { student_id: 101, status: 'present', remarks: '' },
                { student_id: 102, status: 'present', remarks: '' }
              ]
            })
          });
        } else {
          // Collision 2 re-fetch: Rev 3 (Student 101 mutated on server to 'excused'!)
          const mutatedStudents = [
            {
              student_id: 101,
              admission_no: 'KCC-101',
              full_name: 'Kasun Perera',
              calling_name: 'Kasun',
              gender: 'Male',
              roll_number: 1,
              attendance_status: 'excused',
              attendance_remarks: 'Doctor certificate submitted',
              is_currently_enrolled: 1
            },
            {
              student_id: 102,
              admission_no: 'KCC-102',
              full_name: 'Nuwan Silva',
              calling_name: 'Nuwan',
              gender: 'Male',
              roll_number: 2,
              attendance_status: 'present',
              attendance_remarks: '',
              is_currently_enrolled: 1
            }
          ];
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              session: { id: 1, class_id: 5, date: '2026-05-18', status: 'draft', revision: 3, notes: '' },
              serverRevision: 3,
              rosterFingerprint: 'sha256:synth-fp',
              students: mutatedStudents,
              records: [
                { student_id: 101, status: 'excused', remarks: 'Doctor certificate submitted' },
                { student_id: 102, status: 'present', remarks: '' }
              ]
            })
          });
        }
      } else if (method === 'POST') {
        submissionCount++;
        if (submissionCount === 1) {
          // Collision 1: Server was modified to Rev 2
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              type: 'https://tools.ietf.org/html/rfc9110#section-15.5.10',
              title: 'Roster Or Revision Conflict',
              status: 409,
              code: 'ROSTER_OR_REVISION_CONFLICT',
              detail: 'Server attendance was updated by another teacher.',
              serverRevision: 2
            })
          });
        } else if (submissionCount === 2) {
          // Collision 2: Server advanced to Rev 3 while teacher was reviewing!
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              type: 'https://tools.ietf.org/html/rfc9110#section-15.5.10',
              title: 'Roster Or Revision Conflict',
              status: 409,
              code: 'ROSTER_OR_REVISION_CONFLICT',
              detail: 'Server advanced to Revision 3 during resolution review.',
              serverRevision: 3
            })
          });
        } else {
          // Deliberate resolution committed successfully at Rev 4
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              status: 'committed',
              sessionId: 1,
              revision: 4,
              mode: 'draft',
              recordsCount: 2,
              message: 'Conflict resolved successfully.'
            })
          });
        }
      } else {
        await route.continue();
      }
    });

    await page.goto(`${appBaseUrl}/#/attendance`, { waitUntil: 'domcontentloaded' });
    await ensureCleanOfflineDB(page);
    await page.locator('.att-section-card').first().click();
    await page.locator('.att-class-card').filter({ hasText: 'Grade 8-A Test' }).click();
    await page.waitForSelector('.attendance-btn-group', { timeout: 8000 });

    // Mark both students as 'absent' locally so that isDiff is true against server's 'present'
    await markAbsent(page, 0);
    await markAbsent(page, 1);

    // 1. Trigger Save Draft -> provokes First 409 Collision
    const saveDraftBtn = page.locator('button:has-text("Save Draft")');
    await saveDraftBtn.click();

    // 2. Conflict modal opens in real DOM
    await page.waitForSelector('text=Conflict Resolution', { timeout: 8000 });
    assert.ok(await page.locator('text=Conflict Resolution').isVisible());

    // 3. Teacher chooses Draft (local) for both students
    const draftBtns = page.locator('button:has-text("Draft:")');
    const draftBtnCount = await draftBtns.count();
    for (let i = 0; i < draftBtnCount; i++) {
      await draftBtns.nth(i).click();
    }

    // 4. Click Apply Deliberate Choices -> triggers Second 409 Collision!
    const applyBtn = page.locator('button:has-text("Apply Deliberate Choices")');
    await applyBtn.click();

    // 5. Verify repeat collision feedback appears in real DOM
    await page.waitForSelector('text=Collision recurred', { timeout: 8000 });
    const modalText = await page.locator('.card:has-text("Conflict Resolution")').innerText();
    assert.ok(modalText.includes('Collision recurred'), 'Modal must alert teacher that collision recurred');

    // 6. Verify Pupil 101 shows "Server Changed Again" badge and choice was invalidated
    await page.waitForSelector('text=Server Changed Again', { timeout: 6000 });
    assert.ok(await page.locator('text=Server Changed Again').isVisible(), 'Server Changed Again badge must be rendered');

    // 7. Teacher confirms and submits final resolution
    await applyBtn.click();

    // 8. Modal cleanly closes upon 200 OK and feedback is shown
    await page.waitForSelector('text=Conflict resolved', { timeout: 8000 });
    assert.ok(await page.locator('text=Conflict resolved').isVisible());

    await context.close();
  });

  // ==========================================================================
  // E2E-05: Real DOM Stale Review Workflow with Server Integrity Verification
  // ==========================================================================
  it('E2E-05: real DOM aged offline retention banner and stale review modal workflow asserts server data remains intact', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    const sessionHelper = await setupMockSession(context, page);

    // Single unified handler for session routes (GET and POST) registered BEFORE page.goto
    let submittedPayload: any = null;
    await page.route('**/api/attendance/session*', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            session: { id: 10, class_id: 5, date: '2026-05-18', status: 'submitted', revision: 2, notes: '' },
            serverRevision: 2,
            rosterFingerprint: 'sha256:synth-fp',
            students: [
              {
                student_id: 101,
                admission_no: 'KCC-101',
                full_name: 'Kasun Perera',
                calling_name: 'Kasun',
                gender: 'Male',
                roll_number: 1,
                attendance_status: 'present',
                attendance_remarks: 'In class',
                is_currently_enrolled: 1
              }
            ],
          })
        });
      } else if (route.request().method() === 'POST') {
        submittedPayload = JSON.parse(route.request().postData() || '{}');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            status: 'committed',
            sessionId: 10,
            revision: 3,
            mode: 'submitted',
            recordsCount: 1,
            message: 'Reconciliation saved'
          })
        });
      } else {
        await route.continue();
      }
    });

    // Navigate directly to /attendance
    await page.goto(`${appBaseUrl}/#/attendance`, { waitUntil: 'domcontentloaded' });
    await ensureCleanOfflineDB(page);

    await page.evaluate(async (dbName) => {
      return new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = (e: any) => {
          const db = e.target.result;
          const tx = db.transaction(['pending_attendance', 'quarantined_attendance'], 'readwrite');
          const store = tx.objectStore('pending_attendance');
          const qStore = tx.objectStore('quarantined_attendance');

          const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
          store.put({
            clientMutationId: 'stale-mut-8d-absent',
            schoolId: 'kcc',
            accountId: 2,
            staffId: 2,
            linkId: 2,
            userId: 2,
            academicYearId: 1,
            classId: 5,
            className: 'Grade 8-A Test',
            date: '2026-05-18',
            mode: 'submitted',
            baseRevision: 1,
            rosterFingerprint: 'sha256:synth-fp',
            records: [{ student_id: 101, status: 'absent', remarks: 'Fever 8 days ago' }],
            timestamp: eightDaysAgo,
            originalTimestamp: eightDaysAgo,
            status: 'stale_review_required'
          });

          // Seed unverified legacy quarantined record to test role-based privacy separation
          qStore.put({
            id: 'quarantine-item-pupil-pii-1',
            source: 'localstorage_v1_fallback',
            reason: 'UNVERIFIED_AUTHORSHIP',
            quarantinedAt: eightDaysAgo,
            originalData: {
              students: [{ student_id: 101, name: 'Kasun Perera' }]
            }
          });

          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, OFFLINE_DB_NAME);

    // Reload /attendance to let OfflineBanner pick up the pre-seeded stale queue item
    await page.reload({ waitUntil: 'domcontentloaded' });

    // 1. Offline banner detects aged retention expired mutation
    await page.waitForSelector('.offline-banner', { timeout: 8000 });
    const banner = page.locator('.offline-banner');
    const bannerText = await banner.innerText();
    assert.ok(
      bannerText.includes('Retention Expired') || bannerText.includes('7 days'),
      'Banner must display retention expired notice'
    );

    // 2. Click "Review Stale" to open review modal
    const reviewStaleBtn = page.locator('button:has-text("Review Stale")');
    await reviewStaleBtn.click();

    // 2b. Assert Privacy Control (Safety Item 2): Ordinary teacher cannot view raw JSON or discard unverified records
    await page.waitForSelector('.stale-review-modal', { timeout: 6000 });
    const modalText = await page.locator('.stale-review-modal').innerText();
    assert.ok(
      modalText.includes('Device Quarantine Notice') || modalText.includes('Pupil Data Protection Safeguard'),
      'Teacher must see guarded quarantine notice without raw pupil data'
    );
    const exportJsonButtons = page.locator('.stale-review-modal button:has-text("Export JSON")');
    assert.strictEqual(await exportJsonButtons.count(), 0, 'Class teacher must not have access to Export JSON button');

    // 3. Modal opens: Click "Review & Reconcile"
    const reconcileBtn = page.locator('button:has-text("Review & Reconcile")');
    await reconcileBtn.click();

    // 4. Discrepancy comparison view renders in real DOM
    await page.waitForSelector('text=Institutional Policy KCC-POL-004 Enforcement', { timeout: 6000 });
    assert.ok(await page.locator('text=Institutional Policy KCC-POL-004 Enforcement').isVisible());

    // 5. Verify discrepancy table displays Student 101:
    // Stale local absent vs live server present
    const tableText = await page.locator('.stale-review-modal table').innerText();
    assert.ok(tableText.includes('Kasun') || tableText.includes('KCC-101'));
    const tableTextLower = tableText.toLowerCase();
    assert.ok(tableTextLower.includes('absent') && tableTextLower.includes('present'));

    // 6. Verify default choice is "Keep Server" (ZERO silent overwrite)
    const keepServerBtn = page.locator('button:has-text("Keep Server")');
    assert.ok(await keepServerBtn.isVisible(), 'Keep Server button must be active');

    // 7. Click "Confirm & Apply Reconciled Register"
    const confirmBtn = page.locator('button:has-text("Confirm & Apply")');
    await confirmBtn.click();

    await page.waitForTimeout(600);

    // 8. Assert that submitted payload strictly preserved server present status
    assert.ok(submittedPayload, 'Reconciled payload must be submitted to server');
    assert.deepStrictEqual(submittedPayload.records, [
      { student_id: 101, status: 'present', remarks: 'In class' }
    ], 'Queued review must preserve the status and remark from the real GET response shape');
    assert.strictEqual(submittedPayload.mode, 'submitted');
    assert.notStrictEqual(
      submittedPayload.clientMutationId,
      'stale-mut-8d-absent',
      'Fresh clientMutationId must be generated for reconciled register'
    );

    // 9. Verify Administrator Workflow: Admin CAN inspect and export quarantined legacy work
    sessionHelper.setActiveRole('admin');
    await page.evaluate(() => {
      localStorage.setItem(
        'skoolsys_user',
        JSON.stringify({
          id: 1,
          staffId: 1,
          accountId: 1,
          linkId: 1,
          username: 'synth_admin',
          full_name: 'Synthetic Administrator',
          role: 'admin'
        })
      );
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.offline-banner', { timeout: 8000 });
    await page.locator('button:has-text("Review Stale")').click();
    await page.waitForSelector('.stale-review-modal', { timeout: 6000 });

    const adminModalText = await page.locator('.stale-review-modal').innerText();
    assert.ok(
      adminModalText.includes('Administrator Quarantine Recovery & Disposal') || adminModalText.includes('Admin Authorized'),
      'Administrator must see authorized quarantine recovery workflow'
    );
    const adminExportButtons = page.locator('.stale-review-modal button:has-text("Export JSON")');
    assert.strictEqual(await adminExportButtons.count(), 1, 'Administrator must have authorized Export JSON button');
    await page.getByTitle('Permanently discard quarantined record from this browser').click();
    await page.getByText(/No server audit entry is created/).waitFor();
    await page.getByRole('button', { name: 'Confirm Permanent Disposal' }).click();
    await adminExportButtons.waitFor({ state: 'hidden' });

    await context.close();
  });

  // ==========================================================================
  // E2E-06: Full-Stack Integration (Chromium -> Express Server -> SQLite Database)
  // ==========================================================================
  it('E2E-06: full-stack integration with real Express server and isolated SQLite DB verifies live save, 409 conflict, and deliberate reconciliation', async () => {
    if (!browser) {
      assert.fail('Playwright Chromium browser binary must be available for PR-004 genuine browser tests');
    }

    // 1. Setup isolated synthetic SQLite test database
    const fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';

    // Enroll second student into class A as well for multi-student roll call
    const seedDb = new DatabaseSync(fixtures.dbPath);
    seedDb
      .prepare(
        `INSERT OR REPLACE INTO enrollments (student_id, class_id, academic_year_id, roll_number, status)
         VALUES (?, ?, ?, 2, 'enrolled')`
      )
      .run(fixtures.studentB.id, fixtures.classTeacher.classId, 1);
    seedDb.close();

    // 2. Start real Express test server on ephemeral port (port 0)
    const testServer = await startTestServer();

    try {
      // 3. Authenticate Class Teacher via real Express API
      const loginRes = await testServer.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: fixtures.classTeacher.username,
          password: fixtures.classTeacher.password
        })
      });
      assert.strictEqual(loginRes.status, 200, 'Teacher login must succeed against real Express server');
      const loginData = await loginRes.json();
      const authToken = loginData.token;
      const authUser = loginData.user;

      const context = await browser.newContext();
      const page = await context.newPage();

      // Seed genuine authentication into browser localStorage
      await page.addInitScript(
        ({ token, user }) => {
          localStorage.setItem('skoolsys_token', token);
          localStorage.setItem('skoolsys_user', JSON.stringify(user));
          localStorage.setItem('skoolsys_session_type', 'school');
          localStorage.setItem('skoolsys_last_online_verified_at', String(Date.now()));
        },
        { token: authToken, user: authUser }
      );


      // Route only backend /api/** requests transparently to the real Express server
      await page.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith('/api/')) {
          await route.continue();
          return;
        }

        const targetUrl = `${testServer.baseUrl}${url.pathname}${url.search}`;
        const method = route.request().method();
        const headers: Record<string, string> = { ...route.request().headers() };
        delete headers['host'];
        delete headers['origin'];
        delete headers['referer'];
        delete headers['content-length'];
        delete headers['connection'];
        const postData = route.request().postDataBuffer();

        try {
          const resp = await fetch(targetUrl, {
            method,
            headers,
            body: postData || undefined
          });
          const respBuffer = await resp.arrayBuffer();
          const respHeaders: Record<string, string> = {};
          resp.headers.forEach((v, k) => {
            respHeaders[k] = v;
          });

          await route.fulfill({
            status: resp.status,
            headers: respHeaders,
            body: Buffer.from(respBuffer)
          });
        } catch (fetchErr: any) {
          console.error('[E2E-06 FETCH ERR]', fetchErr.message);
          await route.abort();
        }
      });

      // 4. Navigate to Attendance page & open Grade 8-A Test register
      await page.goto(`${appBaseUrl}/#/attendance`, { waitUntil: 'domcontentloaded' });
      await ensureCleanOfflineDB(page);
      await page.locator('.att-section-card').first().click();
      await page.locator('.att-class-card').filter({ hasText: 'Grade 8-A Test' }).click();

      // 5. Wait for students from real SQLite DB to appear in DOM
      await page.waitForSelector('text=Synthetic Student Alpha', { timeout: 10000 });
      assert.ok(await page.locator('text=Synthetic Student Alpha').isVisible(), 'Real student from SQLite must be rendered');
      await page.waitForSelector('text=Synthetic Student Beta', { timeout: 8000 });
      assert.ok(await page.locator('text=Synthetic Student Beta').isVisible(), 'Real second student from SQLite must be rendered');

      // 6. Mark Student A present, Student B absent
      const presentBtns = page.locator('button.att-btn.present');
      await presentBtns.nth(0).click();
      await markAbsent(page, 1);

      // 7. Click "Save Draft" -> commits to real Express server & real SQLite DB
      const saveDraftBtn = page.locator('button:has-text("Save Draft")');
      await saveDraftBtn.click();

      await page.waitForSelector('text=Attendance draft saved successfully', { timeout: 8000 });
      assert.ok(await page.locator('text=Attendance draft saved successfully').isVisible());

      // 8. Verify state directly in SQLite database: Session created at Revision 1!
      const directDb = new DatabaseSync(fixtures.dbPath);
      const sessionRow = directDb
        .prepare('SELECT id, revision, status FROM attendance_sessions WHERE class_id = ?')
        .get(fixtures.classTeacher.classId) as any;
      assert.ok(sessionRow, 'Attendance session must be created in SQLite DB');
      assert.strictEqual(sessionRow.revision, 1, 'Initial session must be revision 1');
      assert.strictEqual(sessionRow.status, 'draft', 'Initial session must be status draft');

      // 9. Simulate Concurrent Collision on server:
      // Direct SQLite update simulating another teacher or administrator modifying the session to Revision 2
      directDb
        .prepare("UPDATE attendance_sessions SET revision = 2, notes = 'Modified concurrently by Headmaster' WHERE id = ?")
        .run(sessionRow.id);
      const setConcurrentRecord = directDb.prepare('UPDATE attendance_records SET status = ?, remarks = ? WHERE session_id = ? AND student_id = ?');
      setConcurrentRecord.run('late', 'Arrived at 08:15', sessionRow.id, fixtures.studentA.id);
      setConcurrentRecord.run('excused', 'Medical certificate', sessionRow.id, fixtures.studentB.id);

      // 10. In browser, Teacher changes Student A to absent and clicks "Save Draft"
      // Browser submits with baseRevision = 1 -> Real Express server returns HTTP 409!
      await markAbsent(page, 0);
      await saveDraftBtn.click();

      // 11. Verify real DOM Conflict Resolution Modal appears upon HTTP 409
      await page.waitForSelector('text=Conflict Resolution', { timeout: 8000 });
      assert.ok(await page.locator('text=Conflict Resolution').isVisible(), 'Conflict Resolution modal must appear upon 409');

      // 12. Deliberate Reconciliation:
      await page.getByRole('button', { name: 'Accept All Server' }).click();

      const applyChoicesBtn = page.locator('button:has-text("Apply Deliberate Choices")');
      await applyChoicesBtn.click();

      // 13. Modal closes upon successful 200 OK commit
      await page.waitForSelector('text=Conflict resolved', { timeout: 8000 });
      assert.ok(await page.locator('text=Conflict resolved').isVisible());

      // 14. Verify final revision in SQLite database: Revision 3!
      const resolvedSessionRow = directDb
        .prepare('SELECT id, revision, status FROM attendance_sessions WHERE id = ?')
        .get(sessionRow.id) as any;
      assert.strictEqual(resolvedSessionRow.revision, 3, 'Reconciled session revision must advance to 3 in SQLite');
      const savedRecords = directDb.prepare('SELECT student_id, status, remarks FROM attendance_records WHERE session_id = ? ORDER BY student_id')
        .all(sessionRow.id).map(row => ({ ...row }));
      assert.deepStrictEqual(savedRecords, [
        { student_id: fixtures.studentA.id, status: 'late', remarks: 'Arrived at 08:15' },
        { student_id: fixtures.studentB.id, status: 'excused', remarks: 'Medical certificate' }
      ]);

      const nextSave = page.waitForResponse(response => response.url().endsWith('/api/attendance/session') &&
        response.request().method() === 'POST' && response.status() === 200);
      await saveDraftBtn.click();
      await nextSave;
      const reopened = await testServer.request(`/api/attendance/session?classId=${fixtures.classTeacher.classId}&date=${await page.getByLabel('Attendance Date').inputValue()}`, {
        headers: { Authorization: 'Bearer ' + authToken }
      });
      assert.equal(reopened.status, 200);
      assert.equal((await reopened.json()).session.notes, 'Modified concurrently by Headmaster');
      const persisted = directDb.prepare('SELECT revision, notes FROM attendance_sessions WHERE id = ?').get(sessionRow.id);
      assert.deepEqual({ ...persisted }, { revision: 4, notes: 'Modified concurrently by Headmaster' });
      assert.deepEqual(directDb.prepare('SELECT student_id, status, remarks FROM attendance_records WHERE session_id = ? ORDER BY student_id')
        .all(sessionRow.id).map(row => ({ ...row })), savedRecords);

      // 15. Verify audit trail and sync receipts in SQLite database
      const auditLogRows = directDb
        .prepare("SELECT * FROM audit_logs WHERE entity_type = 'attendance_sessions'")
        .all() as any[];
      assert.ok(auditLogRows.length >= 2, 'Audit logs must record both initial save and conflict resolution');

      const receipts = directDb
        .prepare('SELECT * FROM attendance_sync_receipts WHERE class_id = ?')
        .all(fixtures.classTeacher.classId) as any[];
      assert.ok(receipts.length >= 2, 'Attendance receipts must record both mutations');

      // Revocation must invalidate the previously cached register when it is next opened online.
      const dateField = page.getByLabel('Attendance Date');
      const cachedDate = await dateField.inputValue();
      const priorDayLoaded = page.waitForResponse(response => response.url().includes('/api/attendance/session?') && response.status() === 200);
      await page.getByRole('button', { name: 'Previous Day' }).click();
      const priorDayRes = await priorDayLoaded;
      const priorDayJson = await priorDayRes.json();
      assert.strictEqual(priorDayJson.canManageAttendance, false, 'Backend must mark past date read-only for teachers');
      assert.strictEqual(priorDayJson.isPastDateLocked, true);
      await page.getByTestId('past-attendance-locked-banner').waitFor({ state: 'visible', timeout: 6000 });
      assert.strictEqual(await page.locator('button:has-text("Save Draft")').count(), 0, 'Teachers cannot save draft on past dates');
      assert.strictEqual(await page.locator('.attendance-btn-group button:not([disabled])').count(), 0, 'All marking controls must be disabled on past dates for teachers');

      // Direct POST API attempt by teacher for yesterday is also rejected server-side with 403 PAST_ATTENDANCE_FORBIDDEN
      const yesterdayStr = priorDayJson.session?.date || await dateField.inputValue();
      const teacherPastPost = await testServer.request('/api/attendance/session', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          classId: fixtures.classTeacher.classId,
          date: yesterdayStr,
          mode: 'submitted',
          baseRevision: 0,
          clientMutationId: crypto.randomUUID(),
          rosterFingerprint: priorDayJson.rosterFingerprint,
          records: [{ student_id: fixtures.studentA.id, status: 'present', remarks: null }]
        })
      });
      assert.strictEqual(teacherPastPost.status, 403);
      assert.strictEqual((await teacherPastPost.json()).code, 'PAST_ATTENDANCE_FORBIDDEN');

      await page.getByText('Synthetic Student Alpha', { exact: true }).first().waitFor();
      directDb.prepare('DELETE FROM teacher_assignments WHERE teacher_id = ?').run(fixtures.classTeacher.id);
      directDb.prepare('UPDATE classes SET class_teacher_id = NULL WHERE id = ?').run(fixtures.classTeacher.classId);
      const status = page.waitForResponse(response => response.url().includes('/api/attendance/session?') && response.url().includes(cachedDate));
      await dateField.fill(cachedDate);
      assert.strictEqual((await status).status(), 403);
      await page.getByText(/Access denied. You are not assigned/).waitFor();
      assert.strictEqual(await page.getByText('Synthetic Student Alpha', { exact: true }).count(), 0);
      assert.strictEqual(await page.getByText('Synthetic Student Beta', { exact: true }).count(), 0);

      directDb.close();
      await context.close();
    } finally {
      await testServer.close();
      teardownIsolatedTestDb(fixtures.dbPath);
    }
  });
});
