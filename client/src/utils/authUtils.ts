import { getColomboCivilDate } from './dateUtils';

/**
 * Institutional Authentication & Authorization Utility Helpers (Strict 4-Role Model)
 */

export type SystemRole = 'super_admin' | 'admin' | 'section_head' | 'teacher';

export function isUserSuperAdmin(user: any): boolean {
  return Boolean(user && user.role === 'super_admin');
}

export function isUserAdmin(user: any): boolean {
  return Boolean(user && (user.role === 'admin' || user.role === 'super_admin'));
}

export function isUserTeacher(user: any): boolean {
  if (!user) return false;
  if (isUserAdmin(user)) return true;
  if (user.role === 'teacher') return true;
  if (Array.isArray(user.classTeacherClassIds) && user.classTeacherClassIds.length > 0) return true;
  if (Array.isArray(user.assignedClassIds) && user.assignedClassIds.length > 0) return true;
  return false;
}

export function isUserClassTeacher(user: any): boolean {
  if (!user) return false;
  if (isUserAdmin(user)) return true;
  if (Array.isArray(user.classTeacherClassIds) && user.classTeacherClassIds.length > 0) return true;
  if (user.role === 'teacher') return true;
  return false;
}

/**
 * Checks whether the signed-in user has homeroom/admin write authority
 * to take or modify daily attendance for a specific class.
 */
export function canUserManageClassAttendance(
  user: any,
  classId: number | null | undefined,
  dateStr?: string | null
): boolean {
  if (!user || !classId) return false;
  if (isUserAdmin(user)) return true;
  if (dateStr && dateStr < getColomboCivilDate()) return false;
  const targetId = Number(classId);
  if (Array.isArray(user.classTeacherClassIds) && user.classTeacherClassIds.map(Number).includes(targetId)) {
    return true;
  }
  return false;
}

export function isUserSectionHead(user: any): boolean {
  if (!user) return false;
  if (isUserAdmin(user)) return true;
  if (user.role === 'section_head') return true;
  if (Array.isArray(user.sectionHeadSectionIds) && user.sectionHeadSectionIds.length > 0) {
    return true;
  }
  if (
    Array.isArray(user.authorizations) &&
    user.authorizations.some((a: any) => a.auth_role === 'section_head')
  ) {
    return true;
  }
  return false;
}

export function getRoleDisplayLabel(role: string | undefined | null): string {
  switch (role) {
    case 'super_admin':
      return 'Super Admin';
    case 'admin':
      return 'Admin';
    case 'section_head':
      return 'Sectional Head';
    case 'teacher':
      return 'Teacher';
    default:
      return role || 'Staff';
  }
}

export function cleanStaffDisplayName(name?: string | null): string {
  if (!name) return '';
  return name
    .replace(/^DEMO ONLY:\s*/i, '')
    .replace(/\s*—\s*Demo Account/i, '')
    .replace(/\s*\(Synthetic[^)]*\)/i, '')
    .trim();
}
