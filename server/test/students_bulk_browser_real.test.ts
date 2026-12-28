import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { switchDatabase, initDatabase, closeDatabase } from '../src/db/database.js';
import { runSeed } from '../src/db/seed.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { createTestStaffLogin } from './helpers/testDb.js';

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

describe('Students Check, Bulk CSV Import (Create/Update) & RBAC Export Playwright E2E', { concurrency: 1 }, () => {
  let browser: Browser | null = null;
  let context: BrowserContext;
  let page: Page;
  let testServer: TestServerInstance | null = null;
  let staticServer: http.Server | null = null;
  let appBaseUrl = '';
  let testDbPath = '';
  let tempCsvPath = '';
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
    testDbPath = path.join(tempDir, `skoolsys_students_e2e_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`);
    tempCsvPath = path.join(tempDir, `students_upload_${Date.now()}.csv`);
    process.env.DB_PATH = testDbPath;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'students_bulk_e2e_jwt_secret_at_least_32_characters_2026';
    process.env.ALLOW_DISPOSABLE_SEED = '1';
    process.env.CONFIRM_DISPOSABLE_SEED = '1';

    switchDatabase(testDbPath);
    initDatabase();
    runSeed();

    // Add a pure subject-only teacher (no homeroom, no section head) to verify export button stays hidden
    const sqlite = new DatabaseSync(testDbPath);
    try {
      const subjOnly = createTestStaffLogin(sqlite, {
        username: 'subject_only_e2e',
        email: 'subject.only@skoolsys.edu',
        passwordHash: bcrypt.hashSync('teacher123', 10),
        fullName: 'Subject Specialist Only',
        role: 'teacher',
        staffCode: 'STF-SUB-99'
      });
      const class8A = sqlite.prepare("SELECT id FROM classes WHERE name = 'Grade 8-A'").get() as { id: number };
      const mathSub = sqlite.prepare("SELECT id FROM subjects WHERE code = 'MATH'").get() as { id: number };
      sqlite
        .prepare("INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id) VALUES (?, ?, ?, 'subject_teacher', 1)")
        .run(subjOnly.staffId, class8A.id, mathSub.id);
    } finally {
      sqlite.close();
    }

    testServer = await startTestServer({ DB_PATH: testDbPath });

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

    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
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
        } catch (err: any) {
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
    for (const p of [testDbPath, `${testDbPath}-wal`, `${testDbPath}-shm`, tempCsvPath]) {
      try {
        if (p && fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
  });

  it('checks student registry health, searches & inspects dossier, performs Bulk Create + Update CSV imports, and enforces RBAC CSV exports', async (t) => {
    if (!browser) return t.skip('Browser unavailable');

    await page.goto(appBaseUrl, { waitUntil: 'networkidle' });
    await loginViaUi('admin@skoolsys.edu', 'admin123');

    // 1. Navigate to Students & check Registry Health
    await page.locator('.nav-item').filter({ hasText: 'Students' }).click();
    await page.waitForSelector('.students-table', { timeout: 10000 });
    assert.ok((await page.locator('th:has-text("Roll No")').count()) > 0, 'Roll No column must be visible');

    await page.locator('button:has-text("Check Registry")').click();
    await page.waitForSelector('text=Student Registry Integrity Check', { timeout: 6000 });

    // 2. Bulk CSV Import — Create Mode via .csv file upload with mixed valid + invalid rows
    const mixedCsvContent = [
      'index_no,full_name,name_with_initials,dob,gender,address,class_name,guardian_name,guardian_relation,guardian_occupation,phone_1,phone_2,email',
      '00455,Zayd Ibrahim Farook,Z.I. Farook,2012-07-19,Male,"No 22, Mosque Rd",Grade 8-A,Ibrahim Farook,Father,Merchant,0774455667,,zayd@example.com',
      '16999,Invalid Row Pupil,I. Pupil,2012-02-30,Unknown,"Bad Addr",Grade 8-A,Parent,Father,,abc,,bad'
    ].join('\n');
    fs.writeFileSync(tempCsvPath, mixedCsvContent, 'utf8');

    await page.locator('button:has-text("Bulk CSV Import")').click();
    const importDialog = page.locator('[role="dialog"]').last();
    await importDialog.getByText('Bulk Student CSV Import & Update').waitFor({ state: 'visible', timeout: 6000 });

    // Upload CSV file
    await importDialog.locator('[data-testid="csv-file-input"]').setInputFiles(tempCsvPath);
    await importDialog.locator('button:has-text("Validate & Preview CSV")').click();

    await importDialog.getByText('1 valid · 1 with errors', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });

    // Default policy reject_all keeps Commit disabled when errors exist
    const commitCreateBtn = importDialog.locator('button:has-text("Commit & Import Valid Students")');
    assert.equal(await commitCreateBtn.isDisabled(), true, 'Commit must stay disabled under default reject_all when errors exist');

    // Explicitly choose partial import (valid_only) -> Commit enables -> Import succeeds
    await importDialog.getByText(/Import 1 valid row\(s\) only/i).click();
    assert.equal(await commitCreateBtn.isDisabled(), false);

    const [createCommitRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/students/import-csv') && r.status() === 200),
      commitCreateBtn.click()
    ]);
    const createCommitJson = await createCommitRes.json();
    assert.equal(createCommitJson.importedCount, 1);

    // Search imported leading-zero student 00455
    const searchInput = page.locator('input[placeholder*="Search"]').first();
    await searchInput.fill('00455');
    await page.waitForTimeout(500);
    await page.locator('tr:has-text("Zayd Ibrahim Farook")').waitFor({ state: 'visible', timeout: 6000 });

    // 3. Bulk CSV Import — Update Mode with field-level diff & enrollment confirmation
    await page.locator('button:has-text("Bulk CSV Import")').click();
    const updateDialog = page.locator('[role="dialog"]').last();
    await updateDialog.getByText('Update Existing Students').click();
    await updateDialog.locator('textarea').fill([
      'index_no,address,class_name',
      '00455,"No 88, Updated Crescent Rd",Grade 8-B'
    ].join('\n'));
    await updateDialog.locator('button:has-text("Validate & Preview CSV")').click();

    await updateDialog.getByText('1 class/status change(s)', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
    await updateDialog.getByText('No 88, Updated Crescent Rd').first().waitFor({ state: 'visible', timeout: 6000 });

    const commitUpdateBtn = updateDialog.locator('button:has-text("Commit Student Updates")');
    assert.equal(await commitUpdateBtn.isDisabled(), true, 'Update commit must require enrollment confirmation');
    const confirmBox = updateDialog.getByTestId('confirm-enrollment-checkbox');
    await confirmBox.waitFor({ state: 'visible', timeout: 6000 });
    await confirmBox.check();
    assert.equal(await commitUpdateBtn.isDisabled(), false);

    const [updateCommitRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/students/import-csv') && r.status() === 200),
      commitUpdateBtn.click()
    ]);
    const updateCommitJson = await updateCommitRes.json();
    assert.equal(updateCommitJson.updatedCount, 1);

    await page.locator('tr:has-text("Zayd Ibrahim Farook")').locator('text=Grade 8-B').waitFor({ state: 'visible', timeout: 6000 });

    // 4. Admin Full Registry Export CSV
    await page.locator('button:has-text("Export CSV")').click();
    const exportDialog = page.locator('[role="dialog"]').last();
    await exportDialog.getByText('Export Student Records (CSV)').waitFor({ state: 'visible', timeout: 6000 });
    const [adminExportRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/students/export') && r.status() === 200),
      exportDialog.locator('button:has-text("Download CSV")').click()
    ]);
    const adminExportCsv = await adminExportRes.text();
    assert.ok(adminExportCsv.includes('Guardian Name'));
    assert.ok(adminExportCsv.includes('00455'));

    // 5. Class Teacher RBAC Check (Basic Roster Export only, no Bulk Import button)
    await logoutViaUi();
    await loginViaUi('nimali.perera@skoolsys.edu', 'teacher123');
    await page.locator('.nav-item').filter({ hasText: 'Students' }).click();
    await page.waitForSelector('.students-table', { timeout: 10000 });

    assert.equal(await page.locator('button:has-text("Bulk CSV Import")').count(), 0);
    assert.equal(await page.locator('button:has-text("Add New Student")').count(), 0);
    await page.locator('button:has-text("Export Roster CSV")').click();
    const ctExportDialog = page.locator('[role="dialog"]').last();
    assert.equal(await ctExportDialog.getByText('Full Student Registry').count(), 0);
    const [ctExportRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/students/export') && r.status() === 200),
      ctExportDialog.locator('button:has-text("Download CSV")').click()
    ]);
    const ctExportCsv = await ctExportRes.text();
    assert.ok(!ctExportCsv.includes('Guardian Name'), 'Class teacher roster export must redact guardian info');

    // 6. Subject-only Teacher RBAC Check (Export hidden)
    await logoutViaUi();
    await loginViaUi('subject.only@skoolsys.edu', 'teacher123');
    await page.locator('.nav-item').filter({ hasText: 'Students' }).click();
    await page.waitForSelector('.students-table', { timeout: 10000 });
    assert.equal(await page.locator('button:has-text("Export")').count(), 0);
    assert.equal(await page.locator('button:has-text("Bulk CSV Import")').count(), 0);

    assert.equal(pageErrors.length, 0, `Unexpected browser runtime errors: ${pageErrors.join('; ')}`);
  });
});
