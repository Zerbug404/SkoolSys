import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { DatabaseSync } from 'node:sqlite';
import { db, ensureStaffProfileMetaColumns } from '../db/database.js';
import { requireAuth, requireRole, SystemRole } from '../middleware/auth.js';
import { logAudit, logAuditTx } from '../utils/audit.js';
import { isLegacyPasswordLoginEnabled } from '../config/authConfig.js';
import {
  grantAcademicAuthorization,
  revokeAcademicAuthorization,
  AcademicAuthRole,
  GradeBand
} from '../services/academicAuthorizationService.js';
import {
  StaffServiceError,
  assertCanManageTargetAccount,
  getEnrichedStaffRecord,
  syncStaffAccessTx,
  ensureStaffProfileTx
} from '../services/staffService.js';
import {
  StaffBulkError,
  buildStaffExportCsv,
  commitStaffImport,
  evaluateStaffImport,
  getStaffExportCapability,
  getStaffImportTemplateCsv,
  listStaffImportBatches
} from '../services/staffBulkService.js';

import { parseCsvRows, sanitizeFormulaInjection } from '../utils/csv.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import {
  BackupManagerError,
  acknowledgeTodayBackupReminder,
  createManagedBackup,
  deleteManagedBackupFile,
  enforceBackupRetentionPolicy,
  evaluateBackupScheduleAndCatchup,
  getBackupStatusSnapshot,
  getCoveredDatesSet,
  getDownloadableBackupFile,
  getOrInitBackupPolicy,
  listBackupHistory,
  promoteBackupToMaster,
  resolveBackupScheduleForDate,
  updateBackupPolicy
} from '../services/backupManagerService.js';
import {
  AcademicRolloverError,
  getRolloverPreview,
  executeRollover
} from '../services/academicRolloverService.js';

export { sanitizeFormulaInjection };

const router = Router();

// Require Admin (Principal) or Super Admin (Developer) for all admin routes
router.use(requireAuth, requireRole(['admin', 'super_admin']));

function countOtherFunctioningAdmins(
  txDb: DatabaseSync,
  options: { excludeAccountId?: number; excludeStaffId?: number; targetRole?: 'admin' | 'super_admin' }
): number {
  let sql = `
    SELECT COUNT(DISTINCT s.id) as cnt
    FROM staff s
    JOIN staff_account_links sal ON sal.staff_id = s.id AND sal.ended_at IS NULL
    JOIN user_accounts ua ON ua.id = sal.account_id
    WHERE s.role IN ('admin', 'super_admin')
      AND s.is_active = 1
      AND s.is_quarantined = 0
      AND ua.status = 'active'
  `;
  const params: any[] = [];
  if (options.targetRole) {
    sql += ' AND s.role = ?';
    params.push(options.targetRole);
  }
  if (options.excludeAccountId !== undefined) {
    sql += ' AND ua.id != ?';
    params.push(options.excludeAccountId);
  }
  if (options.excludeStaffId !== undefined) {
    sql += ' AND s.id != ?';
    params.push(options.excludeStaffId);
  }
  const row = txDb.prepare(sql).get(...params) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}

