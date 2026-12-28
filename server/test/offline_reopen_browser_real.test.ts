import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createApp } from '../src/app.js';
import { closeDatabase, switchDatabase } from '../src/db/database.js';
import { getColomboCivilDate } from '../src/utils/dateUtils.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb, type TestFixtureData } from './helpers/testDb.js';

let browser: Browser;
let server: Server;
let fixture: TestFixtureData;
let origin: string;
let varyOrigin: string;
let apiFirstOrigin: string;
let previewOrigin: string;
let closePreview: () => Promise<void>;
const extraServers: Server[] = [];

before(async () => {
  const dist = path.resolve(import.meta.dirname, '../../client/dist');
  assert.ok(existsSync(path.join(dist, 'offline-assets.js')), 'Build the normal production frontend before running browser tests.');
  fixture = setupIsolatedTestDb();
  switchDatabase(fixture.dbPath);
  process.env.JWT_SECRET ||= 'disposable-browser-fixture-signing-key-2026';
  const app = express();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const listen = async (host: express.Application) => {
    const instance = host.listen(0, '127.0.0.1');
    extraServers.push(instance);
    await once(instance, 'listening');
    return 'http://127.0.0.1:' + (instance.address() as AddressInfo).port;
  };
  const vary = express();
  const apiFirst = express();
  varyOrigin = await listen(vary);
  apiFirstOrigin = await listen(apiFirst);
  const clientRequire = createRequire(path.resolve(import.meta.dirname, '../../client/package.json'));
  const viteEntry = pathToFileURL(clientRequire.resolve('vite')).href;
  const { preview } = await import(viteEntry);
  const vite = await preview({
    root: path.dirname(dist),
    preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: origin, changeOrigin: true } } }
  });
  closePreview = () => vite.close();
  previewOrigin = 'http://127.0.0.1:' + (vite.httpServer.address() as AddressInfo).port;
  process.env.CLIENT_URL = [origin, varyOrigin, apiFirstOrigin, previewOrigin].join(',');
  const api = createApp();
  app.use(express.static(dist));
  app.use(api);
  vary.use(express.static(dist, { setHeaders(response, file) {
    if (path.dirname(file) === path.join(dist, 'assets')) response.setHeader('Vary', 'Origin');
  } }));
  vary.use(api);
  apiFirst.use(api);
  apiFirst.use(express.static(dist));
  browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
});

after(async () => {
  await browser?.close();
  await closePreview?.();
  for (const instance of [server, ...extraServers].filter(Boolean)) {
    await new Promise<void>((resolve, reject) => instance.close(error => error ? reject(error) : resolve()));
  }
  if (fixture) {
    closeDatabase();
    teardownIsolatedTestDb(fixture.dbPath);
  }
});

async function openRegister(page: Page) {
  await page.locator('.att-section-card').first().click();
  await page.locator('.att-class-card').filter({ hasText: fixture.testClassA.name }).click();
  await page.getByText('Synthetic Student Alpha', { exact: true }).first().waitFor();
}

async function signIn(page: Page, account: { username: string; password: string } = fixture.classTeacher) {
  await page.getByPlaceholder('e.g. admin@skoolsys.edu').fill(account.username);
  await page.locator('input[type=password]').first().fill(account.password);
  const loggedIn = page.waitForResponse(response => response.url().endsWith('/api/auth/login'));
  await page.locator('button[type="submit"]').click();
  const response = await loggedIn;
  assert.equal(response.status(), 200, await response.text());
}

