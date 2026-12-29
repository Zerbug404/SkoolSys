import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../db/database.js';
import { auditContextStorage } from '../utils/audit.js';
import {
  getActiveStaffAuthorizations,
  hasAcademicStaffRole,
  doesBandCoverGrade,
  AcademicAuthRole,
  GradeBand,
  AcademicStaffAuthorization
} from '../services/academicAuthorizationService.js';

/**
 * Retrieves the cryptographic signing secret from the environment.
 * STRICT ENFORCEMENT: Never permits hardcoded fallbacks. Requires minimum 32 characters.
 */
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length < 32) {
    throw new Error(
      'FATAL SECURITY CONFIGURATION: JWT_SECRET environment variable is missing or shorter than 32 characters. ' +
      'A cryptographically strong secret of at least 32 characters is required to operate SkoolSys safely.'
    );
  }
  return secret;
}

export type SystemRole = 'super_admin' | 'admin' | 'section_head' | 'teacher';
export type SessionType = 'school' | 'restricted';

export interface AuthAccountContext {
  accountId: number;
  provider: 'google' | 'legacy';
  emailSnapshot: string | null;
  displayName: string | null;
  status: 'unlinked' | 'pending_approval' | 'active' | 'rejected' | 'revoked' | 'disabled';
  tokenVersion: number;
  linkId: number | null;
}

export interface AuthUser {
  id: number; // staff.id (preserved for compatibility across routes/permissions/history)
  accountId: number;
  linkId: number;
  sessionType: 'school';
  username: string;
  email: string;
  full_name: string;
  role: SystemRole;
  account_status?: 'pending_verification' | 'verified' | 'suspended' | 'rejected';
  must_change_password?: boolean;
  token_version?: number;
}

export function isAdminRole(role?: string | null): boolean {
  return role === 'super_admin' || role === 'admin';
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      authAccount?: AuthAccountContext;
    }
  }
}

export function getUserAssignments(userId: number) {
  let activeYearId: number | null = null;
  try {
    const activeYearRow = db
      .prepare('SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1')
      .get() as { id: number } | undefined;
    activeYearId = activeYearRow ? Number(activeYearRow.id) : null;
  } catch {
    activeYearId = null;
  }

  const classAssignments = db.prepare(`
    SELECT ta.class_id, c.name as class_name, c.grade, ta.assignment_type, ta.subject_id, s.name as subject_name, s.code as subject_code
    FROM teacher_assignments ta
    JOIN classes c ON ta.class_id = c.id
    LEFT JOIN subjects s ON ta.subject_id = s.id
    WHERE ta.teacher_id = ?
      AND (ta.academic_year_id IS NULL OR ta.academic_year_id = c.academic_year_id)
      AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
  `).all(userId, activeYearId, activeYearId) as any[];

  // Also check if user is direct class_teacher_id in classes table (scoped to active academic year)
  const directClasses = db.prepare(`
    SELECT id as class_id, name as class_name, grade
    FROM classes
    WHERE class_teacher_id = ?
      AND (? IS NULL OR academic_year_id = ? OR academic_year_id IS NULL)
  `).all(userId, activeYearId, activeYearId) as any[];

  const assignedClassIds = new Set<number>();
  const classTeacherClassIds = new Set<number>();

  directClasses.forEach(c => {
    assignedClassIds.add(Number(c.class_id));
  });

  classAssignments.forEach(a => {
    assignedClassIds.add(Number(a.class_id));
    if (a.assignment_type === 'class_teacher') {
      classTeacherClassIds.add(Number(a.class_id));
    }
  });

  const authorizations = db.prepare(`
    SELECT asa.id, asa.user_id, asa.academic_year_id, asa.auth_role, asa.grade_band, asa.granted_at, asa.revoked_at
    FROM academic_staff_authorizations asa
    WHERE asa.user_id = ? AND asa.revoked_at IS NULL
  `).all(userId) as any[];

  let sectionHeadSectionIds: number[] = [];
  try {
    const sHeads = db.prepare(`
      SELECT section_id FROM section_head_assignments
      WHERE user_id = ?
    `).all(userId) as any[];
    sectionHeadSectionIds = sHeads.map((s: any) => Number(s.section_id));

    if (sectionHeadSectionIds.length > 0) {
      const placeholders = sectionHeadSectionIds.map(() => '?').join(',');
      const sectionClasses = db.prepare(`
        SELECT id FROM classes
        WHERE section_id IN (${placeholders})
          AND (? IS NULL OR academic_year_id = ? OR academic_year_id IS NULL)
      `).all(...sectionHeadSectionIds, activeYearId, activeYearId) as any[];
      sectionClasses.forEach((c: any) => {
        assignedClassIds.add(Number(c.id));
      });
    }
  } catch {
    // Graceful fallback if table is in flux
  }

  return {
    assignments: classAssignments,
    assignedClassIds: Array.from(assignedClassIds),
    classTeacherClassIds: Array.from(classTeacherClassIds),
    isClassTeacherFor: Array.from(classTeacherClassIds),
    sectionHeadSectionIds,
    authorizations
  };
}

