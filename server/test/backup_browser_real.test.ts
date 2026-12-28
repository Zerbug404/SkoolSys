import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { switchDatabase, initDatabase, closeDatabase } from '../src/db/database.js';
import { runSeed } from '../src/db/seed.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { getColomboCivilDate } from '../src/utils/dateUtils.js';

function createStaticServer(distDir: string): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = req.url ? req.url.split('?')[0] : '/';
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
      try {
        const content = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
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
        return null;
      }
    }
  }
}

describe('Daily & Master Backup Dashboard Notification, History & Retention Playwright E2E', { concurrency: 1 }, () => {
  let browser: Browser | null = null;
  let context: BrowserContext;
  let page: Page;
  let testServer: TestServerInstance | null = null;
  let staticServer: http.Server | null = null;
  let appBaseUrl = '';
  let testDbPath = '';
  let backupDir = '';
  let prevBackupDirEnv: string | undefined;
  const pageErrors: string[] = [];

  async function loginViaUi(email: string, password: string) {
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForSelector('.nav-links', { timeout: 10000 });
  }

  async function logoutViaUi() {
    const logoutBtn = page.locator('button[title="Sign Out"], button[aria-label="Sign Out"]').first();
    await logoutBtn.click();
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor({ state: 'visible', timeout: 10000 });
  }

  before(async () => {
    const tempDir = os.tmpdir();
    testDbPath = path.join(tempDir, `skoolsys_backup_e2e_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`);
    backupDir = fs.mkdtempSync(path.join(tempDir, 'skoolsys_backup_e2e_dir_'));
    prevBackupDirEnv = process.env.BACKUP_DIR;
    process.env.BACKUP_DIR = backupDir;
    process.env.DB_PATH = testDbPath;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'backup_e2e_jwt_secret_at_least_32_characters_long_2026';
    process.env.ALLOW_DISPOSABLE_SEED = '1';
    process.env.CONFIRM_DISPOSABLE_SEED = '1';

    switchDatabase(testDbPath);
    initDatabase();
    runSeed();

    // Ensure school-end notification triggers deterministically regardless of clock hour
    const sqlite = new DatabaseSync(testDbPath);
    try {
      const today = getColomboCivilDate();
      const [y, m, d] = today.split('-').map(Number);
      const tenDaysAgo = new Date(Date.UTC(y, m - 1, d - 10)).toISOString().slice(0, 10);
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO backup_policies (
            id, auto_backup_enabled, auto_catchup_enabled, use_school_end_time,
            fallback_trigger_time, compression_enabled, retention_daily_count,
            retention_master_count, max_storage_mb, tracking_start_date
          ) VALUES (1, 1, 1, 0, '00:00', 1, 14, 3, 250, ?)`
        )
        .run(tenDaysAgo);
    } finally {
      sqlite.close();
    }

    testServer = await startTestServer({ DB_PATH: testDbPath, BACKUP_DIR: backupDir });

    const clientDist = path.resolve(import.meta.dirname, '../../client/dist');
    if (!fs.existsSync(path.join(clientDist, 'index.html'))) {
      throw new Error(`Client build not found at ${clientDist}. Run 'npm run build:client' first.`);
    }
    const srv = await createStaticServer(clientDist);
    staticServer = srv.server;
    appBaseUrl = srv.url;

    browser = await launchSupportedBrowser();
    if (!browser) {
      throw new Error('Playwright browser binary unavailable. Install Chromium via: npx playwright install chromium');
    }

    context = await browser.newContext({ viewport: { width: 1280, height: 850 }, acceptDownloads: true });
    page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('dialog', async (dialog) => {
      await dialog.accept().catch(() => {});
    });

    await page.route(
      (url) => url.pathname.startsWith('/api/'),
      async (route, request) => {
        const url = new URL(request.url());
        const targetUrl = `${testServer!.baseUrl}${url.pathname}${url.search}`;
        const forwardHeaders: Record<string, string> = { ...request.headers() };
        delete forwardHeaders['host'];
        delete forwardHeaders['origin'];
        delete forwardHeaders['referer'];

        try {
          const response = await fetch(targetUrl, {
            method: request.method(),
            headers: forwardHeaders,
            body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer() ?? undefined
          });
          const respHeaders: Record<string, string> = {};
          response.headers.forEach((v, k) => {
            if (k.toLowerCase() !== 'transfer-encoding' && k.toLowerCase() !== 'content-encoding') {
              respHeaders[k] = v;
            }
          });
          const bodyBuf = Buffer.from(await response.arrayBuffer());
          await route.fulfill({
            status: response.status,
            headers: respHeaders,
            body: bodyBuf
          });
        } catch {
          await route.abort('failed');
        }
      }
    );
  });

  after(async () => {
    if (browser) await browser.close();
    if (staticServer) staticServer.close();
    if (testServer) await testServer.close();
    closeDatabase();
    if (prevBackupDirEnv === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = prevBackupDirEnv;
    for (const p of [testDbPath, `${testDbPath}-wal`, `${testDbPath}-shm`]) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
  });

  it('shows Admin end-of-school & catch-up notification on Dashboard, manages Daily/Master backups, history, retention & hides from Teachers', async (t) => {
    if (!browser) return t.skip('Browser unavailable');

    await page.goto(appBaseUrl, { waitUntil: 'networkidle' });
    await loginViaUi('admin@skoolsys.edu', 'admin123');

    // 1. Compact Dashboard backup reminder visible for Admin & redirects to Backup page
    const notif = page.getByTestId('admin-backup-notification');
    await notif.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok((await notif.getByText(/Backup Reminder/i).count()) > 0, 'Expected compact backup reminder title');

    // Navigate directly to Backup & Restore center via Open Backup Page button
    await notif.getByTestId('backup-redirect-btn').click();
    await page.getByText('Daily & Master SQLite Backup Center').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('Backup History').waitFor({ state: 'visible', timeout: 6000 });
    await page.getByText('Automation & Storage Retention Policy').waitFor({ state: 'visible', timeout: 6000 });

    // Trigger Run Daily Backup and Update Master Backup from the Backup Center page
    const [dailyRunRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/backups/run') && r.status() === 201),
      page.locator('button:has-text("Run Daily Backup")').click()
    ]);
    assert.equal((await dailyRunRes.json()).mode, 'daily');

    const [masterRunRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/backups/run') && r.status() === 201),
      page.locator('button:has-text("Update Master Backup")').click()
    ]);
    assert.equal((await masterRunRes.json()).mode, 'master');

    // Update retention policy and save
    await page.getByLabel('Keep Daily Backups (1–90)').fill('5');
    const [policyRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/backups/policy') && r.status() === 200),
      page.locator('button:has-text("Save Policy")').click()
    ]);
    assert.equal((await policyRes.json()).policy.retention_daily_count, 5);

    // Download a backup snapshot from Backup History
    const [dlRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/backups/') && r.url().includes('/download') && r.status() === 200),
      page.locator('button:has-text("Download")').first().click()
    ]);
    assert.match(dlRes.headers()['content-type'] || '', /gzip/i);

    // Return to Dashboard -> once today's backup is taken, the dashboard notification must be gone
    await page.locator('.nav-item').filter({ hasText: 'Dashboard' }).click();
    await page.getByText('School Overview').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(400);
    assert.equal(
      await page.getByTestId('admin-backup-notification').count(),
      0,
      'Backup notification must disappear from Dashboard once today’s backup is taken'
    );

    // Teacher must NOT see backup notification or School Administration tab
    await logoutViaUi();
    await loginViaUi('nimali.perera@skoolsys.edu', 'teacher123');
    await page.waitForTimeout(600);
    assert.equal(await page.getByTestId('admin-backup-notification').count(), 0);
    assert.equal(await page.locator('.nav-item').filter({ hasText: 'School Admin' }).count(), 0);

    assert.equal(pageErrors.length, 0, `Unexpected browser errors: ${pageErrors.join('; ')}`);
  });
});
