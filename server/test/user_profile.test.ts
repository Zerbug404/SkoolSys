import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';

describe('Staff User Profile, Meta Dates, Email & Password Security Tests', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let teacherToken: string;
  let adminToken: string;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    const teacherLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.classTeacher.username,
        password: fixtures.classTeacher.password
      })
    });
    assert.equal(teacherLogin.status, 200);
    teacherToken = (await teacherLogin.json()).token;

    const adminLogin = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: fixtures.adminUser.username,
        password: fixtures.adminUser.password
      })
    });
    assert.equal(adminLogin.status, 200);
    adminToken = (await adminLogin.json()).token;
  });

  after(async () => {
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('1. GET /api/auth/me returns full meta dates, enriched assignments, token_version, and personal activity', async () => {
    const res = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.user);
    assert.ok(data.user.created_at);
    assert.ok(data.user.last_login_at);
    assert.equal(typeof data.user.token_version, 'number');
    assert.ok(Array.isArray(data.user.assigned_classes));
    assert.ok(data.user.assigned_classes.length >= 1);
    assert.equal(data.user.assigned_classes[0].id, fixtures.testClassA.id);
    assert.ok(Array.isArray(data.user.recent_activity));
    assert.ok(data.user.recent_activity.some((e: any) => e.action === 'USER_LOGIN'));
    assert.equal((data.user as any).password_hash, undefined);
  });

  it('2. PUT /api/auth/profile updates extended staff metadata and institutional dates (and creates profile row if missing)', async () => {
    const res = await server.request('/api/auth/profile', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        full_name: 'Mrs. Synthetic Class Teacher',
        phone_number: '+94 77 555 8899',
        designation: 'Senior Teacher (SLTS 2-I)',
        qualifications: 'B.Sc. (Hons), PGDE',
        joined_date: '2021-02-15',
        date_of_birth: '1991-06-20',
        address: '45 Main Street, Kattankudy',
        emergency_contact_name: 'Mr. A. R. Rahman',
        emergency_contact_phone: '+94 71 222 3344',
        description: 'Grade 8-A Class Teacher & Science Club Coordinator'
      })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.user.full_name, 'Mrs. Synthetic Class Teacher');
    assert.ok(data.user.staff_profile);
    assert.equal(data.user.staff_profile.designation, 'Senior Teacher (SLTS 2-I)');
    assert.equal(data.user.staff_profile.qualifications, 'B.Sc. (Hons), PGDE');
    assert.equal(data.user.staff_profile.joined_date, '2021-02-15');
    assert.equal(data.user.staff_profile.date_of_birth, '1991-06-20');
    assert.equal(data.user.staff_profile.address, '45 Main Street, Kattankudy');
    assert.equal(data.user.staff_profile.emergency_contact_name, 'Mr. A. R. Rahman');
    assert.equal(data.user.staff_profile.emergency_contact_phone, '+94 71 222 3344');
    assert.ok(data.user.staff_profile.updated_at);
  });

  it('3. PUT /api/auth/profile rejects invalid civil dates, future date of birth, or malformed phone numbers (400)', async () => {
    const badDateRes = await server.request('/api/auth/profile', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        full_name: 'Teacher Name',
        joined_date: '2024-02-30'
      })
    });
    assert.equal(badDateRes.status, 400);

    const futureDobRes = await server.request('/api/auth/profile', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        full_name: 'Teacher Name',
        date_of_birth: '2099-01-01'
      })
    });
    assert.equal(futureDobRes.status, 400);

    const badPhoneRes = await server.request('/api/auth/profile', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        full_name: 'Teacher Name',
        emergency_contact_phone: '123'
      })
    });
    assert.equal(badPhoneRes.status, 400);
  });

  it('4. PUT /api/auth/email enforces confirmation and password verification, updates email_updated_at, and rotates token_version', async () => {
    // Mismatched confirmEmail -> 400
    const mismatchRes = await server.request('/api/auth/email', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        newEmail: 'teacher.new@kcc.local',
        confirmEmail: 'different@kcc.local',
        currentPassword: fixtures.classTeacher.password
      })
    });
    assert.equal(mismatchRes.status, 400);

    // Wrong password -> 400
    const wrongPassRes = await server.request('/api/auth/email', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        newEmail: 'teacher.new@kcc.local',
        confirmEmail: 'teacher.new@kcc.local',
        currentPassword: 'WrongPassword!'
      })
    });
    assert.equal(wrongPassRes.status, 400);

    // Duplicate email -> 409
    const adminRow = db.prepare('SELECT contact_email as email FROM staff WHERE id = ?').get(fixtures.adminUser.id) as { email: string };
    const dupRes = await server.request('/api/auth/email', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        newEmail: adminRow.email,
        confirmEmail: adminRow.email,
        currentPassword: fixtures.classTeacher.password
      })
    });
    assert.equal(dupRes.status, 409);

    // Valid update -> 200 with rotated token & email_updated_at
    const okRes = await server.request('/api/auth/email', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        newEmail: 'teacher.updated@kcc.local',
        confirmEmail: 'teacher.updated@kcc.local',
        currentPassword: fixtures.classTeacher.password
      })
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.success, true);
    assert.equal(okData.user.email, 'teacher.updated@kcc.local');
    assert.ok(okData.user.email_updated_at);
    assert.ok(okData.token);

    // Old token must now be invalidated (401)
    const oldTokCheck = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(oldTokCheck.status, 401);

    // Renewed token works (200)
    teacherToken = okData.token;
    const newTokCheck = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(newTokCheck.status, 200);
    const meAfterEmail = await newTokCheck.json();
    assert.ok(meAfterEmail.user.recent_activity.some((e: any) => e.action === 'USER_EMAIL_CHANGE'));
  });

  it('5. PUT /api/auth/change-password rejects reusing current password and records password_changed_at', async () => {
    const reuseRes = await server.request('/api/auth/change-password', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        currentPassword: fixtures.classTeacher.password,
        newPassword: fixtures.classTeacher.password
      })
    });
    assert.equal(reuseRes.status, 400);

    const okRes = await server.request('/api/auth/change-password', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        currentPassword: fixtures.classTeacher.password,
        newPassword: 'UpdatedStaffPass2026!'
      })
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.success, true);
    assert.ok(okData.user.password_changed_at);
    assert.ok(okData.user.recent_activity.some((e: any) => e.action === 'PASSWORD_CHANGE'));
    teacherToken = okData.token;
  });

  it('6. Admin Staff Directory and System Backup include updated staff metadata and meta dates', async () => {
    const staffRes = await server.request('/api/admin/teachers', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(staffRes.status, 200);
    const staffData = await staffRes.json();
    const updatedTeacher = staffData.staff.find((s: any) => s.id === fixtures.classTeacher.id);
    assert.ok(updatedTeacher);
    assert.equal(updatedTeacher.designation, 'Senior Teacher (SLTS 2-I)');
    assert.equal(updatedTeacher.joined_date, '2021-02-15');
    assert.ok(updatedTeacher.password_changed_at);
    assert.ok(updatedTeacher.email_updated_at);

    const backupRes = await server.request('/api/admin/backup', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(backupRes.status, 200);
    const backup = await backupRes.json();
    const backedTeacher = backup.data.users.find((u: any) => u.id === fixtures.classTeacher.id);
    assert.ok(backedTeacher.password_changed_at);
    assert.ok(backedTeacher.email_updated_at);
    assert.equal(backedTeacher.password_hash, undefined);
  });
});
