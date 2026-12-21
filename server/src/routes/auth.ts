import { Router, Request } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db, ensureStaffProfileMetaColumns } from '../db/database.js';
import { requireAuth, requireAccessSession, getJwtSecret } from '../middleware/auth.js';
import { logAudit, logAuditTx } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import {
  ensureStaffProfileTx,
  getSelfAccountSnapshot,
  StaffServiceError
} from '../services/staffService.js';
import {
  createGoogleChallenge,
  verifyGoogleCredentialAndConsumeChallenge,
  GoogleAuthError
} from '../services/googleAuthService.js';
import {
  isGoogleLoginEnabled,
  getGoogleClientId,
  isLegacyPasswordLoginEnabled,
  isLegacyAdminRecoveryEnabled,
  isLegacyRegistrationEnabled
} from '../config/authConfig.js';
import { validatePasswordStrength } from './admin.js';

const router = Router();

interface AttemptRecord {
  count: number;
  firstAttempt: number;
  blockedUntil?: number;
}
const loginAttempts = new Map<string, AttemptRecord>();
const googleAttempts = new Map<string, AttemptRecord>();
const requestAttempts = new Map<string, AttemptRecord>();
const MAX_FAILED_ATTEMPTS = 5;
const MAX_GOOGLE_ATTEMPTS = 25;
const MAX_ACCESS_REQUEST_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const GOOGLE_CHALLENGE_COOKIE = 'skoolsys_google_challenge';

function pruneExpiredAttempts(map: Map<string, AttemptRecord>, now: number): void {
  if (map.size <= 500) return;
  for (const [k, rec] of map.entries()) {
    const expiredBlock = !rec.blockedUntil || now >= rec.blockedUntil;
    const expiredWindow = now - rec.firstAttempt > ATTEMPT_WINDOW_MS;
    if (expiredBlock && expiredWindow) {
      map.delete(k);
    }
  }
}

function checkRateLimitBucket(
  map: Map<string, AttemptRecord>,
  key: string,
  maxAttempts: number
): { blocked: boolean; remainingMinutes?: number } {
  const now = Date.now();
  pruneExpiredAttempts(map, now);
  const record = map.get(key);
  if (record && record.blockedUntil && now < record.blockedUntil) {
    return { blocked: true, remainingMinutes: Math.ceil((record.blockedUntil - now) / 60000) };
  }
  if (!record || now - record.firstAttempt > ATTEMPT_WINDOW_MS) {
    map.set(key, { count: 1, firstAttempt: now });
    return { blocked: false };
  }
  record.count += 1;
  if (record.count > maxAttempts) {
    record.blockedUntil = now + LOCKOUT_DURATION_MS;
    return { blocked: true, remainingMinutes: 15 };
  }
  return { blocked: false };
}

function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

function getJwtExpiresIn(): jwt.SignOptions['expiresIn'] {
  const configured = process.env.JWT_EXPIRES_IN?.trim();
  return (configured || '24h') as jwt.SignOptions['expiresIn'];
}

function signSchoolSessionToken(params: {
  staffId: number;
  accountId: number;
  linkId: number;
  username: string;
  email: string;
  fullName: string;
  role: string;
  mustChangePassword?: boolean;
  tokenVersion: number;
}): string {
  return jwt.sign(
    {
      jti: crypto.randomUUID(),
      session_type: 'school',
      id: params.staffId,
      account_id: params.accountId,
      link_id: params.linkId,
      username: params.username,
      email: params.email,
      full_name: params.fullName,
      role: params.role,
      account_status: 'verified',
      must_change_password: Boolean(params.mustChangePassword),
      token_version: params.tokenVersion
    },
    getJwtSecret(),
    { expiresIn: getJwtExpiresIn() }
  );
}

function signRestrictedSessionToken(params: {
  accountId: number;
  tokenVersion: number;
}): string {
  return jwt.sign(
    {
      jti: crypto.randomUUID(),
      session_type: 'restricted',
      account_id: params.accountId,
      token_version: params.tokenVersion
    },
    getJwtSecret(),
    { expiresIn: '2h' }
  );
}

function buildAccessStatusPayload(accountId: number) {
  const account = db
    .prepare(
      `SELECT id, provider, email_snapshot, display_name, status, created_at, last_login_at
       FROM user_accounts
       WHERE id = ?`
    )
    .get(accountId) as any;

  if (!account) return null;

  const activeLink = db
    .prepare(
      `SELECT sal.id as link_id, sal.staff_id, s.is_active as staff_active, s.is_quarantined
       FROM staff_account_links sal
       JOIN staff s ON s.id = sal.staff_id
       WHERE sal.account_id = ? AND sal.ended_at IS NULL`
    )
    .get(accountId) as any;

  const latestRequest = db
    .prepare(
      `SELECT id, submitted_full_name, submitted_staff_ref, status, submitted_at, reviewed_at, reason
       FROM access_requests
       WHERE account_id = ?
       ORDER BY id DESC
       LIMIT 1`
    )
    .get(accountId) as any;

  const canActivate = Boolean(
    account.status === 'active' &&
      activeLink &&
      Number(activeLink.staff_active) === 1 &&
      Number(activeLink.is_quarantined || 0) === 0
  );

  const allowResubmitPolicy = process.env.ALLOW_RESUBMISSION_AFTER_REJECTION === 'true';
  const canSubmitRequest =
    account.status === 'unlinked' || (account.status === 'rejected' && allowResubmitPolicy);

  let allowedNextAction: 'activate' | 'submit_request' | 'wait_for_approval' | 'contact_admin' | 'resubmit_request' =
    'contact_admin';
  if (canActivate) {
    allowedNextAction = 'activate';
  } else if (account.status === 'unlinked') {
    allowedNextAction = 'submit_request';
  } else if (account.status === 'pending_approval') {
    allowedNextAction = 'wait_for_approval';
  } else if (account.status === 'rejected' && allowResubmitPolicy) {
    allowedNextAction = 'resubmit_request';
  }

  return {
    accountId: Number(account.id),
    provider: account.provider,
    email: account.email_snapshot || '',
    displayName: account.display_name || '',
    accountStatus: account.status,
    canActivate,
    canSubmitRequest,
    allowResubmitAfterRejection: allowResubmitPolicy,
    allowedNextAction,
    latestRequest: latestRequest
      ? {
          id: Number(latestRequest.id),
          submittedFullName: latestRequest.submitted_full_name,
          submittedStaffRef: latestRequest.submitted_staff_ref || null,
          status: latestRequest.status,
          submittedAt: latestRequest.submitted_at,
          reviewedAt: latestRequest.reviewed_at || null,
          reason: latestRequest.reason || null
        }
      : null
  };
}

