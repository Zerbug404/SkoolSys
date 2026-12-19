import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { db, ensureStaffProfileMetaColumns } from '../db/database.js';
import { requireAuth, requireRole, SystemRole, isAdminRole } from '../middleware/auth.js';
import { logAudit } from '../utils/audit.js';
import { runSeed } from '../db/seed.js';
import {
  grantAcademicAuthorization,
  revokeAcademicAuthorization,
  AcademicAuthRole,
  GradeBand
} from '../services/academicAuthorizationService.js';
import {
  StaffServiceError,
  generateSecureTemporaryPassword,
  assertCanManageTargetAccount,
  getEnrichedStaffRecord,
  syncStaffAccessTx,
  ensureStaffProfileTx
} from '../services/staffService.js';

import { parseCsvRows, sanitizeFormulaInjection } from '../utils/csv.js';

export { sanitizeFormulaInjection };

const router = Router();

// Require Admin (Principal) or Super Admin (Developer) for all admin routes
router.use(requireAuth, requireRole(['admin', 'super_admin']));

// List All System Users (User Role Management — includes Super Admin, Admin, Sectional Head, Teacher)
router.get('/users', (req, res) => {
  const { account_status, role, search } = req.query;

  let query = `
    SELECT u.id, u.username, u.email, u.full_name, u.role, u.is_active,
           u.account_status, u.must_change_password, u.last_login_at,
           u.verified_at, u.rejected_at, u.rejection_reason,
           u.suspended_at, u.suspension_reason, u.created_at,
           sp.staff_id, sp.phone_number, sp.description,
           verifier.full_name as verified_by_name
    FROM users u
    LEFT JOIN staff_profiles sp ON u.id = sp.user_id
    LEFT JOIN users verifier ON u.verified_by_user_id = verifier.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (account_status && typeof account_status === 'string' && account_status !== 'all') {
    query += ' AND u.account_status = ?';
    params.push(account_status);
  }

  if (role && typeof role === 'string' && role !== 'all') {
    query += ' AND u.role = ?';
    params.push(role);
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(u.full_name) LIKE ? OR LOWER(u.email) LIKE ? OR
      LOWER(u.username) LIKE ? OR LOWER(COALESCE(sp.staff_id, '')) LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += `
    ORDER BY
      CASE u.role
        WHEN 'super_admin' THEN 1
        WHEN 'admin' THEN 2
        WHEN 'section_head' THEN 3
        WHEN 'teacher' THEN 4
        ELSE 5
      END ASC,
      u.full_name ASC
  `;

  const users = (db.prepare(query).all(...params) as any[]).map((u) => ({
    ...u,
    must_change_password: Boolean(u.must_change_password)
  }));
  res.json({ users });
});

/**
 * Institutional Password Policy Validator
 * Enforces minimum 8 characters with both letters and numbers.
 */
export function validatePasswordStrength(password: string): { valid: boolean; error?: string } {
  if (!password || typeof password !== 'string') {
    return { valid: false, error: 'Password is required.' };
  }
  if (password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters long.' };
  }
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    return { valid: false, error: 'Password must contain both letters and numbers for institutional security.' };
  }
  return { valid: true };
}

const VALID_SYSTEM_ROLES: SystemRole[] = ['super_admin', 'admin', 'section_head', 'teacher'];

// Create User (Direct Administrative Provisioning)
router.post('/users', (req, res) => {
  const { username, email, password, full_name, role, staff_id, phone_number, description } = req.body;

  if (!email || !full_name || !role) {
    res.status(400).json({ error: 'Full name, email, and role are required.' });
    return;
  }

  if (!VALID_SYSTEM_ROLES.includes(role)) {
    res.status(400).json({ error: `Invalid role. Must be one of: ${VALID_SYSTEM_ROLES.join(', ')}` });
    return;
  }

  // Only Super Admin can create Super Admin or Admin (Principal) accounts
  if (['super_admin', 'admin'].includes(role) && req.user!.role !== 'super_admin') {
    res.status(403).json({ error: 'Only a Super Admin can provision Admin or Super Admin accounts.' });
    return;
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const cleanFullName = String(full_name).trim();
  const cleanUsername = String(username || staff_id || cleanEmail.split('@')[0]).trim().toLowerCase();

  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  let temporaryPassword: string | undefined;
  let effectivePassword = password;
  let mustChangePassword = 0;

  if (effectivePassword) {
    const passCheck = validatePasswordStrength(effectivePassword);
    if (!passCheck.valid) {
      res.status(400).json({ error: passCheck.error });
      return;
    }
  } else {
    temporaryPassword = generateSecureTemporaryPassword(12);
    effectivePassword = temporaryPassword;
    mustChangePassword = 1;
  }

  const existing = db
    .prepare('SELECT id FROM users WHERE LOWER(username) = ? OR LOWER(email) = ?')
    .get(cleanUsername, cleanEmail);
  if (existing) {
    res.status(409).json({ error: 'Username or email already in use.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');
    const hash = bcrypt.hashSync(effectivePassword, 10);

    const result = db
      .prepare(`
        INSERT INTO users (
          username, email, password_hash, full_name, role, is_active,
          account_status, verified_by_user_id, verified_at, must_change_password, token_version
        )
        VALUES (?, ?, ?, ?, ?, 1, 'verified', ?, datetime('now'), ?, 1)
      `)
      .run(cleanUsername, cleanEmail, hash, cleanFullName, role, req.user!.id, mustChangePassword);

    const newUserId = Number(result.lastInsertRowid);

    // Maintain 1:1 staff profile for school staff roles (and any account where staff_id was explicitly provided)
    if (role !== 'super_admin' || staff_id) {
      const effectiveStaffId = String(staff_id || cleanUsername).trim().toUpperCase();
      ensureStaffProfileTx(db, {
        userId: newUserId,
        staffId: effectiveStaffId,
        phoneNumber: phone_number ? String(phone_number).trim() : null,
        description: description ? String(description).trim() : null
      });
    }

    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'USER_CREATE', 'users', newUserId, {
      username: cleanUsername,
      email: cleanEmail,
      role,
      full_name: cleanFullName
    }, req.ip);

    res.status(201).json({
      success: true,
      userId: newUserId,
      ...(temporaryPassword ? { temporaryPassword } : {})
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to create user.' });
  }
});

// Update User (Role, Account Status, Profile — enforces Super Admin / Admin governance boundaries)
router.put('/users/:id', (req, res) => {
  const targetId = Number(req.params.id);
  const { full_name, email, role, is_active, account_status, suspension_reason } = req.body;

  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as any;
  if (!current) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const nextRole = role ? String(role) : current.role;
  if (!VALID_SYSTEM_ROLES.includes(nextRole as SystemRole)) {
    res.status(400).json({ error: `Invalid role. Must be one of: ${VALID_SYSTEM_ROLES.join(', ')}` });
    return;
  }

  let nextStatus = current.account_status as string;
  let nextActive = Number(current.is_active);
  if (account_status && ['verified', 'suspended'].includes(account_status)) {
    if (['pending_verification', 'rejected'].includes(current.account_status)) {
      res.status(400).json({ error: 'Pending or rejected registrations must be verified or reopened via the registration workflow.' });
      return;
    }
    nextStatus = account_status;
    nextActive = account_status === 'verified' ? 1 : 0;
  } else if (is_active !== undefined) {
    if (['pending_verification', 'rejected'].includes(current.account_status)) {
      res.status(400).json({ error: 'Pending or rejected registrations must be verified before activation.' });
      return;
    }
    nextActive = is_active ? 1 : 0;
    nextStatus = is_active ? 'verified' : 'suspended';
  }

  try {
    assertCanManageTargetAccount(req.user!, current, {
      nextRole,
      nextStatus
    });
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const updatedFullName = full_name ? String(full_name).trim() : current.full_name;
  const updatedEmail = email ? String(email).trim().toLowerCase() : current.email;

  if (updatedEmail !== current.email) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updatedEmail)) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }
    const emailConflict = db.prepare('SELECT id FROM users WHERE LOWER(email) = ? AND id != ?').get(updatedEmail, targetId);
    if (emailConflict) {
      res.status(409).json({ error: 'Email already in use by another account.' });
      return;
    }
  }

  const isSuspending = nextStatus === 'suspended' && current.account_status !== 'suspended';
  const suspendedBy = nextStatus === 'suspended' ? (isSuspending ? req.user!.id : current.suspended_by_user_id) : null;
  const suspendedAt = nextStatus === 'suspended' ? (isSuspending ? new Date().toISOString() : current.suspended_at) : null;
  const suspendedReason = nextStatus === 'suspended'
    ? (suspension_reason ? String(suspension_reason).trim() : current.suspension_reason)
    : null;

  db.prepare(`
    UPDATE users SET
      full_name = ?,
      email = ?,
      role = ?,
      is_active = ?,
      account_status = ?,
      suspended_by_user_id = ?,
      suspended_at = ?,
      suspension_reason = ?,
      token_version = COALESCE(token_version, 1) + 1
    WHERE id = ?
  `).run(
    updatedFullName,
    updatedEmail,
    nextRole,
    nextActive,
    nextStatus,
    suspendedBy,
    suspendedAt,
    suspendedReason,
    targetId
  );

  logAudit(req.user!.id, req.user!.username, 'USER_UPDATE', 'users', targetId, {
    previousRole: current.role,
    nextRole,
    previousStatus: current.account_status,
    nextStatus,
    emailChanged: updatedEmail !== current.email
  }, req.ip);

  res.json({ success: true, message: 'User updated successfully. Existing sessions invalidated.' });
});

// Secure One-Time Temporary Password Reset (Shared by User Role Management & Staff Directory)
router.post(['/users/:id/reset-password', '/staff/:id/reset-password', '/teachers/:id/reset-password'], (req, res) => {
  const targetId = Number(req.params.id);
  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as any;

  if (!current) {
    res.status(404).json({ error: 'Account not found.' });
    return;
  }

  if (['pending_verification', 'rejected'].includes(current.account_status)) {
    res.status(400).json({ error: 'Verify the registration before issuing a temporary password.' });
    return;
  }

  try {
    assertCanManageTargetAccount(req.user!, current, { isPasswordReset: true });
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const temporaryPassword = generateSecureTemporaryPassword(12);
  const passHash = bcrypt.hashSync(temporaryPassword, 10);

  db.prepare(`
    UPDATE users SET
      password_hash = ?,
      must_change_password = 1,
      token_version = COALESCE(token_version, 1) + 1
    WHERE id = ?
  `).run(passHash, targetId);

  // Never log the temporaryPassword in audit logs or server logs
  logAudit(req.user!.id, req.user!.username, 'USER_TEMP_PASSWORD_ISSUED', 'users', targetId, {
    targetEmail: current.email,
    targetRole: current.role
  }, req.ip);

  res.json({
    success: true,
    temporaryPassword,
    message: 'One-time temporary password generated. All active sessions for this user have been invalidated.'
  });
});

// ==========================================
// SELF-REGISTRATION VERIFICATION QUEUE
// ==========================================

router.get('/registrations', (req, res) => {
  const { status } = req.query;

  let query = `
    SELECT u.id, u.username, u.email, u.full_name, u.role, u.is_active,
           u.account_status, u.created_at,
           u.rejected_at, u.rejection_reason,
           u.verified_at,
           sp.staff_id, sp.phone_number, sp.description,
           rejecter.full_name as rejected_by_name,
           verifier.full_name as verified_by_name
    FROM users u
    LEFT JOIN staff_profiles sp ON u.id = sp.user_id
    LEFT JOIN users rejecter ON u.rejected_by_user_id = rejecter.id
    LEFT JOIN users verifier ON u.verified_by_user_id = verifier.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (status && typeof status === 'string' && status !== 'all') {
    query += ' AND u.account_status = ?';
    params.push(status);
  } else {
    query += " AND u.account_status IN ('pending_verification', 'rejected')";
  }

  query += `
    ORDER BY
      CASE u.account_status
        WHEN 'pending_verification' THEN 1
        WHEN 'rejected' THEN 2
        ELSE 3
      END ASC,
      u.created_at DESC
  `;

  const registrations = db.prepare(query).all(...params);
  res.json({ registrations });
});