export function canAccessSection(user: AuthUser, sectionId: number): boolean {
  if (isAdminRole(user.role)) return true;
  const assignments = getUserAssignments(user.id);
  return assignments.sectionHeadSectionIds.includes(Number(sectionId));
}

export function canManageSection(user: AuthUser): boolean {
  return isAdminRole(user.role);
}

export function canAccessClass(user: AuthUser, classId: number): boolean {
  if (isAdminRole(user.role)) return true;
  const assignments = getUserAssignments(user.id);
  if (assignments.assignedClassIds.includes(Number(classId))) return true;

  try {
    const classSectionRow = db.prepare('SELECT section_id FROM classes WHERE id = ?').get(classId) as { section_id?: number } | undefined;
    if (classSectionRow?.section_id && assignments.sectionHeadSectionIds.includes(Number(classSectionRow.section_id))) {
      return true;
    }
  } catch {}

  const classRow = db.prepare('SELECT academic_year_id, grade FROM classes WHERE id = ?').get(classId) as { academic_year_id: number; grade: number } | undefined;
  if (classRow && classRow.academic_year_id) {
    const auths = getActiveStaffAuthorizations(user.id, classRow.academic_year_id);
    return auths.some(a =>
      ['principal', 'vice_principal_academic', 'section_head'].includes(a.auth_role) &&
      doesBandCoverGrade(a.grade_band, classRow.grade)
    );
  }

  return false;
}

export function canManageClassAttendance(user: AuthUser, classId: number): boolean {
  if (isAdminRole(user.role)) return true;
  const assignments = getUserAssignments(user.id);
  return assignments.classTeacherClassIds.includes(Number(classId));
}

export function canViewClassAttendance(user: AuthUser, classId: number): boolean {
  return canAccessClass(user, classId);
}

export function canAccessStudent(user: AuthUser, studentId: number): boolean {
  if (isAdminRole(user.role)) return true;

  const enrollment = db.prepare(`
    SELECT e.class_id, e.academic_year_id, c.grade, c.section_id
    FROM enrollments e
    JOIN classes c ON e.class_id = c.id AND c.academic_year_id = e.academic_year_id
    JOIN academic_years ay ON ay.id = e.academic_year_id AND ay.is_current = 1
    WHERE e.student_id = ? AND e.status = 'enrolled'
      AND (SELECT COUNT(*) FROM academic_years WHERE is_current = 1) = 1
  `).get(Number(studentId)) as any;

  if (!enrollment || !enrollment.class_id) {
    return false;
  }

  const assignments = getUserAssignments(user.id);
  if (assignments.assignedClassIds.includes(Number(enrollment.class_id))) return true;
  if (enrollment.section_id && assignments.sectionHeadSectionIds.includes(Number(enrollment.section_id))) {
    return true;
  }

  if (enrollment.academic_year_id) {
    const auths = getActiveStaffAuthorizations(user.id, enrollment.academic_year_id);
    return auths.some(a =>
      ['principal', 'vice_principal_academic', 'section_head'].includes(a.auth_role) &&
      doesBandCoverGrade(a.grade_band, enrollment.grade)
    );
  }

  return false;
}

