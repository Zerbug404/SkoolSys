import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { closeDatabase, db } from '../src/db/database.js';

describe('2027 Readiness, Term Activation & Academic Year Rollover Tests', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let adminToken: string;
  let teacherToken: string;
  let year2026Id: number;
  let year2027Id: number;
  let tempBackupDir: string;
  let originalBackupDir: string | undefined;

  let class11AId: number;
  let class13SId: number;
  let student11Id: number;
  let student13Id: number;
  let girl6AId: number;
  let boy6ALateIndexId: number;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    originalBackupDir = process.env.BACKUP_DIR;
    tempBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoolsys_rollover_bak_'));
    process.env.BACKUP_DIR = tempBackupDir;

    server = await startTestServer();

    const adminRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.adminUser.username,
        password: fixtures.adminUser.password
      })
    });
    adminToken = (await adminRes.json()).token;

    const teacherRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.classTeacher.username,
        password: fixtures.classTeacher.password
      })
    });
    teacherToken = (await teacherRes.json()).token;

    const yearRow = db
      .prepare('SELECT id FROM academic_years WHERE is_current = 1 LIMIT 1')
      .get() as { id: number };
    year2026Id = yearRow.id;

    try {
      db.exec('ALTER TABLE academic_terms ADD COLUMN is_current INTEGER NOT NULL DEFAULT 0;');
    } catch {}

    // Seed an active Principal/Section Head authorization in 2026
    db.prepare(
      `
      INSERT INTO academic_staff_authorizations (
        user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id
      ) VALUES (?, ?, 'section_head', 'junior_6_9', 1, ?)
    `
    ).run(fixtures.classTeacher.id, year2026Id, fixtures.adminUser.id);

    // Seed additional Grade 6 Girl & Boy to verify roll-number recalculation in 2027
    const insGirl = db
      .prepare(
        `
        INSERT INTO students (
          admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
          guardian_name, guardian_relation, guardian_phone, status
        ) VALUES ('16001', 'Amina Girl', 'A. Girl', 'Amina', '2014-03-01', 'Female', 'Kandy', 'Guardian F', 'Mother', '0771112233', 'Active')
      `
      )
      .run();
    girl6AId = Number(insGirl.lastInsertRowid);
    db.prepare(
      "INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, ?, 2, 'enrolled')"
    ).run(girl6AId, fixtures.testClassA.id, year2026Id);

    const insBoy = db
      .prepare(
        `
        INSERT INTO students (
          admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
          guardian_name, guardian_relation, guardian_phone, status
        ) VALUES ('16099', 'Zain Boy', 'Z. Boy', 'Zain', '2014-04-01', 'Male', 'Kandy', 'Guardian M', 'Father', '0772223344', 'Active')
      `
      )
      .run();
    boy6ALateIndexId = Number(insBoy.lastInsertRowid);
    db.prepare(
      "INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, ?, 3, 'enrolled')"
    ).run(boy6ALateIndexId, fixtures.testClassA.id, year2026Id);

    // Seed Grade 11 class + student & Grade 13 class + student in 2026
    class11AId = Number(
      db
        .prepare('INSERT INTO classes (grade, name, academic_year_id) VALUES (11, ?, ?)')
        .run('11-A', year2026Id).lastInsertRowid
    );
    class13SId = Number(
      db
        .prepare('INSERT INTO classes (grade, name, academic_year_id) VALUES (13, ?, ?)')
        .run('13-Science', year2026Id).lastInsertRowid
    );

    student11Id = Number(
      db
        .prepare(
          `
          INSERT INTO students (
            admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
            guardian_name, guardian_relation, guardian_phone, status
          ) VALUES ('11005', 'Grade Eleven Pupil', 'G. Eleven', 'Eleven', '2010-05-05', 'Male', 'Kandy', 'Parent 11', 'Father', '0773334455', 'Active')
        `
        )
        .run().lastInsertRowid
    );
    db.prepare(
      "INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, ?, 1, 'enrolled')"
    ).run(student11Id, class11AId, year2026Id);

    student13Id = Number(
      db
        .prepare(
          `
          INSERT INTO students (
            admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
            guardian_name, guardian_relation, guardian_phone, status
          ) VALUES ('09001', 'Grade Thirteen Grad', 'G. Grad', 'Grad', '2007-02-10', 'Male', 'Kandy', 'Parent 13', 'Father', '0774445566', 'Active')
        `
        )
        .run().lastInsertRowid
    );
    db.prepare(
      "INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, ?, 1, 'enrolled')"
    ).run(student13Id, class13SId, year2026Id);

    // Seed a 2026 historical attendance session in testClassA
    const sess2026Id = Number(
      db
        .prepare(
          `
          INSERT INTO attendance_sessions (class_id, date, academic_year_id, taken_by_user_id, status)
          VALUES (?, '2026-06-15', ?, ?, 'submitted')
        `
        )
        .run(fixtures.testClassA.id, year2026Id, fixtures.classTeacher.id).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO attendance_records (session_id, student_id, status) VALUES (?, ?, 'present')"
    ).run(sess2026Id, fixtures.studentA.id);
  });

  after(async () => {
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
    if (originalBackupDir === undefined) {
      delete process.env.BACKUP_DIR;
    } else {
      process.env.BACKUP_DIR = originalBackupDir;
    }
    try {
      fs.rmSync(tempBackupDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Creates 2027 academic period & configures validated Terms 1-3', async () => {
    const create2027Res = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: '2027',
        start_date: '2027-01-04',
        end_date: '2027-12-03'
      })
    });
    assert.equal(create2027Res.status, 201);
    const createBody = await create2027Res.json();
    assert.equal(createBody.year.name, '2027');
    assert.equal(createBody.year.is_current, 0);
    year2027Id = createBody.year.id;

    // Non-admin cannot modify terms or activate period or preview rollover
    const forbidTerms = await server.request(`/api/admin/settings/academic-period/${year2027Id}/terms`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        terms: [{ term_number: 1, name: 'Term 1', start_date: '2027-01-04', end_date: '2027-04-09', is_current: true }]
      })
    });
    assert.equal(forbidTerms.status, 403);

    const forbidPreview = await server.request(
      `/api/admin/rollover/preview?source_year_id=${year2026Id}&target_year_id=${year2027Id}`,
      { headers: { Authorization: `Bearer ${teacherToken}` } }
    );
    assert.equal(forbidPreview.status, 403);

    // Reject out-of-bounds term dates
    const outOfBounds = await server.request(`/api/admin/settings/academic-period/${year2027Id}/terms`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        terms: [{ term_number: 1, name: 'Term 1', start_date: '2027-01-01', end_date: '2027-04-09', is_current: true }]
      })
    });
    assert.equal(outOfBounds.status, 400);

    // Save valid Terms 1-3 for 2027
    const saveTerms = await server.request(`/api/admin/settings/academic-period/${year2027Id}/terms`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        terms: [
          { term_number: 1, name: 'Term 1', start_date: '2027-01-04', end_date: '2027-04-09', is_current: true },
          { term_number: 2, name: 'Term 2', start_date: '2027-05-03', end_date: '2027-08-06', is_current: false },
          { term_number: 3, name: 'Term 3', start_date: '2027-09-06', end_date: '2027-12-03', is_current: false }
        ]
      })
    });
    assert.equal(saveTerms.status, 200);
    const termsBody = await saveTerms.json();
    assert.equal(termsBody.year.terms.length, 3);
    assert.equal(termsBody.year.terms[0].is_current, 1);
  });

  it('2. Scopes /api/academic/classes cleanly to active year & returns accurate rollover preview', async () => {
    const classesBefore = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const beforeBody = await classesBefore.json();
    assert.ok(beforeBody.classes.every((c: any) => Number(c.academic_year_id) === year2026Id));

    const previewRes = await server.request(
      `/api/admin/rollover/preview?source_year_id=${year2026Id}&target_year_id=${year2027Id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();

    assert.equal(preview.sourceYear.id, year2026Id);
    assert.equal(preview.targetYear.id, year2027Id);
    assert.equal(preview.summary.grade11Count, 1);
    assert.equal(preview.summary.willGraduateCount, 1);
    assert.ok(preview.summary.willPromoteCount >= 4); // studentA, studentB, girl6A, boy6ALateIndex
    assert.ok(preview.summary.authorizationsToCopyCount >= 1);
    assert.ok(preview.summary.homeroomTeachersToCopyCount >= 1);
  });

  it('3. Executes 2026 -> 2027 rollover with Master Backup, class cloning, promotions, Grade 11 pending, Grade 13 graduation & roll numbers', async () => {
    const execRes = await server.request('/api/admin/rollover/execute', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        sourceYearId: year2026Id,
        targetYearId: year2027Id,
        cloneClasses: true,
        copyTeacherAssignments: true,
        activateTargetYear: true,
        createPreRolloverBackup: true
      })
    });
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();

    assert.equal(execBody.success, true);
    assert.ok(execBody.backup?.id && execBody.backup?.fileName);
    assert.equal(execBody.targetYearActivated, true);
    assert.equal(execBody.graduatedCount, 1);
    assert.equal(execBody.pendingStreamCount, 1);
    assert.ok(execBody.promotedCount >= 4);
    assert.ok(execBody.clonedClassesCount >= 4);
    assert.ok(execBody.copiedAuthorizationsCount >= 1);

    // Confirm 2027 is now the active year
    const periodsRes = await server.request('/api/admin/settings/academic-period', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const periodsBody = await periodsRes.json();
    assert.equal(periodsBody.currentYear.id, year2027Id);

    // Confirm Grade 13 student is marked Graduated
    const gradStudent = db.prepare('SELECT status FROM students WHERE id = ?').get(student13Id) as { status: string };
    assert.equal(gradStudent.status, 'Graduated');

    // Confirm Grade 11 student's 2026 enrollment is promoted & left Pending Stream Assignment (no forced 2027 enrollment)
    const g11OldEnroll = db
      .prepare('SELECT status FROM enrollments WHERE student_id = ? AND academic_year_id = ?')
      .get(student11Id, year2026Id) as { status: string };
    assert.equal(g11OldEnroll.status, 'promoted');
    const g11NewEnroll = db
      .prepare('SELECT id FROM enrollments WHERE student_id = ? AND academic_year_id = ?')
      .get(student11Id, year2027Id);
    assert.equal(g11NewEnroll, undefined);

    // Confirm Grade 6 -> Grade 7 promoted students have Boys-first index-sorted roll numbers in 2027
    const boysFirstEnrollments = db
      .prepare(
        `
        SELECT e.roll_number, st.admission_no, st.gender, c.grade, c.name as class_name
        FROM enrollments e
        JOIN students st ON e.student_id = st.id
        JOIN classes c ON e.class_id = c.id
        WHERE e.academic_year_id = ? AND e.student_id IN (?, ?, ?)
        ORDER BY e.roll_number ASC
      `
      )
      .all(year2027Id, fixtures.studentA.id, girl6AId, boy6ALateIndexId) as Array<{
        roll_number: number;
        admission_no: string;
        gender: string;
        grade: number;
        class_name: string;
      }>;

    assert.equal(boysFirstEnrollments.length, 3);
    assert.equal(boysFirstEnrollments[0].grade, 9);
    assert.equal(boysFirstEnrollments[0].class_name, 'Grade 9-A Test');
    assert.equal(boysFirstEnrollments[0].gender, 'Male');
    assert.equal(boysFirstEnrollments[1].gender, 'Male');
    assert.equal(boysFirstEnrollments[2].gender, 'Female'); // Female comes after Boys despite lower index 16001
    assert.equal(boysFirstEnrollments[0].roll_number, 1);
    assert.equal(boysFirstEnrollments[1].roll_number, 2);
    assert.equal(boysFirstEnrollments[2].roll_number, 3);

    // Confirm class list returns strictly 2027 classes when no academic_year_id param is passed
    const classes2027Res = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const classes2027Body = await classes2027Res.json();
    assert.ok(classes2027Body.classes.length >= 4);
    assert.ok(classes2027Body.classes.every((c: any) => Number(c.academic_year_id) === year2027Id));

    // Confirm ACADEMICYEAR_ROLLOVER audit entry exists
    const auditRow = db
      .prepare("SELECT action, entity_id FROM audit_logs WHERE action = 'ACADEMIC_YEAR_ROLLOVER' ORDER BY id DESC LIMIT 1")
      .get() as { action: string; entity_id: string } | undefined;
    assert.equal(auditRow?.action, 'ACADEMIC_YEAR_ROLLOVER');
  });

  it('4. Rejects duplicate rollover execution and preserves 2026 historical reports', async () => {
    const dupRes = await server.request('/api/admin/rollover/execute', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        sourceYearId: year2026Id,
        targetYearId: year2027Id,
        createPreRolloverBackup: false
      })
    });
    assert.equal(dupRes.status, 409);

    // Historical 2026 classes remain queryable explicitly
    const classes2026Res = await server.request(`/api/academic/classes?academic_year_id=${year2026Id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(classes2026Res.status, 200);
    const classes2026Body = await classes2026Res.json();
    assert.ok(classes2026Body.classes.some((c: any) => Number(c.id) === fixtures.testClassA.id));

    // Historical 2026 Daily & Monthly attendance reports remain queryable after 2027 activation
    const daily2026Res = await server.request('/api/attendance/reports/daily?date=2026-06-15', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(daily2026Res.status, 200);
    const daily2026Body = await daily2026Res.json();
    const classAReport = (daily2026Body.classes || []).find((c: any) => Number(c.class_id) === fixtures.testClassA.id);
    assert.ok(classAReport);
    assert.equal(Number(classAReport.present_count), 1);

    const monthly2026Res = await server.request(
      `/api/attendance/reports/monthly?classId=${fixtures.testClassA.id}&year=2026&month=6`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(monthly2026Res.status, 200);
    const monthly2026Body = await monthly2026Res.json();
    assert.ok(Array.isArray(monthly2026Body.students) && monthly2026Body.students.length >= 1);

    // Explicit year activation back and forth works cleanly
    const reactivate2026 = await server.request(`/api/admin/settings/academic-period/${year2026Id}/activate`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(reactivate2026.status, 200);
    assert.equal((await reactivate2026.json()).currentYear.id, year2026Id);

    const reactivate2027 = await server.request(`/api/admin/settings/academic-period/${year2027Id}/activate`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(reactivate2027.status, 200);
    assert.equal((await reactivate2027.json()).currentYear.id, year2027Id);
  });
});