router.get('/registrations/:id', (req, res) => {
  const targetId = Number(req.params.id);
  const registration = getEnrichedStaffRecord(targetId);
  if (!registration) {
    res.status(404).json({ error: 'Registration record not found.' });
    return;
  }
  res.json({ registration });
});

router.post('/registrations/:id/verify', (req, res) => {
  const targetId = Number(req.params.id);
  const { role, classIds, sectionIds, notes } = req.body;

  if (targetId === Number(req.user!.id)) {
    res.status(403).json({ error: 'Administrators cannot verify their own registration.' });
    return;
  }

  if (!['teacher', 'section_head'].includes(role)) {
    res.status(400).json({ error: 'Verification role must be either "teacher" or "section_head".' });
    return;
  }

  const current = db
    .prepare(`
      SELECT u.*, sp.staff_id
      FROM users u
      LEFT JOIN staff_profiles sp ON u.id = sp.user_id
      WHERE u.id = ?
    `)
    .get(targetId) as any;

  if (!current) {
    res.status(404).json({ error: 'Registration request not found.' });
    return;
  }

  if (current.account_status !== 'pending_verification') {
    res.status(400).json({ error: `Account status is "${current.account_status}" and cannot be verified.` });
    return;
  }

  const cleanClassIds = Array.isArray(classIds)
    ? Array.from(new Set(classIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)))
    : [];
  const cleanSectionIds = Array.isArray(sectionIds)
    ? Array.from(new Set(sectionIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)))
    : [];

  if (role === 'teacher' && cleanClassIds.length === 0) {
    res.status(400).json({ error: 'Assign at least one class when verifying a Teacher.' });
    return;
  }
  if (role === 'section_head' && cleanSectionIds.length === 0) {
    res.status(400).json({ error: 'Assign at least one school section when verifying a Sectional Head.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    db.prepare(`
      UPDATE users SET
        role = ?,
        account_status = 'verified',
        is_active = 1,
        verified_by_user_id = ?,
        verified_at = datetime('now'),
        rejected_by_user_id = NULL,
        rejected_at = NULL,
        rejection_reason = NULL,
        token_version = COALESCE(token_version, 1) + 1
      WHERE id = ?
    `).run(role, req.user!.id, targetId);

    // Ensure 1:1 staff profile exists
    if (!current.staff_id) {
      ensureStaffProfileTx(db, {
        userId: targetId,
        staffId: (current.username || `STAFF-${targetId}`).toUpperCase(),
        phoneNumber: null,
        description: null
      });
    }

    syncStaffAccessTx(db, {
      userId: targetId,
      previousRole: current.role,
      targetRole: role as SystemRole,
      classIds: role === 'teacher' ? cleanClassIds : undefined,
      sectionIds: role === 'section_head' ? cleanSectionIds : undefined,
      actorUserId: req.user!.id,
      isVerification: true,
      notes: notes ? String(notes).trim() : undefined
    });

    db.exec('COMMIT;');

    const verifiedStaff = getEnrichedStaffRecord(targetId);

    logAudit(req.user!.id, req.user!.username, 'REGISTRATION_VERIFIED', 'users', targetId, {
      role,
      classIds: cleanClassIds,
      sectionIds: cleanSectionIds
    }, req.ip);

    res.json({
      success: true,
      message: `${current.full_name} has been verified as ${role === 'section_head' ? 'Sectional Head' : 'Teacher'}.`,
      staff: verifiedStaff
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to complete registration verification.' });
  }
});

router.post('/registrations/:id/reject', (req, res) => {
  const targetId = Number(req.params.id);
  const { reason } = req.body;

  if (targetId === Number(req.user!.id)) {
    res.status(403).json({ error: 'Administrators cannot reject their own account.' });
    return;
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason || cleanReason.length < 3) {
    res.status(400).json({ error: 'Please provide a clear rejection reason (at least 3 characters).' });
    return;
  }

  const current = db.prepare('SELECT id, full_name, email, account_status FROM users WHERE id = ?').get(targetId) as any;
  if (!current) {
    res.status(404).json({ error: 'Registration request not found.' });
    return;
  }

  if (current.account_status !== 'pending_verification') {
    res.status(400).json({ error: `Only pending registrations can be rejected (current status: ${current.account_status}).` });
    return;
  }

  db.prepare(`
    UPDATE users SET
      account_status = 'rejected',
      is_active = 0,
      rejected_by_user_id = ?,
      rejected_at = datetime('now'),
      rejection_reason = ?,
      token_version = COALESCE(token_version, 1) + 1
    WHERE id = ?
  `).run(req.user!.id, cleanReason, targetId);

  logAudit(req.user!.id, req.user!.username, 'REGISTRATION_REJECTED', 'users', targetId, {
    email: current.email,
    reason: cleanReason
  }, req.ip);

  res.json({ success: true, message: `Registration for "${current.full_name}" has been rejected.` });
});

router.post('/registrations/:id/reopen', (req, res) => {
  const targetId = Number(req.params.id);
  const current = db.prepare('SELECT id, full_name, email, account_status FROM users WHERE id = ?').get(targetId) as any;

  if (!current) {
    res.status(404).json({ error: 'Registration record not found.' });
    return;
  }
  if (current.account_status !== 'rejected') {
    res.status(400).json({ error: 'Only rejected registrations can be reopened.' });
    return;
  }

  db.prepare(`
    UPDATE users SET
      account_status = 'pending_verification',
      is_active = 0,
      token_version = COALESCE(token_version, 1) + 1
    WHERE id = ?
  `).run(targetId);

  logAudit(req.user!.id, req.user!.username, 'REGISTRATION_REOPENED', 'users', targetId, {
    email: current.email
  }, req.ip);

  res.json({ success: true, message: `Registration for "${current.full_name}" reopened to Pending Verification.` });
});

// ==========================================
// MODULE 1 & 2: CENTRAL STAFF DIRECTORY & BULK IMPORT
// ==========================================

const STAFF_DIRECTORY_ROLES: SystemRole[] = ['admin', 'section_head', 'teacher'];

function normalizeLegacyImportRole(rawRole: string): SystemRole {
  const r = rawRole.trim().toLowerCase();
  if (r === 'admin' || r === 'principal') return 'admin';
  if (['section_head', 'section_head_junior', 'section_head_senior', 'vp_academic', 'sectional_head'].includes(r)) {
    return 'section_head';
  }
  return 'teacher';
}

// List Verified School Staff (Staff Directory: excludes super_admin, pending_verification, and rejected accounts)
router.get(['/teachers', '/staff'], (req, res) => {
  const { search, role, status, sectionId } = req.query;

  let query = `
    SELECT DISTINCT u.id, u.full_name
    FROM users u
    LEFT JOIN staff_profiles sp ON u.id = sp.user_id
    WHERE u.role IN ('admin', 'section_head', 'teacher')
      AND u.account_status IN ('verified', 'suspended')
  `;
  const params: any[] = [];

  if (role && typeof role === 'string' && role !== 'all') {
    query += ' AND u.role = ?';
    params.push(role);
  }

  if (status && typeof status === 'string' && status !== 'all') {
    if (status === 'active' || status === 'verified') {
      query += " AND u.account_status = 'verified' AND u.is_active = 1";
    } else if (status === 'inactive' || status === 'suspended') {
      query += " AND (u.account_status = 'suspended' OR u.is_active = 0)";
    }
  }

  if (sectionId && typeof sectionId === 'string' && sectionId !== 'all' && Number.isInteger(Number(sectionId))) {
    const sId = Number(sectionId);
    query += `
      AND (
        EXISTS (SELECT 1 FROM section_head_assignments sha WHERE sha.user_id = u.id AND sha.section_id = ?)
        OR EXISTS (SELECT 1 FROM classes c WHERE c.class_teacher_id = u.id AND c.section_id = ?)
        OR EXISTS (
          SELECT 1 FROM teacher_assignments ta
          JOIN classes c ON ta.class_id = c.id
          WHERE ta.teacher_id = u.id AND c.section_id = ?
        )
      )
    `;
    params.push(sId, sId, sId);
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(u.full_name) LIKE ? OR LOWER(u.username) LIKE ? OR
      LOWER(u.email) LIKE ? OR LOWER(COALESCE(sp.staff_id, '')) LIKE ? OR
      LOWER(COALESCE(sp.phone_number, '')) LIKE ?
    )`;
    params.push(term, term, term, term, term);
  }

  query += ' ORDER BY u.full_name ASC';

  const rows = db.prepare(query).all(...params) as Array<{ id: number }>;
  const staff = rows
    .map((r) => getEnrichedStaffRecord(Number(r.id)))
    .filter((item): item is NonNullable<typeof item> => item !== null);

  // Return both keys so legacy callers reading `.teachers` and new callers reading `.staff` stay synchronized
  res.json({ staff, teachers: staff });
});

