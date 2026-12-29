// Centralized API client with auth token, session type & bounded offline tracking

const TOKEN_KEY = 'skoolsys_token';
const USER_KEY = 'skoolsys_user';
const SESSION_TYPE_KEY = 'skoolsys_session_type';
const ACCESS_STATE_KEY = 'skoolsys_access_state';
const LAST_ONLINE_CHECK_KEY = 'skoolsys_last_online_verified_at';
const DEFAULT_OFFLINE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function getAuthToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getSessionType(): 'school' | 'restricted' | null {
  if (!getAuthToken()) return null;
  const raw = localStorage.getItem(SESSION_TYPE_KEY);
  if (raw === 'restricted') return 'restricted';
  if (raw === 'school') return 'school';
  return localStorage.getItem(USER_KEY) ? 'school' : null;
}

export function getAccessState(): any | null {
  if (!getAuthToken()) return null;
  const raw = localStorage.getItem(ACCESS_STATE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function setAccessState(access: any) {
  localStorage.setItem(ACCESS_STATE_KEY, JSON.stringify(access));
}

export function getLastOnlineVerifiedAt(): number | null {
  const raw = localStorage.getItem(LAST_ONLINE_CHECK_KEY);
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function markOnlineSessionVerified(): void {
  localStorage.setItem(LAST_ONLINE_CHECK_KEY, String(Date.now()));
}

export function isOfflineSessionWithinValidity(maxAgeMs: number = DEFAULT_OFFLINE_MAX_AGE_MS): boolean {
  const token = getAuthToken();
  if (!token) return false;
  const exp = getAuthTokenExpiry(token);
  if (exp !== null && exp <= Date.now()) return false;
  const lastVerified = getLastOnlineVerifiedAt();
  if (lastVerified === null) return false;
  return Date.now() - lastVerified <= maxAgeMs;
}

// Expiration also applies to an offline view. The API verifies the token on network requests.
export function getAuthTokenExpiry(token: string | null): number | null {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    const { exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function setAuthSession(token: string, user: any) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  localStorage.setItem(SESSION_TYPE_KEY, 'school');
  localStorage.removeItem(ACCESS_STATE_KEY);
  markOnlineSessionVerified();
}

export function setRestrictedSession(token: string, access: any) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.removeItem(USER_KEY);
  localStorage.setItem(SESSION_TYPE_KEY, 'restricted');
  localStorage.setItem(ACCESS_STATE_KEY, JSON.stringify(access));
}

export function clearAuthSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(SESSION_TYPE_KEY);
  localStorage.removeItem(ACCESS_STATE_KEY);
  localStorage.removeItem(LAST_ONLINE_CHECK_KEY);
}

export function isAuthStorageEvent(event: StorageEvent): boolean {
  return (
    event.key === null ||
    event.key === TOKEN_KEY ||
    event.key === USER_KEY ||
    event.key === SESSION_TYPE_KEY
  );
}

export function invalidateAuthSession(token: string | null) {
  if (!token || token !== getAuthToken()) return;
  clearAuthSession();
  window.dispatchEvent(new Event('auth-invalid'));
}

export function getCurrentUser(): any | null {
  if (!getAuthToken() || getSessionType() === 'restricted') return null;
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    localStorage.removeItem(USER_KEY);
    return null;
  }
}

export class HttpError extends Error {
  status: number;
  code: string;
  problemDetails?: any;

  constructor(status: number, message: string, code: string = 'UNKNOWN_ERROR', problemDetails?: any) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.problemDetails = problemDetails;
  }
}

