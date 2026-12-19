import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db, ensureStaffProfileMetaColumns } from '../db/database.js';
import { requireAuth, getJwtSecret } from '../middleware/auth.js';
import { logAudit, logAuditTx } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import {
  ensureStaffProfileTx,
  getSelfAccountSnapshot,
  StaffServiceError
} from '../services/staffService.js';
import { validatePasswordStrength } from './admin.js';

const router = Router();

// In-memory brute-force rate limiter for authentication & registration attempts
interface LoginAttemptRecord {
  count: number;
  firstAttempt: number;
  blockedUntil?: number;
}
const loginAttempts = new Map<string, LoginAttemptRecord>();
const registrationAttempts = new Map<string, LoginAttemptRecord>();
const MAX_FAILED_ATTEMPTS = 5;
const MAX_REG_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes lockout

function pruneExpiredAttempts(map: Map<string, LoginAttemptRecord>, now: number): void {
  if (map.size <= 500) return;
  for (const [k, rec] of map.entries()) {
    const expiredBlock = !rec.blockedUntil || now >= rec.blockedUntil;
    const expiredWindow = now - rec.firstAttempt > ATTEMPT_WINDOW_MS;
    if (expiredBlock && expiredWindow) {
      map.delete(k);
    }
  }
}

function getJwtExpiresIn(): jwt.SignOptions['expiresIn'] {
  const configured = process.env.JWT_EXPIRES_IN?.trim();
  return (configured || '24h') as jwt.SignOptions['expiresIn'];
}

function checkAndRecordRegistrationRateLimit(ip: string): { blocked: boolean; remainingMinutes?: number } {
  const key = `reg:${ip || 'unknown'}`;
  const now = Date.now();
  pruneExpiredAttempts(registrationAttempts, now);
  const record = registrationAttempts.get(key);

  if (record && record.blockedUntil && now < record.blockedUntil) {
    return { blocked: true, remainingMinutes: Math.ceil((record.blockedUntil - now) / 60000) };
  }

  if (!record || now - record.firstAttempt > ATTEMPT_WINDOW_MS) {
    registrationAttempts.set(key, { count: 1, firstAttempt: now });
    return { blocked: false };
  }

  record.count += 1;
  if (record.count > MAX_REG_ATTEMPTS) {
    record.blockedUntil = now + LOCKOUT_DURATION_MS;
    return { blocked: true, remainingMinutes: 15 };
  }
  return { blocked: false };
}

function validateStaffRegistrationInput(body: any, requirePassword: boolean = true) {
  const fullNameRaw = body?.full_name ?? body?.fullName;
  const staffIdRaw = body?.staff_id ?? body?.staffId;
  const emailRaw = body?.email;
  const phoneRaw = body?.phone_number ?? body?.phoneNumber;
  const descRaw = body?.description;
  const password = body?.password;
  const confirmPassword = body?.confirm_password ?? body?.confirmPassword;

  if (!fullNameRaw || typeof fullNameRaw !== 'string' || !fullNameRaw.trim()) {
    return { valid: false as const, error: 'Full name is required.' };
  }
  if (!staffIdRaw || typeof staffIdRaw !== 'string' || !staffIdRaw.trim()) {
    return { valid: false as const, error: 'Staff ID is required.' };
  }
  if (!emailRaw || typeof emailRaw !== 'string' || !emailRaw.trim()) {
    return { valid: false as const, error: 'Email address is required.' };
  }
  if (!phoneRaw || typeof phoneRaw !== 'string' || !phoneRaw.trim()) {
    return { valid: false as const, error: 'Phone number is required.' };
  }

  const normalizedEmail = emailRaw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return { valid: false as const, error: 'Please provide a valid email address.' };
  }

  const normalizedStaffId = staffIdRaw.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(normalizedStaffId)) {
    return {
      valid: false as const,
      error: 'Staff ID must be 2–32 characters using letters, numbers, hyphens, or underscores.'
    };
  }

  const normalizedPhone = phoneRaw.trim();
  const digitsOnly = normalizedPhone.replace(/\D/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return { valid: false as const, error: 'Please enter a valid phone number (7–15 digits).' };
  }

  const fullName = fullNameRaw.trim();
  const description = descRaw ? String(descRaw).trim() : '';

  if (requirePassword) {
    const passCheck = validatePasswordStrength(password);
    if (!passCheck.valid) {
      return { valid: false as const, error: passCheck.error || 'Invalid password.' };
    }
    if (password !== confirmPassword) {
      return { valid: false as const, error: 'Passwords do not match.' };
    }
  }

  return {
    valid: true as const,
    data: {
      fullName,
      staffId: normalizedStaffId,
      email: normalizedEmail,
      phone: normalizedPhone,
      description: description || null,
      password: typeof password === 'string' ? password : ''
    }
  };
}

