import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { switchDatabase, initDatabase, closeDatabase } from '../src/db/database.js';
import { runSeed } from '../src/db/seed.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';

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

describe('Staff Bulk CSV Import (Create/Update) & RBAC Export Playwright E2E', { concurrency: 1 }, () => {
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
    testDbPath = path.join(tempDir, `skoolsys_staff_e2e_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`);
    tempCsvPath = path.join(tempDir, `staff_upload_${Date.now()}.csv`);
    process.env.DB_PATH = testDbPath;
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'staff_bulk_e2e_jwt_secret_at_least_32_characters_2026';
    process.env.ALLOW_DISPOSABLE_SEED = '1';
    process.env.CONFIRM_DISPOSABLE_SEED = '1';

    switchDatabase(testDbPath);
    initDatabase();
    runSeed();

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
    for (const p of [testDbPath, `${testDbPath}-wal`, `${testDbPath}-shm`, tempCsvPath]) {
      try {
        if (p && fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
  });

  it('completes authenticated template download, Create/Update CSV import with diffs & governance gate, batch history, and RBAC staff exports', async (t) => {
    if (!browser) return t.skip('Browser unavailable');

    await page.goto(appBaseUrl, { waitUntil: 'networkidle' });
    await loginViaUi('admin@skoolsys.edu', 'admin123');

    // 1. Open Staff Directory
    await page.locator('.nav-item[data-tooltip="Staff Directory"]').click();
    await page.getByText('Central Staff Directory').waitFor({ state: 'visible', timeout: 10000 });

    // 2. Open Import Staff CSV modal & download authenticated template
    await page.locator('button:has-text("Import Staff CSV")').click();
    const importDialog = page.locator('[role="dialog"]').last();
    await importDialog.getByText('Bulk Staff CSV Import & Update').waitFor({ state: 'visible', timeout: 6000 });

    const [tmplRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/staff/template') && r.status() === 200),
      importDialog.locator('button:has-text("Download Create Template")').click()
    ]);
    const tmplCsv = await tmplRes.text();
    assert.ok(tmplCsv.includes('full_name,staff_id,email,phone_number,role,description'));

    // 3. Upload .csv file with 1 valid row and 1 invalid super_admin row -> reject_all disables commit -> select valid_only
    const mixedStaffCsv = [
      'full_name,staff_id,email,phone_number,role,description,designation,qualifications,joined_date,date_of_birth,address,emergency_contact_name,emergency_contact_phone',
      'E2E Credential-Free Lead,STF-E2E-101,e2elead@skoolsys.edu,+94 77 654 3210,teacher,STEM Lead,Lead STEM Teacher,"B.Sc., M.Ed.",2022-04-01,1990-06-15,"No 5 Lake St",E. Guardian,+94 77 654 0000',
      'Bad SuperAdmin Row,STF-E2E-BAD,bad-email,123,super_admin,Invalid,,,,,,,,'
    ].join('\n');
    fs.writeFileSync(tempCsvPath, mixedStaffCsv, 'utf8');

    await importDialog.locator('[data-testid="staff-csv-file-input"]').setInputFiles(tempCsvPath);
    await importDialog.locator('button:has-text("Validate & Preview CSV")').click();

    await importDialog.getByText('1 valid', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
    await importDialog.getByText('1 invalid', { exact: true }).waitFor({ state: 'visible', timeout: 6000 });

    const commitCreateBtn = importDialog.locator('button:has-text("Import 1 Staff")');
    assert.equal(await commitCreateBtn.isDisabled(), true, 'Commit button must be disabled under reject_all with errors');

    await importDialog.getByText(/Import 1 valid row\(s\) only/i).click();
    assert.equal(await commitCreateBtn.isDisabled(), false);

    const [createCommitRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/staff/import') && r.status() === 200),
      commitCreateBtn.click()
    ]);
    const createCommitJson = await createCommitRes.json();
    assert.equal(createCommitJson.importedCount, 1);

    // Search for newly imported credential-free staff member in directory
    const searchInput = page.locator('input[placeholder*="Search"]').first();
    await searchInput.fill('STF-E2E-101');
    await page.waitForTimeout(300);
    await page.locator('tr:has-text("E2E Credential-Free Lead")').waitFor({ state: 'visible', timeout: 6000 });

    // 4. Bulk Update Mode with field-level diff & governance confirmation checkbox
    await page.locator('button:has-text("Import Staff CSV")').click();
    const updateDialog = page.locator('[role="dialog"]').last();
    await updateDialog.getByText('Update Existing Staff').click();

    await updateDialog
      .getByPlaceholder('Upload a .csv file or paste staff CSV rows here...')
      .fill(['staff_id,designation,role', 'STF-E2E-101,Junior Section Coordinator,section_head'].join('\n'));
    await updateDialog.locator('button:has-text("Validate & Preview CSV")').click();

    await updateDialog.getByText('1 role/status change(s)', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
    await updateDialog.getByText('Junior Section Coordinator').first().waitFor({ state: 'visible', timeout: 6000 });

    const commitUpdateBtn = updateDialog.locator('button:has-text("Commit Staff Updates")');
    assert.equal(await commitUpdateBtn.isDisabled(), true, 'Update commit must require governance confirmation');
    await updateDialog.getByTestId('staff-confirm-governance-checkbox').check();
    assert.equal(await commitUpdateBtn.isDisabled(), false);

    const [updateCommitRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/staff/import') && r.status() === 200),
      commitUpdateBtn.click()
    ]);
    const updateCommitJson = await updateCommitRes.json();
    assert.equal(updateCommitJson.updatedCount, 1);

    // Verify Batch History tab shows committed batches
    await page.locator('button:has-text("Import Staff CSV")').click();
    const historyDialog = page.locator('[role="dialog"]').last();
    await historyDialog.locator('button:has-text("Batch History")').click();
    await historyDialog.getByText('Recent committed staff bulk import and update batches.').waitFor({
      state: 'visible',
      timeout: 6000
    });
    await historyDialog.locator('button:has-text("Cancel"), button[aria-label="Close"]').first().click().catch(async () => {
      await page.keyboard.press('Escape');
    });

    // 5. Admin Export Staff CSV (Full)
    await page.locator('button:has-text("Export Staff CSV")').click();
    const adminExportDialog = page.locator('[role="dialog"]').last();
    await adminExportDialog.getByText('Export Staff Records (CSV)').waitFor({ state: 'visible', timeout: 6000 });
    const [adminExportRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/staff/export') && r.status() === 200),
      adminExportDialog.locator('button:has-text("Download CSV")').click()
    ]);
    const adminExportCsv = await adminExportRes.text();
    assert.ok(adminExportCsv.includes('Date of Birth'));
    assert.ok(adminExportCsv.includes('STF-E2E-101'));

    // 6. Section Head RBAC check (Export Section Roster only, no Import button, no Full directory radio, PII excluded)
    await logoutViaUi();
    await loginViaUi('sh.junior@skoolsys.edu', 'teacher123');
    await page.locator('.nav-item[data-tooltip="Staff Directory"]').click();
    await page.getByText('Section Staff Directory').waitFor({ state: 'visible', timeout: 10000 });

    assert.equal(await page.locator('button:has-text("Import Staff CSV")').count(), 0);
    await page.locator('button:has-text("Export Section Roster")').click();
    const shExportDialog = page.locator('[role="dialog"]').last();
    await shExportDialog.getByText('Export Staff Records (CSV)').waitFor({ state: 'visible', timeout: 6000 });
    assert.equal(await shExportDialog.getByText('Full Staff Directory (Complete Metadata)').count(), 0);

    const [shExportRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/academic/staff/export') && r.status() === 200),
      shExportDialog.locator('button:has-text("Download CSV")').click()
    ]);
    const shExportCsv = await shExportRes.text();
    assert.ok(shExportCsv.includes('Staff ID'));
    assert.ok(!shExportCsv.includes('Date of Birth'));
    assert.ok(!shExportCsv.includes('Emergency Contact Phone'));

    // 7. Standard Teacher has no Staff Directory nav entry
    await logoutViaUi();
    await loginViaUi('nimali.perera@skoolsys.edu', 'teacher123');
    assert.equal(await page.locator('.nav-item[data-tooltip="Staff Directory"]').count(), 0);

    assert.equal(pageErrors.length, 0, `Unexpected browser runtime errors: ${pageErrors.join(' | ')}`);
  });
});