function loadLiveSchoolContext(decoded: any): {
  ok: true;
  user: AuthUser;
  authAccount: AuthAccountContext;
} | {
  ok: false;
  status: number;
  error: string;
  code?: string;
} {
  if (
    !decoded ||
    decoded.session_type !== 'school' ||
    !Number.isInteger(Number(decoded.id)) ||
    !Number.isInteger(Number(decoded.account_id)) ||
    !Number.isInteger(Number(decoded.link_id))
  ) {
    return { ok: false, status: 401, error: 'Invalid or legacy session token. Please sign in again.', code: 'SESSION_UPGRADE_REQUIRED' };
  }

  const staffId = Number(decoded.id);
  const accountId = Number(decoded.account_id);
  const linkId = Number(decoded.link_id);

  // 1. Reload account & check token_version
  const account = db.prepare(`
    SELECT id, provider, email_snapshot, display_name, status, token_version
    FROM user_accounts
    WHERE id = ?
  `).get(accountId) as any;

  if (!account) {
    return { ok: false, status: 401, error: 'Authentication failed. Account no longer exists.' };
  }

  if (decoded.token_version === undefined || Number(decoded.token_version) !== Number(account.token_version)) {
    return { ok: false, status: 401, error: 'Session has been revoked or invalidated. Please log in again.', code: 'SESSION_REVOKED' };
  }

  if (account.status === 'disabled') {
    return { ok: false, status: 401, error: 'Authentication failed. Account has been disabled.', code: 'ACCOUNT_DISABLED' };
  }
  if (account.status === 'revoked') {
    return { ok: false, status: 401, error: 'Access for this account has been revoked.', code: 'ACCOUNT_REVOKED' };
  }
  if (account.status !== 'active') {
    return { ok: false, status: 403, error: 'Account is not active for school access.', code: 'ACCOUNT_NOT_ACTIVE' };
  }

  // 2. Reload link & confirm it is open and matches both account and staff
  const link = db.prepare(`
    SELECT id, account_id, staff_id, ended_at
    FROM staff_account_links
    WHERE id = ? AND account_id = ? AND staff_id = ?
  `).get(linkId, accountId, staffId) as any;

  if (!link || link.ended_at !== null) {
    return { ok: false, status: 401, error: 'Account link has been closed or replaced. Please sign in again.', code: 'LINK_INACTIVE' };
  }

  // 3. Reload live staff record & role
  const staff = db.prepare(`
    SELECT s.id, s.full_name, s.role, s.is_active, s.contact_email, s.is_quarantined,
           sp.staff_id as staff_code,
           lc.username as legacy_username,
           lc.must_change_password as legacy_must_change_password
    FROM staff s
    LEFT JOIN staff_profiles sp ON sp.user_id = s.id
    LEFT JOIN legacy_credentials lc ON lc.account_id = ? AND lc.staff_id = s.id AND lc.is_enabled = 1
    WHERE s.id = ?
  `).get(accountId, staffId) as any;

  if (!staff) {
    return { ok: false, status: 401, error: 'Authentication failed. Staff record no longer exists.' };
  }

  if (Number(staff.is_quarantined || 0) === 1) {
    return { ok: false, status: 403, error: 'Staff record is quarantined pending reconciliation.', code: 'STAFF_QUARANTINED' };
  }

  if (!staff.is_active || Number(staff.is_active) === 0) {
    return { ok: false, status: 401, error: 'Authentication failed. Staff record has been deactivated.', code: 'USER_DEACTIVATED' };
  }

  const mustChangePassword = account.provider === 'legacy' ? Boolean(staff.legacy_must_change_password) : false;
  const effectiveUsername =
    staff.legacy_username ||
    account.email_snapshot ||
    (staff.staff_code ? String(staff.staff_code).toLowerCase() : `staff-${staff.id}`);

  const user: AuthUser = {
    id: Number(staff.id),
    accountId: Number(account.id),
    linkId: Number(link.id),
    sessionType: 'school',
    username: effectiveUsername,
    email: staff.contact_email || account.email_snapshot || '',
    full_name: staff.full_name,
    role: staff.role,
    account_status: 'verified',
    must_change_password: mustChangePassword,
    token_version: Number(account.token_version)
  };

  const authAccount: AuthAccountContext = {
    accountId: Number(account.id),
    provider: account.provider,
    emailSnapshot: account.email_snapshot || null,
    displayName: account.display_name || null,
    status: account.status,
    tokenVersion: Number(account.token_version),
    linkId: Number(link.id)
  };

  return { ok: true, user, authAccount };
}