it('C02/H09: real tabs clear denied mobile rosters, preserve rejected work, and switch accounts on sign-out', { timeout: 65_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const sqlite = new DatabaseSync(fixture.dbPath);
  const deleteAssignment = sqlite.prepare("DELETE FROM teacher_assignments WHERE teacher_id = ? AND assignment_type = 'class_teacher'");
  const grant = sqlite.prepare(`INSERT INTO teacher_assignments
    (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)`);
  const teacherId = fixture.classTeacher.id;
  const otherId = fixture.subjectTeacher.id;
  const { testClassA, studentA } = fixture;
  const revoke = () => {
    deleteAssignment.run(teacherId);
    sqlite.prepare('UPDATE classes SET class_teacher_id = NULL WHERE id = ?').run(testClassA.id);
  };
  const assignment = sqlite.prepare("SELECT id FROM teacher_assignments WHERE teacher_id = ? AND assignment_type = 'class_teacher'");
  const expectNoRoster = async (page: Page) => {
    await page.getByText(studentA.name, { exact: true }).first().waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: /Mark .* Present/ }).count(), 0);
  };
  const responseTo = (page: Page, endpoint: string) => page.waitForResponse(response =>
    response.url().endsWith(endpoint) && response.request().method() === 'POST');
  try {
    const first = await openMobileRegister(context);
    const second = await openMobileRegister(context);
    await waitForOfflineState(first, teacherId, true);
    await first.getByRole('button', { name: /Mark .* Present/ }).tap();
    revoke();
    const deniedSave = responseTo(first, '/api/attendance/session');
    await first.getByRole('button', { name: 'Save Draft' }).tap();
    assert.equal((await deniedSave).status(), 403);
    await expectNoRoster(first);
    await expectNoRoster(second);
    await waitForOfflineState(first, teacherId, false);
    await context.setOffline(true);
    await first.reload();
    await expectNoRoster(first);
    await context.setOffline(false);

    grant.run(teacherId, testClassA.id);
    await first.reload();
    await openRegister(first);
    await waitForOfflineState(first, teacherId, true);
    await context.setOffline(true);
    await first.getByRole('button', { name: /Mark .* Present/ }).tap();
    await first.getByRole('button', { name: 'Save Draft' }).tap();
    await waitForOfflineState(first, teacherId, true, 'pending');
    revoke();
    const rejectedSync = context.waitForEvent('response', {
      predicate: response => response.url().endsWith('/api/attendance/sync') && response.request().method() === 'POST',
      timeout: 8000
    });
    await context.setOffline(false);
    const rejected = await rejectedSync;
    assert.equal(rejected.status(), 200);
    assert.equal((await rejected.json()).results[0].code, 'UNASSIGNED_CLASS_TEACHER');
    await expectNoRoster(first);
    await expectNoRoster(second);
    await waitForOfflineState(first, teacherId, false, 'rejected');

    grant.run(teacherId, testClassA.id);
    await second.reload();
    await openRegister(second);
    await second.setViewportSize({ width: 1440, height: 950 });
    second.on('dialog', dialog => dialog.accept());
    const oldToken = await second.evaluate(() => localStorage.getItem('skoolsys_token'));
    const logout = responseTo(second, '/api/auth/logout');
    await second.getByRole('button', { name: 'Sign Out' }).click();
    assert.equal((await logout).status(), 200);
    await first.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor();
    await second.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor();
    await expectNoRoster(first);
    const oldSession = await context.request.get(origin + '/api/auth/me', { headers: { Authorization: 'Bearer ' + oldToken } });
    assert.equal(oldSession.status(), 401);
    await waitForOfflineState(second, teacherId, false, 'rejected');

    // Use a second real account with no rights to class A.
    sqlite.prepare('DELETE FROM teacher_assignments WHERE teacher_id = ?').run(otherId);
    await signIn(second, fixture.subjectTeacher);
    await first.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor({ state: 'hidden' });
    await expectNoRoster(first);
    await expectNoRoster(second);
    assert.equal(await first.getByText(/Submission Rejected: 1 register/).count(), 0);
    await waitForOfflineState(second, teacherId, false, 'rejected');
    const otherToken = await first.evaluate(() => localStorage.getItem('skoolsys_token'));
    const deniedRead = await context.request.get(`${origin}/api/attendance/session?classId=${testClassA.id}&date=${getColomboCivilDate()}`, {
      headers: { Authorization: 'Bearer ' + otherToken }
    });
    assert.equal(deniedRead.status(), 403);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM attendance_records WHERE session_id IN (SELECT id FROM attendance_sessions WHERE class_id = ? AND date = ?)')
      .get(testClassA.id, getColomboCivilDate())?.count, 0);
  } finally {
    if (!assignment.get(teacherId)) grant.run(teacherId, testClassA.id);
    sqlite.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(teacherId, testClassA.id);
    sqlite.prepare(`INSERT OR IGNORE INTO teacher_assignments
      (teacher_id, class_id, subject_id, assignment_type, academic_year_id) VALUES (?, ?, ?, 'subject_teacher', 1)`)
      .run(otherId, testClassA.id, fixture.subjectTeacher.subjectId);
    sqlite.close();
    await context.close();
  }
});