export async function apiFetch<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers = new Headers(options.headers || {});

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(endpoint, {
    ...options,
    headers
  });

  const data = await response.json().catch(() => ({}));

  if (response.status === 401) {
    const isCredentialCheckEndpoint =
      endpoint.startsWith('/api/auth/login') ||
      endpoint.startsWith('/api/auth/google') ||
      endpoint.startsWith('/api/auth/register') ||
      endpoint.startsWith('/api/auth/change-password') ||
      endpoint.startsWith('/api/auth/email') ||
      endpoint.startsWith('/api/auth/profile');

    if (!isCredentialCheckEndpoint) invalidateAuthSession(token);
    throw new HttpError(
      401,
      data.detail || data.error || 'Session expired or unauthorized. Please log in again.',
      data.code || 'UNAUTHENTICATED_SESSION',
      data
    );
  }

  if (response.status === 403 && ['ACCOUNT_REVOKED', 'USER_DEACTIVATED', 'STAFF_QUARANTINED'].includes(data.code)) {
    invalidateAuthSession(token);
  }

  if (!response.ok) {
    const errorMsg = data.detail || data.error || `Request failed with status ${response.status}`;
    const errorCode = data.code || `HTTP_${response.status}`;
    throw new HttpError(response.status, errorMsg, errorCode, data);
  }

  return data as T;
}

