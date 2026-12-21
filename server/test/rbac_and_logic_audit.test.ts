import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { setupIsolatedTestDb, teardownIsolatedTestDb, createTestStaffLogin, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';

describe('Full RBAC, Logic & Cross-Role Functionality Audit', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;

  let superAdminToken: string;
  let adminToken: string;
  let sectionHeadToken: string;
  let directClassTeacherToken: string;
  let unassignedTeacherToken: string;

  let section1Id: number;
  let section2Id: number;
  let sec1ClassAId: number;
  let sec1ClassBId: number;
  let sec2ClassCId: number;

  let sectionHeadId: number;
  let directClassTeacherId: number;
  let sec2TeacherId: number;
  let unassignedTeacherId: number;

  let studentSec1AId: number;
  let studentSec1BId: number;
  let studentSec2CId: number;

  let todayDate: string;

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    assert.equal(res.status, 200, `Expected login 200 for ${username}`);
    const data = await res.json();
    assert.ok(data.token, `Missing token for ${username}`);
    return data.token;
  }

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    // Ensure academic_years(1) spans today's Colombo date
    const nowColombo = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    todayDate = nowColombo;
    const yearNum = Number(nowColombo.slice(0, 4));
    db.prepare(`
      UPDATE academic_years
      SET name = ?, start_date = ?, end_date = ?, is_current = 1
      WHERE id = 1
    `).run(`${yearNum}`, `${yearNum}-01-01`, `${yearNum}-12-31`);

    superAdminToken = await loginAs(fixtures.superAdminUser.username, fixtures.superAdminUser.password);
    adminToken = await loginAs(fixtures.adminUser.username, fixtures.adminUser.password);

    const pass = 'RbacAuditPass123!';
    const passHash = bcrypt.hashSync(pass, 8);

    sectionHeadId = createTestStaffLogin(db, {
      username: 'audit_sh_1',
      email: 'audit_sh_1@test.local',
      passwordHash: passHash,
      fullName: 'Audit Section Head',
      role: 'section_head',
      staffCode: 'AUDIT-SH-01',
      phone: '0771000001',
      description: 'Heads Section 1'
    }).staffId;
    directClassTeacherId = createTestStaffLogin(db, {
      username: 'audit_ct_direct',
      email: 'audit_ct_direct@test.local',
      passwordHash: passHash,
      fullName: 'Direct Class Teacher',
      role: 'teacher',
      staffCode: 'AUDIT-CT-01',
      phone: '0771000002',
      description: 'Homeroom via class_teacher_id'
    }).staffId;
    sec2TeacherId = createTestStaffLogin(db, {
      username: 'audit_t_sec2',
      email: 'audit_t_sec2@test.local',
      passwordHash: passHash,
      fullName: 'Section 2 Teacher',
      role: 'teacher',
      staffCode: 'AUDIT-T2-01',
      phone: '0771000003',
      description: 'Section 2 homeroom'
    }).staffId;
    unassignedTeacherId = createTestStaffLogin(db, {
      username: 'audit_t_unassigned',
      email: 'audit_t_unassigned@test.local',
      passwordHash: passHash,
      fullName: 'Unassigned Teacher',
      role: 'teacher',
      staffCode: 'AUDIT-TU-01',
      phone: '0771000004',
      description: 'Unassigned staff'
    }).staffId;

    // Sections
    section1Id = Number(
      db.prepare(`INSERT INTO sections (name, description, grade_range) VALUES ('Audit Sec 1', 'Grades 6-9', '6-9')`).run().lastInsertRowid
    );
    section2Id = Number(
      db.prepare(`INSERT INTO sections (name, description, grade_range) VALUES ('Audit Sec 2', 'Grades 10-11', '10-11')`).run().lastInsertRowid
    );

    // Classes:
    // - sec1ClassAId: direct class_teacher_id = directClassTeacherId (NO row in teacher_assignments, testing consistency!)
    // - sec1ClassBId: homeroom assigned to sectionHeadId (dual-role section_head + homeroom teacher)
    // - sec2ClassCId: homeroom assigned to sec2TeacherId
    const insClass = db.prepare(`
      INSERT INTO classes (grade, name, academic_year_id, section_id, class_teacher_id)
      VALUES (?, ?, 1, ?, ?)
    `);
    sec1ClassAId = Number(insClass.run(7, '7-Audit-A', section1Id, directClassTeacherId).lastInsertRowid);
    sec1ClassBId = Number(insClass.run(8, '8-Audit-B', section1Id, sectionHeadId).lastInsertRowid);
    sec2ClassCId = Number(insClass.run(10, '10-Audit-C', section2Id, sec2TeacherId).lastInsertRowid);

    db.prepare(`INSERT INTO section_head_assignments (section_id, user_id) VALUES (?, ?)`).run(section1Id, sectionHeadId);
    db.prepare(`INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)`).run(directClassTeacherId, sec1ClassAId);
    db.prepare(`INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)`).run(sectionHeadId, sec1ClassBId);
    db.prepare(`INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', 1)`).run(sec2TeacherId, sec2ClassCId);

    // Attach class subject mapping so /classes/:id/subjects returns non-empty for allowed checks
    db.prepare(`INSERT INTO class_subjects (class_id, subject_id) VALUES (?, ?)`).run(sec1ClassAId, fixtures.testSubjectMath.id);
    db.prepare(`INSERT INTO class_subjects (class_id, subject_id) VALUES (?, ?)`).run(sec2ClassCId, fixtures.testSubjectMath.id);

    // Students + Enrollments
    const insStudent = db.prepare(`
      INSERT INTO students (admission_no, full_name, name_with_initials, calling_name, dob, gender, guardian_name, guardian_relation, guardian_phone, status)
      VALUES (?, ?, ?, ?, '2012-05-10', 'Male', 'Guardian Test', 'Father', '0770000000', 'Active')
    `);
    studentSec1AId = Number(insStudent.run('AUD-101', 'Audit Student 1A', 'A. Student 1A', 'Student1A').lastInsertRowid);
    studentSec1BId = Number(insStudent.run('AUD-102', 'Audit Student 1B', 'A. Student 1B', 'Student1B').lastInsertRowid);
    studentSec2CId = Number(insStudent.run('AUD-201', 'Audit Student 2C', 'A. Student 2C', 'Student2C').lastInsertRowid);

    const insEnroll = db.prepare(`
      INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status)
      VALUES (?, ?, 1, 1, 'enrolled')
    `);
    insEnroll.run(studentSec1AId, sec1ClassAId);
    insEnroll.run(studentSec1BId, sec1ClassBId);
    insEnroll.run(studentSec2CId, sec2ClassCId);

    sectionHeadToken = await loginAs('audit_sh_1', pass);
    directClassTeacherToken = await loginAs('audit_ct_direct', pass);
    unassignedTeacherToken = await loginAs('audit_t_unassigned', pass);
  });

  after(() => {
    server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('01. Admin governance & Super Admin isolation enforced strictly', async () => {
    // Admin cannot create admin/super_admin accounts
    const adminCreateAdmin = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'blocked_admin_2',
        email: 'blocked_admin_2@test.local',
        full_name: 'Blocked Admin',
        role: 'admin',
        password: 'ValidPassword123!'
      })
    });
    assert.equal(adminCreateAdmin.status, 403);

    // Admin cannot modify or suspend Super Admin
    const adminEditSuper = await server.request(`/api/admin/users/${fixtures.superAdminUser.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: 0 })
    });
    assert.equal(adminEditSuper.status, 403);

    // Password reset endpoint is retired (410) even for admins
    const adminResetSuper = await server.request(`/api/admin/users/${fixtures.superAdminUser.id}/reset-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminResetSuper.status, 410);

    // Section Head & Teacher cannot hit /api/admin/* or /api/settings/* write endpoints
    for (const token of [sectionHeadToken, directClassTeacherToken, unassignedTeacherToken]) {
      const staffAdminRes = await server.request('/api/admin/users', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(staffAdminRes.status, 403);

      const settingsPutRes = await server.request('/api/settings/school-profile', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ school_name_en: 'Tampered' })
      });
      assert.equal(settingsPutRes.status, 403);

      const classCreateRes = await server.request('/api/academic/classes', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grade: 9, name: '9-Rogue', academic_year_id: 1 })
      });
      assert.equal(classCreateRes.status, 403);
    }

    // Super Admin CAN create another Admin account
    const saCreateAdmin = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'sa_created_admin',
        email: 'sa_created_admin@test.local',
        full_name: 'Second Principal',
        role: 'admin',
        password: 'ValidPassword123!'
      })
    });
    assert.equal(saCreateAdmin.status, 201);
  });

  it('02. Class, Section & Class-Subject routes enforce strict role & assignment scoping', async () => {
    // Classes list scoping
    const shClasses = await (await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).json();
    const shClassIds = (shClasses.classes || []).map((c: any) => c.id);
    assert.ok(shClassIds.includes(sec1ClassAId));
    assert.ok(shClassIds.includes(sec1ClassBId));
    assert.ok(!shClassIds.includes(sec2ClassCId), 'Section head must not see Section 2 classes');

    const ctClasses = await (await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).json();
    assert.deepEqual((ctClasses.classes || []).map((c: any) => c.id), [sec1ClassAId]);

    const utClasses = await (await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).json();
    assert.equal((utClasses.classes || []).length, 0);

    // /classes/:id/subjects scoping
    assert.equal((await server.request(`/api/academic/classes/${sec1ClassAId}/subjects`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 200);
    assert.equal((await server.request(`/api/academic/classes/${sec2ClassCId}/subjects`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 403);
    assert.equal((await server.request(`/api/academic/classes/${sec1ClassAId}/subjects`, {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);
    assert.equal((await server.request(`/api/academic/classes/${sec1ClassAId}/subjects`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 200);
    assert.equal((await server.request(`/api/academic/classes/${sec2ClassCId}/subjects`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 403);

    // /sections scoping
    const shSecs = await (await server.request('/api/academic/sections', {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).json();
    assert.deepEqual((shSecs.sections || []).map((s: any) => s.id), [section1Id]);

    const utSecs = await (await server.request('/api/academic/sections', {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).json();
    assert.equal((utSecs.sections || []).length, 0);
    assert.equal((await server.request(`/api/academic/sections/${section1Id}`, {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);
  });

  it('03. Student PII endpoints isolate records by class/section across all roles', async () => {
    const shStudents = await (await server.request('/api/students', {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).json();
    const shStuIds = (shStudents.students || []).map((s: any) => s.id);
    assert.ok(shStuIds.includes(studentSec1AId));
    assert.ok(shStuIds.includes(studentSec1BId));
    assert.ok(!shStuIds.includes(studentSec2CId));

    const ctStudents = await (await server.request('/api/students', {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).json();
    assert.deepEqual((ctStudents.students || []).map((s: any) => s.id), [studentSec1AId]);

    const utStudents = await (await server.request('/api/students', {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).json();
    assert.equal((utStudents.students || []).length, 0);

    // Direct detail lookups across boundaries
    assert.equal((await server.request(`/api/students/${studentSec2CId}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 403);
    assert.equal((await server.request(`/api/students/${studentSec1BId}`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 403);
    assert.equal((await server.request(`/api/students/${studentSec1AId}`, {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);
  });

  it('04. Attendance read vs write & sync authorization enforces homeroom vs oversight and dual-role section head', async () => {
    // Load session for sec1ClassAId as directClassTeacher (linked ONLY via classes.class_teacher_id)
    const getSessRes = await server.request(`/api/attendance/session?classId=${sec1ClassAId}&date=${todayDate}`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    });
    assert.equal(getSessRes.status, 200);
    const sessData = await getSessRes.json();

    // Direct class teacher CAN submit via POST /session (regression test for direct class_teacher_id)
    const postSessRes = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${directClassTeacherToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classId: sec1ClassAId,
        date: todayDate,
        mode: 'draft',
        clientMutationId: crypto.randomUUID(),
        baseRevision: sessData.serverRevision,
        rosterFingerprint: sessData.rosterFingerprint,
        records: [{ student_id: studentSec1AId, status: 'present', remarks: null }]
      })
    });
    assert.equal(postSessRes.status, 200, 'Teacher linked via classes.class_teacher_id must be allowed to save attendance');

    // Dual-role Section Head CAN view sec1ClassAId (read-only oversight)
    const shReadClassA = await server.request(`/api/attendance/session?classId=${sec1ClassAId}&date=${todayDate}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    });
    assert.equal(shReadClassA.status, 200);

    // Dual-role Section Head CANNOT modify sec1ClassAId (not their homeroom)
    const shWriteClassA = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sectionHeadToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classId: sec1ClassAId,
        date: todayDate,
        mode: 'draft',
        clientMutationId: crypto.randomUUID(),
        baseRevision: 1,
        rosterFingerprint: sessData.rosterFingerprint,
        records: [{ student_id: studentSec1AId, status: 'absent', remarks: 'Unauthorized edit' }]
      })
    });
    assert.equal(shWriteClassA.status, 403, 'Section head must be blocked from editing non-homeroom class attendance');

    // Dual-role Section Head CAN view & submit their own homeroom sec1ClassBId via offline /sync
    const shReadClassB = await (await server.request(`/api/attendance/session?classId=${sec1ClassBId}&date=${todayDate}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).json();

    const syncRes = await server.request('/api/attendance/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sectionHeadToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queue: [
          {
            classId: sec1ClassBId,
            date: todayDate,
            mode: 'submitted',
            clientMutationId: crypto.randomUUID(),
            baseRevision: shReadClassB.serverRevision,
            rosterFingerprint: shReadClassB.rosterFingerprint,
            records: [{ student_id: studentSec1BId, status: 'present', remarks: null }]
          },
          {
            classId: sec2ClassCId,
            date: todayDate,
            mode: 'submitted',
            clientMutationId: crypto.randomUUID(),
            baseRevision: 0,
            rosterFingerprint: 'sha256:tampered',
            records: [{ student_id: studentSec2CId, status: 'present', remarks: null }]
          }
        ]
      })
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.results[0].status, 'applied');
    assert.equal(syncBody.results[1].status, 'rejected');
    assert.equal(syncBody.results[1].code, 'UNASSIGNED_CLASS_TEACHER');

    // Unassigned teacher cannot view or write any class attendance or monthly report
    assert.equal((await server.request(`/api/attendance/session?classId=${sec1ClassAId}&date=${todayDate}`, {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);
    const monthNum = Number(todayDate.slice(5, 7));
    const yearNum = Number(todayDate.slice(0, 4));
    assert.equal((await server.request(`/api/attendance/reports/monthly?classId=${sec1ClassAId}&year=${yearNum}&month=${monthNum}`, {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);
  });

  it('05. Section-scoped Staff Directory & Classroom Status enforce strict role boundaries', async () => {
    // Staff directory (/api/academic/staff)
    const shStaff = await server.request('/api/academic/staff', {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    });
    assert.equal(shStaff.status, 200);
    const shStaffData = await shStaff.json();
    const staffIds = (shStaffData.staff || []).map((u: any) => u.id);
    assert.ok(staffIds.includes(directClassTeacherId));
    assert.ok(!staffIds.includes(sec2TeacherId));
    assert.ok(!staffIds.includes(unassignedTeacherId));

    // Cross-section staff profile denied
    assert.equal((await server.request(`/api/academic/staff/${sec2TeacherId}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 403);

    // Teachers denied staff directory
    assert.equal((await server.request('/api/academic/staff', {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 403);
    assert.equal((await server.request('/api/academic/staff', {
      headers: { Authorization: `Bearer ${unassignedTeacherToken}` }
    })).status, 403);

    // Classroom Status Monitoring endpoints: Teachers blocked from record, history, export, and see 0 sections
    const tOverview = await (await server.request('/api/classroom-status/overview', {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).json();
    assert.equal((tOverview.sections || []).length, 0);

    assert.equal((await server.request('/api/classroom-status/record', {
      method: 'POST',
      headers: { Authorization: `Bearer ${directClassTeacherToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ classId: sec1ClassAId, status: 'teaching', periodNumber: 1, schoolDate: todayDate })
    })).status, 403);

    assert.equal((await server.request(`/api/classroom-status/history?classId=${sec1ClassAId}&date=${todayDate}`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 403);

    assert.equal((await server.request(`/api/classroom-status/export?date=${todayDate}`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).status, 403);

    // Section head can view/record/export ONLY Section 1, blocked on Section 2
    assert.equal((await server.request(`/api/classroom-status/export?date=${todayDate}&sectionId=${section1Id}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 200);
    assert.equal((await server.request(`/api/classroom-status/export?date=${todayDate}&sectionId=${section2Id}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).status, 403);
    assert.equal((await server.request('/api/classroom-status/record', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sectionHeadToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ classId: sec2ClassCId, status: 'teaching', periodNumber: 1, schoolDate: todayDate })
    })).status, 403);
  });

  it('06. Dashboard summary returns pendingRegistrationsCount only for admin and super_admin', async () => {
    const pendingAccId = Number(
      db.prepare(`
        INSERT INTO user_accounts (provider, provider_subject, email_snapshot, email_verified, display_name, status)
        VALUES ('google', 'pending-audit-sub', 'pending_reg_audit@test.local', 1, 'Pending Audit Applicant', 'pending_approval')
      `).run().lastInsertRowid
    );
    db.prepare(`
      INSERT INTO access_requests (account_id, submitted_full_name, submitted_staff_ref, status)
      VALUES (?, 'Pending Audit Applicant', 'AUD-REQ-1', 'pending')
    `).run(pendingAccId);

    const adminDash = await (await server.request(`/api/academic/dashboard-summary?date=${todayDate}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.ok(adminDash.stats.pendingRegistrationsCount >= 1);
    assert.equal(adminDash.pendingRegistrationsCount, adminDash.stats.pendingRegistrationsCount);

    const shDash = await (await server.request(`/api/academic/dashboard-summary?date=${todayDate}`, {
      headers: { Authorization: `Bearer ${sectionHeadToken}` }
    })).json();
    assert.equal(shDash.stats.pendingRegistrationsCount, undefined);
    assert.equal(shDash.pendingRegistrationsCount, undefined);

    const ctDash = await (await server.request(`/api/academic/dashboard-summary?date=${todayDate}`, {
      headers: { Authorization: `Bearer ${directClassTeacherToken}` }
    })).json();
    assert.equal(ctDash.stats.pendingRegistrationsCount, undefined);
    assert.equal(ctDash.pendingRegistrationsCount, undefined);
  });
});
