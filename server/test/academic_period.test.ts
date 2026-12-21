import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { closeDatabase, db } from '../src/db/database.js';

describe('Academic Period Configuration API & Integrity Tests', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let adminToken: string;
  let teacherToken: string;

  before(async () => {
    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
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
  });

  after(async () => {
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('1. Enforces RBAC: authenticated staff can read, non-admins get 403 on write', async () => {
    const readRes = await server.request('/api/admin/settings/academic-period', {
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(readRes.status, 200);
    const readBody = await readRes.json();
    assert.ok(Array.isArray(readBody.years) && readBody.years.length >= 1);
    assert.ok(readBody.currentYear);

    const writeRes = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: readBody.currentYear.id,
        start_date: '2026-02-01',
        end_date: '2026-11-30'
      })
    });
    assert.equal(writeRes.status, 403);
  });

  it('2. Rejects invalid dates, reversed ranges, and overlapping academic periods', async () => {
    const readRes = await server.request('/api/admin/settings/academic-period', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const currentYear = (await readRes.json()).currentYear;

    const badDate = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: currentYear.id,
        start_date: '2026-02-30',
        end_date: '2026-12-01'
      })
    });
    assert.equal(badDate.status, 400);

    const reversed = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: currentYear.id,
        start_date: '2026-10-01',
        end_date: '2026-05-01'
      })
    });
    assert.equal(reversed.status, 400);

    // Create 2027 cleanly first
    const create2027 = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: '2027',
        start_date: '2027-01-04',
        end_date: '2027-12-10'
      })
    });
    assert.equal(create2027.status, 201);
    const created2027Body = await create2027.json();
    assert.equal(created2027Body.year.is_current, 0);

    // Attempt to expand 2026 to overlap into 2027
    const overlap = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: currentYear.id,
        start_date: '2026-01-01',
        end_date: '2027-02-01'
      })
    });
    assert.equal(overlap.status, 409);
    const overlapBody = await overlap.json();
    assert.equal(overlapBody.code, 'ACADEMIC_PERIOD_OVERLAP');
  });

  it('3. Guards recorded attendance sessions outside shrunk bounds unless explicitly confirmed, then enforces new attendance bounds', async () => {
    const readRes = await server.request('/api/admin/settings/academic-period', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const currentYear = (await readRes.json()).currentYear;

    // Record a session on 2026-01-15 inside testClassA
    const rosterRes = await server.request(
      `/api/attendance/session?classId=${fixtures.testClassA.id}&date=2026-01-15`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(rosterRes.status, 200);
    const rosterBody = await rosterRes.json();

    const saveAtt = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        classId: fixtures.testClassA.id,
        date: '2026-01-15',
        mode: 'draft',
        baseRevision: rosterBody.serverRevision,
        rosterFingerprint: rosterBody.rosterFingerprint,
        clientMutationId: crypto.randomUUID(),
        records: [{ student_id: fixtures.studentA.id, status: 'present', remarks: null }]
      })
    });
    assert.equal(saveAtt.status, 200);

    // Shrinking start_date to 2026-02-01 without confirmation must return 409 warning
    const shrinkBlocked = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: currentYear.id,
        start_date: '2026-02-01',
        end_date: '2026-12-15'
      })
    });
    assert.equal(shrinkBlocked.status, 409);
    const blockedBody = await shrinkBlocked.json();
    assert.equal(blockedBody.code, 'ATTENDANCE_OUTSIDE_PROPOSED_PERIOD');
    assert.equal(blockedBody.details.count, 1);
    assert.equal(blockedBody.details.minDate, '2026-01-15');

    // Re-submitting with confirmOutOfBoundsAttendance: true succeeds without deleting history
    const shrinkConfirmed = await server.request('/api/admin/settings/academic-period', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: currentYear.id,
        start_date: '2026-02-01',
        end_date: '2026-12-15',
        confirmOutOfBoundsAttendance: true
      })
    });
    assert.equal(shrinkConfirmed.status, 200);

    // Historical Jan 15 session still exists in DB
    const sessionStillExists = db
      .prepare('SELECT id FROM attendance_sessions WHERE class_id = ? AND date = ?')
      .get(fixtures.testClassA.id, '2026-01-15');
    assert.ok(sessionStillExists, 'Historical attendance session must not be deleted');

    // New attendance submission on 2026-01-20 now fails with DATE_OUTSIDE_ACADEMIC_YEAR
    const outRes = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        classId: fixtures.testClassA.id,
        date: '2026-01-20',
        mode: 'draft',
        baseRevision: 0,
        rosterFingerprint: rosterBody.rosterFingerprint,
        clientMutationId: crypto.randomUUID(),
        records: [{ student_id: fixtures.studentA.id, status: 'present', remarks: null }]
      })
    });
    assert.equal(outRes.status, 422);
    assert.equal((await outRes.json()).code, 'DATE_OUTSIDE_ACADEMIC_YEAR');

    // Audit log recorded UPDATE_ACADEMIC_PERIOD
    const auditRow = db
      .prepare("SELECT action, entity_type FROM audit_logs WHERE action = 'UPDATE_ACADEMIC_PERIOD' ORDER BY id DESC LIMIT 1")
      .get() as { action: string; entity_type: string } | undefined;
    assert.equal(auditRow?.entity_type, 'academic_years');
  });
});