it('C02: reconnecting with an expired server session hides the roster and retains the owner queue', { timeout: 35_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const sqlite = new DatabaseSync(fixture.dbPath);
  const teacherId = fixture.classTeacher.id;
  try {
    const page = await openMobileRegister(context);
    await waitForOfflineState(page, teacherId, true);
    await context.setOffline(true);
    await page.getByRole('button', { name: /Mark .* Present/ }).tap();
    await page.getByRole('button', { name: 'Save Draft' }).tap();
    await waitForOfflineState(page, teacherId, true, 'pending');
    sqlite.prepare('UPDATE user_accounts SET token_version = token_version + 1 WHERE id IN (SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL)').run(teacherId);
    const sync = page.waitForResponse(response => response.url().endsWith('/api/attendance/sync'));
    await context.setOffline(false);
    assert.equal((await sync).status(), 401);
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').waitFor();
    assert.equal(await page.getByText(fixture.studentA.name, { exact: true }).count(), 0);
    await waitForOfflineState(page, teacherId, false, 'pending');
    assert.equal(await page.evaluate(() => localStorage.getItem('skoolsys_token')), null);
  } finally {
    sqlite.close();
    await context.close();
  }
});

it('C02: an offline tab applies the existing session expiry and keeps unsynced work', { timeout: 35_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const previousExpiry = process.env.JWT_EXPIRES_IN;
  try {
    process.env.JWT_EXPIRES_IN = '5m';
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(origin + '/#/mobile-attendance');
    await signIn(page);
    await openRegister(page);
    await waitForOfflineState(page, fixture.classTeacher.id, true);
    await context.setOffline(true);
    await page.getByRole('button', { name: /Mark .* Present/ }).tap();
    await page.getByRole('button', { name: 'Save Draft' }).tap();
    await waitForOfflineState(page, fixture.classTeacher.id, true, 'pending');
    await page.clock.fastForward(6 * 60 * 1000);
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await page.getByText(fixture.studentA.name, { exact: true }).count(), 0);
    await waitForOfflineState(page, fixture.classTeacher.id, false, 'pending');
  } finally {
    if (previousExpiry === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = previousExpiry;
    await context.close();
  }
});

async function openMobileRegister(context: BrowserContext, host = origin) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(host + '/#/mobile-attendance');
  await page.locator('.att-section-card').or(page.getByPlaceholder('e.g. admin@skoolsys.edu')).first().waitFor();
  if (await page.getByPlaceholder('e.g. admin@skoolsys.edu').isVisible()) await signIn(page);
  await openRegister(page);
  return page;
}

async function waitForOfflineState(page: Page, userId: number, roster: boolean, pendingStatus?: string) {
  await page.waitForFunction(async ({ owner, hasRoster, state }) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('skoolsys_offline_db');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const [rosters, queue] = await Promise.all(['cached_rosters', 'pending_attendance'].map(store =>
        new Promise<any[]>((resolve, reject) => {
          const request = database.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        })));
      return rosters.some(entry => entry.userId === owner) === hasRoster &&
        (state === undefined || queue.some(entry => entry.userId === owner && entry.status === state));
    } finally {
      database.close();
    }
  }, { owner: userId, hasRoster: roster, state: pendingStatus });
}

for (const [description, host] of [
  ['assets with Vary: Origin', () => varyOrigin],
  ['Express static after API middleware', () => apiFirstOrigin],
  ['Vite preview', () => previewOrigin]
] as const) {
  it(`H03: production reopens the register offline using ${description}`, { timeout: 35_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await openMobileRegister(context, host());
      await waitForOfflineState(page, fixture.classTeacher.id, true);
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
      const asset = await page.locator('script[type="module"][src]').first().getAttribute('src');
      assert.ok(asset);
      const result = await context.request.get(new URL(asset, host()).href);
      assert.equal(result.status(), 200);
      assert.match(result.headers().vary ?? '', /Origin/i);
      await context.setOffline(true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openRegister(page);
      assert.ok(await page.getByRole('button', { name: /Mark .* Absent/ }).isVisible());
    } finally {
      await context.close();
    }
  });
}

