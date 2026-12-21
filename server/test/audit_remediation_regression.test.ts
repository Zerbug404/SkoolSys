import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';

describe('Audit Remediation Regression Tests', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let adminToken: string;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    const adminLogin = await server.request('/api/auth/login', {
      method: 'POST',
      body: {
        username: fixtures.adminUser.username,
        password: fixtures.adminUser.password
      }
    });
    adminToken = (await adminLogin.json()).token;
  });

  after(async () => {
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('1. GET /api/admin/backup succeeds and excludes password_hash and token_version', async () => {
    const res = await server.request('/api/admin/backup', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.data, 'Backup must include data object');
    assert.ok(Array.isArray(body.data.users), 'Backup must include users array');
    assert.ok(body.data.users.length > 0);
    for (const u of body.data.users) {
      assert.equal('password_hash' in u, false, 'password_hash must not be exported');
      assert.equal('token_version' in u, false, 'token_version must not be exported');
    }
    assert.ok(Array.isArray(body.data.timetable_settings), 'Backup must include timetable_settings');
  });

  it('2. CORS blocks untrusted origins and helmet sets security headers', async () => {
    const allowedRes = await server.request('/api/health', {
      headers: { Origin: 'http://localhost:5173' }
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const blockedRes = await server.request('/api/health', {
      headers: { Origin: 'https://untrusted.example.com' }
    });
    assert.equal(blockedRes.status, 403);
  });

  it('3. Classroom status history isolates classId=1 from classId=10 and validates date/period', async () => {
    // Seed an audit log for classId=10 and classId=1
    db.prepare(`
      INSERT INTO audit_logs (user_id, username, action, entity_type, entity_id, details)
      VALUES (?, ?, 'CLASSROOM_STATUS_RECORD', 'classroom_period_statuses', '999', ?)
    `).run(
      fixtures.adminUser.id,
      fixtures.adminUser.username,
      JSON.stringify({ classId: 10, schoolDate: '2026-10-18', periodNumber: 1, newStatus: 'teaching' })
    );

    const res = await server.request(
      `/api/classroom-status/history?classId=${fixtures.testClassA.id}&date=2026-10-18&period=1`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    const leaked = (body.logs || []).some((l: any) => l.parsedDetails?.classId === 10);
    assert.equal(leaked, false, 'History for classId=1 must never include classId=10');

    const badDateRes = await server.request(
      `/api/classroom-status/history?classId=${fixtures.testClassA.id}&date=not-a-date`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(badDateRes.status, 400);
  });

  it('4. Legacy /auth/register is retired (410) and Staff Directory stores +94 phone numbers without formula-prefix corruption', async () => {
    const retiredRes = await server.request('/api/auth/register', {
      method: 'POST',
      body: {
        full_name: 'A. M. Test Teacher',
        staff_id: 'STF-909',
        email: 'stf909@kcc.lk'
      }
    });
    assert.equal(retiredRes.status, 410);

    const res = await server.request('/api/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        full_name: 'A. M. Test Teacher',
        staff_id: 'STF-909',
        email: 'stf909@kcc.lk',
        phone_number: '+94 77 123 4567',
        description: 'Mathematics Teacher',
        role: 'teacher'
      }
    });
    assert.equal(res.status, 201);
    const profile = db
      .prepare("SELECT phone_number FROM staff_profiles WHERE staff_id = 'STF-909'")
      .get() as { phone_number: string };
    assert.equal(profile.phone_number, '+94 77 123 4567');
  });

  it('5. POST /api/students rolls back atomically on nonexistent class_id', async () => {
    const beforeCount = (db.prepare('SELECT COUNT(*) as c FROM students').get() as { c: number }).c;

    const res = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        admission_no: '99887',
        full_name: 'Rollback Test Pupil',
        name_with_initials: 'R.T. Pupil',
        dob: '2012-03-10',
        gender: 'Male',
        address: '10 Main St',
        guardian_name: 'Parent Test',
        guardian_relation: 'Father',
        guardian_phone: '0771234567',
        class_id: 999999
      }
    });

    assert.equal(res.status, 404);
    const afterCount = (db.prepare('SELECT COUNT(*) as c FROM students').get() as { c: number }).c;
    assert.equal(afterCount, beforeCount, 'No orphaned student row should remain after failed enrollment');
  });

  it('M03: the subject catalogue supports shared, exact-grade and grade-range filters', async () => {
    const insert = db.prepare('INSERT INTO subjects (code, name, grade_level) VALUES (?, ?, ?)');
    insert.run('QA-JUNIOR', 'Synthetic Junior', '6-9');
    insert.run('QA-SHARED', 'Synthetic Shared', 'All');
    insert.run('QA-SENIOR', 'Synthetic Senior', '12');
    const fetchSubjects = async (query: string) => {
      const response = await server.request('/api/academic/subjects' + query, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(response.status, 200);
      return (await response.json()).subjects.map((subject: any) => subject.code);
    };
    assert.deepEqual((await fetchSubjects('?gradeLevel=8')).filter((code: string) => code.startsWith('QA-')).sort(),
      ['QA-JUNIOR', 'QA-SHARED']);
    assert.deepEqual((await fetchSubjects('?gradeLevel=12')).filter((code: string) => code.startsWith('QA-')).sort(),
      ['QA-SENIOR', 'QA-SHARED']);
    assert.ok((await fetchSubjects('')).includes('QA-SENIOR'));
    assert.deepEqual(await fetchSubjects('?gradeLevel=99'), []);
  });

  it('6. Validation guards prevent unhandled 500s on subjects, assignments, and dashboard date', async () => {
    const dupSubj = await server.request('/api/academic/subjects', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { code: 'MATH101', name: 'Math One' }
    });
    assert.equal(dupSubj.status, 201);

    const dupSubj2 = await server.request('/api/academic/subjects', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { code: 'math101', name: 'Math Duplicate' }
    });
    assert.equal(dupSubj2.status, 409);

    const badAssign = await server.request('/api/admin/assignments', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        teacher_id: fixtures.classTeacher.id,
        class_id: fixtures.testClassA.id,
        assignment_type: 'invalid_type'
      }
    });
    assert.equal(badAssign.status, 400);

    const badDashDate = await server.request('/api/academic/dashboard-summary?date=2026-99-99', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(badDashDate.status, 400);
  });
});
