import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupIsolatedTestDb, teardownIsolatedTestDb, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';
import { db, closeDatabase } from '../src/db/database.js';
import { setGoogleTokenVerifierForTest } from '../src/services/googleAuthService.js';

describe('Google OIDC Verification, Nonce Replay, Restricted Tokens & Cutover Security', () => {
  let fixtures: TestFixtureData;
  let server: TestServerInstance;
  let adminToken: string;
  let savedEnv: Record<string, string | undefined> = {};

  function restoreEnv() {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }

  async function fetchChallenge() {
    const chRes = await server.request('/api/auth/google/challenge');
    assert.equal(chRes.status, 200);
    const cookie = chRes.headers.get('set-cookie')?.split(';')[0] || '';
    assert.ok(cookie.includes('skoolsys_google_challenge='), 'Challenge must set HttpOnly cookie');
    const { nonce } = await chRes.json();
    return { nonce, cookie };
  }

  function mockValidClaims(claims: { sub: string; email: string; name: string; nonce: string }) {
    setGoogleTokenVerifierForTest({
      async verifyIdToken(_idToken, expectedAudience) {
        return {
          sub: claims.sub,
          email: claims.email,
          email_verified: true,
          name: claims.name,
          nonce: claims.nonce,
          aud: expectedAudience,
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });
  }

  before(async () => {
    savedEnv = {
      GOOGLE_LOGIN_ENABLED: process.env.GOOGLE_LOGIN_ENABLED,
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      LEGACY_PASSWORD_LOGIN_ENABLED: process.env.LEGACY_PASSWORD_LOGIN_ENABLED,
      LEGACY_ADMIN_RECOVERY_ENABLED: process.env.LEGACY_ADMIN_RECOVERY_ENABLED,
      APP_ORIGIN: process.env.APP_ORIGIN
    };

    process.env.GOOGLE_LOGIN_ENABLED = 'true';
    process.env.GOOGLE_CLIENT_ID = 'google-test-client.apps.googleusercontent.com';
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'true';
    process.env.LEGACY_ADMIN_RECOVERY_ENABLED = 'false';
    process.env.APP_ORIGIN = 'http://localhost:5173';

    fixtures = setupIsolatedTestDb();
    process.env.DB_PATH = fixtures.dbPath;
    process.env.NODE_ENV = 'test';
    server = await startTestServer();

    const adminLogin = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.adminUser.username, password: fixtures.adminUser.password }
    });
    assert.equal(adminLogin.status, 200);
    adminToken = (await adminLogin.json()).token;
  });

  after(async () => {
    setGoogleTokenVerifierForTest(null);
    restoreEnv();
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('rejects wrong Origin, missing cookie, wrong aud/iss, expired exp, unverified email, wrong nonce & replay attempts', async () => {
    // 1. Disallowed Origin rejected cleanly
    const { nonce, cookie } = await fetchChallenge();
    const evilOriginRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://phishing.example.com' },
      body: { credential: 'fake-token' }
    });
    assert.equal(evilOriginRes.status, 403);

    // 2. Missing challenge cookie rejected
    mockValidClaims({ sub: 'sub-reject-cookie', email: 'reject@gmail.com', name: 'Reject Cookie', nonce });
    const noCookieRes = await server.request('/api/auth/google', {
      method: 'POST',
      body: { credential: 'token-no-cookie' }
    });
    assert.equal(noCookieRes.status, 401);

    // 3. Unverified Google email rejected with 403 without creating user_accounts
    const ch1 = await fetchChallenge();
    setGoogleTokenVerifierForTest({
      async verifyIdToken(_t, expectedAudience) {
        return {
          sub: 'sub-unverified-email',
          email: 'unverified@gmail.com',
          email_verified: false,
          name: 'Unverified User',
          nonce: ch1.nonce,
          aud: expectedAudience,
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });
    const unverifiedRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: ch1.cookie },
      body: { credential: 'tok-unverified' }
    });
    assert.equal(unverifiedRes.status, 403);
    assert.equal(
      (db.prepare("SELECT COUNT(*) as c FROM user_accounts WHERE provider_subject = 'sub-unverified-email'").get() as any).c,
      0
    );

    // 4a. Wrong nonce rejected
    const ch2 = await fetchChallenge();
    mockValidClaims({ sub: 'sub-wrong-nonce', email: 'wrongnonce@gmail.com', name: 'Wrong Nonce', nonce: 'different-nonce-value' });
    const wrongNonceRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: ch2.cookie },
      body: { credential: 'tok-wrong-nonce' }
    });
    assert.equal(wrongNonceRes.status, 401);

    // 4b. Wrong audience rejected
    const chAud = await fetchChallenge();
    setGoogleTokenVerifierForTest({
      async verifyIdToken() {
        return {
          sub: 'sub-wrong-aud',
          email: 'wrongaud@gmail.com',
          email_verified: true,
          name: 'Wrong Aud',
          nonce: chAud.nonce,
          aud: 'other-app.apps.googleusercontent.com',
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });
    const wrongAudRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: chAud.cookie },
      body: { credential: 'tok-wrong-aud' }
    });
    assert.equal(wrongAudRes.status, 401);

    // 4c. Wrong issuer rejected
    const chIss = await fetchChallenge();
    setGoogleTokenVerifierForTest({
      async verifyIdToken(_t, expectedAudience) {
        return {
          sub: 'sub-wrong-iss',
          email: 'wrongiss@gmail.com',
          email_verified: true,
          name: 'Wrong Iss',
          nonce: chIss.nonce,
          aud: expectedAudience,
          iss: 'https://evil-idp.example.com',
          exp: Math.floor(Date.now() / 1000) + 300
        };
      }
    });
    const wrongIssRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: chIss.cookie },
      body: { credential: 'tok-wrong-iss' }
    });
    assert.equal(wrongIssRes.status, 401);

    // 4d. Expired token rejected
    const chExp = await fetchChallenge();
    setGoogleTokenVerifierForTest({
      async verifyIdToken(_t, expectedAudience) {
        return {
          sub: 'sub-expired',
          email: 'expired@gmail.com',
          email_verified: true,
          name: 'Expired Tok',
          nonce: chExp.nonce,
          aud: expectedAudience,
          iss: 'https://accounts.google.com',
          exp: Math.floor(Date.now() / 1000) - 60
        };
      }
    });
    const expiredRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: chExp.cookie },
      body: { credential: 'tok-expired' }
    });
    assert.equal(expiredRes.status, 401);

    // 5. Challenge cannot be replayed after single consumption
    const ch3 = await fetchChallenge();
    mockValidClaims({ sub: 'sub-replay-check', email: 'replay.check@gmail.com', name: 'Replay Check', nonce: ch3.nonce });
    const firstUse = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: ch3.cookie },
      body: { credential: 'tok-valid-once' }
    });
    assert.equal(firstUse.status, 200);

    const replayUse = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: ch3.cookie },
      body: { credential: 'tok-valid-once' }
    });
    assert.equal(replayUse.status, 401, 'Replayed challenge nonce must fail');
  });

  it('never auto-links matching emails, strictly sandboxes restricted tokens, and preserves link across Google email changes', async () => {
    const teacherEmail = 'known.teacher@kcc.lk';
    const created = await server.request('/api/admin/staff', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { full_name: 'Ms. Nadiya Silva', staff_id: 'STF-NADIYA', email: teacherEmail, role: 'teacher' }
    });
    assert.equal(created.status, 201);
    const nadiyaStaffId = (await created.json()).staff.id;

    // Sign in with Google email matching Nadiya's contact_email -> MUST remain unlinked restricted session!
    const ch = await fetchChallenge();
    mockValidClaims({ sub: 'google-sub-nadiya-1', email: teacherEmail, name: 'Nadiya Silva', nonce: ch.nonce });
    const gRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: ch.cookie },
      body: { credential: 'tok-nadiya-1' }
    });
    assert.equal(gRes.status, 200);
    const gData = await gRes.json();
    assert.equal(gData.sessionType, 'restricted');
    assert.equal(gData.access.accountStatus, 'unlinked');
    const restrictedToken = gData.token;

    // Restricted token blocked from all school/admin/staff/attendance routes
    for (const [method, url] of [
      ['GET', '/api/students'],
      ['GET', '/api/attendance/session?classId=1&date=2026-05-18'],
      ['GET', '/api/admin/staff'],
      ['GET', '/api/admin/access-requests'],
      ['GET', '/api/academic/classes'],
      ['GET', '/api/classroom-status/overview'],
      ['GET', '/api/settings/school-profile'],
      ['GET', '/api/auth/me']
    ]) {
      const blocked = await server.request(url, {
        method,
        headers: { Authorization: `Bearer ${restrictedToken}` }
      });
      assert.equal(blocked.status, 401, `Restricted session must be rejected with 401 on ${method} ${url}`);
    }

    // Forbidden client fields on /api/auth/access-requests are rejected with 400
    for (const forbiddenField of ['role', 'staffId', 'selectedStaffId', 'status', 'accountId']) {
      const tamperedRes = await server.request('/api/auth/access-requests', {
        method: 'POST',
        headers: { Authorization: `Bearer ${restrictedToken}` },
        body: { fullName: 'Ms. Nadiya Silva', [forbiddenField]: 'tampered' }
      });
      assert.equal(tamperedRes.status, 400, `Forbidden field ${forbiddenField} must return 400`);
    }

    // Submit clean request & approve
    const reqRes = await server.request('/api/auth/access-requests', {
      method: 'POST',
      headers: { Authorization: `Bearer ${restrictedToken}` },
      body: { fullName: 'Ms. Nadiya Silva', staffReference: 'STF-NADIYA' }
    });
    assert.equal(reqRes.status, 201);
    const reqId = (await reqRes.json()).access.latestRequest.id;

    const approveRes = await server.request(`/api/admin/access-requests/${reqId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { staffId: nadiyaStaffId, mode: 'add' }
    });
    assert.equal(approveRes.status, 200);

    // Same Google `sub` signs in after Google email rename -> link preserved and email_snapshot updated
    const chRename = await fetchChallenge();
    mockValidClaims({
      sub: 'google-sub-nadiya-1',
      email: 'nadiya.updated@gmail.com',
      name: 'Nadiya Silva (Updated)',
      nonce: chRename.nonce
    });
    const renamedLogin = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: chRename.cookie },
      body: { credential: 'tok-nadiya-renamed' }
    });
    assert.equal(renamedLogin.status, 200);
    const renamedBody = await renamedLogin.json();
    assert.equal(renamedBody.sessionType, 'school');
    assert.equal(renamedBody.user.id, nadiyaStaffId);
    assert.equal(renamedBody.user.linked_accounts?.[0]?.email_snapshot, 'nadiya.updated@gmail.com');

    // Different `sub` claiming identical email creates separate unlinked account (never hijacks link)
    const chDiffSub = await fetchChallenge();
    mockValidClaims({
      sub: 'google-sub-imposter',
      email: 'nadiya.updated@gmail.com',
      name: 'Imposter Sub',
      nonce: chDiffSub.nonce
    });
    const diffSubRes = await server.request('/api/auth/google', {
      method: 'POST',
      headers: { Cookie: chDiffSub.cookie },
      body: { credential: 'tok-imposter' }
    });
    assert.equal(diffSubRes.status, 200);
    const diffSubBody = await diffSubRes.json();
    assert.equal(diffSubBody.sessionType, 'restricted');
    assert.equal(diffSubBody.access.accountStatus, 'unlinked');
  });

  it('enforces cutover mode and audited admin-only break-glass legacy recovery', async () => {
    process.env.LEGACY_PASSWORD_LOGIN_ENABLED = 'false';
    process.env.LEGACY_ADMIN_RECOVERY_ENABLED = 'false';

    const cfgRes1 = await server.request('/api/auth/config');
    const cfg1 = await cfgRes1.json();
    assert.equal(cfg1.googleEnabled, true);
    assert.equal(cfg1.legacyLoginEnabled, false);
    assert.equal(cfg1.legacyAdminRecoveryEnabled, false);

    // Ordinary password login blocked for both teachers and admins
    const teacherBlocked = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.classTeacher.username, password: fixtures.classTeacher.password }
    });
    assert.equal(teacherBlocked.status, 410);

    const adminBlocked = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.adminUser.username, password: fixtures.adminUser.password }
    });
    assert.equal(adminBlocked.status, 410);

    // Break-glass admin recovery enabled: teachers still rejected, admins permitted with audit log
    process.env.LEGACY_ADMIN_RECOVERY_ENABLED = 'true';

    const teacherStillBlocked = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.classTeacher.username, password: fixtures.classTeacher.password }
    });
    assert.equal(teacherStillBlocked.status, 403);

    const adminRecoveryOk = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: fixtures.adminUser.username, password: fixtures.adminUser.password }
    });
    assert.equal(adminRecoveryOk.status, 200);
    const recoveryBody = await adminRecoveryOk.json();
    assert.equal(recoveryBody.user.role, 'admin');

    const auditEntry = db
      .prepare("SELECT * FROM audit_logs WHERE action = 'ADMIN_LEGACY_RECOVERY_LOGIN' ORDER BY id DESC LIMIT 1")
      .get() as any;
    assert.ok(auditEntry, 'Admin break-glass recovery login must emit ADMIN_LEGACY_RECOVERY_LOGIN audit log');
  });
});
