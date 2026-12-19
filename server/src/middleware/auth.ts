import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../db/database.js';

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

export interface AuthUser {
  id: number;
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
    }
  }
}

export function getUserAssignments(userId: number) {
  const classAssignments = db.prepare(`
    SELECT ta.class_id, c.name as class_name, c.grade, ta.assignment_type, ta.subject_id, s.name as subject_name, s.code as subject_code
    FROM teacher_assignments ta
    JOIN classes c ON ta.class_id = c.id
    LEFT JOIN subjects s ON ta.subject_id = s.id
    WHERE ta.teacher_id = ? AND (ta.academic_year_id IS NULL OR ta.academic_year_id = c.academic_year_id)
  `).all(userId) as any[];

  // Also check if user is direct class_teacher_id in classes table
  const directClasses = db.prepare(`
    SELECT id as class_id, name as class_name, grade
    FROM classes
    WHERE class_teacher_id = ?
  `).all(userId) as any[];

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

  // Explicit section head assignments (Phase 1 / Migration 007)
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
      `).all(...sectionHeadSectionIds) as any[];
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

/**
 * Record-Level Authorization Policy Checks (PR-003 & Phase 1)
 */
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

  // Check explicit section head assignment for the class's section
  try {
    const classSectionRow = db.prepare('SELECT section_id FROM classes WHERE id = ?').get(classId) as { section_id?: number } | undefined;
    if (classSectionRow?.section_id && assignments.sectionHeadSectionIds.includes(Number(classSectionRow.section_id))) {
      return true;
    }
  } catch {}

  // Also check academic staff leadership appointments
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
    SELECT e.class_id, e.academic_year_id, c.grade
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

  // Also check academic staff leadership appointments
  if (enrollment.academic_year_id) {
    const auths = getActiveStaffAuthorizations(user.id, enrollment.academic_year_id);
    return auths.some(a =>
      ['principal', 'vice_principal_academic', 'section_head'].includes(a.auth_role) &&
      doesBandCoverGrade(a.grade_band, enrollment.grade)
    );
  }

  return false;
}

/**
 * Authentication Middleware
 * 1. Cryptographically verifies JWT using strictly validated secret.
 * 2. Queries database on EVERY request to verify account is active (is_active = 1).
 * 3. Enforces token versioning to reject revoked or invalidated sessions immediately.
 * 4. Rehydrates live user role directly from database to eliminate stale JWT role elevation.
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

    if (!decoded || !decoded.id) {
      res.status(401).json({ error: 'Invalid session token payload.' });
      return;
    }

    // Server-side active & verification check + role rehydration on EVERY request
    const user = db.prepare(`
      SELECT id, username, email, full_name, role, is_active, account_status, must_change_password, token_version
      FROM users
      WHERE id = ?
    `).get(decoded.id) as any;

    if (!user) {
      res.status(401).json({ error: 'Authentication failed. Account no longer exists.' });
      return;
    }

    if (user.account_status === 'pending_verification') {
      res.status(403).json({
        error: 'Your account is pending administrator verification.',
        code: 'ACCOUNT_PENDING_VERIFICATION'
      });
      return;
    }

    if (user.account_status === 'rejected') {
      res.status(403).json({
        error: 'Your registration was rejected by school administration.',
        code: 'ACCOUNT_REJECTED'
      });
      return;
    }

    if (!user.is_active || user.is_active === 0 || user.account_status !== 'verified') {
      res.status(401).json({
        error: 'Authentication failed. Account has been deactivated.',
        code: 'USER_DEACTIVATED'
      });
      return;
    }

    // Token version check (revocation check)
    if (decoded.token_version !== undefined && user.token_version !== undefined) {
      if (decoded.token_version !== user.token_version) {
        res.status(401).json({ error: 'Session has been revoked or invalidated. Please log in again.' });
        return;
      }
    }

    // Enforce temporary password change before accessing protected endpoints
    const mustChangePassword = Boolean(user.must_change_password);
    if (mustChangePassword) {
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

    // Always rehydrate req.user from live server records to prevent stale JWT claims
    req.user = {
      id: user.id,
      username: user.username,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      account_status: user.account_status,
      must_change_password: mustChangePassword,
      token_version: user.token_version
    };

    next();
  } catch (err: any) {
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

import {
  getActiveStaffAuthorizations,
  hasAcademicStaffRole,
  doesBandCoverGrade,
  AcademicAuthRole,
  GradeBand,
  AcademicStaffAuthorization
} from '../services/academicAuthorizationService.js';

export {
  getActiveStaffAuthorizations,
  hasAcademicStaffRole,
  doesBandCoverGrade
};
export type { AcademicAuthRole, GradeBand, AcademicStaffAuthorization };

/**
 * Middleware requiring active academic staff appointment.
 * STRICT ENFORCEMENT:
 * - Requires explicit academic year scope; never falls back to an unscoped or cross-year check.
 * - If grade scope is provided, verifies that the user's appointment covers the grade band.
 * - Base admin alone does not bypass without an active academic appointment for that scope.
 */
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