it('H01–H03: production opens a cached roster offline and mobile taps save only the cached date', { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => console.warn('Browser exception:', error.message));
    await page.goto(origin + '/');
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').fill('synth_ct@test.local');
    await page.locator('input[type=password]').first().fill(fixture.classTeacher.password);
    const login = page.waitForResponse(response => response.url().endsWith('/api/auth/login'));
    await page.locator('button[type="submit"]').click();
    const loggedIn = await login;
    assert.equal(loggedIn.status(), 200, (await loggedIn.json()).code);
    await page.getByRole('navigation', { name: 'Mobile Navigation' }).getByRole('button', { name: 'Register' }).tap();
    await openRegister(page);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const date = getColomboCivilDate();
    const registerUrl = new URL('/api/attendance/session', origin);
    registerUrl.searchParams.set('classId', String(fixture.testClassA.id));
    registerUrl.searchParams.set('date', date);

    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openRegister(page);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);

    await page.getByRole('button', { name: /Mark .* Absent/ }).tap();
    const skip = page.getByRole('button', { name: 'Skip Reason' });
    try {
      await skip.tap();
    } catch (error) {
      console.warn('Absence dialog viewport', await skip.evaluate(button => {
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          button: box.toJSON(), hit: hit?.outerHTML.slice(0, 120),
          scrollY, innerWidth, innerHeight, scrollWidth: document.documentElement.scrollWidth,
          wideElements: Array.from(document.querySelectorAll('.app-container *'))
            .map(element => ({ name: element.tagName, className: String(element.className), right: element.getBoundingClientRect().right }))
            .filter(element => element.right > (visualViewport?.width || innerWidth) + 2)
            .sort((a, b) => b.right - a.right).slice(0, 12),
          viewport: {
            top: visualViewport?.offsetTop, left: visualViewport?.offsetLeft,
            width: visualViewport?.width, height: visualViewport?.height, scale: visualViewport?.scale
          }
        };
      }));
      if (process.env.SKOOLSYS_QA_SCREENSHOTS) {
        await page.screenshot({ path: path.join(process.env.SKOOLSYS_QA_SCREENSHOTS, 'mobile-dialog-diagnostic.png') });
      }
      throw error;
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Roll-Call Cards' }).click();
    await page.getByRole('button', { name: /Mark .* Absent/ }).tap();
    if (process.env.SKOOLSYS_QA_SCREENSHOTS) {
      const directory = process.env.SKOOLSYS_QA_SCREENSHOTS;
      mkdirSync(directory, { recursive: true });
      await page.screenshot({ path: path.join(directory, 'mobile-offline-attendance.png'), animations: 'disabled' });
    }
    await page.getByRole('button', { name: 'Confirm Absent' }).tap();
    await page.getByRole('button', { name: 'Save Draft' }).click();
    await page.getByText('Offline: Draft queued on device.').first().waitFor();

    const uncached = new Date(date + 'T12:00:00Z');
    uncached.setUTCDate(uncached.getUTCDate() - 1);
    await page.getByLabel('Attendance Date').fill(uncached.toISOString().slice(0, 10));
    const leave = page.getByRole('button', { name: /Discard/ });
    if (await leave.count()) await leave.first().click();
    await page.getByText('Offline: No cached class roster available for this date.').first().waitFor();
    assert.equal(await page.getByText('Synthetic Student Alpha', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Save Draft', exact: true }).count(), 0);

    const synced = page.waitForResponse(response => response.url().endsWith('/api/attendance/sync') && response.status() === 200);
    await context.setOffline(false);
    await synced;
    const token = await page.evaluate(() => localStorage.getItem('skoolsys_token'));
    const response = await context.request.get(registerUrl.toString(), { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status(), 200);
    const saved = await response.json();
    assert.equal(saved.serverRevision, 1);
    assert.equal(saved.students.find((student: any) => student.student_id === fixture.studentA.id).attendance_status, 'absent');
    registerUrl.searchParams.set('date', uncached.toISOString().slice(0, 10));
    const other = await context.request.get(registerUrl.toString(), { headers: { Authorization: 'Bearer ' + token } });
    assert.equal((await other.json()).serverRevision, 0);
  } finally {
    await context.close();
  }
});