function signAuthToken(user: {
  id: number;
  username: string;
  email: string;
  full_name: string;
  role: string;
  account_status: string;
  must_change_password?: boolean | number;
  token_version?: number;
}): string {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      account_status: user.account_status,
      must_change_password: Boolean(user.must_change_password),
      token_version: user.token_version || 1
    },
    getJwtSecret(),
    { expiresIn: getJwtExpiresIn() }
  );
}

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

// Self-Registration (Public endpoint — always creates Pending Verification user + 1:1 staff profile)
router.post('/register', (req, res) => {
  const regRate = checkAndRecordRegistrationRateLimit(req.ip || 'unknown');
  if (regRate.blocked) {
    res.status(429).json({
      error: `Too many registration attempts. Please try again in ${regRate.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  const parsed = validateStaffRegistrationInput(req.body, true);
  if (!parsed.valid) {
    res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
    return;
  }

  const { fullName, staffId, email, phone, description, password } = parsed.data;
  const passHash = bcrypt.hashSync(password, bcrypt.genSaltSync(10));

  try {
    db.exec('BEGIN IMMEDIATE;');

    const existingEmail = db
      .prepare('SELECT id, account_status FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?')
      .get(email, email) as { id: number; account_status?: string } | undefined;

    if (existingEmail) {
      db.exec('ROLLBACK;');
      if (existingEmail.account_status === 'rejected') {
        res.status(409).json({
          error: 'An application with this email address was previously rejected. Please revise and resubmit your application or contact administration.',
          code: 'REGISTRATION_PREVIOUSLY_REJECTED'
        });
      } else {
        res.status(409).json({
          error: 'An account or registration with this email address already exists.',
          code: 'EMAIL_EXISTS'
        });
      }
      return;
    }

    const existingStaffId = db
      .prepare('SELECT id, user_id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?)')
      .get(staffId) as { id: number; user_id: number } | undefined;

    if (existingStaffId) {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: `Staff ID "${staffId}" is already registered in the system.`,
        code: 'STAFF_ID_EXISTS'
      });
      return;
    }

    // Security invariant: ignore any client-supplied role/status; force 'teacher' placeholder + unverified/inactive
    const userRes = db
      .prepare(
        `INSERT INTO users (
          username, email, password_hash, full_name, role, is_active,
          account_status, must_change_password, token_version
        ) VALUES (?, ?, ?, ?, 'teacher', 0, 'pending_verification', 0, 1)`
      )
      .run(email, email, passHash, fullName);

    const newUserId = Number(userRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO staff_profiles (user_id, staff_id, phone_number, description)
       VALUES (?, ?, ?, ?)`
    ).run(newUserId, staffId, phone, description);

    logAuditTx(
      db,
      newUserId,
      email,
      'STAFF_SELF_REGISTER',
      'users',
      newUserId,
      { staff_id: staffId, email, account_status: 'pending_verification' },
      req.ip
    );

    db.exec('COMMIT;');

    res.status(201).json({
      success: true,
      status: 'pending_verification',
      registration: {
        id: newUserId,
        full_name: fullName,
        staff_id: staffId,
        email,
        account_status: 'pending_verification'
      },
      message:
        'Registration submitted successfully. Your account is pending administrator verification before you can log in.'
    });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to submit registration.' });
  }
});

// Controlled Resubmission for Rejected Applications (requires email + password proof)
router.post('/register/resubmit', (req, res) => {
  const regRate = checkAndRecordRegistrationRateLimit(req.ip || 'unknown');
  if (regRate.blocked) {
    res.status(429).json({
      error: `Too many attempts. Please try again in ${regRate.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  const parsed = validateStaffRegistrationInput(req.body, false);
  if (!parsed.valid) {
    res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
    return;
  }

  const { fullName, staffId, email, phone, description } = parsed.data;
  const currentPassword = req.body?.currentPassword ?? req.body?.password;
  if (!currentPassword || typeof currentPassword !== 'string') {
    res.status(400).json({ error: 'Password is required to authenticate and resubmit a rejected application.' });
    return;
  }

  const loginRateKey = getRateLimitKey(req.ip || 'unknown', email);
  const loginRateStatus = checkLoginRateLimit(loginRateKey);
  if (loginRateStatus.blocked) {
    res.status(429).json({
      error: `Too many failed verification attempts. Please try again in ${loginRateStatus.remainingMinutes} minutes.`,
      code: 'RATE_LIMITED'
    });
    return;
  }

  const user = db
    .prepare('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?')
    .get(email, email) as any;

  if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
    recordFailedLogin(loginRateKey);
    res.status(401).json({ error: 'Invalid email address or password.' });
    return;
  }
  resetLoginAttempts(loginRateKey);

  if (user.account_status !== 'rejected') {
    res.status(400).json({ error: 'Only rejected registration applications can be resubmitted here.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const staffIdConflict = db
      .prepare('SELECT id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?) AND user_id != ?')
      .get(staffId, user.id);

    if (staffIdConflict) {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: `Staff ID "${staffId}" is already registered to another staff member.`,
        code: 'STAFF_ID_EXISTS'
      });
      return;
    }

    db.prepare(
      `UPDATE users SET
        full_name = ?,
        account_status = 'pending_verification',
        is_active = 0,
        rejected_by_user_id = NULL,
        rejected_at = NULL,
        rejection_reason = NULL
       WHERE id = ?`
    ).run(fullName, user.id);

    const hasProfile = db.prepare('SELECT id FROM staff_profiles WHERE user_id = ?').get(user.id);
    if (hasProfile) {
      db.prepare(
        `UPDATE staff_profiles SET
          staff_id = ?, phone_number = ?, description = ?, updated_at = datetime('now')
         WHERE user_id = ?`
      ).run(staffId, phone, description, user.id);
    } else {
      db.prepare(
        `INSERT INTO staff_profiles (user_id, staff_id, phone_number, description)
         VALUES (?, ?, ?, ?)`
      ).run(user.id, staffId, phone, description);
    }

    logAuditTx(
      db,
      user.id,
      email,
      'STAFF_REGISTRATION_RESUBMIT',
      'users',
      user.id,
      { staff_id: staffId, email },
      req.ip
    );

    db.exec('COMMIT;');

    res.json({
      success: true,
      status: 'pending_verification',
      message: 'Your revised application has been resubmitted and is awaiting administrator verification.'
    });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to resubmit registration.' });
  }
});

// Login (supports Email Address as primary login identifier + legacy username)
router.post('/login', (req, res) => {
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

  const user = db.prepare(`
    SELECT id, username, email, password_hash, full_name, role, is_active, account_status,
           rejection_reason, suspension_reason, must_change_password, token_version
    FROM users
    WHERE LOWER(email) = ? OR LOWER(username) = ?
  `).get(loginId, loginId) as any;

  // Generic security error prevents user enumeration before password check
  const GENERIC_LOGIN_ERROR = 'Invalid email or password';
  if (!user) {
    recordFailedLogin(rateKey);
    res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    return;
  }

  const isValid = bcrypt.compareSync(password, user.password_hash);
  if (!isValid) {
    recordFailedLogin(rateKey);
    res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    return;
  }

  // Enforce verification and activation status ONLY after cryptographic password verification
  if (user.account_status === 'pending_verification') {
    res.status(403).json({
      error: 'Your account is pending administrator verification. You will be able to sign in once approved.',
      code: 'ACCOUNT_PENDING_VERIFICATION'
    });
    return;
  }

  if (user.account_status === 'rejected') {
    res.status(403).json({
      error: user.rejection_reason
        ? `Your registration was not approved: ${user.rejection_reason}`
        : 'Your registration was not approved by an administrator.',
      code: 'ACCOUNT_REJECTED',
      rejectionReason: user.rejection_reason || null
    });
    return;
  }

  if (user.account_status === 'suspended' || !user.is_active) {
    res.status(401).json({
      error: 'Account has been disabled or suspended. Please contact school administration.',
      code: 'ACCOUNT_SUSPENDED'
    });
    return;
  }

  // Clear rate-limit attempts on successful verification
  resetLoginAttempts(rateKey);

  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
  logAudit(user.id, user.username, 'USER_LOGIN', 'users', user.id, { message: 'Successful login' }, req.ip);

  const snapshot = getSelfAccountSnapshot(user.id);
  const tokenVersion = user.token_version || 1;
  const mustChangePassword = Boolean(user.must_change_password);
  const token = signAuthToken({
    id: user.id,
    username: user.username,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    account_status: user.account_status,
    must_change_password: mustChangePassword,
    token_version: tokenVersion
  });

  res.json({
    token,
    mustChangePassword,
    user: snapshot || {
      id: user.id,
      username: user.username,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      account_status: user.account_status,
      must_change_password: mustChangePassword,
      mustChangePassword,
      token_version: tokenVersion
    }
  });
});

// Logout & Revoke Session
router.post('/logout', requireAuth, (req, res) => {
  const userId = req.user!.id;

  // Invalidate all tokens for this user by incrementing token_version
  db.prepare('UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?').run(userId);

  logAudit(userId, req.user!.username, 'USER_LOGOUT', 'users', userId, { message: 'Session revoked' }, req.ip);

  res.json({ success: true, message: 'Logged out successfully. Session revoked.' });
});

// Current User Profile (Full Staff Metadata, Meta Dates, Assignments & Activity)
router.get('/me', requireAuth, (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const userSnapshot = getSelfAccountSnapshot(req.user.id);

  if (!userSnapshot || !userSnapshot.is_active || userSnapshot.account_status !== 'verified') {
    res.status(401).json({ error: 'User not found or inactive.' });
    return;
  }

  res.json({ user: userSnapshot });
});

// Update Personal Profile & Staff Metadata (Full Name, Contacts, Dates, Optional Email)
router.put('/profile', requireAuth, (req, res) => {
  ensureStaffProfileMetaColumns(db);
  const userId = req.user!.id;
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

  const currentUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
  if (!currentUser) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  let cleanEmail = String(currentUser.email).trim().toLowerCase();
  if (email !== undefined) {
    if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      res.status(400).json({ error: 'A valid email address is required.' });
      return;
    }
    cleanEmail = email.trim().toLowerCase();
  }

  const cleanFullName = full_name.trim();
  const emailChanged = cleanEmail !== String(currentUser.email).toLowerCase();

  if (emailChanged) {
    if (!currentPassword || !bcrypt.compareSync(currentPassword, currentUser.password_hash)) {
      res.status(400).json({ error: 'Current password verification is required to change your login email address.' });
      return;
    }
    const existing = db
      .prepare('SELECT id FROM users WHERE (LOWER(email) = ? OR LOWER(username) = ?) AND id != ?')
      .get(cleanEmail, cleanEmail, userId) as any;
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

  const nextVersion = emailChanged ? (currentUser.token_version || 1) + 1 : currentUser.token_version || 1;
  const nextUsername =
    emailChanged && currentUser.username.toLowerCase() === currentUser.email.toLowerCase()
      ? cleanEmail
      : currentUser.username;

  db.exec('BEGIN IMMEDIATE;');
  try {
    if (emailChanged) {
      db.prepare(`
        UPDATE users
        SET full_name = ?, email = ?, username = ?, email_updated_at = datetime('now'), token_version = ?
        WHERE id = ?
      `).run(cleanFullName, cleanEmail, nextUsername, nextVersion, userId);
    } else {
      db.prepare(`
        UPDATE users SET full_name = ?, token_version = ? WHERE id = ?
      `).run(cleanFullName, nextVersion, userId);
    }

    const existingProfile = db.prepare('SELECT staff_id FROM staff_profiles WHERE user_id = ?').get(userId) as
      | { staff_id: string }
      | undefined;

    let effectiveStaffId = existingProfile?.staff_id;
    if (!effectiveStaffId) {
      const candidate = String(currentUser.username || `STAFF-${userId}`).trim().toUpperCase();
      const collision = db
        .prepare('SELECT id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?) AND user_id != ?')
        .get(candidate, userId);
      effectiveStaffId = collision ? `STAFF-${userId}` : candidate;
    }

    ensureStaffProfileTx(db, {
      userId,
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
      userId,
      nextUsername,
      emailChanged ? 'USER_EMAIL_CHANGE' : 'USER_PROFILE_UPDATE',
      'users',
      userId,
      { full_name: cleanFullName, emailChanged },
      req.ip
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

  const updatedSnapshot = getSelfAccountSnapshot(userId);
  const freshToken = emailChanged && updatedSnapshot ? signAuthToken(updatedSnapshot) : undefined;

  res.json({
    success: true,
    message: 'Profile details updated successfully.',
    token: freshToken,
    user: updatedSnapshot
  });
});

// Dedicated Email & Login Identity Update (requires current password + confirmation match)
router.put('/email', requireAuth, (req, res) => {
  ensureStaffProfileMetaColumns(db);
  const userId = req.user!.id;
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

  const currentUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
  if (!currentUser) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  if (!bcrypt.compareSync(currentPassword, currentUser.password_hash)) {
    res.status(400).json({ error: 'Current password verification failed.' });
    return;
  }

  if (cleanNewEmail === String(currentUser.email).toLowerCase()) {
    res.status(400).json({ error: 'The new email address matches your current email address.' });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM users WHERE (LOWER(email) = ? OR LOWER(username) = ?) AND id != ?')
    .get(cleanNewEmail, cleanNewEmail, userId);
  if (existing) {
    res.status(409).json({
      error: 'This email address is already registered to another account.',
      code: 'EMAIL_EXISTS'
    });
    return;
  }

  const nextVersion = (currentUser.token_version || 1) + 1;
  const nextUsername =
    currentUser.username.toLowerCase() === currentUser.email.toLowerCase()
      ? cleanNewEmail
      : currentUser.username;

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      UPDATE users
      SET email = ?, username = ?, email_updated_at = datetime('now'), token_version = ?
      WHERE id = ?
    `).run(cleanNewEmail, nextUsername, nextVersion, userId);

    logAuditTx(
      db,
      userId,
      nextUsername,
      'USER_EMAIL_CHANGE',
      'users',
      userId,
      { previousEmail: currentUser.email, newEmail: cleanNewEmail },
      req.ip
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to update email address.' });
    return;
  }

  const updatedSnapshot = getSelfAccountSnapshot(userId);
  const newToken = updatedSnapshot ? signAuthToken(updatedSnapshot) : undefined;

  res.json({
    success: true,
    message: 'Login email updated successfully. Your active session has been renewed.',
    token: newToken,
    user: updatedSnapshot
  });
});

// Change Password for Logged-In User (also clears forced temporary password flag)
router.put('/change-password', requireAuth, (req, res) => {
  ensureStaffProfileMetaColumns(db);
  const userId = req.user!.id;
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: 'Both current password and new password are required.' });
    return;
  }

  const user = db.prepare('SELECT id, username, email, password_hash, full_name, role, account_status, token_version FROM users WHERE id = ?').get(userId) as any;
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const isValid = bcrypt.compareSync(currentPassword, user.password_hash);
  if (!isValid) {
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

  const salt = bcrypt.genSaltSync(10);
  const newHash = bcrypt.hashSync(newPassword, salt);
  const nextVersion = (user.token_version || 1) + 1;

  db.prepare(
    `UPDATE users
     SET password_hash = ?, must_change_password = 0, password_changed_at = datetime('now'), token_version = ?
     WHERE id = ?`
  ).run(newHash, nextVersion, userId);

  logAudit(userId, user.username, 'PASSWORD_CHANGE', 'users', userId, { message: 'Password changed by user' }, req.ip);

  const updatedSnapshot = getSelfAccountSnapshot(userId);
  const newToken = signAuthToken({
    id: user.id,
    username: user.username,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    account_status: user.account_status,
    must_change_password: false,
    token_version: nextVersion
  });

  res.json({
    success: true,
    message: 'Password changed successfully.',
    token: newToken,
    user: updatedSnapshot
  });
});

export default router;
