// Centralized API client with auth token management

const TOKEN_KEY = 'skoolsys_token';
const USER_KEY = 'skoolsys_user';

export function getAuthToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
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
}

export function clearAuthSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export function isAuthStorageEvent(event: StorageEvent): boolean {
  return event.key === null || event.key === TOKEN_KEY || event.key === USER_KEY;
}

export function invalidateAuthSession(token: string | null) {
  if (!token || token !== getAuthToken()) return;
  clearAuthSession();
  window.dispatchEvent(new Event('auth-invalid'));
}

export function getCurrentUser(): any | null {
  if (!getAuthToken()) return null;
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

  if (!response.ok) {
    const errorMsg = data.detail || data.error || `Request failed with status ${response.status}`;
    const errorCode = data.code || `HTTP_${response.status}`;
    throw new HttpError(response.status, errorMsg, errorCode, data);
  }

  return data as T;
}

// API methods
export const api = {
  // Auth & Self-Registration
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
  logout: (signal: AbortSignal) => apiFetch('/api/auth/logout', { method: 'POST', signal }),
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
  getClasses: (grade?: number) =>
    apiFetch(`/api/academic/classes${grade ? `?grade=${grade}` : ''}`),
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
  getStudents: (params: { q?: string; grade?: number; classId?: number; status?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.q) query.set('q', params.q);
    if (params.grade) query.set('grade', String(params.grade));
    if (params.classId) query.set('classId', String(params.classId));
    if (params.status) query.set('status', params.status);
    return apiFetch(`/api/students?${query.toString()}`);
  },
  getStudent: (id: number) => apiFetch(`/api/students/${id}`),
  createStudent: (payload: any) =>
    apiFetch('/api/students', { method: 'POST', body: JSON.stringify(payload) }),
  updateStudent: (id: number, payload: any) =>
    apiFetch(`/api/students/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  importCsv: (rows: any[], execute: boolean = false) =>
    apiFetch('/api/students/import-csv', {
      method: 'POST',
      body: JSON.stringify({ rows, execute })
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

  // Sections & School Structure (Phase 1)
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

  // Classroom Status Tracking (Phase 2)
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

  // Staff & Faculty Directory (Central Verified Staff Database)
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
  resetStaffPassword: (id: number) =>
    apiFetch(`/api/admin/staff/${id}/reset-password`, { method: 'POST' }),
  deleteTeacher: (id: number) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'DELETE' }),
  deleteStaff: (id: number) =>
    apiFetch(`/api/admin/staff/${id}`, { method: 'DELETE' }),
  getTeacherTemplateUrl: () => '/api/admin/staff/template',
  getStaffTemplateUrl: () => '/api/admin/staff/template',
  importTeachersCsv: (payload: { csvData: string; mode?: 'preview' | 'commit' }) =>
    apiFetch('/api/admin/staff/import', { method: 'POST', body: JSON.stringify(payload) }),
  importStaffCsv: (payload: { csvData: string; mode?: 'preview' | 'commit' }) =>
    apiFetch('/api/admin/staff/import', { method: 'POST', body: JSON.stringify(payload) }),

  // Dashboard Scoped Summary (Phase 4)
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
    })
};