function isCookieSecure(req: Request): boolean {
  if (process.env.NODE_ENV !== 'production') return false;
  if (req.secure) return true;
  return req.headers['x-forwarded-proto'] === 'https';
}

export function getRateLimitKey(ip: string, username: string): string {
  return `${ip || 'unknown'}:${username.toLowerCase().trim()}`;
}

export function checkLoginRateLimit(key: string): { blocked: boolean; remainingMinutes?: number } {
  const now = Date.now();
  const record = loginAttempts.get(key);
  if (!record) return { blocked: false };

  if (record.blockedUntil && now < record.blockedUntil) {
    const remainingMinutes = Math.ceil((record.blockedUntil - now) / 60000);
    return { blocked: true, remainingMinutes };
  }

  if (now - record.firstAttempt > ATTEMPT_WINDOW_MS) {
    loginAttempts.delete(key);
    return { blocked: false };
  }

  return { blocked: false };
}

export function recordFailedLogin(key: string): void {
  const now = Date.now();
  pruneExpiredAttempts(loginAttempts, now);
  const record = loginAttempts.get(key);
  if (!record || now - record.firstAttempt > ATTEMPT_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAttempt: now });
  } else {
    record.count += 1;
    if (record.count >= MAX_FAILED_ATTEMPTS) {
      record.blockedUntil = now + LOCKOUT_DURATION_MS;
    }
  }
}

export function resetLoginAttempts(key: string): void {
  loginAttempts.delete(key);
}

// Public Auth Capabilities Discovery (exposes public GIS Web Client ID only when Google login is enabled; server verifies audience exclusively from env)
router.get('/config', (_req, res) => {
  const googleEnabled = isGoogleLoginEnabled();
  res.json({
    googleEnabled,
    googleClientId: googleEnabled ? getGoogleClientId() : undefined,
    legacyLoginEnabled: isLegacyPasswordLoginEnabled(),
    legacyAdminRecoveryEnabled: isLegacyAdminRecoveryEnabled(),
    legacyRegistrationEnabled: isLegacyRegistrationEnabled()
  });
});

// ==========================================
// GOOGLE IDENTITY SERVICES (GIS) SIGN-IN
// ==========================================

// Step 1: Issue single-use browser-bound challenge nonce
router.get('/google/challenge', (req, res) => {
  const rate = checkRateLimitBucket(googleAttempts, `chal:${req.ip || 'unknown'}`, MAX_GOOGLE_ATTEMPTS);
  if (rate.blocked) {
    res.status(429).json({
      error: `Too many authentication challenge requests. Please try again in ${rate.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  try {
    const challenge = createGoogleChallenge();
    const secureFlag = isCookieSecure(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${GOOGLE_CHALLENGE_COOKIE}=${encodeURIComponent(challenge.browserSecret)}; Path=/api/auth; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=300`
    );
    res.json({
      nonce: challenge.nonce,
      expiresAt: challenge.expiresAt
    });
  } catch (err: any) {
    if (err instanceof GoogleAuthError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: 'Failed to create sign-in challenge.' });
  }
});

