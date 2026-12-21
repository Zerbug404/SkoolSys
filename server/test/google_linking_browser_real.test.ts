import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createApp } from '../src/app.js';
import { closeDatabase, db, switchDatabase } from '../src/db/database.js';
import { setGoogleTokenVerifierForTest } from '../src/services/googleAuthService.js';
import { getColomboCivilDate } from '../src/utils/dateUtils.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb, type TestFixtureData } from './helpers/testDb.js';

describe('Browser E2E: Google Sign-In Onboarding, User Management Linking & IndexedDB V3 Isolation', () => {
  let browser: Browser;
  let server: Server;
  let fixture: TestFixtureData;
  let baseUrl: string;
  let staff142Id: number;
  let savedEnv: Record<string, string | undefined> = {};

  function restoreEnv() {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  let nextGoogleIdentity: { sub: string; email: string; name: string } = {
    sub: 'sub-browser-a',
    email: 'teacher.phone@gmail.com',
    name: 'Teacher Phone A'
  };

  async function installGoogleShim(page: Page) {
    await page.route('https://accounts.google.com/gsi/client', async (route) => {
      const shim = `
        window.google = {
          accounts: {
            id: {
              _cb: null,
              _nonce: '',
              disableAutoSelect: function() {},
              initialize: function(cfg) {
                window.google.accounts.id._cb = cfg.callback;
                window.google.accounts.id._nonce = cfg.nonce || '';
              },
              renderButton: function(el) {
                el.innerHTML = '';
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.setAttribute('data-testid', 'mock-gis-btn');
                btn.textContent = 'Continue with Google (Test GIS)';
                btn.onclick = function() {
                  var nonce = window.google.accounts.id._nonce;
                  if (window.google.accounts.id._cb) {
                    window.google.accounts.id._cb({ credential: 'browser-gis-cred:' + nonce });
                  }
                };
                el.appendChild(btn);
              }
            }
          }
        };
      `;
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: shim
      });
    });

    await page.addInitScript(() => {
      (window as any).__SKOOLSYS_TEST_MODE__ = true;
    });
  }

  async function signInAdminInPage(page: Page) {
    await page.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').fill(fixture.adminUser.username);
    await page.getByPlaceholder('••••••••').fill(fixture.adminUser.password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.getByRole('button', { name: /User Management/i }).waitFor({ timeout: 10000 });
  }

  before(async () => {
    savedEnv = {
      DB_PATH: process.env.DB_PATH,
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      CLIENT_URL: process.env.CLIENT_URL,
      APP_ORIGIN: process.env.APP_ORIGIN,
      GOOGLE_LOGIN_ENABLED: process.env.GOOGLE_LOGIN_ENABLED,
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      LEGACY_PASSWORD_LOGIN_ENABLED: process.env.LEGACY_PASSWORD_LOGIN_ENABLED
    };

    const dist = path.resolve(import.meta.dirname, '../../client/dist');
    assert.ok(existsSync(path.join(dist, 'index.html')), 'Build frontend before running browser tests.');

    fixture = setupIsolatedTestDb();
    switchDatabase(fixture.dbPath);

    // Ensure current civil date falls inside test academic year & seed active classes + credential-free staff
    const today = getColomboCivilDate();
    const yr = Number(today.slice(0, 4));
    db.prepare('UPDATE academic_years SET name = ?, start_date = ?, end_date = ? WHERE id = 1')
      .run(String(yr), `${yr}-01-01`, `${yr}-12-31`);

    const sRes = db
      .prepare("INSERT INTO staff (full_name, role, is_active, contact_email, is_quarantined) VALUES ('Mr. Multi Account Teacher', 'teacher', 1, 'stf142@kcc.lk', 0)")
      .run();
    staff142Id = Number(sRes.lastInsertRowid);
    db.prepare("INSERT INTO staff_profiles (user_id, staff_id) VALUES (?, 'STF-142')").run(staff142Id);
    db.prepare("INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)")
      .run(staff142Id, fixture.testClassA.id);

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'browser-google-e2e-jwt-secret-32chars-2026';
    process.env.GOOGLE_LOGIN_ENABLED = 'true';
    process.env.GOOGLE_CLIENT_ID = 'browser-e2e-client.apps.googleusercontent.com';
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'true';

    setGoogleTokenVerifierForTest({
      async verifyIdToken(credential, expectedAudience) {
        const nonce = credential.split(':').slice(1).join(':');
        return {
          sub: nextGoogleIdentity.sub,
          email: nextGoogleIdentity.email,
          email_verified: true,
          name: nextGoogleIdentity.name,
          nonce,
          aud: expectedAudience,
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });

    const host = express();
    server = host.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    process.env.CLIENT_URL = baseUrl;
    process.env.APP_ORIGIN = baseUrl;

    const app = createApp();
    host.use(app);
    host.use(express.static(dist));

    browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  });

  after(async () => {
    setGoogleTokenVerifierForTest(null);
    await browser?.close();
    if (server) {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
    if (fixture) {
      closeDatabase();
      teardownIsolatedTestDb(fixture.dbPath);
    }
    restoreEnv();
  });

  it('G-E2E-01: real Google Sign-In onboarding, User Management approval/add/replace, and IDB v3 account isolation', { timeout: 60_000 }, async () => {
    const teacherContext = await browser.newContext();
    const adminContext = await browser.newContext();
    const teacherPage = await teacherContext.newPage();
    const adminPage = await adminContext.newPage();
    teacherPage.setDefaultTimeout(10000);
    adminPage.setDefaultTimeout(10000);

    try {
      await installGoogleShim(teacherPage);

      // 1. Account A signs in via GIS -> restricted onboarding screen
      nextGoogleIdentity = { sub: 'sub-browser-a', email: 'teacher.phone@gmail.com', name: 'Teacher Phone A' };
      await teacherPage.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
      const gisBtn = teacherPage.getByTestId('mock-gis-btn');
      await gisBtn.waitFor({ state: 'visible' });
      await gisBtn.click();

      // Restricted AccessOnboarding UI renders with read-only Google email
      await teacherPage.getByRole('heading', { name: 'Request access' }).waitFor({ state: 'visible' });
      await teacherPage.getByText('teacher.phone@gmail.com', { exact: true }).waitFor({ state: 'visible' });

      await teacherPage.getByLabel(/Full Name/i).fill('Mr. Multi Account Teacher');
      await teacherPage.getByLabel(/Staff ID/i).fill('STF-142');
      await teacherPage.getByRole('button', { name: /Submit Access Request/i }).click();
      await teacherPage.getByText('Pending approval', { exact: true }).waitFor({ state: 'visible' });

      // 2. Admin signs into real User Management page and approves + links Account A -> Staff STF-142
      await signInAdminInPage(adminPage);
      await adminPage.getByRole('button', { name: /User Management/i }).click();
      await adminPage.getByText('Pending Google Access Requests', { exact: true }).waitFor({ state: 'visible' });

      const rowA = adminPage.locator('tbody tr', { hasText: 'teacher.phone@gmail.com' }).first();
      await rowA.waitFor({ state: 'visible' });
      await rowA.getByRole('button', { name: /Review & Link/i }).click();

      // Select STF-142 from searchable Mantine Select
      const staffSelect = adminPage.getByPlaceholder('Search by Staff ID, name, or role...');
      await staffSelect.click();
      await adminPage.getByRole('option', { name: /STF-142/i }).click();
      await adminPage.getByRole('button', { name: /Confirm Add & Link/i }).click();
      await adminPage.getByRole('dialog').waitFor({ state: 'hidden' });

      // 3. Teacher clicks Check Approval Status -> activates full school session
      await teacherPage.getByRole('button', { name: /Check Status|Refresh Status/i }).click();
      await teacherPage.getByRole('button', { name: /Daily Attendance/i }).waitFor({ state: 'visible', timeout: 10000 });

      // Verify staffId & accountId on stored user
      const userAfterA = await teacherPage.evaluate(() => JSON.parse(localStorage.getItem('skoolsys_user') || '{}'));
      assert.equal(userAfterA.id, staff142Id);
      assert.ok(userAfterA.accountId > 0);
      assert.ok(userAfterA.linkId > 0);

      // 4. Account A caches roster & saves offline draft under its (accountId, staffId, linkId)
      await teacherPage.getByRole('button', { name: /Daily Attendance/i }).click();
      await teacherPage.locator('.att-section-card, .att-class-card').first().waitFor({ state: 'visible' });
      if (await teacherPage.locator('.att-section-card').first().isVisible()) {
        await teacherPage.locator('.att-section-card').first().click();
      }
      await teacherPage.locator('.att-class-card', { hasText: fixture.testClassA.name }).first().waitFor({ state: 'visible' });
      await teacherPage.locator('.att-class-card', { hasText: fixture.testClassA.name }).first().click();
      await teacherPage.getByText('Synthetic Student Alpha', { exact: true }).first().waitFor();

      await teacherContext.setOffline(true);
      await teacherPage.locator('button.att-btn.present').first().click();
      await teacherPage.getByRole('button', { name: /Save Draft/i }).click();
      await teacherPage.getByText(/queued for sync/i).waitFor({ timeout: 8000 });

      // Save Account A's school token so we can verify immediate revocation after Replace below
      const tokenA = await teacherPage.evaluate(() => localStorage.getItem('skoolsys_token') || '');

      // Logout cleanly while still offline (accepting unsynced warning confirmation -> preserves A's draft, purges roster cache)
      teacherPage.once('dialog', (d) => d.accept());
      const signOutBtn = teacherPage.locator('button[title="Sign Out"], button[aria-label="Sign Out"]').first();
      await signOutBtn.click();
      await teacherPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ state: 'visible' });
      await teacherContext.setOffline(false);
      await teacherPage.reload({ waitUntil: 'domcontentloaded' });
      await teacherPage.getByTestId('mock-gis-btn').waitFor({ state: 'visible' });

      // 5. Account B signs in on same browser -> onboarding -> Admin adds Account B (1:N) to SAME Staff STF-142
      nextGoogleIdentity = { sub: 'sub-browser-b', email: 'teacher.laptop@gmail.com', name: 'Teacher Laptop B' };
      await teacherPage.getByTestId('mock-gis-btn').click();
      await teacherPage.getByLabel(/Full Name/i).fill('Mr. Multi Account Teacher (Laptop)');
      await teacherPage.getByLabel(/Staff ID/i).fill('STF-142');
      await teacherPage.getByRole('button', { name: /Submit Access Request/i }).click();
      await teacherPage.getByText('Pending approval', { exact: true }).waitFor({ state: 'visible' });

      await adminPage.getByRole('button', { name: /Refresh/i }).click();
      const rowB = adminPage.locator('tbody tr', { hasText: 'teacher.laptop@gmail.com' }).first();
      await rowB.waitFor({ state: 'visible' });
      await rowB.getByRole('button', { name: /Review & Link/i }).click();
      await adminPage.getByPlaceholder('Search by Staff ID, name, or role...').click();
      await adminPage.getByRole('option', { name: /STF-142/i }).click();
      await adminPage.getByRole('button', { name: /Confirm Add & Link/i }).click();
      await adminPage.getByRole('dialog').waitFor({ state: 'hidden' });

      await teacherPage.getByRole('button', { name: /Check Status|Refresh Status/i }).click();
      await teacherPage.getByRole('button', { name: /Daily Attendance/i }).waitFor({ state: 'visible' });

      // Account B sees ZERO pending offline drafts from Account A (strict IDB v3 account partition!)
      const isolationState = await teacherPage.evaluate(async () => {
        const currentUser = JSON.parse(localStorage.getItem('skoolsys_user') || '{}');
        const dbConn = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('skoolsys_offline_db');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const allPending = await new Promise<any[]>((resolve, reject) => {
          const req = dbConn.transaction('pending_attendance', 'readonly').objectStore('pending_attendance').getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        });
        dbConn.close();
        const visibleQueueB = allPending.filter(
          (i) => i.staffId === currentUser.id && i.accountId === currentUser.accountId && i.linkId === currentUser.linkId
        );
        return {
          accountIdB: currentUser.accountId,
          visibleQueueCountForB: visibleQueueB.length,
          totalStoredPendingCount: allPending.length,
          storedAccountIds: allPending.map((i) => i.accountId)
        };
      });

      assert.equal(isolationState.visibleQueueCountForB, 0, 'Account B must NEVER see Account A pending drafts');
      assert.equal(isolationState.totalStoredPendingCount, 1, 'Account A draft remains safely preserved on device');
      assert.notEqual(isolationState.storedAccountIds[0], isolationState.accountIdB);

      // 6. Account C signs in -> Admin uses explicit Replace mode targeting Account A -> Account A immediately invalidated!
      const freshContextC = await browser.newContext();
      const pageC = await freshContextC.newPage();
      try {
        await installGoogleShim(pageC);
        nextGoogleIdentity = { sub: 'sub-browser-c', email: 'teacher.newdevice@gmail.com', name: 'Teacher New C' };
        await pageC.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
        await pageC.getByTestId('mock-gis-btn').click();
        await pageC.getByLabel(/Full Name/i).fill('Mr. Multi Account Teacher (New Device)');
        await pageC.getByRole('button', { name: /Submit Access Request/i }).click();
        await pageC.getByText('Pending approval', { exact: true }).waitFor({ state: 'visible' });

        await adminPage.getByRole('button', { name: /Refresh/i }).click();
        const rowC = adminPage.locator('tbody tr', { hasText: 'teacher.newdevice@gmail.com' }).first();
        await rowC.waitFor({ state: 'visible' });
        await rowC.getByRole('button', { name: /Review & Link/i }).click();
        await adminPage.getByPlaceholder('Search by Staff ID, name, or role...').click();
        await adminPage.getByRole('option', { name: /STF-142/i }).click();
        await adminPage.getByText('Replace existing', { exact: true }).click();
        await adminPage.getByLabel(/teacher\.phone@gmail\.com/i).click();
        await adminPage.getByRole('button', { name: /Confirm Replace & Link/i }).click();
        await adminPage.getByRole('dialog').waitFor({ state: 'hidden' });

        // Account A old token immediately returns 401; Account C activates cleanly; Account B remains active
        const aMeAfterReplace = await adminPage.evaluate(
          async ({ url, tok }) => {
            const r = await fetch(`${url}/api/auth/me`, { headers: { Authorization: `Bearer ${tok}` } });
            return r.status;
          },
          { url: baseUrl, tok: tokenA }
        );
        assert.equal(aMeAfterReplace, 401, 'Replaced Account A JWT must immediately fail with 401');

        await pageC.getByRole('button', { name: /Check Status|Refresh Status/i }).click();
        await pageC.getByRole('button', { name: /Daily Attendance/i }).waitFor({ state: 'visible' });

        await teacherPage.reload({ waitUntil: 'domcontentloaded' });
        await teacherPage.getByRole('button', { name: /Daily Attendance/i }).waitFor({ state: 'visible' });
      } finally {
        await freshContextC.close();
      }
    } finally {
      await teacherContext.close();
      await adminContext.close();
    }
  });

  it('G-E2E-02: IndexedDB v2 entries lacking accountId/linkId are quarantined on upgrade to v3', { timeout: 30_000 }, async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await installGoogleShim(page);
      await page.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });

      // Seed V2 IndexedDB directly before v3 openOfflineDB runs
      await page.evaluate(async () => {
        await new Promise<void>((resolve, reject) => {
          const del = indexedDB.deleteDatabase('skoolsys_offline_db');
          del.onsuccess = () => resolve();
          del.onerror = () => reject(del.error);
          del.onblocked = () => resolve();
        });
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.open('skoolsys_offline_db', 2);
          req.onupgradeneeded = (ev: any) => {
            const d = ev.target.result as IDBDatabase;
            const rs = d.createObjectStore('cached_rosters', { keyPath: 'key' });
            rs.createIndex('by_user', 'userId', { unique: false });
            d.createObjectStore('quarantined_attendance', { keyPath: 'id' });
            const ps = d.createObjectStore('pending_attendance', { keyPath: 'clientMutationId' });
            ps.createIndex('by_user', 'userId', { unique: false });
            ps.createIndex('by_status', 'status', { unique: false });
          };
          req.onsuccess = (ev: any) => {
            const d = ev.target.result as IDBDatabase;
            const tx = d.transaction(['pending_attendance', 'cached_rosters'], 'readwrite');
            tx.objectStore('pending_attendance').put({
              clientMutationId: 'v2-unlinked-item-1',
              schoolId: 'kcc',
              userId: 2,
              academicYearId: 1,
              classId: 5,
              date: '2026-05-18',
              mode: 'draft',
              baseRevision: 1,
              rosterFingerprint: 'sha256:v2',
              records: [],
              timestamp: new Date().toISOString(),
              status: 'pending'
            });
            tx.objectStore('cached_rosters').put({
              key: 'kcc:2:1:5:2026-05-18',
              schoolId: 'kcc',
              userId: 2,
              academicYearId: 1,
              classId: 5,
              date: '2026-05-18',
              students: []
            });
            tx.oncomplete = () => {
              d.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        });
      });

      // Sign in as a self-contained active Google user so the real built app opens skoolsys_offline_db and executes V2 -> V3 upgrade
      const accRes = db
        .prepare(
          `INSERT INTO user_accounts (provider, provider_subject, email_snapshot, email_verified, display_name, status, token_version)
           VALUES ('google', 'sub-v2-upgrade-tester', 'v2.upgrade@gmail.com', 1, 'V2 Upgrade Tester', 'active', 1)`
        )
        .run();
      const upgAccountId = Number(accRes.lastInsertRowid);
      db.prepare('INSERT INTO staff_account_links (account_id, staff_id) VALUES (?, ?)').run(upgAccountId, staff142Id);

      nextGoogleIdentity = { sub: 'sub-v2-upgrade-tester', email: 'v2.upgrade@gmail.com', name: 'V2 Upgrade Tester' };
      await page.getByTestId('mock-gis-btn').click();
      await page.getByRole('button', { name: /Daily Attendance/i }).waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForFunction(() =>
        indexedDB.databases().then((dbs) => dbs.some((d) => d.name === 'skoolsys_offline_db' && d.version === 3))
      );

      const upgradeResult = await page.evaluate(async () => {
        const dbConn = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('skoolsys_offline_db');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const tx = dbConn.transaction(['pending_attendance', 'cached_rosters', 'quarantined_attendance'], 'readonly');
        const [pending, rosters, quarantined] = await Promise.all(
          ['pending_attendance', 'cached_rosters', 'quarantined_attendance'].map(
            (s) =>
              new Promise<any[]>((res, rej) => {
                const r = tx.objectStore(s).getAll();
                r.onsuccess = () => res(r.result || []);
                r.onerror = () => rej(r.error);
              })
          )
        );
        const version = dbConn.version;
        dbConn.close();
        return { version, pending, rosters, quarantined };
      });

      assert.equal(upgradeResult.version, 3);
      assert.equal(upgradeResult.pending.length, 0, 'V2 entry lacking accountId/linkId must not stay in active queue');
      assert.equal(upgradeResult.rosters.length, 0, 'V2 roster cache recreated cleanly at V3');
      assert.equal(upgradeResult.quarantined.length, 1);
      assert.equal(upgradeResult.quarantined[0].id, 'v2-unlinked-item-1');
      assert.equal(upgradeResult.quarantined[0].source, 'indexeddb_v2_unlinked');
    } finally {
      await context.close();
    }
  });
});
