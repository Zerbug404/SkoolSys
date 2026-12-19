import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';

describe('Staff Directory, Self-Registration & 4-Role Governance Workflow', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let superAdminToken: string;
  let adminToken: string;
  let sectionId: number;
  let secondAdminId: number;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    const secRes = db
      .prepare("INSERT INTO sections (name, description, grade_range) VALUES ('Secondary Section 1', 'Grades 6-8', '6-8')")
      .run();
    sectionId = Number(secRes.lastInsertRowid);
    db.prepare('UPDATE classes SET section_id = ? WHERE id IN (?, ?)').run(
      sectionId,
      fixtures.testClassA.id,
      fixtures.testClassB.id
    );

    const saLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: fixtures.superAdminUser.email,
        password: fixtures.superAdminUser.password
      })
    });
    assert.equal(saLogin.status, 200);
    superAdminToken = (await saLogin.json()).token;

    const admLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.adminUser.username,
        password: fixtures.adminUser.password
      })
    });
    assert.equal(admLogin.status, 200);
    adminToken = (await admLogin.json()).token;
  });

  after(async () => {
    if (server) await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('1. Super Admin is visible in User Role Management but hidden from Staff Directory', async () => {
    const usersRes = await server.request('/api/admin/users', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(usersRes.status, 200);
    const usersData = await usersRes.json();
    assert.ok(usersData.users.some((u: any) => u.role === 'super_admin'), 'User Role Management must list super_admin');

    const staffRes = await server.request('/api/admin/staff', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(staffRes.status, 200);
    const staffData = await staffRes.json();
    assert.ok(
      !staffData.staff.some((s: any) => s.role === 'super_admin'),
      'Staff Directory must exclude super_admin developer accounts'
    );
    assert.ok(staffData.staff.some((s: any) => s.role === 'admin'), 'Principal (admin) remains visible in Staff Directory');
  });

  it('2. Self-registration creates pending_verification profile without issuing JWT and blocks login & directory entry', async () => {
    const regRes = await server.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Mrs. Ayesha Rahman',
        staff_id: 'stf-201',
        email: 'AYESHA.RAHMAN@skoolsys.edu',
        phone_number: '+94 77 123 4567',
        description: 'English & Literature Teacher',
        password: 'RegisterPass123',
        confirm_password: 'RegisterPass123'
      })
    });

    assert.equal(regRes.status, 201);
    const regData = await regRes.json();
    assert.equal(regData.success, true);
    assert.equal(regData.token, undefined, 'Pending registration must never issue JWT');
    assert.equal(regData.registration.staff_id, 'STF-201');
    assert.equal(regData.registration.email, 'ayesha.rahman@skoolsys.edu');
    assert.equal(regData.registration.account_status, 'pending_verification');

    // Login attempt while pending must return 403
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ayesha.rahman@skoolsys.edu', password: 'RegisterPass123' })
    });
    assert.equal(loginRes.status, 403);
    const loginErr = await loginRes.json();
    assert.equal(loginErr.code, 'ACCOUNT_PENDING_VERIFICATION');

    // Pending applicant must NOT appear in verified Staff Directory
    const staffRes = await server.request('/api/admin/staff', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const staffData = await staffRes.json();
    assert.ok(!staffData.staff.some((s: any) => s.email === 'ayesha.rahman@skoolsys.edu'));

    // Appears in User Role Management registrations queue
    const regsRes = await server.request('/api/admin/registrations?status=pending_verification', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(regsRes.status, 200);
    const regsData = await regsRes.json();
    assert.ok(regsData.registrations.some((r: any) => r.email === 'ayesha.rahman@skoolsys.edu'));
  });

  it('3. Rejects duplicate email or Staff ID registrations', async () => {
    const dupEmailRes = await server.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Duplicate Email User',
        staff_id: 'STF-999',
        email: 'ayesha.rahman@skoolsys.edu',
        phone_number: '+94 77 999 9999',
        password: 'RegisterPass123',
        confirm_password: 'RegisterPass123'
      })
    });
    assert.equal(dupEmailRes.status, 409);

    const dupStaffRes = await server.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Duplicate Staff ID User',
        staff_id: 'STF-201',
        email: 'another.person@skoolsys.edu',
        phone_number: '+94 77 888 8888',
        password: 'RegisterPass123',
        confirm_password: 'RegisterPass123'
      })
    });
    assert.equal(dupStaffRes.status, 409);
  });

  it('4. Rejection blocks re-registration without controlled resubmission and allows password-verified resubmission', async () => {
    const regRow = db
      .prepare("SELECT id FROM users WHERE email = 'ayesha.rahman@skoolsys.edu'")
      .get() as { id: number };

    const rejectRes = await server.request(`/api/admin/registrations/${regRow.id}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Please correct Staff ID prefix' })
    });
    assert.equal(rejectRes.status, 200);

    // Rejected account login returns 403 ACCOUNT_REJECTED
    const blockedLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ayesha.rahman@skoolsys.edu', password: 'RegisterPass123' })
    });
    assert.equal(blockedLogin.status, 403);
    assert.equal((await blockedLogin.json()).code, 'ACCOUNT_REJECTED');

    // Resubmit with wrong password fails 401
    const badResubmit = await server.request('/api/auth/register/resubmit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ayesha.rahman@skoolsys.edu',
        password: 'WrongPassword1',
        full_name: 'Mrs. Ayesha Rahman',
        staff_id: 'STF-201B',
        phone_number: '+94 77 123 4567'
      })
    });
    assert.equal(badResubmit.status, 401);

    // Valid password resubmission returns account to pending_verification
    const okResubmit = await server.request('/api/auth/register/resubmit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ayesha.rahman@skoolsys.edu',
        password: 'RegisterPass123',
        full_name: 'Mrs. Ayesha Rahman',
        staff_id: 'STF-201B',
        phone_number: '+94 77 123 4567',
        description: 'English & Literature Teacher (Corrected)'
      })
    });
    assert.equal(okResubmit.status, 200);
  });

  it('5. Admin verifies Teacher registration -> activates account, updates Staff Directory and Class Directory, preserves subject allocations', async () => {
    const regRow = db
      .prepare("SELECT id FROM users WHERE email = 'ayesha.rahman@skoolsys.edu'")
      .get() as { id: number };

    // Verify as teacher assigned to Class A and Class B
    const verifyRes = await server.request(`/api/admin/registrations/${regRow.id}/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'teacher',
        classIds: [fixtures.testClassA.id, fixtures.testClassB.id],
        notes: 'Initial homeroom verification'
      })
    });
    assert.equal(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.equal(verifyData.staff.role, 'teacher');
    assert.equal(verifyData.staff.account_status, 'verified');
    assert.equal(verifyData.staff.assigned_classes.length, 2);

    // Simulate a subject_teacher allocation for Ayesha on Class A and ensure editing homeroom classes preserves it
    db.prepare(
      "INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id) VALUES (?, ?, ?, 'subject_teacher', 1)"
    ).run(regRow.id, fixtures.testClassA.id, fixtures.testSubjectMath.id);

    const editRes = await server.request(`/api/admin/staff/${regRow.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classIds: [fixtures.testClassB.id] // Unassign Class A homeroom only
      })
    });
    assert.equal(editRes.status, 200);
    const editData = await editRes.json();
    assert.equal(editData.staff.assigned_classes.length, 1);
    assert.equal(editData.staff.assigned_classes[0].id, fixtures.testClassB.id);
    assert.equal(
      editData.staff.assigned_subjects.length,
      1,
      'Subject teaching allocation must NOT be overwritten when homeroom classes are edited'
    );

    // Class Directory reflects assignment dynamically
    const clsRes = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const clsData = await clsRes.json();
    const classB = clsData.classes.find((c: any) => c.id === fixtures.testClassB.id);
    assert.ok(classB.class_teachers.some((t: any) => t.id === regRow.id));

    // Staff member can now log in via email
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ayesha.rahman@skoolsys.edu', password: 'RegisterPass123' })
    });
    assert.equal(loginRes.status, 200);
  });

  it('6. Strict Admin vs Super Admin governance boundaries enforced at backend', async () => {
    // Super Admin creates a second Admin account
    const createSecondAdmin = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Second Principal',
        staff_id: 'ADM-002',
        email: 'principal2@skoolsys.edu',
        role: 'admin'
      })
    });
    assert.equal(createSecondAdmin.status, 201);
    const secondAdminData = await createSecondAdmin.json();
    secondAdminId = secondAdminData.userId;
    assert.ok(secondAdminData.temporaryPassword, 'Must auto-generate temporary password when omitted');

    // Regular Admin cannot create an Admin or Super Admin
    const escCreate = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Unauthorized Admin',
        staff_id: 'ADM-003',
        email: 'unauth.admin@skoolsys.edu',
        role: 'admin'
      })
    });
    assert.equal(escCreate.status, 403);

    // Regular Admin cannot reset password or modify another Admin or Super Admin
    const resetSa = await server.request(`/api/admin/users/${fixtures.superAdminUser.id}/reset-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetSa.status, 403);

    const resetOtherAdmin = await server.request(`/api/admin/users/${secondAdminId}/reset-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetOtherAdmin.status, 403);
  });

  it('7. One-time temporary password invalidates active sessions and forces password change on next login', async () => {
    const targetUser = db
      .prepare("SELECT id, email FROM users WHERE email = 'ayesha.rahman@skoolsys.edu'")
      .get() as { id: number; email: string };

    // Existing login token before reset
    const preLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: targetUser.email, password: 'RegisterPass123' })
    });
    const oldToken = (await preLogin.json()).token;

    // Issue temporary password
    const resetRes = await server.request(`/api/admin/staff/${targetUser.id}/reset-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetRes.status, 200);
    const { temporaryPassword } = await resetRes.json();
    assert.ok(temporaryPassword && temporaryPassword.length >= 12);

    // Old token invalidated immediately via token_version++
    const oldTokenMe = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${oldToken}` }
    });
    assert.equal(oldTokenMe.status, 401);

    // Sign in with temporary password -> mustChangePassword = true
    const tempLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: targetUser.email, password: temporaryPassword })
    });
    assert.equal(tempLogin.status, 200);
    const tempLoginData = await tempLogin.json();
    assert.equal(tempLoginData.user.mustChangePassword, true);

    // Protected school endpoints are blocked until password changed
    const blockedClasses = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${tempLoginData.token}` }
    });
    assert.equal(blockedClasses.status, 403);
    assert.equal((await blockedClasses.json()).code, 'MUST_CHANGE_PASSWORD');

    // Change password unlocks account and returns fresh JWT
    const changeRes = await server.request('/api/auth/change-password', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tempLoginData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: temporaryPassword, newPassword: 'NewPersonalPass99' })
    });
    assert.equal(changeRes.status, 200);
    const changeData = await changeRes.json();
    assert.equal(changeData.user.mustChangePassword, false);

    const unlockedClasses = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${changeData.token}` }
    });
    assert.equal(unlockedClasses.status, 200);
  });
});