// Step 2: Verify Google ID token & return either school session or restricted onboarding session
router.post('/google', async (req, res) => {
  const rate = checkRateLimitBucket(googleAttempts, `verify:${req.ip || 'unknown'}`, MAX_GOOGLE_ATTEMPTS);
  if (rate.blocked) {
    res.status(429).json({
      error: `Too many Google sign-in attempts. Please try again in ${rate.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  const browserSecret = parseCookie(req.headers.cookie, GOOGLE_CHALLENGE_COOKIE);
  const credential = req.body?.credential;

  // Always clear single-use challenge cookie regardless of verification outcome
  const secureFlag = isCookieSecure(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${GOOGLE_CHALLENGE_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`
  );

  let verified: { sub: string; email: string; displayName: string };
  try {
    verified = await verifyGoogleCredentialAndConsumeChallenge({
      credential,
      browserSecret
    });
  } catch (err: any) {
    if (err instanceof GoogleAuthError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(401).json({ error: 'Google token verification failed.', code: 'GOOGLE_VERIFICATION_FAILED' });
    return;
  }

  try {
    let accountId: number;
    let isNewAccount = false;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = db
        .prepare("SELECT * FROM user_accounts WHERE provider = 'google' AND provider_subject = ?")
        .get(verified.sub) as any;

      if (!existing) {
        const ins = db
          .prepare(`
            INSERT INTO user_accounts (
              provider, provider_subject, email_snapshot, email_verified,
              display_name, status, token_version, last_login_at
            ) VALUES ('google', ?, ?, 1, ?, 'unlinked', 1, datetime('now'))
          `)
          .run(verified.sub, verified.email, verified.displayName);
        accountId = Number(ins.lastInsertRowid);
        isNewAccount = true;
      } else {
        accountId = Number(existing.id);
        db.prepare(`
          UPDATE user_accounts SET
            email_snapshot = ?,
            email_verified = 1,
            display_name = ?,
            last_login_at = datetime('now'),
            updated_at = datetime('now')
          WHERE id = ?
        `).run(verified.email, verified.displayName, accountId);
      }

      if (isNewAccount) {
        logAuditTx(
          db,
          null,
          verified.email,
          'GOOGLE_ACCOUNT_DISCOVERED',
          'user_accounts',
          accountId,
          { provider: 'google', email: verified.email },
          req.ip || '127.0.0.1',
          { actingAccountId: accountId, targetAccountId: accountId, newState: 'unlinked' }
        );
      }

      db.exec('COMMIT;');
    } catch (txErr) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
      throw txErr;
    }

    const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(accountId) as any;

    if (account.status === 'disabled') {
      res.status(403).json({
        error: 'This login account has been disabled by school administration.',
        code: 'ACCOUNT_DISABLED'
      });
      return;
    }

    if (account.status === 'active') {
      const linkRow = db
        .prepare(
          `SELECT sal.id as link_id, s.id as staff_id, s.full_name, s.role, s.is_active, s.contact_email, s.is_quarantined,
                  sp.staff_id as staff_code
           FROM staff_account_links sal
           JOIN staff s ON s.id = sal.staff_id
           LEFT JOIN staff_profiles sp ON sp.user_id = s.id
           WHERE sal.account_id = ? AND sal.ended_at IS NULL`
        )
        .get(accountId) as any;

      if (linkRow) {
        if (Number(linkRow.is_quarantined || 0) === 1 || Number(linkRow.is_active) !== 1) {
          res.status(403).json({
            error: 'Your staff profile is currently deactivated or suspended. Please contact school administration.',
            code: 'STAFF_DEACTIVATED'
          });
          return;
        }

        const token = signSchoolSessionToken({
          staffId: Number(linkRow.staff_id),
          accountId,
          linkId: Number(linkRow.link_id),
          username: verified.email,
          email: linkRow.contact_email || verified.email,
          fullName: linkRow.full_name,
          role: linkRow.role,
          mustChangePassword: false,
          tokenVersion: Number(account.token_version || 1)
        });

        logAudit(
          Number(linkRow.staff_id),
          verified.email,
          'GOOGLE_LOGIN',
          'user_accounts',
          accountId,
          { staffId: linkRow.staff_id, linkId: linkRow.link_id },
          req.ip || '127.0.0.1',
          { actingAccountId: accountId, actingStaffId: Number(linkRow.staff_id), linkId: Number(linkRow.link_id) }
        );

        const snapshot = getSelfAccountSnapshot(Number(linkRow.staff_id), db, accountId);
        res.json({
          sessionType: 'school',
          token,
          user: snapshot
        });
        return;
      }
    }

    // Restricted onboarding/status session ONLY (never grants school data access)
    const restrictedToken = signRestrictedSessionToken({
      accountId,
      tokenVersion: Number(account.token_version || 1)
    });

    logAudit(
      null,
      verified.email,
      'GOOGLE_RESTRICTED_SIGNIN',
      'user_accounts',
      accountId,
      { status: account.status },
      req.ip || '127.0.0.1',
      { actingAccountId: accountId, targetAccountId: accountId }
    );

    res.json({
      sessionType: 'restricted',
      token: restrictedToken,
      access: buildAccessStatusPayload(accountId)
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to complete Google sign-in.' });
  }
});

// Caller's own access status only (never exposes staff directory or other users)
router.get('/access', requireAccessSession, (req, res) => {
  const payload = buildAccessStatusPayload(req.authAccount!.accountId);
  if (!payload) {
    res.status(404).json({ error: 'Account not found.' });
    return;
  }
  res.json({ access: payload });
});

const FORBIDDEN_REQUEST_FIELDS = new Set([
  'role',
  'staffId',
  'staff_id',
  'selectedStaffId',
  'selected_staff_id',
  'status',
  'assignments',
  'classIds',
  'sectionIds',
  'isAdmin',
  'is_admin',
  'isActive',
  'is_active',
  'accountId',
  'account_id',
  'linkId',
  'link_id',
  'decisionMode',
  'decision_mode',
  'permissions'
]);

// Submit staff link / access request (restricted session only)
router.post('/access-requests', requireAccessSession, (req, res) => {
  const rate = checkRateLimitBucket(
    requestAttempts,
    `req:${req.ip || 'unknown'}:${req.authAccount!.accountId}`,
    MAX_ACCESS_REQUEST_ATTEMPTS
  );
  if (rate.blocked) {
    res.status(429).json({
      error: `Too many access request attempts. Please try again in ${rate.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  const body = req.body || {};
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_REQUEST_FIELDS.has(key)) {
      res.status(400).json({
        error: `Field "${key}" is not allowed in access requests. Administrators assign roles and staff links.`,
        code: 'FORBIDDEN_REQUEST_FIELDS'
      });
      return;
    }
  }

  const fullNameRaw = body.fullName ?? body.full_name;
  const staffRefRaw = body.staffReference ?? body.staff_reference ?? body.staffRef ?? body.staff_ref;

  if (!fullNameRaw || typeof fullNameRaw !== 'string' || fullNameRaw.trim().length < 2) {
    res.status(400).json({ error: 'Full name (at least 2 characters) is required.', code: 'VALIDATION_ERROR' });
    return;
  }

  const cleanFullName = fullNameRaw.trim().slice(0, 120);
  const cleanStaffRef =
    staffRefRaw !== undefined && staffRefRaw !== null && String(staffRefRaw).trim()
      ? String(staffRefRaw).trim().slice(0, 64)
      : null;

  const accountId = req.authAccount!.accountId;
  const allowResubmitPolicy = process.env.ALLOW_RESUBMISSION_AFTER_REJECTION === 'true';

  try {
    db.exec('BEGIN IMMEDIATE;');
    const account = db.prepare('SELECT id, status, email_snapshot FROM user_accounts WHERE id = ?').get(accountId) as any;

    if (!account) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    if (account.status === 'active') {
      db.exec('ROLLBACK;');
      res.status(409).json({ error: 'This account is already linked and active.', code: 'ALREADY_LINKED' });
      return;
    }

    if (account.status === 'pending_approval') {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: 'An access request for this account is already pending administrator review.',
        code: 'REQUEST_ALREADY_PENDING'
      });
      return;
    }

    if (account.status === 'revoked' || account.status === 'disabled') {
      db.exec('ROLLBACK;');
      res.status(403).json({
        error: 'This account was revoked or disabled and requires explicit administrator restoration before requesting access again.',
        code: 'REVOCATION_REQUIRES_ADMIN_RESTORE'
      });
      return;
    }

    if (account.status === 'rejected' && !allowResubmitPolicy) {
      db.exec('ROLLBACK;');
      res.status(403).json({
        error: 'Previous access request was not approved. Please contact a school administrator to restore eligibility.',
        code: 'REJECTED_REQUIRES_ADMIN_REVIEW'
      });
      return;
    }

    const existingPending = db
      .prepare("SELECT id FROM access_requests WHERE account_id = ? AND status = 'pending'")
      .get(accountId);
    if (existingPending) {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: 'An access request for this account is already pending administrator review.',
        code: 'REQUEST_ALREADY_PENDING'
      });
      return;
    }

    const ins = db
      .prepare(`
        INSERT INTO access_requests (account_id, submitted_full_name, submitted_staff_ref, status)
        VALUES (?, ?, ?, 'pending')
      `)
      .run(accountId, cleanFullName, cleanStaffRef);
    const requestId = Number(ins.lastInsertRowid);

    db.prepare("UPDATE user_accounts SET status = 'pending_approval', updated_at = datetime('now') WHERE id = ?").run(
      accountId
    );

    logAuditTx(
      db,
      null,
      account.email_snapshot || 'google-applicant',
      'ACCESS_REQUEST_SUBMITTED',
      'access_requests',
      requestId,
      { submittedFullName: cleanFullName, submittedStaffRef: cleanStaffRef },
      req.ip || '127.0.0.1',
      {
        actingAccountId: accountId,
        targetAccountId: accountId,
        requestId,
        prevState: account.status,
        newState: 'pending_approval'
      }
    );

    db.exec('COMMIT;');

    res.status(201).json({
      success: true,
      access: buildAccessStatusPayload(accountId),
      message: 'Access request submitted. Your account is pending administrator verification.'
    });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    if (String(err?.message || '').includes('UNIQUE')) {
      res.status(409).json({
        error: 'An access request for this account is already pending.',
        code: 'REQUEST_ALREADY_PENDING'
      });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to submit access request.' });
  }
});

// Exchange restricted session into active school session after admin approval
router.post('/activate', requireAccessSession, (req, res) => {
  const accountId = req.authAccount!.accountId;
  const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(accountId) as any;

  if (!account || account.status !== 'active') {
    res.status(403).json({
      error: 'Account access has not been approved yet.',
      code: 'ACCESS_NOT_APPROVED',
      access: buildAccessStatusPayload(accountId)
    });
    return;
  }

  const linkRow = db
    .prepare(
      `SELECT sal.id as link_id, s.id as staff_id, s.full_name, s.role, s.is_active, s.contact_email, s.is_quarantined
       FROM staff_account_links sal
       JOIN staff s ON s.id = sal.staff_id
       WHERE sal.account_id = ? AND sal.ended_at IS NULL`
    )
    .get(accountId) as any;

  if (!linkRow) {
    res.status(403).json({
      error: 'No active staff link found for this account.',
      code: 'NO_ACTIVE_LINK',
      access: buildAccessStatusPayload(accountId)
    });
    return;
  }

  if (Number(linkRow.is_quarantined || 0) === 1 || Number(linkRow.is_active) !== 1) {
    res.status(403).json({
      error: 'Linked staff profile is currently deactivated.',
      code: 'STAFF_DEACTIVATED'
    });
    return;
  }

  db.prepare("UPDATE user_accounts SET last_login_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(
    accountId
  );

  const token = signSchoolSessionToken({
    staffId: Number(linkRow.staff_id),
    accountId,
    linkId: Number(linkRow.link_id),
    username: account.email_snapshot || `account-${accountId}`,
    email: linkRow.contact_email || account.email_snapshot || '',
    fullName: linkRow.full_name,
    role: linkRow.role,
    mustChangePassword: false,
    tokenVersion: Number(account.token_version || 1)
  });

  logAudit(
    Number(linkRow.staff_id),
    account.email_snapshot || null,
    'GOOGLE_SESSION_ACTIVATED',
    'user_accounts',
    accountId,
    { staffId: linkRow.staff_id, linkId: linkRow.link_id },
    req.ip || '127.0.0.1',
    { actingAccountId: accountId, actingStaffId: Number(linkRow.staff_id), linkId: Number(linkRow.link_id) }
  );

  const snapshot = getSelfAccountSnapshot(Number(linkRow.staff_id), db, accountId);
  res.json({
    sessionType: 'school',
    token,
    user: snapshot
  });
});

// ==========================================
// LEGACY PASSWORD ENDPOINTS (Transition / Recovery Guarded)
// ==========================================

router.post('/register', (_req, res) => {
  if (!isLegacyRegistrationEnabled()) {
    res.status(410).json({
      error: 'Password self-registration has been disabled. Please sign in with Google to request access.',
      code: 'LEGACY_REGISTRATION_DISABLED'
    });
    return;
  }
  res.status(410).json({
    error: 'Legacy self-registration is retired; use Google sign-in and access requests.',
    code: 'LEGACY_REGISTRATION_DISABLED'
  });
});

router.post('/register/resubmit', (_req, res) => {
  res.status(410).json({
    error: 'Password registration resubmission has been disabled. Please sign in with Google.',
    code: 'LEGACY_REGISTRATION_DISABLED'
  });
});

// Legacy Transition / Admin Recovery Password Login
router.post('/login', (req, res) => {
  const legacyAllowed = isLegacyPasswordLoginEnabled();
  const recoveryOnly = !legacyAllowed && isLegacyAdminRecoveryEnabled();

  if (!legacyAllowed && !recoveryOnly) {
    res.status(410).json({
      error: 'Password sign-in has been disabled after Google cutover. Please use Sign in with Google.',
      code: 'LEGACY_LOGIN_DISABLED'
    });
    return;
  }

  const loginIdRaw = req.body?.email ?? req.body?.username;
  const password = req.body?.password;

  if (!loginIdRaw || !password) {
    res.status(400).json({ error: 'Email address and password are required.' });
    return;
  }

  const loginId = String(loginIdRaw).trim().toLowerCase();
  const rateKey = getRateLimitKey(req.ip || 'unknown', loginId);
  const rateStatus = checkLoginRateLimit(rateKey);
  if (rateStatus.blocked) {
    res.status(429).json({
      error: `Too many failed login attempts. Account temporarily locked. Please try again in ${rateStatus.remainingMinutes} minutes.`
    });
    return;
  }

  const row = db
    .prepare(
      `SELECT lc.id as cred_id, lc.account_id, lc.staff_id, lc.username, lc.email, lc.password_hash,
              lc.must_change_password, lc.is_enabled,
              ua.status as account_status, ua.token_version,
              s.full_name, s.role, s.is_active, s.is_quarantined, s.contact_email
       FROM legacy_credentials lc
       JOIN user_accounts ua ON ua.id = lc.account_id
       JOIN staff s ON s.id = lc.staff_id
       WHERE (LOWER(COALESCE(lc.email, '')) = ? OR LOWER(lc.username) = ?)`
    )
    .get(loginId, loginId) as any;

  const GENERIC_LOGIN_ERROR = 'Invalid email or password';
  if (!row) {
    recordFailedLogin(rateKey);
    res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    return;
  }

  const isValid = bcrypt.compareSync(password, row.password_hash);
  if (!isValid) {
    recordFailedLogin(rateKey);
    res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    return;
  }

  if (recoveryOnly && !['admin', 'super_admin'].includes(row.role)) {
    res.status(403).json({
      error: 'Ordinary staff password login is disabled. Please sign in with Google.',
      code: 'LEGACY_STAFF_LOGIN_DISABLED'
    });
    return;
  }

  if (!row.is_enabled || row.account_status === 'disabled' || row.account_status === 'revoked' || !row.is_active || Number(row.is_quarantined || 0) === 1) {
    res.status(401).json({
      error: 'Account has been disabled or suspended. Please contact school administration.',
      code: 'ACCOUNT_SUSPENDED'
    });
    return;
  }

  const activeLink = db
    .prepare('SELECT id FROM staff_account_links WHERE account_id = ? AND staff_id = ? AND ended_at IS NULL')
    .get(row.account_id, row.staff_id) as { id: number } | undefined;

  if (!activeLink || row.account_status !== 'active') {
    res.status(401).json({
      error: 'Account link is inactive or revoked. Please contact school administration.',
      code: 'ACCOUNT_REVOKED'
    });
    return;
  }

  resetLoginAttempts(rateKey);

  db.prepare("UPDATE user_accounts SET last_login_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(
    row.account_id
  );

  const auditAction = recoveryOnly ? 'ADMIN_LEGACY_RECOVERY_LOGIN' : 'USER_LOGIN';
  logAudit(
    Number(row.staff_id),
    row.username,
    auditAction,
    'staff',
    row.staff_id,
    { message: recoveryOnly ? 'Audited admin recovery sign-in' : 'Successful legacy transition login' },
    req.ip,
    { actingAccountId: Number(row.account_id), actingStaffId: Number(row.staff_id), linkId: Number(activeLink.id) }
  );

  const mustChangePassword = Boolean(row.must_change_password);
  const token = signSchoolSessionToken({
    staffId: Number(row.staff_id),
    accountId: Number(row.account_id),
    linkId: Number(activeLink.id),
    username: row.username,
    email: row.contact_email || row.email || '',
    fullName: row.full_name,
    role: row.role,
    mustChangePassword,
    tokenVersion: Number(row.token_version || 1)
  });

  const snapshot = getSelfAccountSnapshot(Number(row.staff_id), db, Number(row.account_id));

  res.json({
    sessionType: 'school',
    token,
    mustChangePassword,
    user: snapshot || {
      id: Number(row.staff_id),
      accountId: Number(row.account_id),
      linkId: Number(activeLink.id),
      username: row.username,
      email: row.contact_email || row.email || '',
      full_name: row.full_name,
      role: row.role,
      account_status: 'verified',
      must_change_password: mustChangePassword,
      mustChangePassword,
      token_version: Number(row.token_version || 1)
    }
  });
});

// Logout & Revoke Current Account Sessions (works for both restricted and school sessions)
router.post('/logout', requireAccessSession, (req, res) => {
  const accountId = req.authAccount!.accountId;
  const staffId = req.user?.id ?? null;

  db.prepare('UPDATE user_accounts SET token_version = COALESCE(token_version, 1) + 1, updated_at = datetime(\'now\') WHERE id = ?').run(
    accountId
  );

  logAudit(
    staffId,
    req.user?.username || req.authAccount!.emailSnapshot || 'account',
    'USER_LOGOUT',
    staffId ? 'staff' : 'user_accounts',
    staffId ?? accountId,
    { message: 'Session revoked' },
    req.ip,
    { actingAccountId: accountId, actingStaffId: staffId, linkId: req.authAccount!.linkId ?? null }
  );

  res.json({ success: true, message: 'Logged out successfully. Session revoked.' });
});

// Current User Profile (Full Staff Metadata, Meta Dates, Assignments & Activity)
router.get('/me', requireAuth, (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const userSnapshot = getSelfAccountSnapshot(req.user.id, db, req.user.accountId);

  if (!userSnapshot || !userSnapshot.is_active) {
    res.status(401).json({ error: 'Staff profile not found or inactive.' });
    return;
  }

  res.json({ user: userSnapshot });
});

function normalizeOptionalPhone(
  raw: unknown,
  label: string
): { valid: true; value: string | null | undefined } | { valid: false; error: string } {
  if (raw === undefined) return { valid: true, value: undefined };
  const trimmed = raw ? String(raw).trim() : '';
  if (!trimmed) return { valid: true, value: null };
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, error: `Please provide a valid ${label} (7–15 digits).` };
  }
  return { valid: true, value: trimmed };
}

function normalizeOptionalText(raw: unknown, maxLen: number): string | null | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw ? String(raw).trim().slice(0, maxLen) : '';
  return trimmed || null;
}

function normalizeOptionalDateField(
  raw: unknown,
  label: string,
  disallowFuture: boolean = false
): { valid: true; value: string | null | undefined } | { valid: false; error: string } {
  if (raw === undefined) return { valid: true, value: undefined };
  const trimmed = raw ? String(raw).trim() : '';
  if (!trimmed) return { valid: true, value: null };
  if (!isValidCivilDate(trimmed)) {
    return { valid: false, error: `${label} must be a valid YYYY-MM-DD calendar date.` };
  }
  if (disallowFuture && trimmed > getColomboCivilDate()) {
    return { valid: false, error: `${label} cannot be a future date.` };
  }
  return { valid: true, value: trimmed };
}

// Update Personal Profile & Staff Metadata (Full Name, Contacts, Dates, Independent Contact Email)
router.put('/profile', requireAuth, (req, res) => {
  ensureStaffProfileMetaColumns(db);
  const staffId = req.user!.id;
  const accountId = req.user!.accountId;
  const isLegacy = req.authAccount!.provider === 'legacy';

  const {
    full_name,
    email,
    phone_number,
    description,
    designation,
    qualifications,
    joined_date,
    date_of_birth,
    address,
    emergency_contact_name,
    emergency_contact_phone,
    currentPassword
  } = req.body;

  if (!full_name || typeof full_name !== 'string' || !full_name.trim()) {
    res.status(400).json({ error: 'Full name is required.' });
    return;
  }

  const currentStaff = db.prepare('SELECT * FROM staff WHERE id = ?').get(staffId) as any;
  if (!currentStaff) {
    res.status(404).json({ error: 'Staff member not found.' });
    return;
  }

  const currentCred = isLegacy
    ? (db.prepare('SELECT * FROM legacy_credentials WHERE account_id = ? AND staff_id = ?').get(accountId, staffId) as any)
    : null;

  let cleanEmail: string | null = currentStaff.contact_email ? String(currentStaff.contact_email).trim().toLowerCase() : null;
  if (email !== undefined) {
    const rawEmail = email ? String(email).trim().toLowerCase() : '';
    if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      res.status(400).json({ error: 'A valid email address is required.' });
      return;
    }
    if (isLegacy && !rawEmail) {
      res.status(400).json({ error: 'A valid email address is required.' });
      return;
    }
    cleanEmail = rawEmail || null;
  }

  const cleanFullName = full_name.trim();
  const prevEmail = currentStaff.contact_email ? String(currentStaff.contact_email).toLowerCase() : null;
  const emailChanged = cleanEmail !== prevEmail;

  if (emailChanged && isLegacy && currentCred) {
    if (!currentPassword || !bcrypt.compareSync(currentPassword, currentCred.password_hash)) {
      res.status(400).json({ error: 'Current password verification is required to change your login email address.' });
      return;
    }
    const existing = db
      .prepare('SELECT id FROM legacy_credentials WHERE (LOWER(email) = ? OR LOWER(username) = ?) AND staff_id != ?')
      .get(cleanEmail, cleanEmail, staffId) as any;
    if (existing) {
      res.status(400).json({ error: 'This email address is already in use by another user.' });
      return;
    }
  }

  const phoneCheck = normalizeOptionalPhone(phone_number, 'phone number');
  if (!phoneCheck.valid) {
    res.status(400).json({ error: phoneCheck.error });
    return;
  }

  const emergencyPhoneCheck = normalizeOptionalPhone(emergency_contact_phone, 'emergency contact phone number');
  if (!emergencyPhoneCheck.valid) {
    res.status(400).json({ error: emergencyPhoneCheck.error });
    return;
  }

  const joinedDateCheck = normalizeOptionalDateField(joined_date, 'School joining date', false);
  if (!joinedDateCheck.valid) {
    res.status(400).json({ error: joinedDateCheck.error });
    return;
  }

  const dobCheck = normalizeOptionalDateField(date_of_birth, 'Date of birth', true);
  if (!dobCheck.valid) {
    res.status(400).json({ error: dobCheck.error });
    return;
  }

  const cleanDesc = normalizeOptionalText(description, 1000);
  const cleanDesignation = normalizeOptionalText(designation, 120);
  const cleanQualifications = normalizeOptionalText(qualifications, 250);
  const cleanAddress = normalizeOptionalText(address, 300);
  const cleanEmergencyName = normalizeOptionalText(emergency_contact_name, 120);

  const currentAccount = db.prepare('SELECT token_version FROM user_accounts WHERE id = ?').get(accountId) as { token_version: number };
  const rotateLegacySession = Boolean(emailChanged && isLegacy && currentCred);
  const nextVersion = rotateLegacySession ? (currentAccount?.token_version || 1) + 1 : (currentAccount?.token_version || 1);

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      UPDATE staff SET full_name = ?, contact_email = ?, updated_at = datetime('now') WHERE id = ?
    `).run(cleanFullName, cleanEmail, staffId);

    if (rotateLegacySession && currentCred && cleanEmail) {
      const nextUsername =
        currentCred.username.toLowerCase() === String(currentCred.email || '').toLowerCase()
          ? cleanEmail
          : currentCred.username;

      db.prepare(`
        UPDATE legacy_credentials SET email = ?, username = ?, email_updated_at = datetime('now') WHERE id = ?
      `).run(cleanEmail, nextUsername, currentCred.id);

      db.prepare(`
        UPDATE user_accounts SET email_snapshot = ?, display_name = ?, token_version = ?, updated_at = datetime('now') WHERE id = ?
      `).run(cleanEmail, cleanFullName, nextVersion, accountId);
    }

    const existingProfile = db.prepare('SELECT staff_id FROM staff_profiles WHERE user_id = ?').get(staffId) as
      | { staff_id: string }
      | undefined;

    let effectiveStaffId = existingProfile?.staff_id;
    if (!effectiveStaffId) {
      const candidate = String(currentCred?.username || `STAFF-${staffId}`).trim().toUpperCase();
      const collision = db
        .prepare('SELECT id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?) AND user_id != ?')
        .get(candidate, staffId);
      effectiveStaffId = collision ? `STAFF-${staffId}` : candidate;
    }

    ensureStaffProfileTx(db, {
      userId: staffId,
      staffId: effectiveStaffId,
      phoneNumber: phoneCheck.value,
      description: cleanDesc,
      designation: cleanDesignation,
      qualifications: cleanQualifications,
      joinedDate: joinedDateCheck.value,
      dateOfBirth: dobCheck.value,
      address: cleanAddress,
      emergencyContactName: cleanEmergencyName,
      emergencyContactPhone: emergencyPhoneCheck.value
    });

    logAuditTx(
      db,
      staffId,
      req.user!.username,
      emailChanged ? 'USER_EMAIL_CHANGE' : 'USER_PROFILE_UPDATE',
      'staff',
      staffId,
      { full_name: cleanFullName, emailChanged },
      req.ip,
      { actingAccountId: accountId, actingStaffId: staffId, linkId: req.user!.linkId }
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to update profile.' });
    return;
  }

  const updatedSnapshot = getSelfAccountSnapshot(staffId, db, accountId);
  const freshToken =
    rotateLegacySession && updatedSnapshot
      ? signSchoolSessionToken({
          staffId,
          accountId,
          linkId: req.user!.linkId,
          username: updatedSnapshot.username,
          email: updatedSnapshot.email || '',
          fullName: updatedSnapshot.full_name,
          role: updatedSnapshot.role,
          mustChangePassword: updatedSnapshot.must_change_password,
          tokenVersion: nextVersion
        })
      : undefined;

  res.json({
    success: true,
    message: 'Profile details updated successfully.',
    token: freshToken,
    user: updatedSnapshot
  });
});

// Dedicated Legacy Email Update (Google accounts keep Google email snapshot read-only; contact_email edited via /profile)
router.put('/email', requireAuth, (req, res) => {
  if (req.authAccount!.provider !== 'legacy') {
    res.status(400).json({
      error: 'Google login emails are managed by Google. Update your school contact email in Profile instead.',
      code: 'GOOGLE_EMAIL_READ_ONLY'
    });
    return;
  }

  ensureStaffProfileMetaColumns(db);
  const staffId = req.user!.id;
  const accountId = req.user!.accountId;
  const newEmailRaw = req.body?.newEmail ?? req.body?.email;
  const confirmEmailRaw = req.body?.confirmEmail;
  const currentPassword = req.body?.currentPassword;

  if (!newEmailRaw || typeof newEmailRaw !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmailRaw.trim())) {
    res.status(400).json({ error: 'Please provide a valid new email address.' });
    return;
  }
  if (!confirmEmailRaw || typeof confirmEmailRaw !== 'string') {
    res.status(400).json({ error: 'Please confirm your new email address.' });
    return;
  }
  if (!currentPassword || typeof currentPassword !== 'string') {
    res.status(400).json({ error: 'Current password is required to change your login email.' });
    return;
  }

  const cleanNewEmail = newEmailRaw.trim().toLowerCase();
  const cleanConfirmEmail = confirmEmailRaw.trim().toLowerCase();
  if (cleanNewEmail !== cleanConfirmEmail) {
    res.status(400).json({ error: 'New email address and confirmation email do not match.' });
    return;
  }

  const cred = db
    .prepare(
      `SELECT lc.*, ua.token_version, s.full_name, s.role
       FROM legacy_credentials lc
       JOIN user_accounts ua ON ua.id = lc.account_id
       JOIN staff s ON s.id = lc.staff_id
       WHERE lc.account_id = ? AND lc.staff_id = ?`
    )
    .get(accountId, staffId) as any;

  if (!cred) {
    res.status(404).json({ error: 'Legacy credentials not found.' });
    return;
  }

  if (!bcrypt.compareSync(currentPassword, cred.password_hash)) {
    res.status(400).json({ error: 'Current password verification failed.' });
    return;
  }

  if (cleanNewEmail === String(cred.email || '').toLowerCase()) {
    res.status(400).json({ error: 'The new email address matches your current email address.' });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM legacy_credentials WHERE (LOWER(email) = ? OR LOWER(username) = ?) AND staff_id != ?')
    .get(cleanNewEmail, cleanNewEmail, staffId);
  if (existing) {
    res.status(409).json({
      error: 'This email address is already registered to another account.',
      code: 'EMAIL_EXISTS'
    });
    return;
  }

  const nextVersion = (cred.token_version || 1) + 1;
  const nextUsername =
    cred.username.toLowerCase() === String(cred.email || '').toLowerCase() ? cleanNewEmail : cred.username;

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      UPDATE legacy_credentials SET email = ?, username = ?, email_updated_at = datetime('now') WHERE id = ?
    `).run(cleanNewEmail, nextUsername, cred.id);

    db.prepare(`
      UPDATE staff SET contact_email = ?, updated_at = datetime('now') WHERE id = ?
    `).run(cleanNewEmail, staffId);

    db.prepare(`
      UPDATE user_accounts SET email_snapshot = ?, token_version = ?, updated_at = datetime('now') WHERE id = ?
    `).run(cleanNewEmail, nextVersion, accountId);

    logAuditTx(
      db,
      staffId,
      nextUsername,
      'USER_EMAIL_CHANGE',
      'staff',
      staffId,
      { previousEmail: cred.email, newEmail: cleanNewEmail },
      req.ip,
      { actingAccountId: accountId, actingStaffId: staffId, linkId: req.user!.linkId }
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to update email address.' });
    return;
  }

  const updatedSnapshot = getSelfAccountSnapshot(staffId, db, accountId);
  const newToken = updatedSnapshot
    ? signSchoolSessionToken({
        staffId,
        accountId,
        linkId: req.user!.linkId,
        username: nextUsername,
        email: cleanNewEmail,
        fullName: cred.full_name,
        role: cred.role,
        mustChangePassword: Boolean(cred.must_change_password),
        tokenVersion: nextVersion
      })
    : undefined;

  res.json({
    success: true,
    message: 'Login email updated successfully. Your active session has been renewed.',
    token: newToken,
    user: updatedSnapshot
  });
});

// Change Password for Legacy Transition/Recovery Accounts
router.put('/change-password', requireAuth, (req, res) => {
  if (req.authAccount!.provider !== 'legacy') {
    res.status(400).json({
      error: 'Google-linked accounts do not use a SkoolSys password.',
      code: 'GOOGLE_ACCOUNT_NO_PASSWORD'
    });
    return;
  }
  if (!isLegacyPasswordLoginEnabled() && !isLegacyAdminRecoveryEnabled()) {
    res.status(410).json({
      error: 'Password management is disabled after cutover.',
      code: 'LEGACY_AUTH_DISABLED'
    });
    return;
  }

  ensureStaffProfileMetaColumns(db);
  const staffId = req.user!.id;
  const accountId = req.user!.accountId;
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: 'Both current password and new password are required.' });
    return;
  }

  const cred = db
    .prepare(
      `SELECT lc.*, ua.token_version, s.full_name, s.role, s.contact_email
       FROM legacy_credentials lc
       JOIN user_accounts ua ON ua.id = lc.account_id
       JOIN staff s ON s.id = lc.staff_id
       WHERE lc.account_id = ? AND lc.staff_id = ?`
    )
    .get(accountId, staffId) as any;

  if (!cred) {
    res.status(404).json({ error: 'Legacy credentials not found.' });
    return;
  }

  if (!bcrypt.compareSync(currentPassword, cred.password_hash)) {
    res.status(400).json({ error: 'Current password does not match.' });
    return;
  }

  if (newPassword === currentPassword) {
    res.status(400).json({ error: 'New password must be different from your current password.' });
    return;
  }

  const passCheck = validatePasswordStrength(newPassword);
  if (!passCheck.valid) {
    res.status(400).json({ error: passCheck.error });
    return;
  }

  const newHash = bcrypt.hashSync(newPassword, bcrypt.genSaltSync(10));
  const nextVersion = (cred.token_version || 1) + 1;

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(
      `UPDATE legacy_credentials
       SET password_hash = ?, must_change_password = 0, password_changed_at = datetime('now')
       WHERE id = ?`
    ).run(newHash, cred.id);

    db.prepare("UPDATE user_accounts SET token_version = ?, updated_at = datetime('now') WHERE id = ?").run(
      nextVersion,
      accountId
    );

    logAuditTx(
      db,
      staffId,
      cred.username,
      'PASSWORD_CHANGE',
      'staff',
      staffId,
      { message: 'Password changed by user' },
      req.ip,
      { actingAccountId: accountId, actingStaffId: staffId, linkId: req.user!.linkId }
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to update password.' });
    return;
  }

  const updatedSnapshot = getSelfAccountSnapshot(staffId, db, accountId);
  const newToken = signSchoolSessionToken({
    staffId,
    accountId,
    linkId: req.user!.linkId,
    username: cred.username,
    email: cred.contact_email || cred.email || '',
    fullName: cred.full_name,
    role: cred.role,
    mustChangePassword: false,
    tokenVersion: nextVersion
  });

  res.json({
    success: true,
    message: 'Password changed successfully.',
    token: newToken,
    user: updatedSnapshot
  });
});

export default router;
