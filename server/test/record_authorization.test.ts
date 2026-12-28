import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';
import { getColomboCivilDate, addDaysToCivilDate } from '../src/utils/dateUtils.js';

describe('PR-003: Record-Level Permissions & Scoped Authorization Tests', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let adminToken: string;
  let classTeacherToken: string;
  let subjectTeacherToken: string;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    // Authenticate Admin
    const adminLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.adminUser.username,
        password: fixtures.adminUser.password
      })
    });
    adminToken = (await adminLogin.json()).token;

    // Authenticate Class Teacher (assigned to Class A only)
    const ctLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.classTeacher.username,
        password: fixtures.classTeacher.password
      })
    });
    classTeacherToken = (await ctLogin.json()).token;

    // Authenticate Subject Teacher (assigned to Class A Math only)
    const stLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.subjectTeacher.username,
        password: fixtures.subjectTeacher.password
      })
    });
    subjectTeacherToken = (await stLogin.json()).token;

    db.prepare(`
      INSERT OR REPLACE INTO student_subject_enrollments (student_id, subject_id, class_id, academic_year_id, enrollment_status, enrollment_category, verified_by_user_id, verified_at)
      VALUES (?, ?, ?, 1, 'confirmed', 'core_compulsory', ?, datetime('now'))
    `).run(fixtures.studentB.id, fixtures.testSubjectMath.id, fixtures.testClassB.id, fixtures.adminUser.id);

    db.prepare(`
      INSERT OR REPLACE INTO academic_staff_authorizations (user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id)
      VALUES (?, 1, 'principal', 'all', 1, ?)
    `).run(fixtures.adminUser.id, fixtures.adminUser.id);
  });

  after(async () => {
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  describe('1. Student List Scoping (GET /api/students)', () => {
    it('class teacher only receives students enrolled in assigned Class A', async () => {
      const res = await server.request('/api/students', {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.count, 1);
      assert.equal(data.students[0].id, fixtures.studentA.id);
      assert.equal(data.students[0].admission_no, fixtures.studentA.admissionNo);
    });

    it('subject teacher only receives students enrolled in assigned classes', async () => {
      const res = await server.request('/api/students', {
        headers: { Authorization: `Bearer ${subjectTeacherToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.count, 1);
      assert.equal(data.students[0].id, fixtures.studentA.id);
    });

    it('teacher requesting unassigned classId via query param receives 403 Forbidden', async () => {
      const res = await server.request(`/api/students?classId=${fixtures.testClassB.id}`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.ok(data.error.includes('Access denied'));
    });

    it('administrator receives all students across all classes', async () => {
      const res = await server.request('/api/students', {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.count, 2);
    });
  });

  describe('2. Student Detail Protection (GET /api/students/:id)', () => {
    it('class teacher can view assigned student A profile', async () => {
      const res = await server.request(`/api/students/${fixtures.studentA.id}`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.student.id, fixtures.studentA.id);
    });

    it('class teacher is forbidden from accessing unassigned student B profile (403)', async () => {
      const res = await server.request(`/api/students/${fixtures.studentB.id}`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.ok(data.error.includes('Access denied'));
    });

    it('subject teacher is forbidden from accessing unassigned student B profile (403)', async () => {
      const res = await server.request(`/api/students/${fixtures.studentB.id}`, {
        headers: { Authorization: `Bearer ${subjectTeacherToken}` }
      });
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.ok(data.error.includes('Access denied'));
    });

    it('administrator can view any student profile', async () => {
      const res = await server.request(`/api/students/${fixtures.studentB.id}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.student.id, fixtures.studentB.id);
    });
  });

  describe('3. Class Roster Authorization (GET /api/academic/classes/:id/roster)', () => {
    it('class teacher can access Class A roster (200)', async () => {
      const res = await server.request(`/api/academic/classes/${fixtures.testClassA.id}/roster`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.students.length, 1);
      assert.equal(data.students[0].admission_no, fixtures.studentA.admissionNo);
    });

    it('class teacher is forbidden from accessing Class B roster (403)', async () => {
      const res = await server.request(`/api/academic/classes/${fixtures.testClassB.id}/roster`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.ok(data.error.includes('Access denied'));
    });

    it('subject teacher is forbidden from accessing Class B roster (403)', async () => {
      const res = await server.request(`/api/academic/classes/${fixtures.testClassB.id}/roster`, {
        headers: { Authorization: `Bearer ${subjectTeacherToken}` }
      });
      assert.equal(res.status, 403);
    });
  });

  describe('4. Attendance Session & Register Permissions (GET & POST /api/attendance/session)', () => {
    it('class teacher can view Class A attendance session (200)', async () => {
      const res = await server.request(`/api/attendance/session?classId=${fixtures.testClassA.id}&date=2026-10-18`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 200);
    });

    it('class teacher is forbidden from viewing Class B attendance session (403)', async () => {
      const res = await server.request(`/api/attendance/session?classId=${fixtures.testClassB.id}&date=2026-10-18`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 403);
    });

    it('subject teacher cannot take daily class register via POST /api/attendance/session (403)', async () => {
      const res = await server.request('/api/attendance/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${subjectTeacherToken}`
        },
        body: JSON.stringify({
          classId: fixtures.testClassA.id,
          date: '2026-10-18',
          records: [{ student_id: fixtures.studentA.id, status: 'present' }]
        })
      });

      assert.equal(res.status, 403);
      const data = await res.json();
      assert.ok(data.error.includes('Access denied'));
    });

    it('class teacher can submit daily attendance for assigned Class A on today (200)', async () => {
      const todayDate = getColomboCivilDate();
      const sessRes = await server.request(`/api/attendance/session?classId=${fixtures.testClassA.id}&date=${todayDate}`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      const sessData = await sessRes.json();
      assert.equal(sessData.canManageAttendance, true);

      const res = await server.request('/api/attendance/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${classTeacherToken}`
        },
        body: JSON.stringify({
          classId: fixtures.testClassA.id,
          date: todayDate,
          mode: 'submitted',
          baseRevision: sessData.serverRevision || 0,
          clientMutationId: '00000000-0000-4000-8000-000000000099',
          rosterFingerprint: sessData.rosterFingerprint,
          notes: null,
          records: [{ student_id: fixtures.studentA.id, status: 'present', remarks: null }]
        })
      });

      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
    });

    it('class teacher cannot submit past-date attendance for assigned Class A (403 PAST_ATTENDANCE_FORBIDDEN)', async () => {
      const pastDate = addDaysToCivilDate(getColomboCivilDate(), -1);
      const sessRes = await server.request(`/api/attendance/session?classId=${fixtures.testClassA.id}&date=${pastDate}`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      const sessData = await sessRes.json();
      assert.equal(sessData.canManageAttendance, false);
      assert.equal(sessData.isPastDateLocked, true);

      const res = await server.request('/api/attendance/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${classTeacherToken}`
        },
        body: JSON.stringify({
          classId: fixtures.testClassA.id,
          date: pastDate,
          mode: 'submitted',
          baseRevision: sessData.serverRevision || 0,
          clientMutationId: '00000000-0000-4000-8000-000000000100',
          rosterFingerprint: sessData.rosterFingerprint,
          notes: null,
          records: [{ student_id: fixtures.studentA.id, status: 'present', remarks: null }]
        })
      });

      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'PAST_ATTENDANCE_FORBIDDEN');
    });

    it('class teacher cannot submit daily attendance for unassigned Class B (403)', async () => {
      const res = await server.request('/api/attendance/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${classTeacherToken}`
        },
        body: JSON.stringify({
          classId: fixtures.testClassB.id,
          date: '2026-10-18',
          records: [{ student_id: fixtures.studentB.id, status: 'present' }]
        })
      });

      assert.equal(res.status, 403);
    });
  });

  describe('5. Attendance Reports Record Scoping (GET /api/attendance/reports/daily & monthly)', () => {
    it('class teacher daily report only shows summaries and absent contacts for assigned classes', async () => {
      const res = await server.request('/api/attendance/reports/daily?date=2026-10-18', {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.classes.length, 1);
      assert.equal(data.classes[0].class_id, fixtures.testClassA.id);
    });

    it('class teacher requesting monthly report for unassigned Class B receives 403', async () => {
      const res = await server.request(`/api/attendance/reports/monthly?classId=${fixtures.testClassB.id}&year=2026&month=10`, {
        headers: { Authorization: `Bearer ${classTeacherToken}` }
      });
      assert.equal(res.status, 403);
    });

    it('administrator receives daily reports for all classes', async () => {
      const res = await server.request('/api/attendance/reports/daily?date=2026-10-18', {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.classes.length, 2);
    });
  });
});