// API methods
export const api = {
  // Auth & Google Sign-In
  getAuthConfig: () => apiFetch('/api/auth/config'),
  getGoogleChallenge: () =>
    apiFetch('/api/auth/google/challenge', {
      credentials: 'include'
    }),
  loginWithGoogle: (credential: string) =>
    apiFetch('/api/auth/google', {
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ credential })
    }),
  getAccessStatus: () => apiFetch('/api/auth/access'),
  submitAccessRequest: (payload: { fullName: string; staffReference?: string }) =>
    apiFetch('/api/auth/access-requests', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  activateGoogleSession: () =>
    apiFetch('/api/auth/activate', {
      method: 'POST'
    }),
  login: (identifier: string, password: string) =>
    apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: identifier, username: identifier, password })
    }),
  register: (payload: {
    full_name: string;
    staff_id: string;
    email: string;
    phone_number: string;
    description?: string;
    password: string;
    confirm_password: string;
  }) =>
    apiFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  resubmitRegistration: (payload: {
    email: string;
    password: string;
    full_name: string;
    staff_id: string;
    phone_number: string;
    description?: string;
  }) =>
    apiFetch('/api/auth/register/resubmit', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  getMe: () => apiFetch('/api/auth/me'),
  logout: (signal?: AbortSignal) => apiFetch('/api/auth/logout', { method: 'POST', signal }),
  updateMyProfile: (payload: {
    full_name?: string;
    email?: string;
    phone_number?: string | null;
    description?: string | null;
    designation?: string | null;
    qualifications?: string | null;
    joined_date?: string | null;
    date_of_birth?: string | null;
    address?: string | null;
    emergency_contact_name?: string | null;
    emergency_contact_phone?: string | null;
    currentPassword?: string;
  }) =>
    apiFetch('/api/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  updateMyEmail: (payload: { newEmail: string; confirmEmail: string; currentPassword: string }) =>
    apiFetch('/api/auth/email', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  changePassword: (payload: { currentPassword: string; newPassword: string }) =>
    apiFetch('/api/auth/change-password', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  getHealth: () => apiFetch('/api/health'),

  // Academic
  getYears: () => apiFetch('/api/academic/years'),
  getAcademicYears: () => apiFetch('/api/academic/years'),
  getAcademicTerms: (academicYearId?: number) =>
    apiFetch(`/api/academic/terms${academicYearId ? `?academic_year_id=${academicYearId}` : ''}`),
  getGrades: () => apiFetch('/api/academic/grades'),
  getClasses: (grade?: number, academicYearId?: number | 'all') => {
    const params = new URLSearchParams();
    if (grade) params.set('grade', String(grade));
    if (academicYearId !== undefined) params.set('academic_year_id', String(academicYearId));
    const qs = params.toString();
    return apiFetch(`/api/academic/classes${qs ? `?${qs}` : ''}`);
  },
  getClassRoster: (classId: number) =>
    apiFetch(`/api/academic/classes/${classId}/roster`),
  getSubjects: (gradeLevel?: string) =>
    apiFetch(`/api/academic/subjects${gradeLevel ? `?gradeLevel=${gradeLevel}` : ''}`),
  getClassSubjects: (classId: number) =>
    apiFetch(`/api/academic/classes/${classId}/subjects`),
  createClass: (payload: any) =>
    apiFetch('/api/academic/classes', { method: 'POST', body: JSON.stringify(payload) }),
  updateClass: (id: number, payload: any) =>
    apiFetch(`/api/academic/classes/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteClass: (id: number) =>
    apiFetch(`/api/academic/classes/${id}`, { method: 'DELETE' }),
  createSubject: (payload: any) =>
    apiFetch('/api/academic/subjects', { method: 'POST', body: JSON.stringify(payload) }),
  getStudents: (
    params: { q?: string; grade?: number; classId?: number; status?: string; unassigned?: boolean; missingData?: boolean } = {}
  ) => {
    const query = new URLSearchParams();
    if (params.q) query.set('q', params.q);
    if (params.grade) query.set('grade', String(params.grade));
    if (params.classId) query.set('classId', String(params.classId));
    if (params.status) query.set('status', params.status);
    if (params.unassigned) query.set('unassigned', '1');
    if (params.missingData) query.set('missingData', '1');
    return apiFetch(`/api/students?${query.toString()}`);
  },
  getStudent: (id: number) => apiFetch(`/api/students/${id}`),
  createStudent: (payload: any) =>
    apiFetch('/api/students', { method: 'POST', body: JSON.stringify(payload) }),
  updateStudent: (id: number, payload: any) =>
    apiFetch(`/api/students/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  getStudentExportCapabilities: () => apiFetch('/api/students/export-capabilities'),
  getStudentIntegrityCheck: () => apiFetch('/api/students/integrity-check'),
  getStudentImportBatches: (limit: number = 25) =>
    apiFetch(`/api/students/import-batches?limit=${limit}`),
  downloadStudentImportTemplate: async (
    mode: 'create' | 'update' = 'create'
  ): Promise<{ blob: Blob; filename: string }> => {
    const token = getAuthToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(`/api/students/import-template?mode=${mode}`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to download CSV template.',
        errData.code || 'TEMPLATE_FAILED'
      );
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    return {
      blob: await response.blob(),
      filename: match
        ? match[1]
        : mode === 'update'
          ? 'skoolsys_students_update_template.csv'
          : 'skoolsys_students_import_template.csv'
    };
  },
  exportStudentsCsv: async (filters: {
    q?: string;
    grade?: number;
    classId?: number;
    status?: string;
    scope?: 'full' | 'basic_roster';
    format?: 'registry' | 'import_template';
  }): Promise<{ blob: Blob; filename: string }> => {
    const params = new URLSearchParams();
    if (filters.q) params.set('q', filters.q);
    if (filters.grade) params.set('grade', String(filters.grade));
    if (filters.classId) params.set('classId', String(filters.classId));
    if (filters.status) params.set('status', filters.status);
    if (filters.scope) params.set('scope', filters.scope);
    if (filters.format) params.set('format', filters.format);

    const token = getAuthToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);

    const response = await fetch(`/api/students/export?${params.toString()}`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to export students CSV.',
        errData.code || 'EXPORT_FAILED'
      );
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    return {
      blob: await response.blob(),
      filename: match ? match[1] : `skoolsys-students-${new Date().toISOString().split('T')[0]}.csv`
    };
  },
  importCsv: (
    rowsOrPayload:
      | any[]
      | {
          rows?: any[];
          csvText?: string;
          execute: boolean;
          importMode?: 'create' | 'update';
          errorPolicy?: 'reject_all' | 'valid_only';
          confirmPotentialDuplicates?: boolean;
          confirmEnrollmentChanges?: boolean;
          idempotencyKey?: string;
        },
    execute: boolean = false
  ) =>
    apiFetch('/api/students/import-csv', {
      method: 'POST',
      body: JSON.stringify(
        Array.isArray(rowsOrPayload)
          ? { rows: rowsOrPayload, execute }
          : rowsOrPayload
      )
    }),

  // Attendance
  getAttendanceSession: (classId: number, date: string) =>
    apiFetch(`/api/attendance/session?classId=${classId}&date=${date}`),
  saveAttendanceSession: (payload: any) =>
    apiFetch('/api/attendance/session', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  getDailyAttendanceReport: (date?: string) =>
    apiFetch(`/api/attendance/reports/daily${date ? `?date=${date}` : ''}`),
  getMonthlyAttendanceReport: (classId: number, year: number, month: number) =>
    apiFetch(`/api/attendance/reports/monthly?classId=${classId}&year=${year}&month=${month}`),

  // Sections & School Structure
  getSections: () => apiFetch('/api/academic/sections'),
  getSection: (id: number) => apiFetch(`/api/academic/sections/${id}`),
  createSection: (payload: any) =>
    apiFetch('/api/academic/sections', { method: 'POST', body: JSON.stringify(payload) }),
  updateSection: (id: number, payload: any) =>
    apiFetch(`/api/academic/sections/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteSection: (id: number) =>
    apiFetch(`/api/academic/sections/${id}`, { method: 'DELETE' }),
  assignSectionClasses: (id: number, classIds: number[]) =>
    apiFetch(`/api/academic/sections/${id}/classes`, { method: 'POST', body: JSON.stringify({ classIds }) }),
  unassignSectionClass: (id: number, classId: number) =>
    apiFetch(`/api/academic/sections/${id}/classes/${classId}`, { method: 'DELETE' }),
  assignSectionHead: (id: number, userId: number, academicYearId?: number) =>
    apiFetch(`/api/academic/sections/${id}/heads`, { method: 'POST', body: JSON.stringify({ userId, academicYearId }) }),
  removeSectionHead: (id: number, userId: number) =>
    apiFetch(`/api/academic/sections/${id}/heads/${userId}`, { method: 'DELETE' }),
  getClassTeachers: (classId: number) =>
    apiFetch(`/api/academic/classes/${classId}/teachers`),
  assignClassTeacher: (classId: number, teacherId: number) =>
    apiFetch(`/api/academic/classes/${classId}/teachers`, { method: 'POST', body: JSON.stringify({ teacherId }) }),
  removeClassTeacher: (classId: number, teacherId: number) =>
    apiFetch(`/api/academic/classes/${classId}/teachers/${teacherId}`, { method: 'DELETE' }),

  // User Management: Access Requests & Account Linking
  getAccessRequests: (params: { status?: string; search?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.search) query.set('search', params.search);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/access-requests${qs}`);
  },
  approveAccessRequest: (
    id: number,
    payload: { staffId: number; mode: 'add' | 'replace'; oldLinkId?: number; internalNotes?: string }
  ) =>
    apiFetch(`/api/admin/access-requests/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  rejectAccessRequest: (id: number, payload: { reason: string; internalNotes?: string }) =>
    apiFetch(`/api/admin/access-requests/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  getUserAccounts: (params: { status?: string; provider?: string; staffId?: number; search?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.provider) query.set('provider', params.provider);
    if (params.staffId) query.set('staffId', String(params.staffId));
    if (params.search) query.set('search', params.search);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/user-accounts${qs}`);
  },
  revokeUserAccount: (id: number, reason: string) =>
    apiFetch(`/api/admin/user-accounts/${id}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),
  restoreUserAccount: (id: number, reason: string) =>
    apiFetch(`/api/admin/user-accounts/${id}/restore`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),

  // Admin & User Role Management
  getUsers: (params: { search?: string; role?: string; account_status?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.role) query.set('role', params.role);
    if (params.account_status) query.set('account_status', params.account_status);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/users${qs}`);
  },
  createUser: (payload: any) =>
    apiFetch('/api/admin/users', { method: 'POST', body: JSON.stringify(payload) }),
  updateUser: (id: number, payload: any) =>
    apiFetch(`/api/admin/users/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  resetUserPassword: (id: number) =>
    apiFetch(`/api/admin/users/${id}/reset-password`, { method: 'POST' }),
  getRegistrations: (status?: string) =>
    apiFetch(`/api/admin/registrations${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  getRegistration: (id: number) => apiFetch(`/api/admin/registrations/${id}`),
  verifyRegistration: (
    id: number,
    payload: { role: 'teacher' | 'section_head'; classIds?: number[]; sectionIds?: number[]; notes?: string }
  ) =>
    apiFetch(`/api/admin/registrations/${id}/verify`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  rejectRegistration: (id: number, reason: string) =>
    apiFetch(`/api/admin/registrations/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason })
    }),
  reopenRegistration: (id: number) =>
    apiFetch(`/api/admin/registrations/${id}/reopen`, { method: 'POST' }),
  getAssignments: () => apiFetch('/api/admin/assignments'),
  createAssignment: (payload: any) =>
    apiFetch('/api/admin/assignments', { method: 'POST', body: JSON.stringify(payload) }),
  deleteAssignment: (id: number) =>
    apiFetch(`/api/admin/assignments/${id}`, { method: 'DELETE' }),
  getAuditLogs: (action?: string) =>
    apiFetch(`/api/admin/audit-logs${action ? `?action=${action}` : ''}`),
  getBackup: () => apiFetch('/api/admin/backup'),
  restoreBackup: (backupData: any) =>
    apiFetch('/api/admin/restore', { method: 'POST', body: JSON.stringify({ backupData }) }),
  resetSeed: () =>
    apiFetch('/api/admin/reset-seed', { method: 'POST' }),

  // Classroom Status Tracking
  getClassroomStatusContext: (date?: string, period?: number) => {
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (period) params.set('period', String(period));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return apiFetch(`/api/classroom-status/context${qs}`);
  },
  getClassroomStatusOverview: (date?: string, period?: number) => {
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (period) params.set('period', String(period));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return apiFetch(`/api/classroom-status/overview${qs}`);
  },
  recordClassroomStatus: (payload: {
    classId: number;
    status: 'teaching' | 'not_teaching' | 'other_activity';
    periodNumber?: number;
    schoolDate?: string;
    activityNote?: string;
    expectedRevision?: number;
  }) => apiFetch('/api/classroom-status/record', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  getTimetableConfig: () => apiFetch('/api/classroom-status/timetable'),
  updateTimetableConfig: (payload: {
    periods: Array<{ periodNumber: number; name?: string; startTime: string; endTime: string }>;
    breakAfterPeriod?: number;
    breakStartTime?: string;
    breakEndTime?: string;
    breakName?: string;
    schoolDays?: number[];
  }) => apiFetch('/api/classroom-status/timetable', {
    method: 'PUT',
    body: JSON.stringify(payload)
  }),
  getClassroomStatusHistory: (classId: number, date?: string, period?: number) => {
    const params = new URLSearchParams({ classId: String(classId) });
    if (date) params.set('date', date);
    if (period) params.set('period', String(period));
    return apiFetch(`/api/classroom-status/history?${params.toString()}`);
  },
  exportClassroomStatusCsv: async (filters: {
    date?: string;
    startDate?: string;
    endDate?: string;
    period?: number | 'all';
    sectionId?: number | 'all';
  }): Promise<{ blob: Blob; filename: string }> => {
    const params = new URLSearchParams();
    if (filters.startDate || filters.endDate) {
      if (filters.startDate) params.set('startDate', filters.startDate);
      if (filters.endDate) params.set('endDate', filters.endDate);
    } else if (filters.date) {
      params.set('date', filters.date);
    }
    if (filters.period !== undefined && filters.period !== 'all') {
      params.set('period', String(filters.period));
    }
    if (filters.sectionId !== undefined && filters.sectionId !== 'all') {
      params.set('sectionId', String(filters.sectionId));
    }

    const token = getAuthToken();
    const headers = new Headers();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const response = await fetch(`/api/classroom-status/export?${params.toString()}`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to export classroom status CSV.',
        errData.code || 'EXPORT_FAILED'
      );
    }

    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const fallbackName = filters.startDate && filters.endDate
      ? `classroom-status-${filters.startDate}_to_${filters.endDate}.csv`
      : `classroom-status-${filters.date || 'export'}.csv`;

    return {
      blob: await response.blob(),
      filename: match ? match[1] : fallbackName
    };
  },

  // Staff Directory (Roster & Assignments)
  getTeachers: (params: { search?: string; role?: string; status?: string; sectionId?: string | number } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.role) query.set('role', params.role);
    if (params.status) query.set('status', params.status);
    if (params.sectionId !== undefined && params.sectionId !== '' && params.sectionId !== 'all') {
      query.set('sectionId', String(params.sectionId));
    }
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/staff${qs}`);
  },
  getStaff: (params: { search?: string; role?: string; status?: string; sectionId?: string | number } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.role) query.set('role', params.role);
    if (params.status) query.set('status', params.status);
    if (params.sectionId !== undefined && params.sectionId !== '' && params.sectionId !== 'all') {
      query.set('sectionId', String(params.sectionId));
    }
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/staff${qs}`);
  },
  getTeacher: (id: number) => apiFetch(`/api/admin/staff/${id}`),
  getStaffMember: (id: number) => apiFetch(`/api/admin/staff/${id}`),
  getSectionStaff: (sectionId?: string | number) => {
    const params = new URLSearchParams();
    if (sectionId !== undefined && sectionId !== '' && sectionId !== 'all') {
      params.set('sectionId', String(sectionId));
    }
    const qs = params.toString() ? `?${params.toString()}` : '';
    return apiFetch(`/api/academic/staff${qs}`);
  },
  getSectionStaffMember: (id: number) => apiFetch(`/api/academic/staff/${id}`),
  createTeacher: (payload: any) =>
    apiFetch('/api/admin/staff', { method: 'POST', body: JSON.stringify(payload) }),
  createStaff: (payload: any) =>
    apiFetch('/api/admin/staff', { method: 'POST', body: JSON.stringify(payload) }),
  updateTeacher: (id: number, payload: any) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  updateStaff: (id: number, payload: any) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteTeacher: (id: number) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'DELETE' }),
  deleteStaff: (id: number) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'DELETE' }),
  getTeacherTemplateUrl: () => '/api/admin/staff/template',
  getStaffTemplateUrl: () => '/api/admin/staff/template',
  getStaffExportCapabilities: (isAdminScope: boolean = true) =>
    apiFetch(isAdminScope ? '/api/admin/staff/export-capabilities' : '/api/academic/staff/export-capabilities'),
  getStaffImportBatches: (limit: number = 25) =>
    apiFetch(`/api/admin/staff/import-batches?limit=${limit}`),
  downloadStaffImportTemplate: async (
    mode: 'create' | 'update' = 'create'
  ): Promise<{ blob: Blob; filename: string }> => {
    const token = getAuthToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(`/api/admin/staff/template?mode=${mode}`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to download staff CSV template.',
        errData.code || 'TEMPLATE_FAILED'
      );
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    return {
      blob: await response.blob(),
      filename: match ? match[1] : mode === 'update' ? 'kcc_staff_update_template.csv' : 'kcc_staff_template.csv'
    };
  },
  exportStaffCsv: async (
    filters: {
      search?: string;
      role?: string;
      status?: string;
      sectionId?: string | number;
      scope?: 'full' | 'basic_roster';
      format?: 'registry' | 'import_template';
    },
    isAdminScope: boolean = true
  ): Promise<{ blob: Blob; filename: string }> => {
    const params = new URLSearchParams();
    if (filters.search) params.set('search', filters.search);
    if (filters.role && filters.role !== 'all') params.set('role', filters.role);
    if (filters.status && filters.status !== 'all') params.set('status', filters.status);
    if (filters.sectionId !== undefined && filters.sectionId !== '' && filters.sectionId !== 'all') {
      params.set('sectionId', String(filters.sectionId));
    }
    if (filters.scope) params.set('scope', filters.scope);
    if (filters.format) params.set('format', filters.format);

    const token = getAuthToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const base = isAdminScope ? '/api/admin/staff/export' : '/api/academic/staff/export';
    const response = await fetch(`${base}?${params.toString()}`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to export staff CSV.',
        errData.code || 'EXPORT_FAILED'
      );
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    return {
      blob: await response.blob(),
      filename: match ? match[1] : `skoolsys-staff-${new Date().toISOString().split('T')[0]}.csv`
    };
  },
  importTeachersCsv: (payload: {
    csvData: string;
    mode?: 'preview' | 'commit';
    execute?: boolean;
    importMode?: 'create' | 'update';
    errorPolicy?: 'reject_all' | 'valid_only';
    confirmGovernanceChanges?: boolean;
    idempotencyKey?: string;
  }) =>
    apiFetch('/api/admin/staff/import', { method: 'POST', body: JSON.stringify(payload) }),
  importStaffCsv: (payload: {
    csvData: string;
    mode?: 'preview' | 'commit';
    execute?: boolean;
    importMode?: 'create' | 'update';
    errorPolicy?: 'reject_all' | 'valid_only';
    confirmGovernanceChanges?: boolean;
    idempotencyKey?: string;
  }) =>
    apiFetch('/api/admin/staff/import', { method: 'POST', body: JSON.stringify(payload) }),

  // Dashboard Scoped Summary
  getDashboardSummary: (date?: string) =>
    apiFetch(`/api/academic/dashboard-summary${date ? `?date=${date}` : ''}`),

  // Institutional Settings & Daily Timetables
  getSchoolProfile: () => apiFetch('/api/admin/settings/school-profile'),
  updateSchoolProfile: (payload: any) =>
    apiFetch('/api/admin/settings/school-profile', { method: 'PUT', body: JSON.stringify(payload) }),
  getTimetableSchedules: (day?: string) =>
    apiFetch(`/api/admin/settings/timetable-schedules${day ? `?day=${day}` : ''}`),
  updateTimetableSchedule: (day: string, payload: { periods: any[] }) =>
    apiFetch(`/api/admin/settings/timetable-schedules/${day}`, { method: 'PUT', body: JSON.stringify(payload) }),
  copyTimetableSchedule: (payload: { sourceDay: string; targetDays: string[] }) =>
    apiFetch('/api/admin/settings/timetable-schedules/copy', { method: 'POST', body: JSON.stringify(payload) }),
  resetTimetableSchedule: (payload?: { day?: string }) =>
    apiFetch('/api/admin/settings/timetable-schedules/reset-default', { method: 'POST', body: JSON.stringify(payload || {}) }),

  // Yearly School Calendar Overrides
  getSchoolCalendar: (params: {
    year?: number;
    month?: number;
    dayType?: string;
    isSchoolDay?: string;
    search?: string;
  } = {}) => {
    const query = new URLSearchParams();
    if (params.year) query.set('year', String(params.year));
    if (params.month) query.set('month', String(params.month));
    if (params.dayType && params.dayType !== 'all') query.set('dayType', params.dayType);
    if (params.isSchoolDay !== undefined && params.isSchoolDay !== 'all') query.set('isSchoolDay', params.isSchoolDay);
    if (params.search?.trim()) query.set('search', params.search.trim());
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/settings/calendar${qs}`);
  },
  getSchoolCalendarDate: (date: string) =>
    apiFetch(`/api/admin/settings/calendar/date/${encodeURIComponent(date)}`),
  saveSchoolCalendarOverride: (payload: {
    calendar_date?: string;
    start_date?: string;
    end_date?: string;
    day_type: 'holiday' | 'exam_day' | 'special_school_day' | 'other_override';
    title: string;
    description?: string | null;
    is_school_day: boolean | number;
    timetable_day_override?: string | null;
  }) =>
    apiFetch('/api/admin/settings/calendar', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  updateSchoolCalendarOverride: (
    id: number,
    payload: {
      calendar_date?: string;
      day_type: 'holiday' | 'exam_day' | 'special_school_day' | 'other_override';
      title: string;
      description?: string | null;
      is_school_day: boolean | number;
      timetable_day_override?: string | null;
    }
  ) =>
    apiFetch(`/api/admin/settings/calendar/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  deleteSchoolCalendarOverride: (id: number) =>
    apiFetch(`/api/admin/settings/calendar/${id}`, {
      method: 'DELETE'
    }),
  importSchoolCalendarCsv: (payload: {
    csvData: string;
    mode: 'preview' | 'commit';
    overwriteExisting?: boolean;
  }) =>
    apiFetch('/api/admin/settings/calendar/import', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  // Academic Period (Start Date - End Date)
  getAcademicPeriods: () => apiFetch('/api/admin/settings/academic-period'),
  saveAcademicPeriod: (payload: {
    id?: number | null;
    name?: string;
    start_date: string;
    end_date: string;
    confirmOutOfBoundsAttendance?: boolean;
    adjustTermsToFit?: boolean;
  }) =>
    apiFetch('/api/admin/settings/academic-period', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  activateAcademicPeriod: (id: number) =>
    apiFetch(`/api/admin/settings/academic-period/${id}/activate`, {
      method: 'PUT'
    }),
  saveAcademicTerms: (
    id: number,
    terms: Array<{
      term_number: number;
      name: string;
      start_date?: string | null;
      end_date?: string | null;
      is_current?: boolean | number;
    }>
  ) =>
    apiFetch(`/api/admin/settings/academic-period/${id}/terms`, {
      method: 'PUT',
      body: JSON.stringify({ terms })
    }),

  // Academic Year Rollover (Admin / Super Admin only)
  getRolloverPreview: (sourceYearId: number, targetYearId: number) =>
    apiFetch(`/api/admin/rollover/preview?source_year_id=${sourceYearId}&target_year_id=${targetYearId}`),
  executeRollover: (payload: {
    sourceYearId: number;
    targetYearId: number;
    cloneClasses?: boolean;
    copyTeacherAssignments?: boolean;
    activateTargetYear?: boolean;
    createPreRolloverBackup?: boolean;
    allowIncremental?: boolean;
    classActions?: Array<{ sourceClassId: number; action: string; targetClassId?: number | null }>;
    studentOverrides?: Array<{ studentId: number; action: string; targetClassId?: number | null }>;
  }) =>
    apiFetch('/api/admin/rollover/execute', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  // Managed Daily & Master Backups (Admin / Super Admin only)
  getManagedBackupStatus: () => apiFetch('/api/admin/backups/status'),
  getManagedBackupHistory: (params: { kind?: string; status?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.kind && params.kind !== 'all') query.set('kind', params.kind);
    if (params.status && params.status !== 'all') query.set('status', params.status);
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString() ? `?${query.toString()}` : '';
    return apiFetch(`/api/admin/backups/history${qs}`);
  },
  getManagedBackupPolicy: () => apiFetch('/api/admin/backups/policy'),
  updateManagedBackupPolicy: (payload: {
    auto_backup_enabled?: boolean | number;
    auto_catchup_enabled?: boolean | number;
    use_school_end_time?: boolean | number;
    fallback_trigger_time?: string;
    compression_enabled?: boolean | number;
    retention_daily_count?: number;
    retention_master_count?: number;
    max_storage_mb?: number;
  }) =>
    apiFetch('/api/admin/backups/policy', {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),
  runManagedBackup: (mode: 'daily' | 'master' | 'daily_and_master' = 'daily') =>
    apiFetch('/api/admin/backups/run', {
      method: 'POST',
      body: JSON.stringify({ mode })
    }),
  promoteBackupToMaster: (id: number) =>
    apiFetch(`/api/admin/backups/${id}/promote-master`, {
      method: 'POST'
    }),
  pruneManagedBackups: () =>
    apiFetch('/api/admin/backups/prune', {
      method: 'POST'
    }),
  acknowledgeBackupReminder: () =>
    apiFetch('/api/admin/backups/acknowledge-reminder', {
      method: 'POST'
    }),
  deleteManagedBackupFile: (id: number) =>
    apiFetch(`/api/admin/backups/${id}`, {
      method: 'DELETE'
    }),
  downloadManagedBackup: async (id: number, fallbackFileName?: string): Promise<{ blob: Blob; filename: string }> => {
    const token = getAuthToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(`/api/admin/backups/${id}/download`, { headers });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new HttpError(
        response.status,
        errData.error || 'Failed to download backup snapshot.',
        errData.code || 'BACKUP_DOWNLOAD_FAILED'
      );
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="?([^"]+)"?/i);
    return {
      blob: await response.blob(),
      filename: match ? match[1] : (fallbackFileName || `skoolsys-backup-${id}.db.gz`)
    };
  }
};
