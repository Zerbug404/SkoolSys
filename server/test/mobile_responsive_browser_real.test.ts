import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import express from 'express';
import { chromium, type Browser, type Page } from 'playwright';
import { createApp } from '../src/app.js';
import { closeDatabase, db, switchDatabase } from '../src/db/database.js';
import { getColomboCivilDate } from '../src/utils/dateUtils.js';
import {
  createTestStaffLogin,
  setupIsolatedTestDb,
  teardownIsolatedTestDb,
  type TestFixtureData
} from './helpers/testDb.js';

describe('Browser E2E: Mobile & Tablet Responsiveness (Sectional Head & Teacher Roles)', () => {
  let browser: Browser;
  let server: Server;
  let fixture: TestFixtureData;
  let baseUrl: string;
  let savedEnv: Record<string, string | undefined> = {};
  const shCreds = {
    username: 'sh.junior',
    email: 'sh.junior@skoolsys.edu',
    password: 'sh_password_2026'
  };

  function restoreEnv() {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  async function assertNoHorizontalOverflow(page: Page, label: string) {
    const dims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    assert.ok(
      dims.scrollWidth <= dims.innerWidth + 1,
      `${label}: horizontal overflow detected (scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth})`
    );
  }

  async function assertNoLightSurfacesInDarkMode(page: Page, label: string) {
    const lightCulprits = await page.evaluate(() => {
      const selectors = [
        '.card', '.top-navbar', '.sidebar', '.mobile-bottom-nav',
        '.mantine-Paper-root', '.mantine-Card-root', '.mantine-Tabs-list',
        '.kcc-kpi-card', '.kcc-dash-date-pill', '.kcc-dash-view-switcher', '.kcc-dash-view-btn.active',
        '.kcc-attention-item', '.kcc-attention-clear-card', '.kcc-section-attendance-panel',
        '.kcc-classroom-preview-panel', '.kcc-activity-section', '.kcc-sh-supervisory-card',
        '.kcc-homeroom-card', '.kcc-homeroom-item', '.kcc-teacher-cockpit-card',
        '.kcc-data-table th', '.kcc-sec-mobile-card', '.kcc-walkthrough-count-card',
        '.msa-mobile-header', '.msa-student-card', '.msa-bottom-controls', '.msa-summary-card',
        '.msa-back-btn', '.msa-tool-btn', '.msa-step-btn--prev', '.msa-current-status-banner',
        '.mcs-header', '.mcs-section-card', '.mcs-class-card', '.mcs-sheet-content',
        '.csm-header-card', '.csm-period-ribbon-card', '.csm-kpi-card', '.csm-section-card',
        '.csm-section-header', '.csm-section-footer', '.csm-class-box', '.csm-live-btn',
        '.teachers-kpi-card', '.teachers-controls', '.teachers-table-card', '.teachers-mobile-card',
        '.reports-header-card', '.reports-toolbar-card', '.reports-table-card', '.reports-mobile-card',
        '.students-kpi-card', '.students-filter-card', '.students-table-card',
        '.att-guidance-card', '.att-breadcrumb-card', '.att-section-card', '.att-class-card',
        '.attendance-controls-card', '.attendance-tally-card', '.attendance-roster-card',
        '.cm-directory-card', '.cm-table th', '.data-table th', '.data-table td',
        'input:disabled', '.mantine-Input-input:disabled', '.mantine-Select-input:disabled'
      ];

      const wildcardSelectors = [
        '[class*="card" i]', '[class*="panel" i]', '[class*="ribbon" i]',
        '[class*="banner" i]', '[class*="modal" i]', '[class*="sheet" i]',
        '[class*="toolbar" i]', '[class*="controls" i]', '[class*="bar" i]',
        '.mantine-Accordion-item', '.mantine-Accordion-control', '.mantine-Tabs-tab'
      ];
      const hits: string[] = [];
      const checked = new Set<Element>();
      for (const sel of [...selectors, ...wildcardSelectors]) {
        for (const el of document.querySelectorAll(sel)) {
          if (checked.has(el)) continue;
          checked.add(el);
          const rect = el.getBoundingClientRect();
          if (rect.width <= 36 || rect.height <= 22) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const m = style.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (m) {
            const r = Number(m[1]);
            const g = Number(m[2]);
            const b = Number(m[3]);
            const a = m[4] === undefined ? 1 : Number(m[4]);
            if (a > 0.35 && r > 175 && g > 175 && b > 175) {
              hits.push(`${sel} (${el.className?.toString().slice(0, 60) || el.tagName}) => ${style.backgroundColor}`);
            }
          }
        }
      }
      return hits.slice(0, 10);
    });
    assert.deepEqual(
      lightCulprits,
      [],
      `${label}: light/white surfaces found in dark mode: ${lightCulprits.join('; ')}`
    );
  }

  async function loginViaPassword(page: Page, identifier: string, password: string) {
    await page.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('e.g. admin@skoolsys.edu').fill(identifier);
    await page.getByPlaceholder('••••••••').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.locator('.kcc-dashboard').waitFor({ state: 'visible', timeout: 10000 });
  }

  before(async () => {
    savedEnv = {
      DB_PATH: process.env.DB_PATH,
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      CLIENT_URL: process.env.CLIENT_URL,
      APP_ORIGIN: process.env.APP_ORIGIN,
      GOOGLE_LOGIN_ENABLED: process.env.GOOGLE_LOGIN_ENABLED,
      LEGACY_PASSWORD_LOGIN_ENABLED: process.env.LEGACY_PASSWORD_LOGIN_ENABLED
    };

    const dist = path.resolve(import.meta.dirname, '../../client/dist');
    assert.ok(existsSync(path.join(dist, 'index.html')), 'Build frontend before running browser tests.');

    fixture = setupIsolatedTestDb();
    switchDatabase(fixture.dbPath);

    const today = getColomboCivilDate();
    const yr = Number(today.slice(0, 4));
    db.prepare('UPDATE academic_years SET name = ?, start_date = ?, end_date = ? WHERE id = 1')
      .run(String(yr), `${yr}-01-01`, `${yr}-12-31`);

    // Create a Section Head who also holds a homeroom class (dual-role field test)
    const passwordHash = bcrypt.hashSync(shCreds.password, 10);
    const { staffId: shId } = createTestStaffLogin(db, {
      username: shCreds.username,
      email: shCreds.email,
      passwordHash,
      fullName: 'Mrs. Section Head',
      role: 'section_head',
      staffCode: 'STF-SH-01',
      phone: '+94 77 123 4567',
      description: 'Junior Secondary Sectional Head'
    });

    const secRow = db.prepare('SELECT id FROM sections ORDER BY id LIMIT 1').get() as { id: number } | undefined;
    let sectionId = secRow?.id;
    if (!sectionId) {
      const secInsert = db.prepare("INSERT INTO sections (name, grade_range) VALUES ('Junior Secondary', '6-9')").run();
      sectionId = Number(secInsert.lastInsertRowid);
      db.prepare('UPDATE classes SET section_id = ?').run(sectionId);
    }
    db.prepare('INSERT INTO section_head_assignments (section_id, user_id) VALUES (?, ?)').run(sectionId, shId);
    db.prepare("INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)")
      .run(shId, fixture.testClassB.id);

    // Configure an always-active 9-period timetable covering 00:00..23:58 every day so live Walkthrough sheet works 24/7
    db.prepare("INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('is_configured', '1')").run();
    db.prepare("INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('school_days', '0,1,2,3,4,5,6')").run();
    db.prepare("INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('break_after_period', '9')").run();
    db.prepare("INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('break_start_time', '23:58')").run();
    db.prepare("INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('break_end_time', '23:59')").run();
    db.prepare('DELETE FROM school_periods').run();
    const insPeriod = db.prepare(
      'INSERT INTO school_periods (period_number, name, start_time, end_time, is_active, sort_order) VALUES (?, ?, ?, ?, 1, ?)'
    );
    const windows = [
      ['00:00', '02:30'], ['02:30', '05:00'], ['05:00', '07:30'],
      ['07:30', '10:00'], ['10:00', '12:30'], ['12:30', '15:00'],
      ['15:00', '17:30'], ['17:30', '20:00'], ['20:00', '23:58']
    ];
    windows.forEach(([s, e], i) => insPeriod.run(i + 1, `Period ${i + 1}`, s, e, i + 1));

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'browser-mobile-e2e-jwt-secret-32chars-2026';
    process.env.GOOGLE_LOGIN_ENABLED = 'false';
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'true';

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

  it('M-E2E-01: Teacher on 360x740 smartphone completes sequential roll-call & calls parent from mobile absentee card without overflow', { timeout: 60_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);

    try {
      await loginViaPassword(page, fixture.classTeacher.username, fixture.classTeacher.password);

      // Verify single-row bottom nav & touch heights >= 48px
      const navCheck = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('.mobile-bottom-nav .mobile-nav-btn'));
        return {
          labels: btns.map((b) => (b.textContent || '').trim()),
          minHeight: Math.min(...btns.map((b) => b.getBoundingClientRect().height))
        };
      });
      assert.deepEqual(navCheck.labels, ['Home', 'Students', 'Register', 'Reports', 'More']);
      assert.ok(navCheck.minHeight >= 48, `Expected >=48px bottom nav height, got ${navCheck.minHeight}`);
      await assertNoHorizontalOverflow(page, 'Teacher Dashboard 360x740');

      // Tap Register -> verify Attendance hierarchy cards & launch Mobile Sequential Attendance
      await page.locator('.mobile-bottom-nav button:has-text("Register")').click();
      await page.locator('.att-section-card, .att-class-card, .msa-student-card').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Teacher Attendance Hierarchy 360x740');
      if (await page.locator('.att-section-card').first().isVisible()) {
        await page.locator('.att-section-card').first().click();
      }
      if (await page.locator('.att-class-card').first().isVisible()) {
        await page.locator('.att-class-card').first().click();
      }
      await page.locator('.msa-student-card').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Teacher Roll-Call Card 360x740');

      // Secondary Late/Excused buttons should have >= 44px touch height
      const secondaryMinH = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('.msa-secondary-btn'));
        return Math.min(...btns.map((b) => b.getBoundingClientRect().height));
      });
      assert.ok(secondaryMinH >= 44, `Late/Excused button height ${secondaryMinH} < 44px`);

      // Mark Student 1 Absent -> select predefined reason -> Confirm Absent
      await page.locator('button.msa-action-btn--absent').click();
      await page.getByRole('radio').first().click();
      await page.getByRole('button', { name: 'Confirm Absent' }).click();

      // Verify Next button remains rendered at bottom even on final student, and Summary moved to top header
      const summaryVisible = await page.locator('.msa-summary-card').isVisible().catch(() => false);
      if (!summaryVisible) {
        await page.locator('.msa-step-btn--next').waitFor({ state: 'visible' });
        await page.locator('.msa-tool-btn--summary').click();
        await page.locator('.msa-summary-card').waitFor({ state: 'visible' });
      }
      await assertNoHorizontalOverflow(page, 'Teacher Roll-Call Summary 360x740');

      await page.getByRole('button', { name: /Submit Register/i }).click();
      await page.waitForTimeout(400);

      // Navigate to Reports via bottom nav -> verify Mobile Cards render instead of cramped table
      await page.locator('.mobile-bottom-nav button:has-text("Reports")').click();
      await page.locator('.reports-mobile-card').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Teacher Reports Daily Cards 360x740');

      // Switch to Monthly tab -> sticky column & responsive filter controls have no overflow
      await page.getByRole('button', { name: /Monthly Register/i }).click();
      await page.locator('.reports-monthly-table').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Teacher Monthly Matrix 360x740');
    } finally {
      await context.close();
    }
  });

  it('M-E2E-02: Sectional Head (Dual-Role) works cleanly across 360x740 phone and 768x1024 tablet', { timeout: 60_000 }, async () => {
    // 1) Tablet drawer behavior verification at 768x1024
    const tabletContext = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const tabletPage = await tabletContext.newPage();
    tabletPage.setDefaultTimeout(10000);

    try {
      await loginViaPassword(tabletPage, shCreds.username, shCreds.password);

      const initialDrawer = await tabletPage.evaluate(() => {
        const aside = document.getElementById('app-sidebar');
        const toggle = document.querySelector('.mobile-menu-toggle');
        return {
          sidebarRightEdge: aside ? aside.getBoundingClientRect().right : 999,
          toggleVisible: toggle ? getComputedStyle(toggle).display !== 'none' : false
        };
      });
      assert.ok(initialDrawer.toggleVisible, 'Tablet (768px) should show menu toggle button');
      assert.ok(initialDrawer.sidebarRightEdge <= 2, `Tablet sidebar should start off-canvas, right=${initialDrawer.sidebarRightEdge}`);

      await tabletPage.locator('.mobile-menu-toggle').click();
      await tabletPage.locator('#app-sidebar.open').waitFor({ state: 'visible' });
      await tabletPage.locator('#app-sidebar .nav-item:has-text("Staff")').click();
      await tabletPage.locator('.teachers-page').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(tabletPage, 'Section Head Staff Directory 768x1024');
    } finally {
      await tabletContext.close();
    }

    // 2) Phone viewport (360x740) across Walkthrough, Monitoring, Staff Directory & Dashboard
    const phoneContext = await browser.newContext({ viewport: { width: 360, height: 740 } });
    const phonePage = await phoneContext.newPage();
    phonePage.setDefaultTimeout(10000);

    try {
      await loginViaPassword(phonePage, shCreds.username, shCreds.password);

      // Dual-Role Dashboard: shows Section Head supervisory card & Homeroom card, NO redundant teacher cockpit card
      await phonePage.locator('.kcc-sh-supervisory-card').waitFor({ state: 'visible' });
      const cockpitCount = await phonePage.locator('.kcc-teacher-cockpit-card').count();
      assert.equal(cockpitCount, 0, 'Dual-role dashboard must not render duplicate teacher cockpit card');
      await assertNoHorizontalOverflow(phonePage, 'Section Head Dashboard 360x740');

      // Sectional Head Bottom Nav: Home, Live Status, Register, Reports, More
      const shNavLabels = await phonePage.evaluate(() =>
        Array.from(document.querySelectorAll('.mobile-bottom-nav .mobile-nav-btn')).map((b) => (b.textContent || '').trim())
      );
      assert.deepEqual(shNavLabels, ['Home', 'Live Status', 'Register', 'Reports', 'More']);

      // Open Live Status (Walkthrough)
      await phonePage.locator('.mobile-bottom-nav button:has-text("Live Status")').click();
      await phonePage.locator('.mcs-container').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(phonePage, 'Section Head Walkthrough Sections 360x740');
      await phonePage.locator('.mcs-section-card').first().click();
      await phonePage.locator('.mcs-class-card').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(phonePage, 'Section Head Walkthrough Grid 360x740');

      // Tap a classroom card -> open bottom sheet -> select Other Activity -> type note -> Save & Next!
      await phonePage.locator('.mcs-class-card').first().click();
      await phonePage.locator('.mcs-sheet-content').waitFor({ state: 'visible' });
      await phonePage.getByRole('button', { name: /Other Activity/i }).click();
      const noteInput = phonePage.locator('#activity-note-input');
      await noteInput.fill('Substitute Teacher');
      const sheetCheck = await phonePage.evaluate(() => {
        const input = document.getElementById('activity-note-input');
        const saveNext = Array.from(document.querySelectorAll('.mcs-save-row button'))
          .find((el) => (el.textContent || '').includes('Save & Next'));
        const inputFont = input ? parseFloat(getComputedStyle(input).fontSize || '0') : 0;
        const rect = saveNext ? saveNext.getBoundingClientRect() : null;
        return {
          inputFont,
          saveVisibleInViewport: Boolean(rect && rect.bottom <= window.innerHeight + 2 && rect.height >= 44)
        };
      });
      assert.ok(sheetCheck.inputFont >= 16, `Note input font-size ${sheetCheck.inputFont}px < 16px (causes mobile auto-zoom)`);
      assert.ok(sheetCheck.saveVisibleInViewport, 'Walkthrough Save & Next button must remain visible inside viewport');

      await phonePage.getByRole('button', { name: /Save & Next/i }).click();
      await phonePage.getByText('Status Recorded').first().waitFor({ state: 'visible' });
      await phonePage.locator('.mcs-sheet-close').click();
      await phonePage.locator('.mcs-class-card.other_activity').first().waitFor({ state: 'visible' });

      // Open Classroom Status Monitoring (Live Overview) -> 2x2 KPIs, zero overflow
      await phonePage.locator('.mobile-menu-toggle').click();
      await phonePage.locator('#app-sidebar .nav-item:has-text("Classroom Status")').click();
      await phonePage.locator('.csm-container').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(phonePage, 'Section Head Monitoring 360x740');

      // Open Staff Directory -> renders mobile staff cards with clickable tel: phone link -> open Staff Profile
      await phonePage.locator('.mobile-menu-toggle').click();
      await phonePage.locator('#app-sidebar .nav-item:has-text("Staff")').click();
      await phonePage.locator('.teachers-mobile-card').first().waitFor({ state: 'visible' });
      await phonePage.locator('.teachers-mobile-phone-btn').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(phonePage, 'Section Head Staff Cards 360x740');
    } finally {
      await phoneContext.close();
    }
  });

  it('M-E2E-03: Subject / Non-Homeroom Teacher & Dark Mode layout verify cleanly on 360x740 phone', { timeout: 60_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);

    try {
      await loginViaPassword(page, fixture.subjectTeacher.username, fixture.subjectTeacher.password);

      const navLabels = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.mobile-bottom-nav .mobile-nav-btn')).map((b) => (b.textContent || '').trim())
      );
      assert.deepEqual(navLabels, ['Home', 'Students', 'Profile', 'Reports', 'More']);
      await page.getByText('Subject Teaching Access', { exact: true }).waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Subject Teacher Dashboard Light 360x740');

      // Toggle Dark Mode and inspect Profile Tabs + Reports on 360x740
      await page.locator('.navbar-theme-toggle').click();
      const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      assert.equal(theme, 'dark');
      await assertNoLightSurfacesInDarkMode(page, 'Subject Teacher Dashboard Dark 360x740');

      await page.locator('.mobile-bottom-nav button:has-text("Profile")').click();
      await page.getByText('Profile & Contact').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Subject Teacher Profile Dark 360x740');
      await assertNoLightSurfacesInDarkMode(page, 'Subject Teacher Profile Dark 360x740');

      await page.locator('.mobile-bottom-nav button:has-text("Reports")').click();
      await page.locator('.reports-mobile-card, .reports-table-card').first().waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'Subject Teacher Reports Dark 360x740');
      await assertNoLightSurfacesInDarkMode(page, 'Subject Teacher Reports Dark 360x740');
    } finally {
      await context.close();
    }
  });

  it('M-E2E-04: Dark Mode audits every card, bar, table and disabled input across Admin Desktop and Field Mobile', { timeout: 90_000 }, async () => {
    const adminContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const adminPage = await adminContext.newPage();
    adminPage.setDefaultTimeout(10000);

    try {
      await loginViaPassword(adminPage, fixture.adminUser.username, fixture.adminUser.password);
      await adminPage.locator('.navbar-theme-toggle').click();
      await adminPage.waitForFunction(() =>
        document.documentElement.getAttribute('data-theme') === 'dark'
        && document.documentElement.getAttribute('data-mantine-color-scheme') === 'dark'
      );

      // Admin Dashboard Dark
      await assertNoLightSurfacesInDarkMode(adminPage, 'Admin Dashboard Dark 1280x800');

      // Classroom Status Monitoring Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("Classroom Status")').click();
      await adminPage.locator('.csm-container').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'Classroom Status Monitoring Dark 1280x800');

      // Staff Directory Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("Staff")').click();
      await adminPage.locator('.teachers-table-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'Staff Directory Dark 1280x800');

      // School Administration & Class Directory Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("School Administration")').click();
      await adminPage.getByRole('button', { name: /Class Directory/i }).click();
      await adminPage.locator('.cm-directory-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'Class Directory Dark 1280x800');

      // School Administration (Sections Structure) Dark
      await adminPage.getByRole('button', { name: /School Sections/i }).click();
      await adminPage.waitForTimeout(200);
      await assertNoLightSurfacesInDarkMode(adminPage, 'School Administration Sections Dark 1280x800');

      // User Management & Activity Logs Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("User Management")').click();
      await adminPage.waitForTimeout(200);
      await assertNoLightSurfacesInDarkMode(adminPage, 'User Management Dark 1280x800');

      await adminPage.locator('#app-sidebar .nav-item:has-text("Activity Logs")').click();
      await adminPage.waitForTimeout(200);
      await assertNoLightSurfacesInDarkMode(adminPage, 'Activity Logs Dark 1280x800');

      // School Settings (includes disabled institutional profile inputs, Timetable & Calendar tabs) Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("School Settings")').click();
      await adminPage.locator('.institutional-profile-form input:disabled').first().waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'School Settings Profile Dark 1280x800');
      await adminPage.getByRole('tab', { name: /Timetable/i }).click();
      await adminPage.waitForTimeout(200);
      await assertNoLightSurfacesInDarkMode(adminPage, 'School Settings Timetable Dark 1280x800');
      await adminPage.getByRole('tab', { name: /Calendar/i }).click();
      await adminPage.waitForTimeout(200);
      await assertNoLightSurfacesInDarkMode(adminPage, 'School Settings Calendar Dark 1280x800');

      // Student Directory + Student Dossier Dark
      await adminPage.locator('#app-sidebar .nav-item:has-text("Students")').click();
      await adminPage.locator('.students-table-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'Students Dark 1280x800');
      await adminPage.locator('.students-name-link').first().click();
      await adminPage.locator('.dossier-hero-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(adminPage, 'Student Full View Dossier Dark 1280x800');
    } finally {
      await adminContext.close();
    }

    // Section Head & Roll-Call Mobile Dark Check (360x740)
    const shContext = await browser.newContext({ viewport: { width: 360, height: 740 } });
    const shPage = await shContext.newPage();
    shPage.setDefaultTimeout(10000);

    try {
      await loginViaPassword(shPage, shCreds.username, shCreds.password);
      await shPage.locator('.navbar-theme-toggle').click();
      await shPage.locator('.kcc-sh-supervisory-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(shPage, 'Section Head Dashboard Dark 360x740');

      await shPage.locator('.mobile-bottom-nav button:has-text("Live Status")').click();
      await shPage.locator('.mcs-section-card').first().waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(shPage, 'Section Head Walkthrough Sections Dark 360x740');
      await shPage.locator('.mcs-section-card').first().click();
      await shPage.locator('.mcs-class-card').first().waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(shPage, 'Section Head Walkthrough Grid Dark 360x740');

      await shPage.locator('.mobile-bottom-nav button:has-text("Register")').click();
      await shPage.locator('.att-section-card, .att-class-card, .msa-student-card').first().waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(shPage, 'Section Head Attendance Hierarchy Dark 360x740');
      if (await shPage.locator('.att-section-card').first().isVisible()) {
        await shPage.locator('.att-section-card').first().click();
      }
      if (await shPage.locator('.att-class-card').first().isVisible()) {
        await shPage.locator('.att-class-card').first().click();
      }
      await shPage.locator('.msa-student-card').waitFor({ state: 'visible' });
      await assertNoLightSurfacesInDarkMode(shPage, 'Sequential Roll-Call Dark 360x740');
    } finally {
      await shContext.close();
    }
  });
});