it('Mobile view switching preserves a correction after a real concurrency error and submits it explicitly', { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const sqlite = new DatabaseSync(fixture.dbPath);
  const date = getColomboCivilDate();
  sqlite.exec('DELETE FROM attendance_sync_receipts; DELETE FROM attendance_sessions;');
  try {
    const page = await openMobileRegister(context);
    const dateInput = page.getByLabel('Attendance Date');
    await dateInput.fill(date);
    const late = page.getByRole('button', { name: 'Late', exact: true });
    await late.tap();
    assert.equal(await late.getAttribute('aria-pressed'), 'true');

    const login = await context.request.post(origin + '/api/auth/login', {
      headers: { Origin: origin },
      data: fixture.adminUser
    });
    assert.equal(login.status(), 200, await login.text());
    const headers = { Authorization: 'Bearer ' + (await login.json()).token };
    const register = new URL('/api/attendance/session', origin);
    register.search = new URLSearchParams({ classId: String(fixture.testClassA.id), date }).toString();
    const snapshot = await (await context.request.get(register.href, { headers })).json();
    const saved = await context.request.post(new URL(register.pathname, origin).href, { headers, data: {
      classId: fixture.testClassA.id, date, mode: 'submitted', baseRevision: snapshot.serverRevision,
      rosterFingerprint: snapshot.rosterFingerprint, clientMutationId: crypto.randomUUID(), notes: 'Synthetic class note',
      records: [{ student_id: fixture.studentA.id, status: 'present', remarks: null }]
    } });
    assert.equal(saved.status(), 200, await saved.text());

    const failed = page.waitForResponse(response => response.url().endsWith('/api/attendance/session') &&
      response.request().method() === 'POST');
    await page.getByTitle('Switch to Table Register').tap();
    assert.equal((await failed).status(), 409);
    await page.getByText(/Conflict: The attendance register was updated/).first().waitFor();
    assert.equal(await late.getAttribute('aria-pressed'), 'true');
    const stored = () => sqlite.prepare(`SELECT s.revision, s.notes, r.status FROM attendance_sessions s
      JOIN attendance_records r ON r.session_id = s.id WHERE s.class_id = ? AND s.date = ?`).get(fixture.testClassA.id, date);
    assert.deepEqual({ ...stored() }, { revision: 1, notes: 'Synthetic class note', status: 'present' });

    page.once('dialog', dialog => dialog.accept());
    await page.reload();
    await openRegister(page);
    await dateInput.fill(date);
    await late.tap();
    await page.getByTitle('Switch to Table Register').tap();
    await page.getByText('Submit your corrections before switching to Table view.').first().waitFor();
    assert.equal(await late.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'View Attendance Summary' }).tap();
    await page.getByText('No absences recorded.').waitFor();
    const correction = page.waitForResponse(response => response.url().endsWith('/api/attendance/session') &&
      response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Submit Register' }).tap();
    assert.equal((await correction).status(), 200);
    assert.deepEqual({ ...stored() }, { revision: 2, notes: 'Synthetic class note', status: 'late' });
    await page.locator('.att-class-card').filter({ hasText: fixture.testClassA.name }).waitFor();
    await page.goto(origin + '/#/students');
    await page.locator('.students-adm-badge').filter({ hasText: fixture.studentA.admissionNo }).tap();
    await page.getByText('1 / 1 days present or late', { exact: true }).waitFor();
    await page.locator(`.att-contrib-cell.late[aria-label="${date}: late"]`).waitFor();
  } finally {
    sqlite.close();
    await context.close();
  }
});