// Staff CSV Template Download
router.get(['/teachers/template', '/staff/template'], (req, res) => {
  const csvContent = [
    'full_name,staff_id,email,phone_number,role,description',
    '"M. I. Mohamed Rifas","STF-101","rifas@kcc.lk","+94 77 111 2233","teacher","Senior Mathematics & Class Teacher"',
    '"A. L. Fathima Rizna","STF-102","rizna@kcc.lk","+94 77 222 3344","section_head","Secondary Section 1 Head"',
    '"S. H. Ahmad Farhan","STF-103","farhan@kcc.lk","+94 77 333 4455","teacher","Science Class Teacher"'
  ].join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="kcc_staff_template.csv"');
  res.status(200).send(csvContent);
});

// Bulk Import Staff CSV (Preview & Commit -> creates pending_verification accounts + 1:1 staff_profiles)
router.post(['/teachers/import', '/staff/import'], (req, res) => {
  const { csvData, mode = 'preview' } = req.body;

  if (!csvData || typeof csvData !== 'string') {
    res.status(400).json({ error: 'Valid csvData text is required.' });
    return;
  }

  const rows = parseCsvRows(csvData);
  if (rows.length === 0) {
    res.status(400).json({ error: 'CSV file contains no data rows.' });
    return;
  }

  const previewRows: any[] = [];
  const seenEmails = new Set<string>();
  const seenStaffIds = new Set<string>();

  let validCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 1;
    const fullNameRaw = row.full_name || row.name || '';
    const emailRaw = row.email || '';
    const staffIdRaw = row.staff_id || row.username || row.id || '';
    const phoneRaw = row.phone_number || row.phone || '';
    const descriptionRaw = row.description || '';
    const roleRaw = row.role || 'teacher';

    const fullName = fullNameRaw.trim();
    const email = emailRaw.trim().toLowerCase();
    const derivedStaffId = (staffIdRaw.trim() || (email ? email.split('@')[0] : '')).toUpperCase().trim();
    const username = derivedStaffId.toLowerCase();
    const phoneNumber = phoneRaw ? phoneRaw.trim() : '';
    const description = descriptionRaw ? descriptionRaw.trim() : '';

    if (!fullName) {
      invalidCount++;
      previewRows.push({
        rowNumber: rowNum,
        full_name: fullNameRaw,
        staff_id: derivedStaffId,
        username,
        email,
        role: roleRaw,
        status: 'invalid',
        error: 'Full name is required'
      });
      continue;
    }

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      invalidCount++;
      previewRows.push({
        rowNumber: rowNum,
        full_name: fullName,
        staff_id: derivedStaffId,
        username,
        email: emailRaw,
        role: roleRaw,
        status: 'invalid',
        error: 'Valid email address is required'
      });
      continue;
    }

    let role = normalizeLegacyImportRole(roleRaw);
    if (role === 'admin' && req.user!.role !== 'super_admin') {
      role = 'teacher';
    }

    if (seenEmails.has(email) || seenStaffIds.has(derivedStaffId)) {
      duplicateCount++;
      previewRows.push({
        rowNumber: rowNum,
        full_name: fullName,
        staff_id: derivedStaffId,
        username,
        email,
        role,
        status: 'duplicate',
        error: 'Duplicate record in CSV file'
      });
      continue;
    }

    const existingDb = db
      .prepare(
        `SELECT u.id, u.full_name
         FROM users u
         LEFT JOIN staff_profiles sp ON u.id = sp.user_id
         WHERE LOWER(u.email) = ? OR LOWER(u.username) = ? OR LOWER(COALESCE(sp.staff_id, '')) = ?`
      )
      .get(email, username, derivedStaffId.toLowerCase()) as any;
    if (existingDb) {
      duplicateCount++;
      previewRows.push({
        rowNumber: rowNum,
        full_name: fullName,
        staff_id: derivedStaffId,
        username,
        email,
        role,
        status: 'duplicate',
        error: `Already exists in database (${existingDb.full_name})`
      });
      continue;
    }

    seenEmails.add(email);
    seenStaffIds.add(derivedStaffId);
    validCount++;

    previewRows.push({
      rowNumber: rowNum,
      full_name: fullName,
      staff_id: derivedStaffId,
      username,
      email,
      phone_number: phoneNumber,
      description,
      role,
      status: 'valid'
    });
  }

  if (mode === 'preview') {
    res.json({
      totalRows: rows.length,
      validCount,
      duplicateCount,
      invalidCount,
      preview: previewRows
    });
    return;
  }

  const eligibleRows = previewRows.filter((r) => r.status === 'valid');
  if (eligibleRows.length === 0) {
    res.status(400).json({ error: 'No valid, non-duplicate rows found to import.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const insertUserStmt = db.prepare(`
      INSERT INTO users (
        username, email, password_hash, full_name, role, is_active,
        account_status, must_change_password, token_version
      )
      VALUES (?, ?, ?, ?, ?, 0, 'pending_verification', 1, 1)
    `);

    let importedCount = 0;
    for (const r of eligibleRows) {
      const placeholderHash = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
      const userRes = insertUserStmt.run(r.username, r.email, placeholderHash, r.full_name, r.role);
      const newId = Number(userRes.lastInsertRowid);
      ensureStaffProfileTx(db, {
        userId: newId,
        staffId: r.staff_id,
        phoneNumber: r.phone_number || null,
        description: r.description || null
      });
      importedCount++;
    }

    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'STAFF_BULK_IMPORT', 'users', null, {
      importedCount,
      skippedDuplicates: duplicateCount,
      invalidRows: invalidCount,
      totalRows: rows.length
    }, req.ip);

    res.json({
      success: true,
      importedCount,
      duplicateCount,
      invalidCount,
      message: `Imported ${importedCount} staff member(s) into Pending Verification for role & access assignment.`
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to complete staff import transaction.' });
  }
});

// Get Single Verified Staff Member by ID (includes recent account & work activity)
router.get(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const staff = getEnrichedStaffRecord(teacherId);

  if (!staff || !STAFF_DIRECTORY_ROLES.includes(staff.role) || !['verified', 'suspended'].includes(staff.account_status)) {
    res.status(404).json({ error: 'Staff member not found in verified directory.' });
    return;
  }

  let recent_activity: Array<{
    id: number;
    action: string;
    entity_type: string;
    entity_id: string | null;
    details: Record<string, any> | null;
    ip_address: string | null;
    timestamp: string;
  }> = [];

  try {
    const rows = db
      .prepare(
        `SELECT id, action, entity_type, entity_id, details, ip_address, timestamp
         FROM audit_logs
         WHERE user_id = ?
         ORDER BY timestamp DESC, id DESC
         LIMIT 25`
      )
      .all(teacherId) as Array<{
      id: number;
      action: string;
      entity_type: string;
      entity_id: string | null;
      details: string | null;
      ip_address: string | null;
      timestamp: string;
    }>;

    recent_activity = rows.map((r) => {
      let parsedDetails: Record<string, any> | null = null;
      if (r.details) {
        try {
          parsedDetails = JSON.parse(r.details);
        } catch {
          parsedDetails = null;
        }
      }
      return {
        id: r.id,
        action: r.action,
        entity_type: r.entity_type,
        entity_id: r.entity_id || null,
        details: parsedDetails,
        ip_address: r.ip_address || null,
        timestamp: r.timestamp
      };
    });
  } catch {
    recent_activity = [];
  }

  const enrichedStaff = { ...staff, recent_activity };
  res.json({ staff: enrichedStaff, teacher: enrichedStaff });
});

// Create Verified Staff Member (Admin / Super Admin direct provisioning)
router.post(['/teachers', '/staff'], (req, res) => {
  const {
    full_name,
    staff_id,
    username,
    email,
    phone_number,
    description,
    role,
    password,
    is_active,
    classIds,
    sectionIds
  } = req.body;

  const cleanStaffIdInput = String(staff_id || username || '').trim().toUpperCase();
  if (!full_name || !email || !cleanStaffIdInput) {
    res.status(400).json({ error: 'Full name, Staff ID, and email are required.' });
    return;
  }

  const normalizedRole = normalizeLegacyImportRole(role || 'teacher');
  if (!STAFF_DIRECTORY_ROLES.includes(normalizedRole)) {
    res.status(400).json({ error: `Invalid staff role. Must be one of: ${STAFF_DIRECTORY_ROLES.join(', ')}` });
    return;
  }

  if (normalizedRole === 'admin' && req.user!.role !== 'super_admin') {
    res.status(403).json({ error: 'Only a Super Admin can create Principal / Admin staff accounts.' });
    return;
  }

  const cleanFullName = String(full_name).trim();
  const cleanEmail = String(email).trim().toLowerCase();
  const cleanUsername = String(username || cleanStaffIdInput).trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM users WHERE LOWER(username) = ? OR LOWER(email) = ?')
    .get(cleanUsername, cleanEmail);
  if (existing) {
    res.status(409).json({ error: 'A staff account with this email or username already exists.' });
    return;
  }

  let temporaryPassword: string | undefined;
  let effectivePassword = password;
  let mustChangePassword = 0;

  if (effectivePassword) {
    const passCheck = validatePasswordStrength(effectivePassword);
    if (!passCheck.valid) {
      res.status(400).json({ error: passCheck.error });
      return;
    }
  } else {
    temporaryPassword = generateSecureTemporaryPassword(12);
    effectivePassword = temporaryPassword;
    mustChangePassword = 1;
  }

  const activeFlag = is_active !== undefined ? (is_active ? 1 : 0) : 1;
  const accountStatus = activeFlag === 1 ? 'verified' : 'suspended';

  try {
    db.exec('BEGIN IMMEDIATE;');
    const passHash = bcrypt.hashSync(effectivePassword, 10);

    const result = db
      .prepare(`
        INSERT INTO users (
          username, email, password_hash, full_name, role, is_active,
          account_status, verified_by_user_id, verified_at, must_change_password, token_version
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, 1)
      `)
      .run(
        cleanUsername,
        cleanEmail,
        passHash,
        cleanFullName,
        normalizedRole,
        activeFlag,
        accountStatus,
        req.user!.id,
        mustChangePassword
      );

    const newStaffId = Number(result.lastInsertRowid);

    ensureStaffProfileTx(db, {
      userId: newStaffId,
      staffId: cleanStaffIdInput,
      phoneNumber: phone_number ? String(phone_number).trim() : null,
      description: description ? String(description).trim() : null
    });

    syncStaffAccessTx(db, {
      userId: newStaffId,
      targetRole: normalizedRole,
      classIds: Array.isArray(classIds) ? classIds.map(Number) : undefined,
      sectionIds: Array.isArray(sectionIds) ? sectionIds.map(Number) : undefined,
      actorUserId: req.user!.id,
      isVerification: true,
      notes: 'Created directly in Staff Directory'
    });

    db.exec('COMMIT;');

    const createdStaff = getEnrichedStaffRecord(newStaffId);

    logAudit(req.user!.id, req.user!.username, 'STAFF_CREATE', 'users', newStaffId, {
      staffId: cleanStaffIdInput,
      full_name: cleanFullName,
      email: cleanEmail,
      role: normalizedRole,
      account_status: accountStatus
    }, req.ip);

    res.status(201).json({
      success: true,
      staff: createdStaff,
      teacher: createdStaff,
      ...(temporaryPassword ? { temporaryPassword } : {})
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to create staff record.' });
  }
});

// Update Verified Staff Member (Profile, Role, Dynamic Class/Section Assignments, Suspension)
router.put(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const {
    full_name,
    email,
    staff_id,
    phone_number,
    description,
    role,
    is_active,
    account_status,
    suspension_reason,
    classIds,
    sectionIds
  } = req.body;

  const current = db
    .prepare(`
      SELECT u.*, sp.staff_id as existing_staff_id, sp.phone_number as existing_phone, sp.description as existing_description
      FROM users u
      LEFT JOIN staff_profiles sp ON u.id = sp.user_id
      WHERE u.id = ? AND u.role IN ('admin', 'section_head', 'teacher')
    `)
    .get(teacherId) as any;

  if (!current || !['verified', 'suspended'].includes(current.account_status)) {
    res.status(404).json({ error: 'Verified staff member not found.' });
    return;
  }

  const nextRole = role ? normalizeLegacyImportRole(String(role)) : (current.role as SystemRole);
  if (!STAFF_DIRECTORY_ROLES.includes(nextRole)) {
    res.status(400).json({ error: `Invalid staff role. Must be one of: ${STAFF_DIRECTORY_ROLES.join(', ')}` });
    return;
  }

  let nextStatus = current.account_status as string;
  let nextActive = Number(current.is_active);
  if (account_status && ['verified', 'suspended'].includes(account_status)) {
    nextStatus = account_status;
    nextActive = account_status === 'verified' ? 1 : 0;
  } else if (is_active !== undefined) {
    nextActive = is_active ? 1 : 0;
    nextStatus = is_active ? 'verified' : 'suspended';
  }

  try {
    assertCanManageTargetAccount(req.user!, current, {
      nextRole,
      nextStatus
    });
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const updatedFullName = full_name !== undefined ? String(full_name).trim() : current.full_name;
  const updatedEmail = email !== undefined ? String(email).trim().toLowerCase() : current.email;
  const updatedStaffId = staff_id !== undefined
    ? String(staff_id).trim().toUpperCase()
    : (current.existing_staff_id || String(current.username || `STAFF-${teacherId}`).toUpperCase());

  if (!updatedFullName) {
    res.status(400).json({ error: 'Full name cannot be empty.' });
    return;
  }

  if (!updatedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updatedEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  if (updatedEmail !== current.email) {
    const emailConflict = db.prepare('SELECT id FROM users WHERE LOWER(email) = ? AND id != ?').get(updatedEmail, teacherId);
    if (emailConflict) {
      res.status(409).json({ error: 'Email already in use by another account.' });
      return;
    }
  }

  const isSuspending = nextStatus === 'suspended' && current.account_status !== 'suspended';
  const suspendedBy = nextStatus === 'suspended' ? (isSuspending ? req.user!.id : current.suspended_by_user_id) : null;
  const suspendedAt = nextStatus === 'suspended' ? (isSuspending ? new Date().toISOString() : current.suspended_at) : null;
  const suspendedReason = nextStatus === 'suspended'
    ? (suspension_reason ? String(suspension_reason).trim() : current.suspension_reason)
    : null;

  const shouldBumpToken =
    nextRole !== current.role ||
    nextStatus !== current.account_status ||
    updatedEmail !== current.email;

  try {
    db.exec('BEGIN IMMEDIATE;');

    db.prepare(`
      UPDATE users SET
        full_name = ?,
        email = ?,
        role = ?,
        is_active = ?,
        account_status = ?,
        suspended_by_user_id = ?,
        suspended_at = ?,
        suspension_reason = ?,
        token_version = CASE WHEN ? = 1 THEN COALESCE(token_version, 1) + 1 ELSE token_version END
      WHERE id = ?
    `).run(
      updatedFullName,
      updatedEmail,
      nextRole,
      nextActive,
      nextStatus,
      suspendedBy,
      suspendedAt,
      suspendedReason,
      shouldBumpToken ? 1 : 0,
      teacherId
    );

    ensureStaffProfileTx(db, {
      userId: teacherId,
      staffId: updatedStaffId,
      phoneNumber: phone_number !== undefined
        ? (phone_number ? String(phone_number).trim() : null)
        : current.existing_phone,
      description: description !== undefined
        ? (description ? String(description).trim() : null)
        : current.existing_description
    });

    syncStaffAccessTx(db, {
      userId: teacherId,
      previousRole: current.role,
      targetRole: nextRole,
      classIds: Array.isArray(classIds) ? classIds.map(Number) : undefined,
      sectionIds: Array.isArray(sectionIds) ? sectionIds.map(Number) : undefined,
      actorUserId: req.user!.id
    });

    db.exec('COMMIT;');

    const updatedStaff = getEnrichedStaffRecord(teacherId);

    logAudit(req.user!.id, req.user!.username, 'STAFF_UPDATE', 'users', teacherId, {
      previousRole: current.role,
      role: nextRole,
      previousEmail: updatedEmail !== current.email ? current.email : undefined,
      email: updatedEmail !== current.email ? updatedEmail : undefined,
      account_status: nextStatus,
      classIdsUpdated: Array.isArray(classIds),
      sectionIdsUpdated: Array.isArray(sectionIds)
    }, req.ip);

    res.json({
      success: true,
      message: 'Staff member updated successfully.',
      staff: updatedStaff,
      teacher: updatedStaff
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to update staff record.' });
  }
});

// Suspend / Deactivate Staff Member (Soft Deactivation — preserves historical attendance & academic records)
router.delete(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim()
    : 'Suspended by administrator';

  const teacher = db.prepare('SELECT id, full_name, username, role, account_status FROM users WHERE id = ?').get(teacherId) as any;
  if (!teacher || teacher.role === 'super_admin') {
    res.status(404).json({ error: 'Staff member not found.' });
    return;
  }

  try {
    assertCanManageTargetAccount(req.user!, teacher, { nextStatus: 'suspended' });
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  db.prepare(`
    UPDATE users SET
      is_active = 0,
      account_status = 'suspended',
      suspended_by_user_id = ?,
      suspended_at = datetime('now'),
      suspension_reason = ?,
      token_version = COALESCE(token_version, 1) + 1
    WHERE id = ?
  `).run(req.user!.id, reason, teacherId);

  logAudit(req.user!.id, req.user!.username, 'STAFF_SUSPEND', 'users', teacherId, {
    staffName: teacher.full_name,
    username: teacher.username,
    reason
  }, req.ip);

  res.json({ success: true, message: `Staff account "${teacher.full_name}" suspended.` });
});

// Teacher Assignments List
router.get('/assignments', (req, res) => {
  const assignments = db.prepare(`
    SELECT ta.*, u.full_name as teacher_name, u.email as teacher_email,
           c.name as class_name, c.grade,
           s.name as subject_name, s.code as subject_code
    FROM teacher_assignments ta
    JOIN users u ON ta.teacher_id = u.id
    JOIN classes c ON ta.class_id = c.id
    LEFT JOIN subjects s ON ta.subject_id = s.id
    ORDER BY c.grade ASC, c.name ASC, ta.assignment_type ASC
  `).all();

  res.json({ assignments });
});

// Create Teacher Assignment
router.post('/assignments', (req, res) => {
  const { teacher_id, class_id, subject_id, assignment_type } = req.body;

  if (!teacher_id || !class_id || !assignment_type) {
    res.status(400).json({ error: 'teacher_id, class_id, and assignment_type are required.' });
    return;
  }

  if (!['class_teacher', 'subject_teacher'].includes(String(assignment_type))) {
    res.status(400).json({ error: 'assignment_type must be either "class_teacher" or "subject_teacher".' });
    return;
  }

  const teacherIdNum = Number(teacher_id);
  const classIdNum = Number(class_id);
  const subjectIdNum = subject_id ? Number(subject_id) : null;

  if (!Number.isInteger(teacherIdNum) || teacherIdNum <= 0 || !Number.isInteger(classIdNum) || classIdNum <= 0) {
    res.status(400).json({ error: 'teacher_id and class_id must be valid positive integers.' });
    return;
  }

  const teacherExists = db.prepare('SELECT id FROM users WHERE id = ?').get(teacherIdNum);
  if (!teacherExists) {
    res.status(404).json({ error: 'Teacher user not found.' });
    return;
  }

  const classExists = db.prepare('SELECT id FROM classes WHERE id = ?').get(classIdNum);
  if (!classExists) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  if (subjectIdNum !== null) {
    if (!Number.isInteger(subjectIdNum) || subjectIdNum <= 0) {
      res.status(400).json({ error: 'subject_id must be a valid positive integer.' });
      return;
    }
    const subjectExists = db.prepare('SELECT id FROM subjects WHERE id = ?').get(subjectIdNum);
    if (!subjectExists) {
      res.status(404).json({ error: 'Subject not found.' });
      return;
    }
  }

  const currentYear = db.prepare('SELECT id FROM academic_years WHERE is_current = 1').get() as { id: number };

  const stmt = db.prepare(`
    INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id)
    VALUES (?, ?, ?, ?, ?)
  `);

  const result = stmt.run(
    teacherIdNum,
    classIdNum,
    subjectIdNum,
    assignment_type,
    currentYear?.id || null
  );

  // If this is a class teacher assignment, update class table's class_teacher_id
  if (assignment_type === 'class_teacher') {
    db.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(teacherIdNum, classIdNum);
  }

  const newAssignmentId = Number(result.lastInsertRowid);
  logAudit(req.user!.id, req.user!.username, 'ASSIGNMENT_CREATE', 'teacher_assignments', newAssignmentId, req.body, req.ip);

  res.status(201).json({ success: true, id: newAssignmentId });
});

// Delete Teacher Assignment
router.delete('/assignments/:id', (req, res) => {
  const id = Number(req.params.id);
  const assignment = db.prepare('SELECT * FROM teacher_assignments WHERE id = ?').get(id) as any;

  if (assignment && assignment.assignment_type === 'class_teacher') {
    db.prepare('DELETE FROM teacher_assignments WHERE id = ?').run(id);
    const fallback = db
      .prepare(
        "SELECT teacher_id FROM teacher_assignments WHERE class_id = ? AND assignment_type = 'class_teacher' ORDER BY id ASC LIMIT 1"
      )
      .get(assignment.class_id) as { teacher_id: number } | undefined;
    db.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(
      fallback ? fallback.teacher_id : null,
      assignment.class_id
    );
  } else {
    db.prepare('DELETE FROM teacher_assignments WHERE id = ?').run(id);
  }

  logAudit(req.user!.id, req.user!.username, 'ASSIGNMENT_DELETE', 'teacher_assignments', id, assignment, req.ip);

  res.json({ success: true, message: 'Assignment removed.' });
});

// List Academic Staff Authorizations
router.get('/academic-authorizations', (req, res) => {
  const { user_id, academic_year_id, is_active } = req.query;

  let query = `
    SELECT asa.*, u.full_name as user_full_name, u.email as user_email, u.role as system_role,
           ay.name as academic_year_name,
           granter.full_name as granter_name,
           revoker.full_name as revoker_name
    FROM academic_staff_authorizations asa
    JOIN users u ON asa.user_id = u.id
    JOIN academic_years ay ON asa.academic_year_id = ay.id
    JOIN users granter ON asa.granted_by_user_id = granter.id
    LEFT JOIN users revoker ON asa.revoked_by_user_id = revoker.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (user_id) {
    query += ' AND asa.user_id = ?';
    params.push(Number(user_id));
  }
  if (academic_year_id) {
    query += ' AND asa.academic_year_id = ?';
    params.push(Number(academic_year_id));
  }
  if (is_active !== undefined) {
    query += ' AND asa.is_active = ?';
    params.push(is_active === 'true' || is_active === '1' ? 1 : 0);
  }

  query += ' ORDER BY asa.id DESC';
  const authorizations = db.prepare(query).all(...params);
  res.json({ authorizations });
});

