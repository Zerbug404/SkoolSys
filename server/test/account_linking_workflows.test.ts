import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';
import { setGoogleTokenVerifierForTest } from '../src/services/googleAuthService.js';
import { getColomboCivilDate } from '../src/utils/dateUtils.js';

describe('Staff Account Linking: 1:N Multi-Account, Explicit Replace, Revoke, Race Safety & CLI Bootstrap', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let superAdminToken: string;
  let adminToken: string;
  let staff142Id: number;
  let accountAId: number;
  let linkAId: number;
  let tokenA: string;
  let accountBId: number;
  let linkBId: number;
  let tokenB: string;
  let accountCId: number;
  let reqCId: number;
  let savedEnv: Record<string, string | undefined> = {};

  function restoreEnv() {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  async function googleLoginAndRequestAccess(claims: {
    sub: string;
    email: string;
    name: string;
    staffRef?: string;
  }) {
    const chRes = await server.request('/api/auth/google/challenge');
    assert.equal(chRes.status, 200);
    const cookie = chRes.headers.get('set-cookie')?.split(';')[0] || '';
    const { nonce } = await chRes.json();
    const credential = `cred:${claims.sub}:${nonce}`;

    setGoogleTokenVerifierForTest({
      async verifyIdToken(_idToken, expectedAudience) {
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

    const loginRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: { credential }
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.equal(loginBody.sessionType, 'restricted');

    const reqRes = await server.request('/api/auth/access-requests', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginBody.token}` },
      body: { fullName: claims.name, staffReference: claims.staffRef || 'STF-142' }
    });
    assert.equal(reqRes.status, 201);
    const reqBody = await reqRes.json();
    return {
      restrictedToken: loginBody.token as string,
      accountId: loginBody.access.accountId as number,
      requestId: reqBody.access.latestRequest.id as number
    };
  }

  async function googleReLogin(claims: { sub: string; email: string; name: string }) {
    const chRes = await server.request('/api/auth/google/challenge');
    const cookie = chRes.headers.get('set-cookie')?.split(';')[0] || '';
    const { nonce } = await chRes.json();
    setGoogleTokenVerifierForTest({
      async verifyIdToken(_idToken, expectedAudience) {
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
      body: { credential: `re:${claims.sub}:${nonce}` }
    });
  }

  before(async () => {
    savedEnv = {
      GOOGLE_LOGIN_ENABLED: process.env.GOOGLE_LOGIN_ENABLED,
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      LEGACY_PASSWORD_LOGIN_ENABLED: process.env.LEGACY_PASSWORD_LOGIN_ENABLED
    };

    process.env.GOOGLE_LOGIN_ENABLED = 'true';
    process.env.GOOGLE_CLIENT_ID = 'linking-test-client.apps.googleusercontent.com';
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'true';

    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    const saLogin = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.superAdminUser.username, password: fixtures.superAdminUser.password }
    });
    assert.equal(saLogin.status, 200);
    superAdminToken = (await saLogin.json()).token;

    const admLogin = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.adminUser.username, password: fixtures.adminUser.password }
    });
    assert.equal(admLogin.status, 200);
    adminToken = (await admLogin.json()).token;

    // Create credential-free Staff STF-142 assigned to Class A (reuses existing enrollment of studentA)
    const createRes = await server.request('/api/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        full_name: 'Mr. Multi Device Teacher',
        staff_id: 'STF-142',
        email: 'stf142@kcc.lk',
        role: 'teacher',
        classIds: [fixtures.testClassA.id]
      }
    });
    assert.equal(createRes.status, 201);
    staff142Id = (await createRes.json()).staff.id;
  });

  after(async () => {
    setGoogleTokenVerifierForTest(null);
    restoreEnv();
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('allows credential-free CSV staff import with no email and immediate class assignment', async () => {
    const csvContent = [
      'full_name,staff_id,email,role',
      '"M. N. No Email Teacher","STF-NOEMAIL","","class_teacher"'
    ].join('\r\n');

    const importRes = await server.request('/api/admin/staff/import', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvData: csvContent, mode: 'commit' }
    });
    assert.equal(importRes.status, 200);

    const noEmailStaff = db
      .prepare("SELECT s.* FROM staff s JOIN staff_profiles sp ON sp.user_id = s.id WHERE sp.staff_id = 'STF-NOEMAIL'")
      .get() as any;
    assert.ok(noEmailStaff);
    assert.equal(noEmailStaff.is_active, 1);
    assert.equal(noEmailStaff.contact_email, null);
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM staff_account_links WHERE staff_id = ?').get(noEmailStaff.id) as any).c,
      0
    );

    const assignRes = await server.request(`/api/academic/classes/${fixtures.testClassB.id}/teachers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { teacherId: noEmailStaff.id }
    });
    assert.equal(assignRes.status, 200);
  });

  it('links two Google accounts (A & B) to Staff 142 with separate attribution & handles concurrent approval race safely', async () => {
    // Account A submits request and suffers concurrent approval race
    const accA = await googleLoginAndRequestAccess({
      sub: 'sub-stf142-a',
      email: 'phoneA.teacher@gmail.com',
      name: 'Teacher Phone A'
    });
    accountAId = accA.accountId;

    const [res1, res2] = await Promise.all([
      server.request(`/api/admin/access-requests/${accA.requestId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { staffId: staff142Id, mode: 'add' }
      }),
      server.request(`/api/admin/access-requests/${accA.requestId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { staffId: staff142Id, mode: 'add' }
      })
    ]);
    const statuses = [res1.status, res2.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 409], 'Concurrent approval race must permit one 200 and reject second with 409');

    const okBodyA = res1.status === 200 ? await res1.json() : await res2.json();
    linkAId = okBodyA.linkId;

    // Activate Account A restricted token -> school session
    const actA = await server.request('/api/auth/activate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accA.restrictedToken}` }
    });
    assert.equal(actA.status, 200);
    const actABody = await actA.json();
    tokenA = actABody.token;
    assert.equal(actABody.user.id, staff142Id);
    assert.equal(actABody.user.accountId, accountAId);
    assert.equal(actABody.user.linkId, linkAId);

    // Account B links to SAME Staff 142 (mode: 'add')
    const accB = await googleLoginAndRequestAccess({
      sub: 'sub-stf142-b',
      email: 'laptopB.teacher@gmail.com',
      name: 'Teacher Laptop B'
    });
    accountBId = accB.accountId;

    const approveB = await server.request(`/api/admin/access-requests/${accB.requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: staff142Id, mode: 'add' }
    });
    assert.equal(approveB.status, 200);
    linkBId = (await approveB.json()).linkId;

    const actB = await server.request('/api/auth/activate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accB.restrictedToken}` }
    });
    assert.equal(actB.status, 200);
    tokenB = (await actB.json()).token;

    // Account A marks draft attendance for today; Account B updates it -> distinct acting_account_id recorded
    const attendanceDate = getColomboCivilDate();
    const sesGetA = await server.request(`/api/attendance/session?classId=${fixtures.testClassA.id}&date=${attendanceDate}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(sesGetA.status, 200);
    const { serverRevision: rev0, rosterFingerprint: fp0 } = await sesGetA.json();

    const markA = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        classId: fixtures.testClassA.id,
        date: attendanceDate,
        mode: 'draft',
        baseRevision: rev0,
        clientMutationId: '11111111-1111-4111-8111-111111111111',
        rosterFingerprint: fp0,
        records: [{ student_id: fixtures.studentA.id, status: 'present' }]
      }
    });
    assert.equal(markA.status, 200);
    const markAData = await markA.json();
    const sessAfterA = db.prepare('SELECT taken_by_user_id, taken_by_account_id FROM attendance_sessions WHERE id = ?').get(markAData.sessionId) as any;
    assert.equal(sessAfterA.taken_by_user_id, staff142Id);
    assert.equal(sessAfterA.taken_by_account_id, accountAId);

    const markB = await server.request('/api/attendance/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {
        classId: fixtures.testClassA.id,
        date: attendanceDate,
        mode: 'submitted',
        baseRevision: markAData.revision,
        clientMutationId: '22222222-2222-4222-8222-222222222222',
        rosterFingerprint: fp0,
        records: [{ student_id: fixtures.studentA.id, status: 'late', remarks: 'Submitted from B' }]
      }
    });
    assert.equal(markB.status, 200);
    const sessAfterB = db.prepare('SELECT taken_by_user_id, taken_by_account_id FROM attendance_sessions WHERE id = ?').get(markAData.sessionId) as any;
    assert.equal(sessAfterB.taken_by_user_id, staff142Id);
    assert.equal(sessAfterB.taken_by_account_id, accountBId);
  });

  it('explicit replace terminates old link immediately while preserving sibling link & rolling back invalid replace cleanly', async () => {
    const accC = await googleLoginAndRequestAccess({
      sub: 'sub-stf142-c',
      email: 'newphoneC.teacher@gmail.com',
      name: 'Teacher Phone C'
    });
    accountCId = accC.accountId;
    reqCId = accC.requestId;

    // Invalid oldLinkId fails cleanly and preserves Account A active
    const badReplace = await server.request(`/api/admin/access-requests/${reqCId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: staff142Id, mode: 'replace', oldLinkId: 999999 }
    });
    assert.ok([404, 409].includes(badReplace.status), `Invalid replace target must fail cleanly (got ${badReplace.status})`);

    const stillWorksA = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(stillWorksA.status, 200, 'Failed replace must preserve Account A link');

    // Valid replace targeting linkAId succeeds -> terminates A, activates C, preserves sibling B
    const goodReplace = await server.request(`/api/admin/access-requests/${reqCId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: staff142Id, mode: 'replace', oldLinkId: linkAId }
    });
    assert.equal(goodReplace.status, 200);

    const oldLinkRow = db.prepare('SELECT ended_at, end_reason FROM staff_account_links WHERE id = ?').get(linkAId) as any;
    assert.ok(oldLinkRow.ended_at);
    assert.match(oldLinkRow.end_reason, /^Replaced by account/i);

    // Account A old token immediately fails 401
    const revokedMeA = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(revokedMeA.status, 401);

    // Account B sibling link keeps working 200
    const worksB = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(worksB.status, 200);

    // Account C works cleanly
    const actC = await server.request('/api/auth/activate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accC.restrictedToken}` }
    });
    assert.equal(actC.status, 200);
    const tokenC = (await actC.json()).token;
    const worksC = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenC}` } });
    assert.equal(worksC.status, 200);

    // Replaced account A stays revoked until explicitly restored by an admin
    const aReLogin = await googleReLogin({
      sub: 'sub-stf142-a',
      email: 'phoneA.teacher@gmail.com',
      name: 'Teacher Phone A'
    });
    assert.equal(aReLogin.status, 200);
    const aReBody = await aReLogin.json();
    assert.equal(aReBody.sessionType, 'restricted');
    assert.equal(aReBody.access.accountStatus, 'revoked');

    const restoreA = await server.request(`/api/admin/user-accounts/${accountAId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Device recovered after audit' }
    });
    assert.equal(restoreA.status, 200);

    const aAfterRestore = await googleReLogin({
      sub: 'sub-stf142-a',
      email: 'phoneA.teacher@gmail.com',
      name: 'Teacher Phone A'
    });
    assert.equal(aAfterRestore.status, 200);
    const aAfterBody = await aAfterRestore.json();
    assert.equal(aAfterBody.sessionType, 'restricted');
    assert.equal(aAfterBody.access.accountStatus, 'unlinked');
  });

  it('deactivating staff blocks all linked accounts and reactivation never revives old tokens', async () => {
    const preDeactivateMe = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(preDeactivateMe.status, 200);

    const delRes = await server.request(`/api/admin/staff/${staff142Id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(delRes.status, 200);

    const blockedAfterDeact = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(blockedAfterDeact.status, 401);

    // Reactivating staff does NOT revive old tokenB (token_version incremented!)
    const reactivateRes = await server.request(`/api/admin/staff/${staff142Id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { is_active: 1 }
    });
    assert.equal(reactivateRes.status, 200);

    const oldTokenStillDead = await server.request('/api/auth/me', { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(oldTokenStillDead.status, 401, 'Old JWT issued before staff deactivation must stay invalidated after reactivation');

    // Fresh Google sign-in succeeds for B now that staff is active again
    const freshB = await googleReLogin({
      sub: 'sub-stf142-b',
      email: 'laptopB.teacher@gmail.com',
      name: 'Teacher Laptop B'
    });
    assert.equal(freshB.status, 200);
    const freshBBody = await freshB.json();
    assert.equal(freshBBody.sessionType, 'school');
    tokenB = freshBBody.token;
  });

  it('protects last functioning admin from revocation and exercises revoke -> restore -> re-request lifecycle', async () => {
    // Link Google account to primary admin via Super Admin, then revoke & restore
    const gAdm = await googleLoginAndRequestAccess({
      sub: 'sub-admin-extra',
      email: 'principal.extra@gmail.com',
      name: 'Principal Extra',
      staffRef: 'ADM-NEW'
    });
    const saStaffId = fixtures.superAdminUser.id;

    // Regular admin cannot link to Super Admin
    const adminLinkSa = await server.request(`/api/admin/access-requests/${gAdm.requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: saStaffId, mode: 'add' }
    });
    assert.equal(adminLinkSa.status, 403);

    // Super Admin links gAdm to primary admin
    const saLinkAdm = await server.request(`/api/admin/access-requests/${gAdm.requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: { staffId: fixtures.adminUser.id, mode: 'add' }
    });
    assert.equal(saLinkAdm.status, 200);

    // Cannot revoke the sole functioning legacy/google credential if no other active functioning admin remains:
    // Suspend extra linked account first so admin's original legacy account is the sole remaining functioning link for adminUser
    const revExtra = await server.request(`/api/admin/user-accounts/${gAdm.accountId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: { reason: 'Remove secondary admin device' }
    });
    assert.equal(revExtra.status, 200);

    // Restoring moves revoked account back to unlinked (still restricted, not school access)
    const restoreExtra = await server.request(`/api/admin/user-accounts/${gAdm.accountId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: { reason: 'Verified lost device replaced' }
    });
    assert.equal(restoreExtra.status, 200);

    const restoredLogin = await googleReLogin({
      sub: 'sub-admin-extra',
      email: 'principal.extra@gmail.com',
      name: 'Principal Extra'
    });
    const restoredBody = await restoredLogin.json();
    assert.equal(restoredBody.sessionType, 'restricted');
    assert.equal(restoredBody.access.accountStatus, 'unlinked');

    // Revoking the ONLY remaining active admin account on the last admin fails 409!
    const soleAdminAccount = db
      .prepare('SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL LIMIT 1')
      .get(fixtures.adminUser.id) as { account_id: number };
    const blockLastAdmin = await server.request(`/api/admin/user-accounts/${soleAdminAccount.account_id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: { reason: 'Should fail on last admin' }
    });
    assert.equal(blockLastAdmin.status, 409);
  });

  it('operator CLI bootstrap_google_admin.ts links initial Google admin cleanly and enforces duplicate guard', async () => {
    const reqBootstrap = await googleLoginAndRequestAccess({
      sub: 'sub-cli-bootstrap-admin',
      email: 'principal.bootstrap@gmail.com',
      name: 'Principal CLI Bootstrap',
      staffRef: 'ADM-CLI'
    });

    const require = createRequire(import.meta.url);
    const tsxCli = path.join(path.dirname(require.resolve('tsx')), 'cli.mjs');
    const scriptPath = path.resolve(import.meta.dirname, '../src/scripts/bootstrap_google_admin.ts');

    const cliEnv = { ...process.env, NODE_ENV: 'development', DB_PATH: fixtures.dbPath };
    delete (cliEnv as any).NODE_TEST_CONTEXT;

    const output = execFileSync(
      process.execPath,
      [
        tsxCli,
        scriptPath,
        '--db-path',
        fixtures.dbPath,
        '--request-id',
        String(reqBootstrap.requestId),
        '--staff-id',
        String(fixtures.adminUser.id),
        '--confirm-identity',
        '--reason',
        'Verified principal workstation setup'
      ],
      {
        cwd: path.resolve(import.meta.dirname, '../..'),
        env: cliEnv,
        encoding: 'utf8'
      }
    );
    assert.match(output, /bootstrapped successfully/i);

    // Bootstrap now blocks a second run without --allow-additional
    const secondReq = await googleLoginAndRequestAccess({
      sub: 'sub-cli-second-admin',
      email: 'second.bootstrap@gmail.com',
      name: 'Second CLI Attempt',
      staffRef: 'ADM-CLI-2'
    });
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [
          tsxCli,
          scriptPath,
          '--db-path',
          fixtures.dbPath,
          '--request-id',
          String(secondReq.requestId),
          '--staff-id',
          String(fixtures.adminUser.id),
          '--confirm-identity'
        ],
        {
          cwd: path.resolve(import.meta.dirname, '../..'),
          env: cliEnv,
          encoding: 'utf8',
          stdio: 'pipe'
        }
      );
    });

    // Newly bootstrapped Google admin signs in directly to school session
    const bootLogin = await googleReLogin({
      sub: 'sub-cli-bootstrap-admin',
      email: 'principal.bootstrap@gmail.com',
      name: 'Principal CLI Bootstrap'
    });
    assert.equal(bootLogin.status, 200);
    const bootBody = await bootLogin.json();
    assert.equal(bootBody.sessionType, 'school');
    assert.equal(bootBody.user.id, fixtures.adminUser.id);
    assert.equal(bootBody.user.role, 'admin');
  });
});
