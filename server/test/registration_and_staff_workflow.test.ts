import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';
import { setGoogleTokenVerifierForTest } from '../src/services/googleAuthService.js';

describe('Staff Directory, Google Access Onboarding & 4-Role Governance Workflow', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let superAdminToken: string;
  let adminToken: string;
  let sectionId: number;
  let ayeshaStaffId: number;
  let ayeshaAccountId: number;
  let ayeshaAccessRequestId: number;
  let secondAdminId: number;
  let secondAdminAccountId: number;
  let prevGoogleEnabled: string | undefined;
  let prevGoogleClientId: string | undefined;
  let prevLegacyEnabled: string | undefined;
  let prevAllowResubmit: string | undefined;

  async function googleSignIn(claims: { sub: string; email: string; name: string }) {
    const chRes = await server.request('/api/auth/google/challenge');
    assert.equal(chRes.status, 200);
    const setCookie = chRes.headers.get('set-cookie');
    assert.ok(setCookie);
    const cookie = setCookie.split(';')[0];
    const { nonce } = await chRes.json();

    const token = `tok:${claims.sub}:${nonce}`;
    setGoogleTokenVerifierForTest({
      async verifyIdToken(idToken, expectedAudience) {
        assert.equal(idToken, token);
        return {
          sub: claims.sub,
          email: claims.email,
          email_verified: true,
          name: claims.name,
          nonce,
          aud: expectedAudience,
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });

    return server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: { credential: token }
    });
  }

  before(async () => {
    prevGoogleEnabled = process.env.GOOGLE_LOGIN_ENABLED;
    prevGoogleClientId = process.env.GOOGLE_CLIENT_ID;
    prevLegacyEnabled = process.env.LEGACY_PASSWORD_LOGIN_ENABLED;
    prevAllowResubmit = process.env.ALLOW_RESUBMISSION_AFTER_REJECTION;
    process.env.GOOGLE_LOGIN_ENABLED = 'true';
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'true';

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
    setGoogleTokenVerifierForTest(null);
    if (prevGoogleEnabled === undefined) delete process.env.GOOGLE_LOGIN_ENABLED;
    else process.env.GOOGLE_LOGIN_ENABLED = prevGoogleEnabled;
    if (prevGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevGoogleClientId;
    if (prevLegacyEnabled === undefined) delete process.env.LEGACY_PASSWORD_LOGIN_ENABLED;
    else process.env.LEGACY_PASSWORD_LOGIN_ENABLED = prevLegacyEnabled;
    if (prevAllowResubmit === undefined) delete process.env.ALLOW_RESUBMISSION_AFTER_REJECTION;
    else process.env.ALLOW_RESUBMISSION_AFTER_REJECTION = prevAllowResubmit;
    if (server) await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('1. Super Admin is visible in /api/admin/users and User Management, hidden from Staff Directory', async () => {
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

  it('2. Legacy self-registration and password reset endpoints return 410 retired errors', async () => {
    const regRes = await server.request('/api/auth/register', {
      method: 'POST',
      body: { full_name: 'Legacy Reg', staff_id: 'STF-201', email: 'legacy@skoolsys.edu' }
    });
    assert.equal(regRes.status, 410);

    const oldAdminRegRes = await server.request('/api/admin/registrations/1/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(oldAdminRegRes.status, 410);

    const resetRes = await server.request(`/api/admin/staff/${fixtures.classTeacher.id}/reset-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetRes.status, 410);
  });

  it('3. Google sign-in creates unlinked restricted session and submits access request without auto-linking', async () => {
    // Admin first creates credential-free Staff Directory entry for Ayesha
    const createStaffRes = await server.request('/api/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        full_name: 'Mrs. Ayesha Rahman',
        staff_id: 'stf-201',
        email: 'AYESHA.RAHMAN@skoolsys.edu',
        phone_number: '+94 77 123 4567',
        description: 'English & Literature Teacher',
        role: 'teacher'
      }
    });
    assert.equal(createStaffRes.status, 201);
    const createdStaff = await createStaffRes.json();
    ayeshaStaffId = createdStaff.staff.id;
    assert.equal(createdStaff.staff.staff_id, 'STF-201');
    assert.equal(createdStaff.staff.linked_accounts_count, 0);

    // Ayesha signs in via Google using her personal Gmail (matching or non-matching email must NOT auto-link!)
    const gRes = await googleSignIn({
      sub: 'google-ayesha-sub-001',
      email: 'ayesha.rahman@skoolsys.edu',
      name: 'Ayesha Rahman'
    });
    assert.equal(gRes.status, 200);
    const gData = await gRes.json();
    assert.equal(gData.sessionType, 'restricted');
    assert.equal(gData.access.accountStatus, 'unlinked');
    ayeshaAccountId = gData.access.accountId;

    // Restricted token cannot read school data
    const blockedClasses = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${gData.token}` }
    });
    assert.equal(blockedClasses.status, 401);

    // Submit onboarding request
    const reqRes = await server.request('/api/auth/access-requests', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gData.token}` },
      body: { fullName: 'Mrs. Ayesha Rahman', staffReference: 'STF-201' }
    });
    assert.equal(reqRes.status, 201);
    const reqBody = await reqRes.json();
    ayeshaAccessRequestId = reqBody.access.latestRequest.id;

    // Pending request appears in admin review queue
    const pendingRes = await server.request('/api/admin/access-requests?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(pendingRes.status, 200);
    const pendingData = await pendingRes.json();
    assert.ok(pendingData.requests.some((r: any) => r.id === ayeshaAccessRequestId));
  });

  it('4. Rejection blocks school access while allowing user re-submission after rejection', async () => {
    const rejectRes = await server.request(`/api/admin/access-requests/${ayeshaAccessRequestId}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        reason: 'Please confirm full staff ID reference',
        internalNotes: 'Admin internal check note'
      }
    });
    assert.equal(rejectRes.status, 200);

    // Re-login with Google still sees restricted rejected state (with safe reason, NOT internalNotes)
    const gRes = await googleSignIn({
      sub: 'google-ayesha-sub-001',
      email: 'ayesha.rahman@skoolsys.edu',
      name: 'Ayesha Rahman'
    });
    const gData = await gRes.json();
    assert.equal(gData.sessionType, 'restricted');
    assert.equal(gData.access.accountStatus, 'rejected');
    assert.equal(gData.access.latestRequest?.reason, 'Please confirm full staff ID reference');
    assert.equal(gData.access.internalNotes, undefined);

    // With ALLOW_RESUBMISSION_AFTER_REJECTION unset/false, re-submission is blocked (403)
    const blockedResubmit = await server.request('/api/auth/access-requests', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gData.token}` },
      body: { fullName: 'Mrs. Ayesha Rahman', staffReference: 'STF-201 Confirmed' }
    });
    assert.equal(blockedResubmit.status, 403);

    // When ALLOW_RESUBMISSION_AFTER_REJECTION=true, user may submit updated request -> re-enters pending state
    process.env.ALLOW_RESUBMISSION_AFTER_REJECTION = 'true';
    const resubmitRes = await server.request('/api/auth/access-requests', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gData.token}` },
      body: { fullName: 'Mrs. Ayesha Rahman', staffReference: 'STF-201 Confirmed' }
    });
    assert.equal(resubmitRes.status, 201);
    ayeshaAccessRequestId = (await resubmitRes.json()).access.latestRequest.id;
  });

  it('5. Admin approves & links Google account -> activates session, updates Class Directory, and preserves subject allocations', async () => {
    // Assign Ayesha in Staff Directory to Class A and Class B homeroom
    const assignRes = await server.request(`/api/admin/staff/${ayeshaStaffId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { classIds: [fixtures.testClassA.id, fixtures.testClassB.id] }
    });
    assert.equal(assignRes.status, 200);

    // Simulate subject_teacher allocation on Class A
    db.prepare(
      "INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id) VALUES (?, ?, ?, 'subject_teacher', 1)"
    ).run(ayeshaStaffId, fixtures.testClassA.id, fixtures.testSubjectMath.id);

    // Edit homeroom classes to Class B only -> subject allocation on Class A preserved
    const editRes = await server.request(`/api/admin/staff/${ayeshaStaffId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { classIds: [fixtures.testClassB.id] }
    });
    assert.equal(editRes.status, 200);
    const editData = await editRes.json();
    assert.equal(editData.staff.assigned_classes.length, 1);
    assert.equal(editData.staff.assigned_classes[0].id, fixtures.testClassB.id);
    assert.equal(editData.staff.assigned_subjects.length, 1);

    // Admin approves & links Ayesha's pending Google request
    const approveRes = await server.request(`/api/admin/access-requests/${ayeshaAccessRequestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: ayeshaStaffId, mode: 'add', internalNotes: 'Verified via school roster' }
    });
    assert.equal(approveRes.status, 200);

    // Existing restricted token checks status and activates full school session
    const gRes = await googleSignIn({
      sub: 'google-ayesha-sub-001',
      email: 'ayesha.rahman@skoolsys.edu',
      name: 'Ayesha Rahman'
    });
    assert.equal(gRes.status, 200);
    const gData = await gRes.json();
    assert.equal(gData.sessionType, 'school');
    assert.equal(gData.user.id, ayeshaStaffId);
    assert.equal(gData.user.accountId, ayeshaAccountId);

    const unlockedClasses = await server.request('/api/academic/classes', {
      headers: { Authorization: `Bearer ${gData.token}` }
    });
    assert.equal(unlockedClasses.status, 200);
    const clsData = await unlockedClasses.json();
    const classB = clsData.classes.find((c: any) => c.id === fixtures.testClassB.id);
    assert.ok(classB.class_teachers.some((t: any) => t.id === ayeshaStaffId));
  });

  it('6. Strict Admin vs Super Admin governance boundaries enforced on staff creation and user-account revocation', async () => {
    // Super Admin creates a second Admin staff record (no password)
    const createSecondAdmin = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: {
        full_name: 'Second Principal',
        staff_id: 'ADM-002',
        email: 'principal2@skoolsys.edu',
        role: 'admin'
      }
    });
    assert.equal(createSecondAdmin.status, 201);
    secondAdminId = (await createSecondAdmin.json()).userId;

    // Regular Admin cannot create an Admin or Super Admin
    const escCreate = await server.request('/api/admin/users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        full_name: 'Unauthorized Admin',
        staff_id: 'ADM-003',
        email: 'unauth.admin@skoolsys.edu',
        role: 'admin'
      }
    });
    assert.equal(escCreate.status, 403);

    // Link a Google account to secondAdmin for governance testing
    secondAdminAccountId = Number(
      db.prepare(`
        INSERT INTO user_accounts (provider, provider_subject, email_snapshot, email_verified, display_name, status)
        VALUES ('google', 'second-admin-sub', 'principal2@gmail.com', 1, 'Principal Two', 'active')
      `).run().lastInsertRowid
    );
    db.prepare('INSERT INTO staff_account_links (account_id, staff_id) VALUES (?, ?)').run(secondAdminAccountId, secondAdminId);

    // Regular Admin cannot revoke a Super Admin or another Admin's linked login account
    const saAccount = db
      .prepare('SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL')
      .get(fixtures.superAdminUser.id) as { account_id: number };
    const revokeSa = await server.request(`/api/admin/user-accounts/${saAccount.account_id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Unauthorized attempt' }
    });
    assert.equal(revokeSa.status, 403);

    const revokeOtherAdmin = await server.request(`/api/admin/user-accounts/${secondAdminAccountId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Unauthorized attempt' }
    });
    assert.equal(revokeOtherAdmin.status, 403);

    // Regular Admin cannot elevate target staff account or self
    const modOtherAdmin = await server.request(`/api/admin/users/${secondAdminId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { is_active: 0 }
    });
    assert.equal(modOtherAdmin.status, 403);
  });
});
