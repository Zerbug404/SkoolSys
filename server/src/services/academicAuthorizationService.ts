import { db } from '../db/database.js';
import { AuthUser } from '../middleware/auth.js';

export type AcademicAuthRole = 'principal' | 'vice_principal_academic' | 'section_head';
export type GradeBand = 'junior_6_9' | 'ol_10_11' | 'al_12_13' | 'all';

export interface AcademicStaffAuthorization {
  id: number;
  user_id: number;
  user_full_name?: string;
  user_email?: string;
  academic_year_id: number;
  academic_year_name?: string;
  auth_role: AcademicAuthRole;
  grade_band: GradeBand;
  is_active: number;
  granted_by_user_id: number;
  granted_at: string;
  revoked_by_user_id: number | null;
  revoked_at: string | null;
  revocation_reason: string | null;
}

export function getGradeBandForGrade(grade: number): GradeBand | null {
  if (grade >= 6 && grade <= 9) return 'junior_6_9';
  if (grade >= 10 && grade <= 11) return 'ol_10_11';
  if (grade >= 12 && grade <= 13) return 'al_12_13';
  return null;
}

export function doesBandCoverGrade(band: GradeBand, grade: number): boolean {
  if (band === 'all') return grade >= 6 && grade <= 13;
  if (band === 'junior_6_9') return grade >= 6 && grade <= 9;
  if (band === 'ol_10_11') return grade >= 10 && grade <= 11;
  if (band === 'al_12_13') return grade >= 12 && grade <= 13;
  return false;
}

/**
 * Retrieves all active academic staff authorizations for a user.
 * Transactionally asserts that the underlying staff record is active in `staff` table.
 */
export function getActiveStaffAuthorizations(userId: number, academicYearId?: number): AcademicStaffAuthorization[] {
  // 1. Live active staff check on EVERY invocation
  const user = db.prepare('SELECT id, is_active FROM staff WHERE id = ?').get(userId) as { id: number; is_active: number } | undefined;
  if (!user || user.is_active !== 1) {
    return [];
  }

  let query = `
    SELECT asa.*, u.full_name as user_full_name, u.contact_email as user_email, ay.name as academic_year_name
    FROM academic_staff_authorizations asa
    JOIN staff u ON asa.user_id = u.id
    JOIN academic_years ay ON asa.academic_year_id = ay.id
    WHERE asa.user_id = ? AND asa.is_active = 1 AND u.is_active = 1
  `;
  const params: any[] = [userId];

  if (academicYearId) {
    query += ' AND asa.academic_year_id = ?';
    params.push(academicYearId);
  }

  query += ' ORDER BY asa.id DESC';
  return (db.prepare(query).all(...params) as unknown) as AcademicStaffAuthorization[];
}

/**
 * Checks if a user holds an active academic staff role covering an academic year and optional grade.
 */
export function hasAcademicStaffRole(
  userId: number,
  roles: AcademicAuthRole | AcademicAuthRole[],
  academicYearId: number,
  grade?: number
): boolean {
  const allowedRoles = Array.isArray(roles) ? roles : [roles];
  const activeAuths = getActiveStaffAuthorizations(userId, academicYearId);

  return activeAuths.some(auth => {
    if (!allowedRoles.includes(auth.auth_role)) return false;
    if (grade === undefined) return true;
    return doesBandCoverGrade(auth.grade_band, grade);
  });
}

/**
 * Grants an academic staff appointment.
 */
export function grantAcademicAuthorization(params: {
  userId: number;
  academicYearId: number;
  authRole: AcademicAuthRole;
  gradeBand: GradeBand;
  grantedByUserId: number;
}): { success: boolean; id: number } {
  const { userId, academicYearId, authRole, gradeBand, grantedByUserId } = params;

  // Validate target staff exists and is active
  const targetUser = db.prepare('SELECT id, is_active FROM staff WHERE id = ?').get(userId) as { id: number; is_active: number } | undefined;
  if (!targetUser) {
    throw new Error('Target user does not exist.');
  }
  if (targetUser.is_active !== 1) {
    throw new Error('Cannot grant academic authorization to a deactivated user account.');
  }

  // Validate academic year exists
  const year = db.prepare('SELECT id FROM academic_years WHERE id = ?').get(academicYearId);
  if (!year) {
    throw new Error('Academic year does not exist.');
  }

  // Validate granter staff exists and is active
  const granter = db.prepare('SELECT id, role, is_active FROM staff WHERE id = ?').get(grantedByUserId) as { id: number; role: string; is_active: number } | undefined;
  if (!granter || granter.is_active !== 1) {
    throw new Error('Granter user is not authorized or account is inactive.');
  }

  // Check if active authorization already exists
  const existing = db.prepare(`
    SELECT id, is_active FROM academic_staff_authorizations
    WHERE user_id = ? AND academic_year_id = ? AND auth_role = ? AND grade_band = ?
  `).get(userId, academicYearId, authRole, gradeBand) as { id: number; is_active: number } | undefined;

  if (existing) {
    if (existing.is_active === 1) {
      throw new Error(`User already holds an active '${authRole}' appointment for this academic year and grade band.`);
    }
    // Re-activate previously revoked authorization
    db.prepare(`
      UPDATE academic_staff_authorizations SET
        is_active = 1,
        granted_by_user_id = ?,
        granted_at = datetime('now'),
        revoked_by_user_id = NULL,
        revoked_at = NULL,
        revocation_reason = NULL
      WHERE id = ?
    `).run(grantedByUserId, existing.id);

    return { success: true, id: existing.id };
  }

  // Insert new authorization
  const result = db.prepare(`
    INSERT INTO academic_staff_authorizations (
      user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id, granted_at
    ) VALUES (?, ?, ?, ?, 1, ?, datetime('now'))
  `).run(userId, academicYearId, authRole, gradeBand, grantedByUserId);

  return { success: true, id: Number(result.lastInsertRowid) };
}

/**
 * Revokes an academic staff appointment.
 */
export function revokeAcademicAuthorization(params: {
  authorizationId: number;
  revokedByUserId: number;
  reason: string;
}): { success: boolean } {
  const { authorizationId, revokedByUserId, reason } = params;

  if (!reason || !reason.trim()) {
    throw new Error('A mandatory revocation reason must be provided for institutional auditing.');
  }

  const auth = db.prepare('SELECT id, is_active FROM academic_staff_authorizations WHERE id = ?').get(authorizationId) as { id: number; is_active: number } | undefined;
  if (!auth) {
    throw new Error('Academic authorization not found.');
  }
  if (auth.is_active !== 1) {
    throw new Error('Academic authorization is already inactive or revoked.');
  }

  db.prepare(`
    UPDATE academic_staff_authorizations SET
      is_active = 0,
      revoked_by_user_id = ?,
      revoked_at = datetime('now'),
      revocation_reason = ?
    WHERE id = ?
  `).run(revokedByUserId, reason.trim(), authorizationId);

  return { success: true };
}