it('Both classroom monitoring actions accept phone taps and persist on the selected period', { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  const sqlite = new DatabaseSync(fixture.dbPath);
  const date = '2026-12-07';
  const sectionId = Number(sqlite.prepare("INSERT INTO sections (name, grade_range) VALUES ('Synthetic Junior Section', '6-9')")
    .run().lastInsertRowid);
  try {
    sqlite.prepare('UPDATE classes SET section_id = ? WHERE id IN (?, ?)').run(sectionId, fixture.testClassA.id, fixture.testClassB.id);
    sqlite.prepare('INSERT INTO section_head_assignments (section_id, user_id) VALUES (?, ?)').run(sectionId, fixture.classTeacher.id);
    const login = await context.request.post(origin + '/api/auth/login', {
      headers: { Origin: origin },
      data: fixture.adminUser
    });
    assert.equal(login.status(), 200, await login.text());
    const headers = { Authorization: 'Bearer ' + (await login.json()).token };
    const periods = Array.from({ length: 9 }, (_, index) => ({
      periodNumber: index + 1, startTime: `${String(index + 7).padStart(2, '0')}:00`,
      endTime: `${String(index + 7).padStart(2, '0')}:50`
    }));
    const config = await context.request.put(origin + '/api/classroom-status/timetable', { headers, data: { periods } });
    assert.equal(config.status(), 200, await config.text());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    // Use the real endpoint's test date and time inputs so the check is repeatable outside school hours.
    await page.route('**/api/classroom-status/overview', route =>
      route.continue({ url: origin + `/api/classroom-status/overview?date=${date}&time=08:25` }));
    await page.goto(origin + '/#/mobile-classroom-status');
    await signIn(page);
    await page.locator('.mcs-section-card').filter({ hasText: 'Synthetic Junior Section' }).tap();
    for (const [width, height] of [[375, 812], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.locator('.mcs-class-card').filter({ hasText: fixture.testClassA.name }).tap();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Normal Teaching (Green)' }).tap();
      const saved = page.waitForResponse(response => response.url().endsWith('/api/classroom-status/record'));
      await dialog.getByRole('button', { name: 'Save & Next', exact: true }).tap();
      assert.equal((await saved).ok(), true);
      await dialog.getByText(fixture.testClassB.name, { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Not Teaching (Red)' }).tap();
      const next = page.waitForResponse(response => response.url().endsWith('/api/classroom-status/record'));
      await dialog.getByRole('button', { name: 'Save', exact: true }).tap();
      assert.equal((await next).ok(), true);
      await dialog.waitFor({ state: 'hidden' });
    }
    const observed = sqlite.prepare(`SELECT class_id, period_number, status, revision FROM classroom_period_statuses
      WHERE school_date = ? ORDER BY class_id`).all(date).map(row => ({ ...row }));
    assert.deepEqual(observed, [
      { class_id: fixture.testClassA.id, period_number: 2, status: 'teaching', revision: 2 },
      { class_id: fixture.testClassB.id, period_number: 2, status: 'not_teaching', revision: 2 }
    ]);
  } finally {
    sqlite.close();
    await context.close();
  }
});

it('Dashboard reports neither a completed register set during loading nor 100% for zero classes', { timeout: 35_000 }, async () => {
  const context = await browser.newContext();
  const sqlite = new DatabaseSync(fixture.dbPath);
  let release = () => {};
  try {
    sqlite.exec(`UPDATE academic_years SET is_current = 0;
      INSERT INTO academic_years (name, start_date, end_date, is_current)
      VALUES ('Synthetic Empty Year', '2027-01-01', '2027-12-31', 1)`);
    const page = await context.newPage();
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/academic/dashboard-summary*', async route => {
      await hold;
      await route.continue();
    });
    await page.goto(origin + '/');
    await signIn(page, fixture.adminUser);
    await page.getByText('Loading register totals…').waitFor();
    assert.equal(await page.getByText('100% of class registers finalized').count(), 0);
    const summary = page.waitForResponse(response => response.url().includes('/api/academic/dashboard-summary'));
    release();
    const payload = await (await summary).json();
    assert.equal(payload.stats.totalClasses, 0);
    await page.getByText('No classes in scope').waitFor();
    assert.equal(await page.getByText('100% of class registers finalized').count(), 0);
  } finally {
    release();
    sqlite.close();
    await context.close();
  }
});
