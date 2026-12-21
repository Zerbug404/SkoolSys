import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { db, ensureStaffProfileMetaColumns } from '../db/database.js';
import { AuthUser, SystemRole, isAdminRole, getUserAssignments } from '../middleware/auth.js';

export class StaffServiceError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string = 'STAFF_SERVICE_ERROR') {
    super(message);
    this.name = 'StaffServiceError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Generates a cryptographically strong, unambiguous temporary password
 * that satisfies institutional password policy (>= 12 chars, upper, lower, digit, symbol).
 */
export function generateSecureTemporaryPassword(length: number = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%*';
  const all = upper + lower + digits + symbols;

  const pick = (charset: string) => charset[crypto.randomInt(0, charset.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < length) {
    chars.push(pick(all));
  }

  // Fisher-Yates shuffle using crypto.randomInt
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

/**
 * Enforces strict governance boundaries between Super Admin and Admin (Principal).
 */
export function assertCanManageTargetAccount(
  actor: AuthUser,
  target: { id: number; role: string; account_status?: string },
  options: { nextRole?: string; nextStatus?: string; isPasswordReset?: boolean } = {}
): void {
  const targetId = Number(target.id);
  const actorId = Number(actor.id);
  const { nextRole, nextStatus, isPasswordReset } = options;

  // 1. Self-protection against accidental lockout or self-privilege tampering
  if (targetId === actorId) {
    if (nextRole && nextRole !== target.role) {
      throw new StaffServiceError(403, 'You cannot change your own system role.', 'SELF_ROLE_CHANGE_FORBIDDEN');
    }
    if (nextStatus && nextStatus !== 'verified') {
      throw new StaffServiceError(403, 'You cannot suspend or deactivate your own account.', 'SELF_SUSPEND_FORBIDDEN');
    }
  }

  // 2. Super Admin accounts can ONLY be managed by another Super Admin
  if (target.role === 'super_admin' && actor.role !== 'super_admin') {
    throw new StaffServiceError(
      403,
      'Access denied. Only a Super Admin can modify or reset credentials for a Super Admin account.',
      'SUPER_ADMIN_REQUIRED'
    );
  }

  // 3. Regular Admin (Principal) boundaries:
  //    - Cannot promote anyone to 'admin' or 'super_admin'
  //    - Cannot change roles, status, or reset password of another 'admin'
  if (actor.role !== 'super_admin') {
    if (nextRole && ['admin', 'super_admin'].includes(nextRole) && nextRole !== target.role) {
      throw new StaffServiceError(
        403,
        'Access denied. Only a Super Admin can grant Admin or Super Admin privileges.',
        'PRIVILEGE_ESCALATION_FORBIDDEN'
      );
    }

    if (target.role === 'admin' && targetId !== actorId) {
      if ((nextRole && nextRole !== target.role) || (nextStatus && nextStatus !== target.account_status) || isPasswordReset) {
        throw new StaffServiceError(
          403,
          'Access denied. Only a Super Admin can modify role, account status, or credentials of another Administrator.',
          'ADMIN_GOVERNANCE_RESTRICTED'
        );
      }
    }
  }
}

/**
 * Retrieves an enriched staff member record combining `staff`, 1:1 `staff_profiles`,
 * linked account counts, relational class & section assignments, subject allocations,
 * and assignment history. Never exposes credential hashes.
 */
export function getEnrichedStaffRecord(staffId: number, targetDb: DatabaseSync = db) {
  ensureStaffProfileMetaColumns(targetDb);

  const staffRow = targetDb
    .prepare(
      `SELECT s.id, s.full_name, s.role, s.is_active, s.contact_email,
              s.is_quarantined, s.suspended_by_staff_id, s.suspended_at, s.suspension_reason,
              s.created_at, s.updated_at,
              sp.staff_id, sp.phone_number, sp.description,
              sp.designation, sp.qualifications, sp.joined_date, sp.date_of_birth,
              sp.address, sp.emergency_contact_name, sp.emergency_contact_phone,
              sp.created_at as profile_created_at,
              sp.updated_at as profile_updated_at,
              suspender.full_name as suspended_by_name,
              lc.username as legacy_username,
              lc.must_change_password as legacy_must_change_password,
              lc.password_changed_at as legacy_password_changed_at,
              lc.email_updated_at as legacy_email_updated_at,
              ua_leg.last_login_at as legacy_last_login_at,
              ua_leg.token_version as legacy_token_version
       FROM staff s
       LEFT JOIN staff_profiles sp ON s.id = sp.user_id
       LEFT JOIN staff suspender ON s.suspended_by_staff_id = suspender.id
       LEFT JOIN legacy_credentials lc ON lc.staff_id = s.id AND lc.is_enabled = 1
       LEFT JOIN user_accounts ua_leg ON ua_leg.id = lc.account_id
       WHERE s.id = ?`
    )
    .get(staffId) as any;

  if (!staffRow) return null;

  const linkedAccounts = targetDb
    .prepare(
      `SELECT sal.id as link_id, sal.account_id, sal.linked_at,
              ua.provider, ua.email_snapshot, ua.display_name, ua.status, ua.last_login_at, ua.token_version
       FROM staff_account_links sal
       JOIN user_accounts ua ON ua.id = sal.account_id
       WHERE sal.staff_id = ? AND sal.ended_at IS NULL
       ORDER BY sal.linked_at DESC, sal.id DESC`
    )
    .all(staffId) as Array<{
      link_id: number;
      account_id: number;
      linked_at: string;
      provider: string;
      email_snapshot: string | null;
      display_name: string | null;
      status: string;
      last_login_at: string | null;
      token_version: number;
    }>;

  const activeLinkedAccounts = linkedAccounts.filter((a) => a.status === 'active');
  const latestLastLogin = linkedAccounts
    .map((a) => a.last_login_at)
    .filter((v): v is string => Boolean(v))
    .sort()
    .pop() || staffRow.legacy_last_login_at || null;

  const user: any = {
    id: staffRow.id,
    username: staffRow.legacy_username || (staffRow.staff_id ? String(staffRow.staff_id).toLowerCase() : `staff-${staffRow.id}`),
    email: staffRow.contact_email || null,
    contact_email: staffRow.contact_email || null,
    full_name: staffRow.full_name,
    role: staffRow.role,
    is_active: staffRow.is_active,
    is_quarantined: Boolean(staffRow.is_quarantined),
    account_status: staffRow.is_quarantined ? 'pending_verification' : staffRow.is_active ? 'verified' : 'suspended',
    suspended_by_user_id: staffRow.suspended_by_staff_id || null,
    suspended_at: staffRow.suspended_at || null,
    suspension_reason: staffRow.suspension_reason || null,
    suspended_by_name: staffRow.suspended_by_name || null,
    must_change_password: Boolean(staffRow.legacy_must_change_password),
    last_login_at: latestLastLogin,
    password_changed_at: staffRow.legacy_password_changed_at || null,
    email_updated_at: staffRow.legacy_email_updated_at || null,
    token_version: activeLinkedAccounts[0]?.token_version || staffRow.legacy_token_version || 1,
    created_at: staffRow.created_at,
    updated_at: staffRow.updated_at,
    staff_id: staffRow.staff_id || null,
    phone_number: staffRow.phone_number || null,
    description: staffRow.description || null,
    designation: staffRow.designation || null,
    qualifications: staffRow.qualifications || null,
    joined_date: staffRow.joined_date || null,
    date_of_birth: staffRow.date_of_birth || null,
    address: staffRow.address || null,
    emergency_contact_name: staffRow.emergency_contact_name || null,
    emergency_contact_phone: staffRow.emergency_contact_phone || null,
    profile_created_at: staffRow.profile_created_at || null,
    profile_updated_at: staffRow.profile_updated_at || null,
    linked_accounts: activeLinkedAccounts,
    linked_accounts_count: activeLinkedAccounts.length,
    google_accounts_count: activeLinkedAccounts.filter((a) => a.provider === 'google').length
  };

  // 1. Homeroom / Class Teacher assignments (preserving primary class_teacher_id + teacher_assignments)
  user.assigned_classes = targetDb
    .prepare(
      `SELECT * FROM (
         SELECT c.id, c.name, c.grade, c.section_id, sec.name as section_name,
                CASE WHEN c.class_teacher_id = ? THEN 1 ELSE 0 END as is_primary_class_teacher
         FROM classes c
         LEFT JOIN sections sec ON c.section_id = sec.id
         WHERE c.class_teacher_id = ?
         UNION
         SELECT c.id, c.name, c.grade, c.section_id, sec.name as section_name,
                CASE WHEN c.class_teacher_id = ? THEN 1 ELSE 0 END as is_primary_class_teacher
         FROM teacher_assignments ta
         JOIN classes c ON ta.class_id = c.id
         LEFT JOIN sections sec ON c.section_id = sec.id
         WHERE ta.teacher_id = ? AND ta.assignment_type = 'class_teacher'
       )
       ORDER BY grade ASC, name ASC`
    )
    .all(staffId, staffId, staffId, staffId) as any[];

  // 2. Sectional Head assignments
  user.assigned_sections = targetDb
    .prepare(
      `SELECT s.id, s.name, s.grade_range, sha.assigned_at
       FROM section_head_assignments sha
       JOIN sections s ON sha.section_id = s.id
       WHERE sha.user_id = ?
       ORDER BY s.name ASC`
    )
    .all(staffId) as any[];

  // 3. Subject teacher allocations (preserved read-only/historical capability)
  user.assigned_subjects = targetDb
    .prepare(
      `SELECT ta.id as assignment_id, c.id as class_id, c.name as class_name,
              c.grade, sec.name as section_name,
              s.id as subject_id, s.name as subject_name, s.code as subject_code
       FROM teacher_assignments ta
       JOIN classes c ON ta.class_id = c.id
       LEFT JOIN sections sec ON c.section_id = sec.id
       JOIN subjects s ON ta.subject_id = s.id
       WHERE ta.teacher_id = ? AND ta.assignment_type = 'subject_teacher'
       ORDER BY c.grade ASC, c.name ASC, s.name ASC`
    )
    .all(staffId) as any[];

  // 4. Assignment history timeline
  try {
    user.assignment_history = targetDb
      .prepare(
        `SELECT ah.*, actor.full_name as changed_by_name
         FROM assignment_history ah
         LEFT JOIN staff actor ON ah.changed_by_user_id = actor.id
         WHERE ah.staff_user_id = ?
         ORDER BY ah.created_at DESC, ah.id DESC
         LIMIT 25`
      )
      .all(staffId) as any[];
  } catch {
    user.assignment_history = [];
  }

  return user;
}

const SELF_AUDIT_ACTIONS = [
  'USER_LOGIN',
  'USER_LOGOUT',
  'USER_PROFILE_UPDATE',
  'USER_EMAIL_CHANGE',
  'PASSWORD_CHANGE',
  'REGISTRATION_VERIFIED',
  'ADMIN_PASSWORD_RESET',
  'GOOGLE_LOGIN',
  'ACCOUNT_LINK_APPROVED',
  'ACCOUNT_LINK_REPLACED',
  'ACCOUNT_REVOKED'
];

/**
 * Builds the complete self-service user session & profile snapshot used across
 * /login, /google, /activate, /me, /profile endpoints.
 */
export function getSelfAccountSnapshot(userId: number, targetDb: DatabaseSync = db, accountId?: number) {
  const record = getEnrichedStaffRecord(userId, targetDb);
  if (!record) return null;

  const assignments = getUserAssignments(userId);
  const activeAccount = accountId
    ? (targetDb
        .prepare(
          `SELECT ua.id as account_id, ua.provider, ua.email_snapshot, ua.display_name, ua.status, ua.token_version,
                  sal.id as link_id, sal.linked_at
           FROM user_accounts ua
           LEFT JOIN staff_account_links sal ON sal.account_id = ua.id AND sal.staff_id = ? AND sal.ended_at IS NULL
           WHERE ua.id = ?`
        )
        .get(userId, accountId) as any)
    : undefined;

  const hasStaffMeta = Boolean(
    record.staff_id ||
      record.phone_number ||
      record.description ||
      record.designation ||
      record.qualifications ||
      record.joined_date ||
      record.date_of_birth ||
      record.address ||
      record.emergency_contact_name ||
      record.emergency_contact_phone ||
      record.profile_created_at ||
      record.profile_updated_at
  );

  const staff_profile = hasStaffMeta
    ? {
        staff_id: record.staff_id || null,
        phone_number: record.phone_number || null,
        description: record.description || null,
        designation: record.designation || null,
        qualifications: record.qualifications || null,
        joined_date: record.joined_date || null,
        date_of_birth: record.date_of_birth || null,
        address: record.address || null,
        emergency_contact_name: record.emergency_contact_name || null,
        emergency_contact_phone: record.emergency_contact_phone || null,
        created_at: record.profile_created_at || null,
        updated_at: record.profile_updated_at || null
      }
    : null;

  let recent_activity: Array<{
    id: number;
    action: string;
    entity_type: string;
    details: Record<string, any> | null;
    ip_address: string | null;
    timestamp: string;
  }> = [];

  try {
    const placeholders = SELF_AUDIT_ACTIONS.map(() => '?').join(',');
    const rows = targetDb
      .prepare(
        `SELECT id, action, entity_type, details, ip_address, timestamp
         FROM audit_logs
         WHERE user_id = ? AND action IN (${placeholders})
         ORDER BY timestamp DESC, id DESC
         LIMIT 15`
      )
      .all(userId, ...SELF_AUDIT_ACTIONS) as Array<{
      id: number;
      action: string;
      entity_type: string;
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
        details: parsedDetails,
        ip_address: r.ip_address || null,
        timestamp: r.timestamp
      };
    });
  } catch {
    recent_activity = [];
  }

  return {
    id: record.id,
    username: record.username,
    email: record.email,
    full_name: record.full_name,
    role: record.role,
    is_active: record.is_active,
    account_status: record.account_status,
    verified_by_user_id: record.verified_by_user_id,
    verified_by_name: record.verified_by_name || null,
    verified_at: record.verified_at || null,
    must_change_password: Boolean(record.must_change_password),
    mustChangePassword: Boolean(record.must_change_password),
    last_login_at: record.last_login_at || null,
    password_changed_at: record.password_changed_at || null,
    email_updated_at: record.email_updated_at || null,
    token_version: record.token_version || 1,
    created_at: record.created_at || null,
    staff_profile,
    assigned_classes: record.assigned_classes || [],
    assigned_sections: record.assigned_sections || [],
    assigned_subjects: record.assigned_subjects || [],
    assignment_history: record.assignment_history || [],
    linked_accounts: record.linked_accounts || [],
    linked_accounts_count: record.linked_accounts_count || 0,
    accountId: activeAccount?.account_id ?? null,
    linkId: activeAccount?.link_id ?? null,
    authProvider: activeAccount?.provider ?? null,
    authEmail: activeAccount?.email_snapshot ?? record.email ?? null,
    recent_activity,
    ...assignments
  };
}

/**
 * Atomically synchronizes class_teacher and section_head assignments inside an active transaction
 * without overwriting `subject_teacher` allocations or other teachers' primary class ownership.
 */
export function syncStaffAccessTx(
  txDb: DatabaseSync,
  params: {
    userId: number;
    previousRole?: SystemRole | string;
    targetRole: SystemRole;
    classIds?: number[];
    sectionIds?: number[];
    actorUserId: number;
    isVerification?: boolean;
    notes?: string;
  }
) {
  const {
    userId,
    previousRole,
    targetRole,
    classIds,
    sectionIds,
    actorUserId,
    isVerification = false,
    notes
  } = params;

  const currentYearRow = txDb.prepare('SELECT id FROM academic_years WHERE is_current = 1').get() as
    | { id: number }
    | undefined;
  const currentYearId = currentYearRow?.id || null;

  const insertHistoryStmt = txDb.prepare(`
    INSERT INTO assignment_history (
      staff_user_id, action, target_type, target_id, target_label, changed_by_user_id, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // Record role assignment / change
  if (isVerification) {
    insertHistoryStmt.run(
      userId,
      'verified_role',
      'role',
      null,
      targetRole === 'section_head' ? 'Sectional Head' : 'Teacher',
      actorUserId,
      notes || 'Account verified and role assigned'
    );
  } else if (previousRole && previousRole !== targetRole) {
    insertHistoryStmt.run(
      userId,
      'role_changed',
      'role',
      null,
      `${previousRole} -> ${targetRole}`,
      actorUserId,
      notes || 'Role updated via Staff Directory'
    );
  }

  // Reconcile class assignments when classIds are explicitly passed
  if (Array.isArray(classIds)) {
    const cleanTargetIds = Array.from(
      new Set(classIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))
    );

    for (const cId of cleanTargetIds) {
      const clsExists = txDb.prepare('SELECT id, name FROM classes WHERE id = ?').get(cId) as
        | { id: number; name: string }
        | undefined;
      if (!clsExists) {
        throw new StaffServiceError(400, `Assigned class ID ${cId} does not exist.`, 'CLASS_NOT_FOUND');
      }
    }

    const existingClassRows = txDb
      .prepare(
        `SELECT DISTINCT class_id as id FROM (
           SELECT class_id FROM teacher_assignments WHERE teacher_id = ? AND assignment_type = 'class_teacher'
           UNION
           SELECT id as class_id FROM classes WHERE class_teacher_id = ?
         )`
      )
      .all(userId, userId) as Array<{ id: number }>;

    const existingClassIds = new Set(existingClassRows.map((r) => Number(r.id)));
    const targetClassSet = new Set(cleanTargetIds);

    // Add newly assigned classes
    for (const cId of cleanTargetIds) {
      const clsRow = txDb.prepare('SELECT id, name, class_teacher_id FROM classes WHERE id = ?').get(cId) as {
        id: number;
        name: string;
        class_teacher_id: number | null;
      };

      // Always ensure canonical class_teacher row exists in teacher_assignments
      const existsTa = txDb
        .prepare(
          "SELECT id FROM teacher_assignments WHERE teacher_id = ? AND class_id = ? AND assignment_type = 'class_teacher'"
        )
        .get(userId, cId);

      if (!existsTa) {
        txDb
          .prepare(
            "INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id) VALUES (?, ?, 'class_teacher', ?)"
          )
          .run(userId, cId, currentYearId);
      }

      // Only set primary classes.class_teacher_id if class had NO primary class teacher yet
      if (clsRow.class_teacher_id === null || clsRow.class_teacher_id === undefined) {
        txDb.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(userId, cId);
      }

      if (!existingClassIds.has(cId)) {
        insertHistoryStmt.run(
          userId,
          'assigned_class',
          'class',
          cId,
          clsRow.name,
          actorUserId,
          notes || null
        );
      }
    }

    // Remove unselected class_teacher assignments ONLY (preserve subject_teacher rows!)
    for (const oldClassId of existingClassIds) {
      if (!targetClassSet.has(oldClassId)) {
        const clsRow = txDb.prepare('SELECT id, name, class_teacher_id FROM classes WHERE id = ?').get(oldClassId) as
          | { id: number; name: string; class_teacher_id: number | null }
          | undefined;

        txDb
          .prepare(
            "DELETE FROM teacher_assignments WHERE teacher_id = ? AND class_id = ? AND assignment_type = 'class_teacher'"
          )
          .run(userId, oldClassId);

        if (clsRow && clsRow.class_teacher_id === userId) {
          const fallback = txDb
            .prepare(
              "SELECT teacher_id FROM teacher_assignments WHERE class_id = ? AND assignment_type = 'class_teacher' ORDER BY id ASC LIMIT 1"
            )
            .get(oldClassId) as { teacher_id: number } | undefined;

          txDb
            .prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?')
            .run(fallback ? fallback.teacher_id : null, oldClassId);
        }

        if (clsRow) {
          insertHistoryStmt.run(
            userId,
            'removed_class',
            'class',
            oldClassId,
            clsRow.name,
            actorUserId,
            notes || null
          );
        }
      }
    }
  }

  // Reconcile section head assignments when sectionIds are explicitly passed
  if (Array.isArray(sectionIds)) {
    const cleanSectionIds = Array.from(
      new Set(sectionIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))
    );

    for (const sId of cleanSectionIds) {
      const secExists = txDb.prepare('SELECT id FROM sections WHERE id = ?').get(sId);
      if (!secExists) {
        throw new StaffServiceError(400, `Assigned section ID ${sId} does not exist.`, 'SECTION_NOT_FOUND');
      }
    }

    const existingSectionRows = txDb
      .prepare('SELECT section_id FROM section_head_assignments WHERE user_id = ?')
      .all(userId) as Array<{ section_id: number }>;
    const existingSectionIds = new Set(existingSectionRows.map((r) => Number(r.section_id)));
    const targetSectionSet = new Set(cleanSectionIds);

    for (const sId of cleanSectionIds) {
      if (!existingSectionIds.has(sId)) {
        txDb
          .prepare('INSERT OR IGNORE INTO section_head_assignments (section_id, user_id) VALUES (?, ?)')
          .run(sId, userId);

        const secRow = txDb.prepare('SELECT name FROM sections WHERE id = ?').get(sId) as
          | { name: string }
          | undefined;
        insertHistoryStmt.run(
          userId,
          'assigned_section',
          'section',
          sId,
          secRow?.name || `Section ${sId}`,
          actorUserId,
          notes || null
        );
      }
    }

    for (const oldSecId of existingSectionIds) {
      if (!targetSectionSet.has(oldSecId)) {
        const secRow = txDb.prepare('SELECT name FROM sections WHERE id = ?').get(oldSecId) as
          | { name: string }
          | undefined;
        txDb
          .prepare('DELETE FROM section_head_assignments WHERE section_id = ? AND user_id = ?')
          .run(oldSecId, userId);

        insertHistoryStmt.run(
          userId,
          'removed_section',
          'section',
          oldSecId,
          secRow?.name || `Section ${oldSecId}`,
          actorUserId,
          notes || null
        );
      }
    }
  }
}

export function ensureStaffProfileTx(
  txDb: DatabaseSync,
  params: {
    userId: number;
    staffId: string;
    phoneNumber?: string | null;
    description?: string | null;
    designation?: string | null;
    qualifications?: string | null;
    joinedDate?: string | null;
    dateOfBirth?: string | null;
    address?: string | null;
    emergencyContactName?: string | null;
    emergencyContactPhone?: string | null;
  }
) {
  ensureStaffProfileMetaColumns(txDb);
  const {
    userId,
    staffId,
    phoneNumber,
    description,
    designation,
    qualifications,
    joinedDate,
    dateOfBirth,
    address,
    emergencyContactName,
    emergencyContactPhone
  } = params;
  const cleanStaffId = staffId.trim().toUpperCase();

  const conflict = txDb
    .prepare('SELECT user_id FROM staff_profiles WHERE LOWER(staff_id) = LOWER(?) AND user_id != ?')
    .get(cleanStaffId, userId);
  if (conflict) {
    throw new StaffServiceError(409, `Staff ID "${cleanStaffId}" is already assigned to another staff member.`, 'STAFF_ID_EXISTS');
  }

  const existing = txDb.prepare('SELECT * FROM staff_profiles WHERE user_id = ?').get(userId) as any;
  if (existing) {
    txDb
      .prepare(
        `UPDATE staff_profiles SET
          staff_id = ?,
          phone_number = ?,
          description = ?,
          designation = ?,
          qualifications = ?,
          joined_date = ?,
          date_of_birth = ?,
          address = ?,
          emergency_contact_name = ?,
          emergency_contact_phone = ?,
          updated_at = datetime('now')
         WHERE user_id = ?`
      )
      .run(
        cleanStaffId,
        phoneNumber !== undefined ? phoneNumber : existing.phone_number,
        description !== undefined ? description : existing.description,
        designation !== undefined ? designation : existing.designation,
        qualifications !== undefined ? qualifications : existing.qualifications,
        joinedDate !== undefined ? joinedDate : existing.joined_date,
        dateOfBirth !== undefined ? dateOfBirth : existing.date_of_birth,
        address !== undefined ? address : existing.address,
        emergencyContactName !== undefined ? emergencyContactName : existing.emergency_contact_name,
        emergencyContactPhone !== undefined ? emergencyContactPhone : existing.emergency_contact_phone,
        userId
      );
  } else {
    txDb
      .prepare(
        `INSERT INTO staff_profiles (
           user_id, staff_id, phone_number, description,
           designation, qualifications, joined_date, date_of_birth,
           address, emergency_contact_name, emergency_contact_phone
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        userId,
        cleanStaffId,
        phoneNumber ?? null,
        description ?? null,
        designation ?? null,
        qualifications ?? null,
        joinedDate ?? null,
        dateOfBirth ?? null,
        address ?? null,
        emergencyContactName ?? null,
        emergencyContactPhone ?? null
      );
  }
}

export function isSchoolStaffRole(role: string): boolean {
  return !isAdminRole(role) || role === 'admin';
}