/**
 * School Session Authentication Middleware
 * 1. Cryptographically verifies JWT and enforces session_type = 'school'.
 * 2. Reloads user_accounts, active staff_account_links, and active staff on EVERY request.
 * 3. Enforces account.token_version strictly to invalidate closed/revoked/replaced sessions immediately.
 * 4. Rehydrates live staff role directly from database (never trusts cached JWT role claims).
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Token missing.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;
    const loaded = loadLiveSchoolContext(decoded);

    if (!loaded.ok) {
      res.status(loaded.status).json({
        error: loaded.error,
        ...(loaded.code ? { code: loaded.code } : {})
      });
      return;
    }

    if (loaded.user.must_change_password) {
      const requestPath = `${req.baseUrl || ''}${req.path || ''}`.toLowerCase();
      const allowedWhileTemp = [
        '/api/auth/me',
        '/api/auth/logout',
        '/api/auth/change-password',
        '/api/health'
      ];
      if (!allowedWhileTemp.includes(requestPath)) {
        res.status(403).json({
          error: 'Password reset required. Please change your temporary password before continuing.',
          code: 'MUST_CHANGE_PASSWORD'
        });
        return;
      }
    }

    req.user = loaded.user;
    req.authAccount = loaded.authAccount;

    auditContextStorage.run(
      {
        accountId: loaded.authAccount.accountId,
        staffId: loaded.user.id,
        linkId: loaded.user.linkId
      },
      next
    );
  } catch {
    res.status(401).json({ error: 'Invalid or expired session token.' });
  }
}

/**
 * Restricted / Onboarding Session Middleware
 * Used strictly for /auth/access, /auth/access-requests, /auth/activate, and /auth/logout.
 * Accepts both restricted onboarding tokens and active school tokens.
 */
export function requireAccessSession(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Token missing.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;
    if (
      !decoded ||
      !['restricted', 'school'].includes(decoded.session_type) ||
      !Number.isInteger(Number(decoded.account_id))
    ) {
      res.status(401).json({ error: 'Invalid session token payload.' });
      return;
    }

    const accountId = Number(decoded.account_id);
    const account = db.prepare(`
      SELECT id, provider, email_snapshot, display_name, status, token_version
      FROM user_accounts
      WHERE id = ?
    `).get(accountId) as any;

    if (!account) {
      res.status(401).json({ error: 'Account no longer exists.' });
      return;
    }

    if (decoded.token_version === undefined || Number(decoded.token_version) !== Number(account.token_version)) {
      res.status(401).json({ error: 'Session has been revoked or invalidated. Please sign in again.', code: 'SESSION_REVOKED' });
      return;
    }

    if (account.status === 'disabled') {
      res.status(401).json({ error: 'Account has been disabled.', code: 'ACCOUNT_DISABLED' });
      return;
    }

    if (decoded.session_type === 'school') {
      const loaded = loadLiveSchoolContext(decoded);
      if (!loaded.ok) {
        res.status(loaded.status).json({
          error: loaded.error,
          ...(loaded.code ? { code: loaded.code } : {})
        });
        return;
      }
      req.user = loaded.user;
      req.authAccount = loaded.authAccount;
      auditContextStorage.run(
        {
          accountId: loaded.authAccount.accountId,
          staffId: loaded.user.id,
          linkId: loaded.user.linkId
        },
        next
      );
      return;
    }

    const authAccount: AuthAccountContext = {
      accountId: Number(account.id),
      provider: account.provider,
      emailSnapshot: account.email_snapshot || null,
      displayName: account.display_name || null,
      status: account.status,
      tokenVersion: Number(account.token_version),
      linkId: null
    };
    req.authAccount = authAccount;

    auditContextStorage.run(
      {
        accountId: authAccount.accountId,
        staffId: null,
        linkId: null
      },
      next
    );
  } catch {
    res.status(401).json({ error: 'Invalid or expired session token.' });
  }
}

export function requireRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: `Access denied. Requires one of: ${allowedRoles.join(', ')}.`
      });
      return;
    }
    next();
  };
}

export {
  getActiveStaffAuthorizations,
  hasAcademicStaffRole,
  doesBandCoverGrade
};
export type { AcademicAuthRole, GradeBand, AcademicStaffAuthorization };

export function requireAcademicStaffRole(
  allowedRoles: AcademicAuthRole[],
  getScope: (req: Request) => { academicYearId: number; grade?: number } | number | undefined
) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const scope = getScope ? getScope(req) : undefined;
    const yearId = typeof scope === 'number' ? scope : scope?.academicYearId;
    const grade = typeof scope === 'object' ? scope?.grade : undefined;

    if (!yearId || isNaN(yearId)) {
      res.status(400).json({
        error: 'Academic authorization check failed: Explicit academic year scope is required.'
      });
      return;
    }

    const activeAuths = getActiveStaffAuthorizations(req.user.id, yearId);
    const hasRole = activeAuths.some((a: AcademicStaffAuthorization) => {
      if (!allowedRoles.includes(a.auth_role)) return false;
      if (grade !== undefined) {
        return doesBandCoverGrade(a.grade_band, grade);
      }
      return true;
    });

    if (!hasRole) {
      res.status(403).json({
        error: `Access denied. Requires active academic appointment in: ${allowedRoles.join(', ')} covering this academic year${grade !== undefined ? ` and grade ${grade}` : ''}.`
      });
      return;
    }
    next();
  };
}