/**
 * Institutional Password Policy Validator (kept for legacy transition/testing compatibility)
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

// ==========================================
// GOOGLE ACCESS REQUESTS & ACCOUNT LINKING (USER MANAGEMENT)
// ==========================================

router.get('/access-requests', (req, res) => {
  const { status = 'pending', search } = req.query;

  let query = `
    SELECT ar.id, ar.account_id, ar.submitted_full_name, ar.submitted_staff_ref,
           ar.status, ar.submitted_at, ar.reviewed_at,
           ar.reviewed_by_account_id, ar.reviewed_by_staff_id,
           ar.selected_staff_id, ar.decision_mode, ar.replaced_link_id,
           ar.reason, ar.internal_notes,
           ua.provider, ua.provider_subject, ua.email_snapshot, ua.email_verified,
           ua.display_name, ua.status as account_status, ua.last_login_at,
           reviewer.full_name as reviewed_by_name,
           selected_staff.full_name as selected_staff_name,
           selected_staff.role as selected_staff_role,
           sp_sel.staff_id as selected_staff_code
    FROM access_requests ar
    JOIN user_accounts ua ON ua.id = ar.account_id
    LEFT JOIN staff reviewer ON reviewer.id = ar.reviewed_by_staff_id
    LEFT JOIN staff selected_staff ON selected_staff.id = ar.selected_staff_id
    LEFT JOIN staff_profiles sp_sel ON sp_sel.user_id = selected_staff.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (status && typeof status === 'string' && status !== 'all') {
    query += ' AND ar.status = ?';
    params.push(status);
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(ar.submitted_full_name) LIKE ? OR
      LOWER(COALESCE(ar.submitted_staff_ref, '')) LIKE ? OR
      LOWER(COALESCE(ua.email_snapshot, '')) LIKE ? OR
      LOWER(COALESCE(ua.display_name, '')) LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += `
    ORDER BY
      CASE ar.status WHEN 'pending' THEN 1 WHEN 'rejected' THEN 2 WHEN 'approved' THEN 3 ELSE 4 END ASC,
      ar.submitted_at DESC,
      ar.id DESC
  `;

  const rows = db.prepare(query).all(...params) as any[];

  // Compute duplicate-name warnings and candidate hints (never auto-links)
  const allStaff = db
    .prepare(
      `SELECT s.id, s.full_name, s.role, s.is_active, sp.staff_id as staff_code
       FROM staff s
       LEFT JOIN staff_profiles sp ON sp.user_id = s.id
       WHERE s.is_quarantined = 0`
    )
    .all() as Array<{ id: number; full_name: string; role: string; is_active: number; staff_code: string | null }>;

  const nameCounts = new Map<string, number>();
  for (const s of allStaff) {
    const key = s.full_name.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  const enriched = rows.map((r) => {
    const submittedKey = String(r.submitted_full_name || '').trim().toLowerCase();
    const submittedRef = String(r.submitted_staff_ref || '').trim().toLowerCase();
    const matchingCandidates = allStaff.filter((s) => {
      const nameMatch = s.full_name.trim().toLowerCase() === submittedKey || (submittedKey.length >= 3 && s.full_name.toLowerCase().includes(submittedKey));
      const refMatch = Boolean(submittedRef && s.staff_code && s.staff_code.trim().toLowerCase() === submittedRef);
      return nameMatch || refMatch;
    });
    const duplicateNameWarning =
      (nameCounts.get(submittedKey) || 0) > 1 ||
      matchingCandidates.length > 1;

    return {
      ...r,
      duplicateNameWarning,
      matchingStaffCandidates: matchingCandidates.slice(0, 5)
    };
  });

  res.json({ requests: enriched });
});

router.post('/access-requests/:id/approve', (req, res) => {
  const requestId = Number(req.params.id);
  const staffId = Number(req.body?.staffId ?? req.body?.staff_id);
  const mode = String(req.body?.mode || '').trim();
  const oldLinkIdRaw = req.body?.oldLinkId ?? req.body?.old_link_id;
  const oldLinkId = oldLinkIdRaw !== undefined && oldLinkIdRaw !== null && oldLinkIdRaw !== '' ? Number(oldLinkIdRaw) : null;
  const internalNotes =
    typeof req.body?.internalNotes === 'string' && req.body.internalNotes.trim()
      ? req.body.internalNotes.trim().slice(0, 500)
      : null;

  if (!Number.isInteger(requestId) || requestId <= 0) {
    res.status(400).json({ error: 'Valid request ID is required.' });
    return;
  }
  if (!Number.isInteger(staffId) || staffId <= 0) {
    res.status(400).json({ error: 'A valid target staffId must be selected.' });
    return;
  }
  if (mode !== 'add' && mode !== 'replace') {
    res.status(400).json({ error: 'Approval mode must be "add" or "replace".' });
    return;
  }
  if (mode === 'replace' && (!oldLinkId || !Number.isInteger(oldLinkId) || oldLinkId <= 0)) {
    res.status(400).json({
      error: 'Replacing an existing login requires explicitly selecting oldLinkId.',
      code: 'OLD_LINK_ID_REQUIRED'
    });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    // 1. Re-verify actor authorization inside write transaction
    const actorStaff = db
      .prepare('SELECT id, full_name, role, is_active, is_quarantined FROM staff WHERE id = ?')
      .get(req.user!.id) as any;
    const actorAccount = db
      .prepare('SELECT id, status FROM user_accounts WHERE id = ?')
      .get(req.authAccount!.accountId) as any;

    if (
      !actorStaff ||
      actorStaff.is_active !== 1 ||
      Number(actorStaff.is_quarantined || 0) === 1 ||
      !['admin', 'super_admin'].includes(actorStaff.role) ||
      !actorAccount ||
      actorAccount.status !== 'active'
    ) {
      db.exec('ROLLBACK;');
      res.status(403).json({ error: 'Administrator authorization is no longer active.' });
      return;
    }

    // 2. Load pending request
    const requestRow = db.prepare('SELECT * FROM access_requests WHERE id = ?').get(requestId) as any;
    if (!requestRow) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'Access request not found.' });
      return;
    }
    if (requestRow.status !== 'pending') {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: `Access request was already decided (${requestRow.status}).`,
        code: 'REQUEST_ALREADY_DECIDED'
      });
      return;
    }

    // 3. Load applicant account
    const applicantAccount = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(requestRow.account_id) as any;
    if (!applicantAccount) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'Applicant account not found.' });
      return;
    }
    if (applicantAccount.status === 'disabled' || applicantAccount.status === 'revoked') {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: `Applicant account is "${applicantAccount.status}" and must be restored before linking.`,
        code: 'ACCOUNT_NOT_ELIGIBLE'
      });
      return;
    }

    // 4. Load target staff
    const targetStaff = db.prepare('SELECT * FROM staff WHERE id = ?').get(staffId) as any;
    if (!targetStaff || Number(targetStaff.is_quarantined || 0) === 1) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'Selected staff member not found.' });
      return;
    }
    if (targetStaff.is_active !== 1) {
      db.exec('ROLLBACK;');
      res.status(400).json({
        error: 'Cannot link an account to an inactive or deactivated staff member.',
        code: 'STAFF_INACTIVE'
      });
      return;
    }

    // 5. Block self-approval and unauthorized admin/super_admin links
    if (
      Number(applicantAccount.id) === Number(req.authAccount!.accountId) ||
      Number(targetStaff.id) === Number(req.user!.id)
    ) {
      db.exec('ROLLBACK;');
      res.status(403).json({
        error: 'Administrators cannot self-approve access requests or link accounts to themselves.',
        code: 'SELF_APPROVAL_FORBIDDEN'
      });
      return;
    }

    if (['admin', 'super_admin'].includes(targetStaff.role) && actorStaff.role !== 'super_admin') {
      db.exec('ROLLBACK;');
      res.status(403).json({
        error: 'Only a Super Admin can approve Google login links for Admin or Super Admin staff.',
        code: 'ADMIN_LINK_FORBIDDEN'
      });
      return;
    }

    // 6. Ensure applicant account does not already hold an open link
    const applicantOpenLink = db
      .prepare('SELECT id FROM staff_account_links WHERE account_id = ? AND ended_at IS NULL')
      .get(applicantAccount.id);
    if (applicantOpenLink) {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: 'Applicant account is already actively linked to a staff record.',
        code: 'ACCOUNT_ALREADY_LINKED'
      });
      return;
    }

    // 7. Handle replacement if requested
    let replacedAccountId: number | null = null;
    if (mode === 'replace' && oldLinkId) {
      const oldLink = db
        .prepare(
          `SELECT sal.*, ua.status as old_account_status, ua.email_snapshot as old_email
           FROM staff_account_links sal
           JOIN user_accounts ua ON ua.id = sal.account_id
           WHERE sal.id = ?`
        )
        .get(oldLinkId) as any;

      if (!oldLink) {
        db.exec('ROLLBACK;');
        res.status(404).json({ error: 'Selected login link to replace was not found.', code: 'OLD_LINK_NOT_FOUND' });
        return;
      }
      if (Number(oldLink.staff_id) !== Number(targetStaff.id)) {
        db.exec('ROLLBACK;');
        res.status(400).json({
          error: 'Selected oldLinkId does not belong to the chosen staff member.',
          code: 'OLD_LINK_OWNERSHIP_MISMATCH'
        });
        return;
      }
      if (oldLink.ended_at !== null) {
        db.exec('ROLLBACK;');
        res.status(409).json({
          error: 'Selected login link was already closed or replaced.',
          code: 'OLD_LINK_ALREADY_CLOSED'
        });
        return;
      }

      const closeOldRes = db
        .prepare(
          `UPDATE staff_account_links
           SET ended_at = datetime('now'),
               ended_by_account_id = ?,
               ended_by_staff_id = ?,
               end_reason = ?
           WHERE id = ? AND ended_at IS NULL`
        )
        .run(
          req.authAccount!.accountId,
          req.user!.id,
          `Replaced by account #${applicantAccount.id} (${applicantAccount.email_snapshot || 'google'})`,
          oldLinkId
        );

      if (closeOldRes.changes !== 1) {
        db.exec('ROLLBACK;');
        res.status(409).json({ error: 'Concurrent modification while closing previous link.', code: 'CONFLICT' });
        return;
      }

      replacedAccountId = Number(oldLink.account_id);
      db.prepare(
        `UPDATE user_accounts
         SET status = 'revoked',
             token_version = COALESCE(token_version, 1) + 1,
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(replacedAccountId);

      db.prepare(
        `UPDATE legacy_credentials
         SET is_enabled = 0, disabled_at = datetime('now')
         WHERE account_id = ?`
      ).run(replacedAccountId);
    }

    // 8. Create new open staff_account_links row & activate applicant account
    const newLinkRes = db
      .prepare(
        `INSERT INTO staff_account_links (account_id, staff_id, linked_by_account_id, linked_by_staff_id)
         VALUES (?, ?, ?, ?)`
      )
      .run(applicantAccount.id, targetStaff.id, req.authAccount!.accountId, req.user!.id);
    const newLinkId = Number(newLinkRes.lastInsertRowid);

    db.prepare(
      `UPDATE user_accounts
       SET status = 'active',
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(applicantAccount.id);

    const updReqRes = db
      .prepare(
        `UPDATE access_requests
         SET status = 'approved',
             reviewed_at = datetime('now'),
             reviewed_by_account_id = ?,
             reviewed_by_staff_id = ?,
             selected_staff_id = ?,
             decision_mode = ?,
             replaced_link_id = ?,
             internal_notes = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(
        req.authAccount!.accountId,
        req.user!.id,
        targetStaff.id,
        mode,
        mode === 'replace' ? oldLinkId : null,
        internalNotes,
        requestId
      );

    if (updReqRes.changes !== 1) {
      db.exec('ROLLBACK;');
      res.status(409).json({ error: 'Concurrent modification on access request.', code: 'REQUEST_ALREADY_DECIDED' });
      return;
    }

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      mode === 'replace' ? 'ACCOUNT_LINK_REPLACED' : 'ACCOUNT_LINK_APPROVED',
      'staff_account_links',
      newLinkId,
      {
        requestId,
        mode,
        applicantEmail: applicantAccount.email_snapshot,
        staffId: targetStaff.id,
        staffName: targetStaff.full_name,
        replacedLinkId: oldLinkId,
        replacedAccountId
      },
      req.ip,
      {
        actingAccountId: req.authAccount!.accountId,
        actingStaffId: req.user!.id,
        targetAccountId: applicantAccount.id,
        targetStaffId: targetStaff.id,
        requestId,
        linkId: newLinkId,
        prevState: applicantAccount.status,
        newState: 'active',
        reason: internalNotes || `${mode} approval`
      }
    );

    db.exec('COMMIT;');

    res.json({
      success: true,
      message:
        mode === 'replace'
          ? `Approved ${applicantAccount.email_snapshot} for ${targetStaff.full_name} and revoked replaced login.`
          : `Approved ${applicantAccount.email_snapshot} for ${targetStaff.full_name}.`,
      linkId: newLinkId,
      staff: getEnrichedStaffRecord(targetStaff.id)
    });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to approve access request.' });
  }
});

router.post('/access-requests/:id/reject', (req, res) => {
  const requestId = Number(req.params.id);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : '';
  const internalNotes =
    typeof req.body?.internalNotes === 'string' && req.body.internalNotes.trim()
      ? req.body.internalNotes.trim().slice(0, 500)
      : null;

  if (!Number.isInteger(requestId) || requestId <= 0) {
    res.status(400).json({ error: 'Valid request ID is required.' });
    return;
  }
  if (!reason || reason.length < 3) {
    res.status(400).json({ error: 'Please provide a rejection reason (at least 3 characters).' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const requestRow = db.prepare('SELECT * FROM access_requests WHERE id = ?').get(requestId) as any;
    if (!requestRow) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'Access request not found.' });
      return;
    }
    if (requestRow.status !== 'pending') {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: `Access request was already decided (${requestRow.status}).`,
        code: 'REQUEST_ALREADY_DECIDED'
      });
      return;
    }

    if (Number(requestRow.account_id) === Number(req.authAccount!.accountId)) {
      db.exec('ROLLBACK;');
      res.status(403).json({ error: 'Administrators cannot reject their own request.' });
      return;
    }

    const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(requestRow.account_id) as any;

    const updReq = db
      .prepare(
        `UPDATE access_requests
         SET status = 'rejected',
             reviewed_at = datetime('now'),
             reviewed_by_account_id = ?,
             reviewed_by_staff_id = ?,
             reason = ?,
             internal_notes = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(req.authAccount!.accountId, req.user!.id, reason, internalNotes, requestId);

    if (updReq.changes !== 1) {
      db.exec('ROLLBACK;');
      res.status(409).json({ error: 'Concurrent modification on access request.', code: 'REQUEST_ALREADY_DECIDED' });
      return;
    }

    db.prepare(
      `UPDATE user_accounts
       SET status = 'rejected',
           token_version = COALESCE(token_version, 1) + 1,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(requestRow.account_id);

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'ACCESS_REQUEST_REJECTED',
      'access_requests',
      requestId,
      { email: account?.email_snapshot, reason },
      req.ip,
      {
        actingAccountId: req.authAccount!.accountId,
        actingStaffId: req.user!.id,
        targetAccountId: Number(requestRow.account_id),
        requestId,
        prevState: account?.status || 'pending_approval',
        newState: 'rejected',
        reason
      }
    );

    db.exec('COMMIT;');
    res.json({ success: true, message: 'Access request rejected.' });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to reject access request.' });
  }
});

router.get('/user-accounts', (req, res) => {
  const { status, provider, staffId, search } = req.query;

  let query = `
    SELECT ua.id, ua.provider, ua.provider_subject, ua.email_snapshot, ua.email_verified,
           ua.display_name, ua.status, ua.created_at, ua.last_login_at, ua.updated_at,
           sal.id as active_link_id, sal.staff_id, sal.linked_at,
           s.full_name as staff_name, s.role as staff_role, s.is_active as staff_is_active,
           sp.staff_id as staff_code,
           (SELECT COUNT(*) FROM staff_account_links sal_hist WHERE sal_hist.account_id = ua.id AND sal_hist.ended_at IS NOT NULL) as closed_links_count,
           (SELECT ar.reason FROM access_requests ar WHERE ar.account_id = ua.id ORDER BY ar.id DESC LIMIT 1) as latest_request_reason,
           (SELECT ar.submitted_full_name FROM access_requests ar WHERE ar.account_id = ua.id ORDER BY ar.id DESC LIMIT 1) as latest_submitted_name
    FROM user_accounts ua
    LEFT JOIN staff_account_links sal ON sal.account_id = ua.id AND sal.ended_at IS NULL
    LEFT JOIN staff s ON s.id = sal.staff_id
    LEFT JOIN staff_profiles sp ON sp.user_id = s.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (status && typeof status === 'string' && status !== 'all') {
    query += ' AND ua.status = ?';
    params.push(status);
  }
  if (provider && typeof provider === 'string' && provider !== 'all') {
    query += ' AND ua.provider = ?';
    params.push(provider);
  }
  if (staffId && Number.isInteger(Number(staffId))) {
    query += ' AND sal.staff_id = ?';
    params.push(Number(staffId));
  }
  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(COALESCE(ua.email_snapshot, '')) LIKE ? OR
      LOWER(COALESCE(ua.display_name, '')) LIKE ? OR
      LOWER(COALESCE(s.full_name, '')) LIKE ? OR
      LOWER(COALESCE(sp.staff_id, '')) LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += `
    ORDER BY
      CASE ua.status
        WHEN 'pending_approval' THEN 1
        WHEN 'active' THEN 2
        WHEN 'unlinked' THEN 3
        WHEN 'rejected' THEN 4
        WHEN 'revoked' THEN 5
        ELSE 6
      END ASC,
      ua.id DESC
  `;

  const accounts = db.prepare(query).all(...params);
  res.json({ accounts });
});

router.post('/user-accounts/:id/revoke', (req, res) => {
  const accountId = Number(req.params.id);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : '';

  if (!Number.isInteger(accountId) || accountId <= 0) {
    res.status(400).json({ error: 'Valid account ID is required.' });
    return;
  }
  if (!reason || reason.length < 3) {
    res.status(400).json({ error: 'A revocation reason (at least 3 characters) is required.' });
    return;
  }
  if (accountId === Number(req.authAccount!.accountId)) {
    res.status(403).json({ error: 'You cannot revoke your own currently active session account.', code: 'SELF_REVOKE_FORBIDDEN' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(accountId) as any;
    if (!account) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    const activeLink = db
      .prepare(
        `SELECT sal.*, s.role as staff_role, s.is_active as staff_active, s.full_name as staff_name
         FROM staff_account_links sal
         JOIN staff s ON s.id = sal.staff_id
         WHERE sal.account_id = ? AND sal.ended_at IS NULL`
      )
      .get(accountId) as any;

    if (activeLink) {
      if (activeLink.staff_role === 'super_admin' && req.user!.role !== 'super_admin') {
        db.exec('ROLLBACK;');
        res.status(403).json({ error: 'Only a Super Admin can revoke a Super Admin login account.' });
        return;
      }
      if (activeLink.staff_role === 'admin' && req.user!.role !== 'super_admin') {
        db.exec('ROLLBACK;');
        res.status(403).json({ error: 'Only a Super Admin can revoke an Administrator login account.' });
        return;
      }

      if (['admin', 'super_admin'].includes(activeLink.staff_role) && Number(activeLink.staff_active) === 1) {
        const remainingAdmins = countOtherFunctioningAdmins(db, {
          excludeAccountId: accountId,
          targetRole: activeLink.staff_role
        });
        if (remainingAdmins < 1) {
          db.exec('ROLLBACK;');
          res.status(409).json({
            error: 'Cannot revoke the last functioning administrator login in the system.',
            code: 'LAST_ADMIN_REMOVAL_FORBIDDEN'
          });
          return;
        }
      }

      db.prepare(
        `UPDATE staff_account_links
         SET ended_at = datetime('now'),
             ended_by_account_id = ?,
             ended_by_staff_id = ?,
             end_reason = ?
         WHERE id = ? AND ended_at IS NULL`
      ).run(req.authAccount!.accountId, req.user!.id, reason, activeLink.id);
    }

    const prevState = account.status;
    db.prepare(
      `UPDATE user_accounts
       SET status = 'revoked',
           token_version = COALESCE(token_version, 1) + 1,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(accountId);

    db.prepare(
      `UPDATE legacy_credentials
       SET is_enabled = 0, disabled_at = datetime('now')
       WHERE account_id = ?`
    ).run(accountId);

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'ACCOUNT_REVOKED',
      'user_accounts',
      accountId,
      {
        email: account.email_snapshot,
        staffId: activeLink?.staff_id ?? null,
        linkId: activeLink?.id ?? null,
        reason
      },
      req.ip,
      {
        actingAccountId: req.authAccount!.accountId,
        actingStaffId: req.user!.id,
        targetAccountId: accountId,
        targetStaffId: activeLink?.staff_id ?? null,
        linkId: activeLink?.id ?? null,
        prevState,
        newState: 'revoked',
        reason
      }
    );

    db.exec('COMMIT;');
    res.json({ success: true, message: 'Account access revoked and all active sessions invalidated.' });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to revoke account.' });
  }
});

router.post('/user-accounts/:id/restore', (req, res) => {
  const accountId = Number(req.params.id);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : '';

  if (!Number.isInteger(accountId) || accountId <= 0) {
    res.status(400).json({ error: 'Valid account ID is required.' });
    return;
  }
  if (!reason || reason.length < 3) {
    res.status(400).json({ error: 'A restoration reason (at least 3 characters) is required.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');
    const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(accountId) as any;
    if (!account) {
      db.exec('ROLLBACK;');
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    if (!['revoked', 'rejected', 'disabled'].includes(account.status)) {
      db.exec('ROLLBACK;');
      res.status(400).json({
        error: `Account status "${account.status}" does not require restoration to request eligibility.`
      });
      return;
    }

    const openLink = db
      .prepare('SELECT id FROM staff_account_links WHERE account_id = ? AND ended_at IS NULL')
      .get(accountId);
    if (openLink) {
      db.exec('ROLLBACK;');
      res.status(409).json({ error: 'Account still has an open staff link; revoke it first.' });
      return;
    }

    const prevState = account.status;
    db.prepare(
      `UPDATE user_accounts
       SET status = 'unlinked',
           token_version = COALESCE(token_version, 1) + 1,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(accountId);

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'ACCOUNT_RESTORED_TO_REQUEST',
      'user_accounts',
      accountId,
      { email: account.email_snapshot, reason },
      req.ip,
      {
        actingAccountId: req.authAccount!.accountId,
        actingStaffId: req.user!.id,
        targetAccountId: accountId,
        prevState,
        newState: 'unlinked',
        reason
      }
    );

    db.exec('COMMIT;');
    res.json({
      success: true,
      message: 'Account restored to unlinked status. The user may now submit a fresh access request.'
    });
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    res.status(500).json({ error: err.message || 'Failed to restore account.' });
  }
});

// ==========================================
// SYSTEM USERS & GOVERNANCE COMPATIBILITY ROUTES
// ==========================================

router.get('/users', (req, res) => {
  const { account_status, role, search } = req.query;

  let query = `
    SELECT s.id,
           COALESCE(lc.username, LOWER(sp.staff_id), 'staff-' || s.id) as username,
           COALESCE(s.contact_email, lc.email, '') as email,
           s.full_name, s.role, s.is_active,
           CASE WHEN s.is_quarantined = 1 THEN 'pending_verification' WHEN s.is_active = 1 THEN 'verified' ELSE 'suspended' END as account_status,
           COALESCE(lc.must_change_password, 0) as must_change_password,
           (SELECT MAX(ua2.last_login_at) FROM staff_account_links sal2 JOIN user_accounts ua2 ON ua2.id = sal2.account_id WHERE sal2.staff_id = s.id AND sal2.ended_at IS NULL) as last_login_at,
           s.suspended_at, s.suspension_reason, s.created_at,
           sp.staff_id, sp.phone_number, sp.description,
           (SELECT COUNT(*) FROM staff_account_links sal3 JOIN user_accounts ua3 ON ua3.id = sal3.account_id WHERE sal3.staff_id = s.id AND sal3.ended_at IS NULL AND ua3.status = 'active') as linked_accounts_count
    FROM staff s
    LEFT JOIN staff_profiles sp ON s.id = sp.user_id
    LEFT JOIN legacy_credentials lc ON lc.staff_id = s.id AND lc.is_enabled = 1
    WHERE s.is_quarantined = 0
  `;
  const params: any[] = [];

  if (account_status && typeof account_status === 'string' && account_status !== 'all') {
    if (account_status === 'verified') {
      query += ' AND s.is_active = 1';
    } else if (account_status === 'suspended') {
      query += ' AND s.is_active = 0';
    }
  }

  if (role && typeof role === 'string' && role !== 'all') {
    query += ' AND s.role = ?';
    params.push(role);
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(s.full_name) LIKE ? OR
      LOWER(COALESCE(s.contact_email, '')) LIKE ? OR
      LOWER(COALESCE(lc.username, '')) LIKE ? OR
      LOWER(COALESCE(sp.staff_id, '')) LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += `
    ORDER BY
      CASE s.role
        WHEN 'super_admin' THEN 1
        WHEN 'admin' THEN 2
        WHEN 'section_head' THEN 3
        WHEN 'teacher' THEN 4
        ELSE 5
      END ASC,
      s.full_name ASC
  `;

  const users = (db.prepare(query).all(...params) as any[]).map((u) => ({
    ...u,
    must_change_password: Boolean(u.must_change_password)
  }));
  res.json({ users });
});

// Create Staff / Transition User (no new password generation in Google mode; transition-gated for password tests)
router.post('/users', (req, res) => {
  const { username, email, password, full_name, role, staff_id, phone_number, description } = req.body;

  if (!full_name || !role) {
    res.status(400).json({ error: 'Full name and role are required.' });
    return;
  }

  if (!VALID_SYSTEM_ROLES.includes(role)) {
    res.status(400).json({ error: `Invalid role. Must be one of: ${VALID_SYSTEM_ROLES.join(', ')}` });
    return;
  }

  if (['super_admin', 'admin'].includes(role) && req.user!.role !== 'super_admin') {
    res.status(403).json({ error: 'Only a Super Admin can provision Admin or Super Admin records.' });
    return;
  }

  const cleanFullName = String(full_name).trim();
  const cleanEmail = email ? String(email).trim().toLowerCase() : null;
  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  if (password !== undefined && password !== '') {
    if (!isLegacyPasswordLoginEnabled()) {
      res.status(410).json({
        error: 'Creating credentialed password users is disabled. Create staff in Staff Directory and link Google accounts in User Management.',
        code: 'LEGACY_PASSWORD_CREATE_DISABLED'
      });
      return;
    }
    const passCheck = validatePasswordStrength(password);
    if (!passCheck.valid) {
      res.status(400).json({ error: passCheck.error });
      return;
    }
  }

  const effectiveStaffId = String(staff_id || username || (cleanEmail ? cleanEmail.split('@')[0] : `STF-${Date.now()}`)).trim().toUpperCase();

  try {
    db.exec('BEGIN IMMEDIATE;');
    const result = db
      .prepare(`
        INSERT INTO staff (full_name, role, is_active, contact_email, is_quarantined)
        VALUES (?, ?, 1, ?, 0)
      `)
      .run(cleanFullName, role, cleanEmail);

    const newStaffId = Number(result.lastInsertRowid);

    if (role !== 'super_admin' || staff_id) {
      ensureStaffProfileTx(db, {
        userId: newStaffId,
        staffId: effectiveStaffId,
        phoneNumber: phone_number ? String(phone_number).trim() : null,
        description: description ? String(description).trim() : null
      });
    }

    if (password && isLegacyPasswordLoginEnabled()) {
      const cleanUsername = String(username || effectiveStaffId).trim().toLowerCase();
      const dupCred = db
        .prepare('SELECT id FROM legacy_credentials WHERE LOWER(username) = ? OR (email IS NOT NULL AND LOWER(email) = ?)')
        .get(cleanUsername, cleanEmail || '');
      if (dupCred) {
        db.exec('ROLLBACK;');
        res.status(409).json({ error: 'Username or email already in use.' });
        return;
      }
      const hash = bcrypt.hashSync(password, 10);
      const accRes = db
        .prepare(
          `INSERT INTO user_accounts (provider, provider_subject, email_snapshot, email_verified, display_name, status, token_version)
           VALUES ('legacy', ?, ?, ?, ?, 'active', 1)`
        )
        .run(`legacy:${newStaffId}`, cleanEmail, cleanEmail ? 1 : 0, cleanFullName);
      const accountId = Number(accRes.lastInsertRowid);
      db.prepare(
        `INSERT INTO legacy_credentials (account_id, staff_id, username, email, password_hash)
         VALUES (?, ?, ?, ?, ?)`
      ).run(accountId, newStaffId, cleanUsername, cleanEmail, hash);
      db.prepare(
        `INSERT INTO staff_account_links (account_id, staff_id, linked_by_account_id, linked_by_staff_id)
         VALUES (?, ?, ?, ?)`
      ).run(accountId, newStaffId, req.authAccount!.accountId, req.user!.id);
    }

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'USER_CREATE',
      'staff',
      newStaffId,
      { email: cleanEmail, role, full_name: cleanFullName },
      req.ip,
      { actingAccountId: req.authAccount!.accountId, actingStaffId: req.user!.id, targetStaffId: newStaffId }
    );

    db.exec('COMMIT;');
    res.status(201).json({ success: true, userId: newStaffId });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to create staff record.' });
  }
});

// Update Staff Role / Active State (blocks self-role/self-suspend & last functioning admin deactivation)
router.put('/users/:id', (req, res) => {
  const targetId = Number(req.params.id);
  const { full_name, email, role, is_active, account_status, suspension_reason } = req.body;

  const current = db.prepare('SELECT * FROM staff WHERE id = ?').get(targetId) as any;
  if (!current || Number(current.is_quarantined || 0) === 1) {
    res.status(404).json({ error: 'Staff record not found.' });
    return;
  }

  const nextRole = role ? String(role) : current.role;
  if (!VALID_SYSTEM_ROLES.includes(nextRole as SystemRole)) {
    res.status(400).json({ error: `Invalid role. Must be one of: ${VALID_SYSTEM_ROLES.join(', ')}` });
    return;
  }

  let nextActive = Number(current.is_active);
  if (account_status && ['verified', 'suspended'].includes(account_status)) {
    nextActive = account_status === 'verified' ? 1 : 0;
  } else if (is_active !== undefined) {
    nextActive = is_active ? 1 : 0;
  }
  const nextStatus = nextActive === 1 ? 'verified' : 'suspended';

  try {
    assertCanManageTargetAccount(
      req.user!,
      { id: current.id, role: current.role, account_status: current.is_active ? 'verified' : 'suspended' },
      { nextRole, nextStatus }
    );
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const updatedFullName = full_name ? String(full_name).trim() : current.full_name;
  const updatedEmail = email !== undefined ? (email ? String(email).trim().toLowerCase() : null) : current.contact_email;

  if (updatedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updatedEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    // Protect last functioning administrator if deactivating or demoting an admin
    if (
      ['admin', 'super_admin'].includes(current.role) &&
      current.is_active === 1 &&
      (nextActive === 0 || nextRole !== current.role)
    ) {
      const remaining = countOtherFunctioningAdmins(db, {
        excludeStaffId: targetId,
        targetRole: current.role
      });
      if (remaining < 1) {
        db.exec('ROLLBACK;');
        res.status(409).json({
          error: 'Cannot deactivate or demote the last functioning administrator in the system.',
          code: 'LAST_ADMIN_REMOVAL_FORBIDDEN'
        });
        return;
      }
    }

    const isSuspending = nextActive === 0 && current.is_active === 1;
    const suspendedBy = nextActive === 0 ? (isSuspending ? req.user!.id : current.suspended_by_staff_id) : null;
    const suspendedAt = nextActive === 0 ? (isSuspending ? new Date().toISOString() : current.suspended_at) : null;
    const suspendedReason = nextActive === 0
      ? (suspension_reason ? String(suspension_reason).trim() : current.suspension_reason)
      : null;

    db.prepare(`
      UPDATE staff SET
        full_name = ?,
        contact_email = ?,
        role = ?,
        is_active = ?,
        suspended_by_staff_id = ?,
        suspended_at = ?,
        suspension_reason = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(updatedFullName, updatedEmail, nextRole, nextActive, suspendedBy, suspendedAt, suspendedReason, targetId);

    // Always bump token_version on all linked accounts when role/active changes; reactivation never revives old tokens
    db.prepare(`
      UPDATE user_accounts
      SET token_version = COALESCE(token_version, 1) + 1, updated_at = datetime('now')
      WHERE id IN (SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL)
    `).run(targetId);

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'USER_UPDATE',
      'staff',
      targetId,
      {
        previousRole: current.role,
        nextRole,
        previousActive: Boolean(current.is_active),
        nextActive: Boolean(nextActive)
      },
      req.ip,
      { actingAccountId: req.authAccount!.accountId, actingStaffId: req.user!.id, targetStaffId: targetId }
    );

    db.exec('COMMIT;');
    res.json({ success: true, message: 'Staff record updated successfully. Active sessions invalidated.' });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to update staff record.' });
  }
});

// Password reset disabled in Google-first mode
router.post(['/users/:id/reset-password', '/staff/:id/reset-password', '/teachers/:id/reset-password'], (_req, res) => {
  res.status(410).json({
    error: 'Password reset has been retired. Manage Google login accounts and replacements in User Management.',
    code: 'LEGACY_PASSWORD_RESET_DISABLED'
  });
});

// ==========================================
// LEGACY SELF-REGISTRATION COMPATIBILITY (RETIRED)
// ==========================================

router.get('/registrations', (_req, res) => {
  res.json({ registrations: [] });
});

router.get('/registrations/:id', (_req, res) => {
  res.status(410).json({ error: 'Legacy registrations are retired. Use /api/admin/access-requests.' });
});

router.post(['/registrations/:id/verify', '/registrations/:id/reject', '/registrations/:id/reopen'], (_req, res) => {
  res.status(410).json({
    error: 'Legacy password registration approval is retired. Use /api/admin/access-requests.',
    code: 'LEGACY_REGISTRATION_DISABLED'
  });
});

// ==========================================
// MODULE 1 & 2: CENTRAL STAFF DIRECTORY & BULK IMPORT (NO CREDENTIALS)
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

// List School Staff Directory (excludes super_admin and quarantined rows)
router.get(['/teachers', '/staff'], (req, res) => {
  const { search, role, status, sectionId } = req.query;

  let query = `
    SELECT DISTINCT s.id, s.full_name
    FROM staff s
    LEFT JOIN staff_profiles sp ON s.id = sp.user_id
    WHERE s.role IN ('admin', 'section_head', 'teacher')
      AND s.is_quarantined = 0
  `;
  const params: any[] = [];

  if (role && typeof role === 'string' && role !== 'all') {
    query += ' AND s.role = ?';
    params.push(role);
  }

  if (status && typeof status === 'string' && status !== 'all') {
    if (status === 'active' || status === 'verified') {
      query += ' AND s.is_active = 1';
    } else if (status === 'inactive' || status === 'suspended') {
      query += ' AND s.is_active = 0';
    }
  }

  if (sectionId && typeof sectionId === 'string' && sectionId !== 'all' && Number.isInteger(Number(sectionId))) {
    const sId = Number(sectionId);
    query += `
      AND (
        EXISTS (SELECT 1 FROM section_head_assignments sha WHERE sha.user_id = s.id AND sha.section_id = ?)
        OR EXISTS (SELECT 1 FROM classes c WHERE c.class_teacher_id = s.id AND c.section_id = ?)
        OR EXISTS (
          SELECT 1 FROM teacher_assignments ta
          JOIN classes c ON ta.class_id = c.id
          WHERE ta.teacher_id = s.id AND c.section_id = ?
        )
      )
    `;
    params.push(sId, sId, sId);
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(s.full_name) LIKE ? OR
      LOWER(COALESCE(s.contact_email, '')) LIKE ? OR
      LOWER(COALESCE(sp.staff_id, '')) LIKE ? OR
      LOWER(COALESCE(sp.phone_number, '')) LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += ' ORDER BY s.full_name ASC';

  const rows = db.prepare(query).all(...params) as Array<{ id: number }>;
  const staff = rows
    .map((r) => getEnrichedStaffRecord(Number(r.id)))
    .filter((item): item is NonNullable<typeof item> => item !== null);

  res.json({ staff, teachers: staff });
});

// Staff CSV Template Download
router.get(['/teachers/template', '/staff/template'], (req, res) => {
  const mode = req.query.mode === 'update' ? 'update' : 'create';
  const csvContent = getStaffImportTemplateCsv(mode);
  const filename = mode === 'update' ? 'kcc_staff_update_template.csv' : 'kcc_staff_template.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.status(200).send(csvContent);
});

// Staff Import Batch History
router.get(['/teachers/import-batches', '/staff/import-batches'], (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 25;
  const batches = listStaffImportBatches(limit);
  res.json({ batches });
});

// Staff Export Capabilities
router.get(['/teachers/export-capabilities', '/staff/export-capabilities'], (req, res) => {
  const cap = getStaffExportCapability(req.user!);
  res.json({
    canExportFull: cap.canExportFull,
    canExportBasicRoster: cap.canExportBasicRoster,
    roleSummary: cap.roleSummary
  });
});

// Staff Bulk CSV Export (RBAC Enforced + Audited)
router.get(['/teachers/export', '/staff/export'], (req, res) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const role = typeof req.query.role === 'string' ? req.query.role : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const sectionId =
      req.query.sectionId !== undefined &&
      String(req.query.sectionId).trim() !== '' &&
      String(req.query.sectionId) !== 'all'
        ? Number(req.query.sectionId)
        : undefined;
    const scope = typeof req.query.scope === 'string' ? req.query.scope : undefined;
    const format = typeof req.query.format === 'string' ? req.query.format : undefined;

    const result = buildStaffExportCsv({
      user: req.user!,
      search,
      role,
      status,
      sectionId,
      scope,
      format
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'STAFF_CSV_EXPORT',
      'staff',
      null,
      {
        exportScope: result.exportScope,
        exportFormat: result.exportFormat,
        exportedCount: result.exportedCount,
        filters: { search: search || null, role: role || null, status: status || null, sectionId: sectionId ?? null }
      },
      req.ip || '127.0.0.1',
      { actingAccountId: req.authAccount?.accountId ?? null, actingStaffId: req.user!.id }
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.status(200).send(result.csv);
  } catch (err: any) {
    if (err instanceof StaffBulkError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to export staff CSV.' });
  }
});

// Bulk Import Staff CSV (creates/updates credential-free staff + staff_profiles ONLY)
router.post(['/teachers/import', '/staff/import'], (req, res) => {
  const {
    csvData,
    mode = 'preview',
    execute,
    importMode,
    errorPolicy,
    confirmGovernanceChanges,
    idempotencyKey
  } = req.body || {};

  const isLegacyCaller =
    importMode === undefined &&
    errorPolicy === undefined &&
    confirmGovernanceChanges === undefined &&
    idempotencyKey === undefined &&
    execute === undefined;

  const shouldExecute = execute !== undefined ? Boolean(execute) : mode === 'commit';
  const resolvedMode = importMode === 'update' ? 'update' : 'create';
  const resolvedPolicy =
    errorPolicy === 'valid_only' || errorPolicy === 'reject_all'
      ? errorPolicy
      : isLegacyCaller
        ? 'valid_only'
        : 'reject_all';

  try {
    if (!shouldExecute) {
      const evaluation = evaluateStaffImport({
        csvData,
        actor: req.user!,
        importMode: resolvedMode,
        errorPolicy: resolvedPolicy
      });
      res.json(evaluation);
      return;
    }

    const committed = commitStaffImport({
      csvData,
      actor: req.user!,
      accountId: req.authAccount!.accountId,
      ipAddress: req.ip || '127.0.0.1',
      importMode: resolvedMode,
      errorPolicy: resolvedPolicy,
      confirmGovernanceChanges: Boolean(confirmGovernanceChanges),
      idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
      isLegacyCaller
    });
    res.json(committed);
  } catch (err: any) {
    if (err instanceof StaffBulkError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.details || {})
      });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to complete staff import transaction.' });
  }
});

// Get Single Staff Member by ID
router.get(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const staff = getEnrichedStaffRecord(teacherId);

  if (!staff || !STAFF_DIRECTORY_ROLES.includes(staff.role) || staff.is_quarantined) {
    res.status(404).json({ error: 'Staff member not found in directory.' });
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
         WHERE user_id = ? OR acting_staff_id = ?
         ORDER BY timestamp DESC, id DESC
         LIMIT 25`
      )
      .all(teacherId, teacherId) as any[];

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

// Create Staff Member (No credentials required or generated; email optional)
router.post(['/teachers', '/staff'], (req, res) => {
  const {
    full_name,
    staff_id,
    username,
    email,
    contact_email,
    phone_number,
    description,
    role,
    is_active,
    classIds,
    sectionIds
  } = req.body;

  const cleanStaffIdInput = String(staff_id || username || '').trim().toUpperCase();
  if (!full_name || !cleanStaffIdInput) {
    res.status(400).json({ error: 'Full name and Staff ID are required.' });
    return;
  }

  const normalizedRole = normalizeLegacyImportRole(role || 'teacher');
  if (!STAFF_DIRECTORY_ROLES.includes(normalizedRole)) {
    res.status(400).json({ error: `Invalid staff role. Must be one of: ${STAFF_DIRECTORY_ROLES.join(', ')}` });
    return;
  }

  if (normalizedRole === 'admin' && req.user!.role !== 'super_admin') {
    res.status(403).json({ error: 'Only a Super Admin can create Principal / Admin staff records.' });
    return;
  }

  const cleanFullName = String(full_name).trim();
  const rawEmail = contact_email ?? email;
  const cleanEmail = rawEmail ? String(rawEmail).trim().toLowerCase() : null;

  if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  const dupProfile = db
    .prepare('SELECT user_id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?)')
    .get(cleanStaffIdInput);
  if (dupProfile) {
    res.status(409).json({ error: `Staff ID "${cleanStaffIdInput}" already exists.` });
    return;
  }

  const activeFlag = is_active !== undefined ? (is_active ? 1 : 0) : 1;

  try {
    db.exec('BEGIN IMMEDIATE;');

    const result = db
      .prepare(`
        INSERT INTO staff (full_name, role, is_active, contact_email, is_quarantined)
        VALUES (?, ?, ?, ?, 0)
      `)
      .run(cleanFullName, normalizedRole, activeFlag, cleanEmail);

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

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'STAFF_CREATE',
      'staff',
      newStaffId,
      {
        staffId: cleanStaffIdInput,
        full_name: cleanFullName,
        contact_email: cleanEmail,
        role: normalizedRole,
        is_active: Boolean(activeFlag)
      },
      req.ip,
      { actingAccountId: req.authAccount!.accountId, actingStaffId: req.user!.id, targetStaffId: newStaffId }
    );

    db.exec('COMMIT;');

    const createdStaff = getEnrichedStaffRecord(newStaffId);
    res.status(201).json({
      success: true,
      staff: createdStaff,
      teacher: createdStaff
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

// Update Staff Member (Profile, Role, Dynamic Class/Section Assignments, Deactivation)
router.put(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const {
    full_name,
    email,
    contact_email,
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
      SELECT s.*, sp.staff_id as existing_staff_id, sp.phone_number as existing_phone, sp.description as existing_description
      FROM staff s
      LEFT JOIN staff_profiles sp ON s.id = sp.user_id
      WHERE s.id = ? AND s.role IN ('admin', 'section_head', 'teacher') AND s.is_quarantined = 0
    `)
    .get(teacherId) as any;

  if (!current) {
    res.status(404).json({ error: 'Staff member not found.' });
    return;
  }

  const nextRole = role ? normalizeLegacyImportRole(String(role)) : (current.role as SystemRole);
  if (!STAFF_DIRECTORY_ROLES.includes(nextRole)) {
    res.status(400).json({ error: `Invalid staff role. Must be one of: ${STAFF_DIRECTORY_ROLES.join(', ')}` });
    return;
  }

  let nextActive = Number(current.is_active);
  if (account_status && ['verified', 'suspended'].includes(account_status)) {
    nextActive = account_status === 'verified' ? 1 : 0;
  } else if (is_active !== undefined) {
    nextActive = is_active ? 1 : 0;
  }
  const nextStatus = nextActive === 1 ? 'verified' : 'suspended';
  const currentStatus = current.is_active === 1 ? 'verified' : 'suspended';

  try {
    assertCanManageTargetAccount(
      req.user!,
      { id: current.id, role: current.role, account_status: currentStatus },
      { nextRole, nextStatus }
    );
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  const updatedFullName = full_name !== undefined ? String(full_name).trim() : current.full_name;
  const rawEmail = contact_email !== undefined ? contact_email : email;
  const updatedEmail =
    rawEmail !== undefined ? (rawEmail ? String(rawEmail).trim().toLowerCase() : null) : current.contact_email;
  const updatedStaffId =
    staff_id !== undefined
      ? String(staff_id).trim().toUpperCase()
      : current.existing_staff_id || `STAFF-${teacherId}`;

  if (!updatedFullName) {
    res.status(400).json({ error: 'Full name cannot be empty.' });
    return;
  }

  if (updatedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updatedEmail)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  const isSuspending = nextActive === 0 && current.is_active === 1;
  const suspendedBy = nextActive === 0 ? (isSuspending ? req.user!.id : current.suspended_by_staff_id) : null;
  const suspendedAt = nextActive === 0 ? (isSuspending ? new Date().toISOString() : current.suspended_at) : null;
  const suspendedReason =
    nextActive === 0 ? (suspension_reason ? String(suspension_reason).trim() : current.suspension_reason) : null;

  const shouldBumpToken =
    nextRole !== current.role ||
    nextActive !== Number(current.is_active) ||
    updatedEmail !== current.contact_email;

  try {
    db.exec('BEGIN IMMEDIATE;');

    if (
      ['admin', 'super_admin'].includes(current.role) &&
      current.is_active === 1 &&
      (nextActive === 0 || nextRole !== current.role)
    ) {
      const remaining = countOtherFunctioningAdmins(db, {
        excludeStaffId: teacherId,
        targetRole: current.role
      });
      if (remaining < 1) {
        db.exec('ROLLBACK;');
        res.status(409).json({
          error: 'Cannot deactivate or demote the last functioning administrator in the system.',
          code: 'LAST_ADMIN_REMOVAL_FORBIDDEN'
        });
        return;
      }
    }

    db.prepare(`
      UPDATE staff SET
        full_name = ?,
        contact_email = ?,
        role = ?,
        is_active = ?,
        suspended_by_staff_id = ?,
        suspended_at = ?,
        suspension_reason = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(updatedFullName, updatedEmail, nextRole, nextActive, suspendedBy, suspendedAt, suspendedReason, teacherId);

    if (shouldBumpToken) {
      db.prepare(`
        UPDATE user_accounts
        SET token_version = COALESCE(token_version, 1) + 1, updated_at = datetime('now')
        WHERE id IN (SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL)
      `).run(teacherId);
    }

    ensureStaffProfileTx(db, {
      userId: teacherId,
      staffId: updatedStaffId,
      phoneNumber:
        phone_number !== undefined ? (phone_number ? String(phone_number).trim() : null) : current.existing_phone,
      description:
        description !== undefined ? (description ? String(description).trim() : null) : current.existing_description
    });

    syncStaffAccessTx(db, {
      userId: teacherId,
      previousRole: current.role,
      targetRole: nextRole,
      classIds: Array.isArray(classIds) ? classIds.map(Number) : undefined,
      sectionIds: Array.isArray(sectionIds) ? sectionIds.map(Number) : undefined,
      actorUserId: req.user!.id
    });

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'STAFF_UPDATE',
      'staff',
      teacherId,
      {
        previousRole: current.role,
        role: nextRole,
        is_active: Boolean(nextActive),
        classIdsUpdated: Array.isArray(classIds),
        sectionIdsUpdated: Array.isArray(sectionIds)
      },
      req.ip,
      { actingAccountId: req.authAccount!.accountId, actingStaffId: req.user!.id, targetStaffId: teacherId }
    );

    db.exec('COMMIT;');

    const updatedStaff = getEnrichedStaffRecord(teacherId);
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

// Suspend / Deactivate Staff Member (blocks all linked accounts & invalidates sessions)
router.delete(['/teachers/:id', '/staff/:id'], (req, res) => {
  const teacherId = Number(req.params.id);
  const reason =
    typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : 'Suspended by administrator';

  const teacher = db.prepare('SELECT id, full_name, role, is_active FROM staff WHERE id = ? AND is_quarantined = 0').get(teacherId) as any;
  if (!teacher || teacher.role === 'super_admin') {
    res.status(404).json({ error: 'Staff member not found.' });
    return;
  }

  try {
    assertCanManageTargetAccount(
      req.user!,
      { id: teacher.id, role: teacher.role, account_status: teacher.is_active ? 'verified' : 'suspended' },
      { nextStatus: 'suspended' }
    );
  } catch (err: any) {
    if (err instanceof StaffServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    if (teacher.role === 'admin' && teacher.is_active === 1) {
      const remaining = countOtherFunctioningAdmins(db, {
        excludeStaffId: teacherId,
        targetRole: 'admin'
      });
      if (remaining < 1) {
        db.exec('ROLLBACK;');
        res.status(409).json({
          error: 'Cannot deactivate the last functioning administrator in the system.',
          code: 'LAST_ADMIN_REMOVAL_FORBIDDEN'
        });
        return;
      }
    }

    db.prepare(`
      UPDATE staff SET
        is_active = 0,
        suspended_by_staff_id = ?,
        suspended_at = datetime('now'),
        suspension_reason = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(req.user!.id, reason, teacherId);

    // Invalidate sessions for ALL linked accounts immediately; reactivation must not revive old tokens
    db.prepare(`
      UPDATE user_accounts
      SET token_version = COALESCE(token_version, 1) + 1, updated_at = datetime('now')
      WHERE id IN (SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL)
    `).run(teacherId);

    logAuditTx(
      db,
      req.user!.id,
      req.user!.username,
      'STAFF_SUSPEND',
      'staff',
      teacherId,
      { staffName: teacher.full_name, reason },
      req.ip,
      { actingAccountId: req.authAccount!.accountId, actingStaffId: req.user!.id, targetStaffId: teacherId, reason }
    );

    db.exec('COMMIT;');
    res.json({ success: true, message: `Staff member "${teacher.full_name}" deactivated and all linked sessions revoked.` });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to deactivate staff member.' });
  }
});

// Teacher Assignments List
router.get('/assignments', (_req, res) => {
  const assignments = db.prepare(`
    SELECT ta.*, u.full_name as teacher_name, u.contact_email as teacher_email,
           c.name as class_name, c.grade,
           s.name as subject_name, s.code as subject_code
    FROM teacher_assignments ta
    JOIN staff u ON ta.teacher_id = u.id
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

  const teacherExists = db.prepare('SELECT id FROM staff WHERE id = ? AND is_quarantined = 0').get(teacherIdNum);
  if (!teacherExists) {
    res.status(404).json({ error: 'Teacher staff record not found.' });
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
    SELECT asa.*, u.full_name as user_full_name, u.contact_email as user_email, u.role as system_role,
           ay.name as academic_year_name,
           granter.full_name as granter_name,
           revoker.full_name as revoker_name
    FROM academic_staff_authorizations asa
    JOIN staff u ON asa.user_id = u.id
    JOIN academic_years ay ON asa.academic_year_id = ay.id
    JOIN staff granter ON asa.granted_by_user_id = granter.id
    LEFT JOIN staff revoker ON asa.revoked_by_user_id = revoker.id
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
    'school_information', 'school_daily_period_schedules', 'school_calendar_overrides',
    'staff_account_links', 'access_requests', 'quarantined_legacy_registrations'
  ];

  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((r) => r.name)
  );

  const backupData: Record<string, any[]> = {};

  ensureStaffProfileMetaColumns(db);

  // Export staff safely without any credential fields
  const staffSql = req.user!.role === 'super_admin'
    ? `SELECT s.id, s.full_name, s.role, s.is_active, s.contact_email, s.is_quarantined,
              s.suspended_by_staff_id, s.suspended_at, s.suspension_reason, s.created_at, s.updated_at,
              lc.password_changed_at, lc.email_updated_at
       FROM staff s
       LEFT JOIN legacy_credentials lc ON lc.staff_id = s.id AND lc.is_enabled = 1`
    : `SELECT s.id, s.full_name, s.role, s.is_active, s.contact_email, s.is_quarantined,
              s.suspended_by_staff_id, s.suspended_at, s.suspension_reason, s.created_at, s.updated_at,
              lc.password_changed_at, lc.email_updated_at
       FROM staff s
       LEFT JOIN legacy_credentials lc ON lc.staff_id = s.id AND lc.is_enabled = 1
       WHERE s.role != 'super_admin'`;
  backupData.staff = db.prepare(staffSql).all();
  backupData.users = backupData.staff;

  // Export user_accounts omitting token_version
  backupData.user_accounts = db
    .prepare(
      `SELECT id, provider, provider_subject, email_snapshot, email_verified,
              display_name, status, created_at, last_login_at, updated_at
       FROM user_accounts`
    )
    .all();

  for (const table of tables) {
    if (existingTables.has(table)) {
      backupData[table] = db.prepare(`SELECT * FROM "${table}"`).all();
    }
  }

  const exportPayload = {
    version: '2.0.3',
    timestamp: new Date().toISOString(),
    institution: 'SkoolSys Management System',
    data: backupData
  };

  logAudit(req.user!.id, req.user!.username, 'BACKUP_EXPORT', 'System', null, { tablesCount: Object.keys(backupData).length }, req.ip);

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename=skoolsys-backup-${Date.now()}.json`);
  res.json(exportPayload);
});

// Restore System Backup (CONTAINMENT GUARD)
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

// Re-seed Database Demo Data (CONTAINMENT GUARD)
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

// ============================================================================
// Managed Daily & Master Backups, Missed-Day Catch-Up & Retention (Admin / Super Admin Only)
// ============================================================================

router.get('/backups/status', (req, res) => {
  try {
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    const overrideDate =
      isTestEnv && typeof req.query.testDate === 'string' && isValidCivilDate(req.query.testDate)
        ? req.query.testDate
        : undefined;
    const overrideTime =
      isTestEnv && typeof req.query.testTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(req.query.testTime)
        ? req.query.testTime
        : undefined;

    const status = evaluateBackupScheduleAndCatchup({
      overrideDate,
      overrideTime,
      actor: { id: req.user!.id, username: req.user!.username }
    });
    res.json(status);
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to retrieve backup status.' });
  }
});

router.get('/backups/history', (req, res) => {
  try {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const history = listBackupHistory({ kind, status, limit });
    res.json({ history });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to load backup history.' });
  }
});

router.get('/backups/policy', (_req, res) => {
  try {
    const policy = getOrInitBackupPolicy();
    res.json({ policy });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to load backup policy.' });
  }
});

router.put('/backups/policy', (req, res) => {
  try {
    const policy = updateBackupPolicy(
      req.body || {},
      { id: req.user!.id, username: req.user!.username },
      req.ip || '127.0.0.1'
    );
    const pruneResult = enforceBackupRetentionPolicy({
      actor: { id: req.user!.id, username: req.user!.username },
      ipAddress: req.ip || '127.0.0.1'
    });
    const status = getBackupStatusSnapshot();
    res.json({ policy, pruneResult, status });
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to update backup policy.' });
  }
});

router.post('/backups/run', (req, res) => {
  try {
    const mode = req.body?.mode === 'master' || req.body?.mode === 'daily_and_master' ? req.body.mode : 'daily';
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    const targetDate =
      isTestEnv && typeof req.body?.testDate === 'string' && isValidCivilDate(req.body.testDate)
        ? req.body.testDate
        : getColomboCivilDate();

    const policy = getOrInitBackupPolicy(db, targetDate);
    const covered = getCoveredDatesSet(db);

    // Include any uncovered missed prior school days when running a daily backup
    const missedToCover: string[] = [];
    if (policy.tracking_start_date && policy.tracking_start_date < targetDate) {
      const [sy, sm, sd] = policy.tracking_start_date.split('-').map(Number);
      const [ty, tm, td] = targetDate.split('-').map(Number);
      const startMs = Date.UTC(sy, sm - 1, sd);
      const endMs = Date.UTC(ty, tm - 1, td);
      const daySpan = Math.min(30, Math.floor((endMs - startMs) / 86400000));
      for (let i = daySpan; i >= 1; i--) {
        const dStr = new Date(endMs - i * 86400000).toISOString().slice(0, 10);
        if (!covered.has(dStr) && resolveBackupScheduleForDate(dStr, policy, db).isSchoolDay) {
          missedToCover.push(dStr);
        }
      }
    }

    const actor = { id: req.user!.id, username: req.user!.username };
    const ip = req.ip || '127.0.0.1';

    let dailyBackup = null;
    let masterBackup = null;

    if (mode === 'daily' || mode === 'daily_and_master') {
      dailyBackup = createManagedBackup({
        kind: 'daily',
        triggerSource: 'manual_daily',
        targetDate,
        coveredDates: [...missedToCover, targetDate],
        actor,
        ipAddress: ip
      });
    }

    if (mode === 'master') {
      masterBackup = createManagedBackup({
        kind: 'master',
        triggerSource: 'manual_master',
        targetDate,
        coveredDates: [targetDate],
        actor,
        ipAddress: ip
      });
    } else if (mode === 'daily_and_master' && dailyBackup) {
      masterBackup = promoteBackupToMaster(dailyBackup.id, actor, ip);
    }

    const status = getBackupStatusSnapshot({ overrideDate: targetDate });
    res.status(201).json({
      success: true,
      mode,
      dailyBackup,
      masterBackup,
      status
    });
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to create backup.' });
  }
});

router.post('/backups/:id/promote-master', (req, res) => {
  try {
    const backupId = Number(req.params.id);
    if (!Number.isInteger(backupId) || backupId <= 0) {
      res.status(400).json({ error: 'Valid backup ID is required.' });
      return;
    }
    const masterBackup = promoteBackupToMaster(
      backupId,
      { id: req.user!.id, username: req.user!.username },
      req.ip || '127.0.0.1'
    );
    const status = getBackupStatusSnapshot();
    res.status(201).json({ success: true, masterBackup, status });
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to promote backup to Master.' });
  }
});

router.post('/backups/prune', (req, res) => {
  try {
    const pruneResult = enforceBackupRetentionPolicy({
      actor: { id: req.user!.id, username: req.user!.username },
      ipAddress: req.ip || '127.0.0.1'
    });
    const status = getBackupStatusSnapshot();
    res.json({ success: true, ...pruneResult, status });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to prune backups.' });
  }
});

router.post('/backups/acknowledge-reminder', (req, res) => {
  try {
    const ack = acknowledgeTodayBackupReminder({ id: req.user!.id, username: req.user!.username });
    res.json({ success: true, ...ack });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to acknowledge reminder.' });
  }
});

router.get('/backups/:id/download', (req, res) => {
  try {
    const backupId = Number(req.params.id);
    if (!Number.isInteger(backupId) || backupId <= 0) {
      res.status(400).json({ error: 'Valid backup ID is required.' });
      return;
    }
    const { filePath, fileName, contentType, record } = getDownloadableBackupFile(backupId);

    logAudit(
      req.user!.id,
      req.user!.username,
      'BACKUP_FILE_DOWNLOAD',
      'backup_history',
      backupId,
      { fileName, kind: record.backup_kind, sha256: record.sha256 },
      req.ip || '127.0.0.1'
    );

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.sendFile(filePath);
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to download backup file.' });
  }
});

router.delete('/backups/:id', (req, res) => {
  try {
    const backupId = Number(req.params.id);
    if (!Number.isInteger(backupId) || backupId <= 0) {
      res.status(400).json({ error: 'Valid backup ID is required.' });
      return;
    }
    const deleted = deleteManagedBackupFile(
      backupId,
      { id: req.user!.id, username: req.user!.username },
      req.ip || '127.0.0.1'
    );
    const status = getBackupStatusSnapshot();
    res.json({ success: true, ...deleted, status });
  } catch (err: any) {
    if (err instanceof BackupManagerError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to delete backup file.' });
  }
});

// ============================================================================
// Academic Year Rollover Endpoints
// ============================================================================

router.get('/rollover/preview', (req, res) => {
  try {
    const sourceYearId = Number(req.query.source_year_id);
    const targetYearId = Number(req.query.target_year_id);
    const preview = getRolloverPreview({ sourceYearId, targetYearId });
    res.json(preview);
  } catch (err: any) {
    if (err instanceof AcademicRolloverError) {
      res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to compute academic rollover preview.' });
  }
});

router.post('/rollover/execute', (req, res) => {
  try {
    const result = executeRollover(
      req.body || {},
      { id: req.user!.id, username: req.user!.username },
      req.ip || '127.0.0.1'
    );
    res.json({
      success: true,
      ...result,
      message: `Academic Year rollover from ${result.sourceYear.name} to ${result.targetYear.name} completed successfully.`
    });
  } catch (err: any) {
    if (err instanceof AcademicRolloverError) {
      res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to execute academic rollover.' });
  }
});

export default router;