// Grant Academic Staff Authorization
router.post('/academic-authorizations', (req, res) => {
  const { user_id, academic_year_id, auth_role, grade_band } = req.body;

  if (!user_id || !academic_year_id || !auth_role || !grade_band) {
    res.status(400).json({ error: 'user_id, academic_year_id, auth_role, and grade_band are required.' });
    return;
  }

  const validRoles: AcademicAuthRole[] = ['principal', 'vice_principal_academic', 'section_head'];
  if (!validRoles.includes(auth_role)) {
    res.status(400).json({ error: `Invalid auth_role '${auth_role}'. Must be one of: ${validRoles.join(', ')}.` });
    return;
  }

  const validBands: GradeBand[] = ['junior_6_9', 'ol_10_11', 'al_12_13', 'all'];
  if (!validBands.includes(grade_band)) {
    res.status(400).json({ error: `Invalid grade_band '${grade_band}'. Must be one of: ${validBands.join(', ')}.` });
    return;
  }

  try {
    const result = grantAcademicAuthorization({
      userId: Number(user_id),
      academicYearId: Number(academic_year_id),
      authRole: auth_role as AcademicAuthRole,
      gradeBand: grade_band as GradeBand,
      grantedByUserId: req.user!.id
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'ACADEMIC_AUTHORIZATION_GRANT',
      'academic_staff_authorizations',
      result.id,
      { user_id, academic_year_id, auth_role, grade_band },
      req.ip
    );

    res.status(201).json({ success: true, id: result.id });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to grant academic authorization.' });
  }
});

// Revoke Academic Staff Authorization
router.post('/academic-authorizations/:id/revoke', (req, res) => {
  const authorizationId = Number(req.params.id);
  const { reason } = req.body;

  if (!reason || !reason.trim()) {
    res.status(400).json({ error: 'A mandatory revocation reason must be provided.' });
    return;
  }

  try {
    revokeAcademicAuthorization({
      authorizationId,
      revokedByUserId: req.user!.id,
      reason: reason.trim()
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'ACADEMIC_AUTHORIZATION_REVOKE',
      'academic_staff_authorizations',
      authorizationId,
      { reason: reason.trim() },
      req.ip
    );

    res.json({ success: true, message: 'Academic authorization revoked successfully.' });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to revoke academic authorization.' });
  }
});

// Audit Logs
router.get('/audit-logs', (req, res) => {
  const { action, limit = 100 } = req.query;
  const parsedLimit = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 500);

  let query = 'SELECT * FROM audit_logs';
  const params: any[] = [];

  if (action && typeof action === 'string') {
    query += ' WHERE action = ?';
    params.push(action);
  }

  query += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(parsedLimit);

  const logs = db.prepare(query).all(...params);
  res.json({ logs });
});

// Full System Backup Export (JSON dump — excludes credentials & token secrets)
router.get('/backup', (req, res) => {
  const tables = [
    'staff_profiles', 'assignment_history', 'academic_years', 'academic_terms',
    'sections', 'classes', 'subjects', 'class_subjects', 'teacher_assignments',
    'students', 'enrollments', 'student_subject_enrollments',
    'attendance_sessions', 'attendance_records', 'audit_logs',
    'section_head_assignments', 'academic_staff_authorizations',
    'school_periods', 'timetable_settings', 'classroom_period_statuses',
    'school_information', 'school_daily_period_schedules', 'school_calendar_overrides'
  ];

  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((r) => r.name)
  );

  const backupData: Record<string, any[]> = {};

  ensureStaffProfileMetaColumns(db);

  // Explicitly omit password_hash and token_version from user exports
  const usersSql = req.user!.role === 'super_admin'
    ? `SELECT id, username, email, full_name, role, is_active, account_status,
              verified_by_user_id, verified_at, rejected_by_user_id, rejected_at, rejection_reason,
              suspended_by_user_id, suspended_at, suspension_reason, must_change_password,
              last_login_at, password_changed_at, email_updated_at, created_at
       FROM users`
    : `SELECT id, username, email, full_name, role, is_active, account_status,
              verified_by_user_id, verified_at, rejected_by_user_id, rejected_at, rejection_reason,
              suspended_by_user_id, suspended_at, suspension_reason, must_change_password,
              last_login_at, password_changed_at, email_updated_at, created_at
       FROM users
       WHERE role != 'super_admin'`;
  backupData.users = db.prepare(usersSql).all();

  for (const table of tables) {
    if (existingTables.has(table)) {
      backupData[table] = db.prepare(`SELECT * FROM "${table}"`).all();
    }
  }

  const exportPayload = {
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    institution: 'SkoolSys Management System',
    data: backupData
  };

  logAudit(req.user!.id, req.user!.username, 'BACKUP_EXPORT', 'System', null, { tablesCount: Object.keys(backupData).length }, req.ip);

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename=skoolsys-backup-${Date.now()}.json`);
  res.json(exportPayload);
});

// Restore System Backup (CONTAINMENT GUARD: Disabled for data safety; live transactional restore scheduled for PR-006)
router.post('/restore', (req, res) => {
  logAudit(
    req.user!.id,
    req.user!.username,
    'SECURITY_CONTAINMENT_BLOCK',
    'System',
    null,
    { reason: 'Attempted invocation of disabled non-transactional restore endpoint' },
    req.ip
  );

  res.status(503).json({
    error: 'Database restore is disabled for safety during live operations. Live atomic transactional recovery is scheduled for PR-006. Restore must be performed strictly during offline maintenance with server process and all database connections shut down.',
    status: 'disabled',
    safety_notice: 'Destructive live restore is blocked to prevent database corruption. Use verified offline backup utilities under controlled maintenance.'
  });
});

// Re-seed Database Demo Data (CONTAINMENT GUARD: Disabled in standard API routes to protect school data)
router.post('/reset-seed', (req, res) => {
  logAudit(
    req.user!.id,
    req.user!.username,
    'SECURITY_CONTAINMENT_BLOCK',
    'System',
    null,
    { reason: 'Attempted invocation of disabled reset-seed endpoint' },
    req.ip
  );

  res.status(503).json({
    error: 'Database reset-seed endpoint is disabled for safety. Run migrations or seeds strictly via controlled offline CLI scripts.',
    status: 'disabled',
    safety_notice: 'Destructive database wipe is blocked to protect school data.'
  });
});

export default router;
