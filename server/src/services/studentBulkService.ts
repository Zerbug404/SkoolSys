import crypto from 'node:crypto';
import { db, ensureStudentImportBatchTable } from '../db/database.js';
import { AuthUser, getUserAssignments, isAdminRole } from '../middleware/auth.js';
import { getActiveStaffAuthorizations, doesBandCoverGrade } from './academicAuthorizationService.js';
import { recalculateClassRollNumbers } from './rollNumberService.js';
import { logAuditTx } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import { buildCsvDocument, parseCsvWithMeta } from '../utils/csv.js';

export type ImportMode = 'create' | 'update';
export type ImportErrorPolicy = 'reject_all' | 'valid_only';
export type ExportScope = 'full' | 'basic_roster';
export type ExportFormat = 'registry' | 'import_template';

export const MAX_IMPORT_ROWS = 2000;

const VALID_STUDENT_STATUSES = ['Active', 'Transferred', 'Graduated', 'Suspended'] as const;

export class StudentBulkError extends Error {
  status: number;
  code: string;
  details?: any;

  constructor(status: number, message: string, code: string, details?: any) {
    super(message);
    this.name = 'StudentBulkError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getSingleActiveAcademicYear(): { id: number; name: string } | undefined {
  const years = db
    .prepare('SELECT id, name FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 2')
    .all() as Array<{ id: number; name: string }>;
  return years.length === 1 ? years[0] : undefined;
}

export function validBirthDate(value: unknown): value is string {
  return typeof value === 'string' && isValidCivilDate(value) && value <= getColomboCivilDate();
}

export function validPhone(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return /^\+?[\d ()-]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
}

export function validEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizeStatus(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  const match = VALID_STUDENT_STATUSES.find((s) => s.toLowerCase() === trimmed);
  return match || null;
}

function getField(row: Record<string, any>, keys: string[]): string {
  for (const key of keys) {
    if (Object.hasOwn(row, key) && row[key] !== undefined && row[key] !== null) {
      return String(row[key]).trim();
    }
    const lowerKey = key.toLowerCase();
    if (Object.hasOwn(row, lowerKey) && row[lowerKey] !== undefined && row[lowerKey] !== null) {
      return String(row[lowerKey]).trim();
    }
  }
  return '';
}

function hasAnyField(row: Record<string, any>, keys: string[]): boolean {
  for (const key of keys) {
    if (Object.hasOwn(row, key) || Object.hasOwn(row, key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function deriveInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return fullName.trim();
  const lastName = parts[parts.length - 1];
  const initials = parts
    .slice(0, -1)
    .map((p) => `${p[0].toUpperCase()}.`)
    .join('');
  return `${initials} ${lastName}`;
}

export interface StudentExportCapability {
  canExportFull: boolean;
  canExportBasicRoster: boolean;
  fullClassIds: number[] | 'all';
  basicClassIds: number[] | 'all';
  roleSummary: string;
}

/**
 * Resolves server-side export permissions for the authenticated user in the active academic year:
 * - Super Admin & Admin: Full registry & basic roster across all active-year classes.
 * - Principal (active `academic_staff_authorizations` auth_role='principal'): Full registry & basic roster across authorized grade bands.
 * - Section Head / VP Academic (section assignments or active academic authorizations): Basic roster only for assigned sections / bands.
 * - Class Teacher (`class_teacher` assignment or `classes.class_teacher_id`): Basic roster only for assigned homeroom classes.
 * - Subject-only teachers: No export access.
 */
export function getStudentExportCapability(user: AuthUser, academicYearId?: number): StudentExportCapability {
  if (isAdminRole(user.role)) {
    return {
      canExportFull: true,
      canExportBasicRoster: true,
      fullClassIds: 'all',
      basicClassIds: 'all',
      roleSummary: user.role
    };
  }

  const yearId = academicYearId ?? getSingleActiveAcademicYear()?.id;
  if (!yearId) {
    return {
      canExportFull: false,
      canExportBasicRoster: false,
      fullClassIds: [],
      basicClassIds: [],
      roleSummary: user.role
    };
  }

  const activeClasses = db
    .prepare('SELECT id, grade, section_id, class_teacher_id FROM classes WHERE academic_year_id = ?')
    .all(yearId) as Array<{ id: number; grade: number; section_id: number | null; class_teacher_id: number | null }>;

  const activeAuths = getActiveStaffAuthorizations(user.id, yearId);
  const fullClassIdSet = new Set<number>();
  const basicClassIdSet = new Set<number>();

  // 1. Principal academic appointment -> Full registry within authorized grade band
  const principalAuths = activeAuths.filter((a) => a.auth_role === 'principal');
  if (principalAuths.length > 0) {
    for (const cls of activeClasses) {
      if (principalAuths.some((a) => doesBandCoverGrade(a.grade_band, cls.grade))) {
        fullClassIdSet.add(Number(cls.id));
        basicClassIdSet.add(Number(cls.id));
      }
    }
  }

  // 2. Section Head / VP Academic -> Basic roster for assigned sections and authorized grade bands
  const sectionAuths = activeAuths.filter(
    (a) => a.auth_role === 'section_head' || a.auth_role === 'vice_principal_academic'
  );
  const assignments = getUserAssignments(user.id);

  for (const cls of activeClasses) {
    if (cls.section_id && assignments.sectionHeadSectionIds.includes(Number(cls.section_id))) {
      basicClassIdSet.add(Number(cls.id));
    }
    if (sectionAuths.some((a) => doesBandCoverGrade(a.grade_band, cls.grade))) {
      basicClassIdSet.add(Number(cls.id));
    }
  }

  // 3. Class Teacher homeroom classes -> Basic roster only (excludes subject_teacher-only assignments)
  const homeroomRows = db
    .prepare(
      `SELECT DISTINCT c.id
       FROM classes c
       WHERE c.academic_year_id = ?
         AND (
           c.class_teacher_id = ?
           OR EXISTS (
             SELECT 1 FROM teacher_assignments ta
             WHERE ta.class_id = c.id
               AND ta.teacher_id = ?
               AND ta.assignment_type = 'class_teacher'
               AND (ta.academic_year_id IS NULL OR ta.academic_year_id = c.academic_year_id)
           )
         )`
    )
    .all(yearId, user.id, user.id) as Array<{ id: number }>;

  for (const row of homeroomRows) {
    basicClassIdSet.add(Number(row.id));
  }

  const canExportFull = fullClassIdSet.size > 0;
  const canExportBasicRoster = basicClassIdSet.size > 0;

  let roleSummary: string = user.role;
  if (principalAuths.length > 0) roleSummary = 'principal';
  else if (assignments.sectionHeadSectionIds.length > 0 || sectionAuths.length > 0) roleSummary = 'section_head';
  else if (homeroomRows.length > 0) roleSummary = 'class_teacher';

  return {
    canExportFull,
    canExportBasicRoster,
    fullClassIds: Array.from(fullClassIdSet),
    basicClassIds: Array.from(basicClassIdSet),
    roleSummary
  };
}

export function buildStudentsExportCsv(params: {
  user: AuthUser;
  q?: string;
  grade?: number;
  classId?: number;
  status?: string;
  scope?: string;
  format?: string;
}): {
  csv: string;
  filename: string;
  exportedCount: number;
  exportScope: ExportScope;
  exportFormat: ExportFormat;
} {
  const currentYear = getSingleActiveAcademicYear();
  if (!currentYear) {
    throw new StudentBulkError(409, 'Exactly one active academic year is required for export.', 'NO_ACTIVE_YEAR');
  }

  const capability = getStudentExportCapability(params.user, currentYear.id);
  if (!capability.canExportBasicRoster && !capability.canExportFull) {
    throw new StudentBulkError(
      403,
      'Access denied. Only Administrators, Principals, Section Heads, or Class Teachers may export student records.',
      'EXPORT_FORBIDDEN'
    );
  }

  const requestedScope: ExportScope =
    params.scope === 'basic_roster'
      ? 'basic_roster'
      : params.scope === 'full'
        ? 'full'
        : capability.canExportFull
          ? 'full'
          : 'basic_roster';

  if (requestedScope === 'full' && !capability.canExportFull) {
    throw new StudentBulkError(
      403,
      'Access denied. Full student registry export requires Admin, Super Admin, or Principal authorization.',
      'FULL_EXPORT_FORBIDDEN'
    );
  }

  const requestedFormat: ExportFormat =
    params.format === 'import_template' ? 'import_template' : 'registry';

  if (requestedFormat === 'import_template' && requestedScope !== 'full') {
    throw new StudentBulkError(
      403,
      'Access denied. Re-import template export is only available with full registry export permissions.',
      'IMPORT_FORMAT_EXPORT_FORBIDDEN'
    );
  }

  const allowedClassIds =
    requestedScope === 'full' ? capability.fullClassIds : capability.basicClassIds;

  if (params.classId !== undefined) {
    if (!Number.isInteger(params.classId) || params.classId <= 0) {
      throw new StudentBulkError(400, 'Invalid classId filter.', 'INVALID_CLASS_FILTER');
    }
    const cls = db
      .prepare('SELECT id FROM classes WHERE id = ? AND academic_year_id = ?')
      .get(params.classId, currentYear.id);
    if (!cls) {
      throw new StudentBulkError(404, 'Requested class was not found in the active academic year.', 'CLASS_NOT_FOUND');
    }
    if (allowedClassIds !== 'all' && !allowedClassIds.includes(params.classId)) {
      throw new StudentBulkError(
        403,
        'Access denied. You are not authorized to export students for this class.',
        'CLASS_EXPORT_FORBIDDEN'
      );
    }
  }

  if (params.grade !== undefined && allowedClassIds !== 'all') {
    const gradeClasses = db
      .prepare('SELECT id FROM classes WHERE grade = ? AND academic_year_id = ?')
      .all(params.grade, currentYear.id) as Array<{ id: number }>;
    const hasAccessibleInGrade = gradeClasses.some((c) => allowedClassIds.includes(c.id));
    if (!hasAccessibleInGrade) {
      throw new StudentBulkError(
        403,
        'Access denied. You are not authorized to export students for this grade.',
        'GRADE_EXPORT_FORBIDDEN'
      );
    }
  }

  let sql = `
    SELECT s.id, s.admission_no, s.full_name, s.name_with_initials, s.calling_name,
           s.dob, s.gender, s.address, s.guardian_name, s.guardian_relation,
           s.guardian_occupation, s.guardian_phone, s.guardian_phone_2, s.guardian_email,
           s.status, c.id as class_id, c.name as class_name, c.grade,
           e.roll_number, ay.name as academic_year
    FROM students s
    LEFT JOIN enrollments e ON s.id = e.student_id AND e.status = 'enrolled' AND e.academic_year_id = ?
    LEFT JOIN classes c ON e.class_id = c.id AND e.academic_year_id = c.academic_year_id
    LEFT JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE 1=1
  `;
  const sqlParams: any[] = [currentYear.id];

  if (allowedClassIds !== 'all') {
    if (allowedClassIds.length === 0) {
      sql += ' AND 1=0';
    } else {
      const placeholders = allowedClassIds.map(() => '?').join(',');
      sql += ` AND c.id IN (${placeholders})`;
      sqlParams.push(...allowedClassIds);
    }
  }

  if (params.q && params.q.trim()) {
    const searchPattern = `%${params.q.trim()}%`;
    if (requestedScope === 'full') {
      sql += ` AND (s.admission_no LIKE ? OR s.full_name LIKE ? OR s.name_with_initials LIKE ? OR s.calling_name LIKE ? OR s.guardian_phone LIKE ? OR s.guardian_name LIKE ?)`;
      sqlParams.push(searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern);
    } else {
      sql += ` AND (s.admission_no LIKE ? OR s.full_name LIKE ? OR s.name_with_initials LIKE ? OR s.calling_name LIKE ?)`;
      sqlParams.push(searchPattern, searchPattern, searchPattern, searchPattern);
    }
  }

  if (params.grade !== undefined) {
    sql += ' AND c.grade = ?';
    sqlParams.push(params.grade);
  }

  if (params.classId !== undefined) {
    sql += ' AND c.id = ?';
    sqlParams.push(params.classId);
  }

  if (params.status) {
    sql += ' AND s.status = ?';
    sqlParams.push(params.status);
  }

  sql += ' ORDER BY c.grade ASC, c.name ASC, e.roll_number ASC, s.admission_no ASC';

  const rows = db.prepare(sql).all(...sqlParams) as any[];
  const dateStamp = getColomboCivilDate();

  if (requestedScope === 'basic_roster') {
    const headers = [
      'Roll No',
      'Index No',
      'Full Name',
      'Name with Initials',
      'Gender',
      'Grade',
      'Class',
      'Academic Year',
      'Status'
    ];
    const csvRows = rows.map((s) => [
      s.roll_number ?? '',
      s.admission_no ?? '',
      s.full_name ?? '',
      s.name_with_initials ?? '',
      s.gender ?? '',
      s.grade ?? '',
      s.class_name ?? '',
      s.academic_year ?? currentYear.name,
      s.status ?? ''
    ]);
    return {
      csv: buildCsvDocument(headers, csvRows),
      filename: `skoolsys-student-roster-${dateStamp}.csv`,
      exportedCount: rows.length,
      exportScope: 'basic_roster',
      exportFormat: 'registry'
    };
  }

  if (requestedFormat === 'import_template') {
    const headers = [
      'index_no',
      'full_name',
      'name_with_initials',
      'dob',
      'gender',
      'address',
      'class_name',
      'guardian_name',
      'guardian_relation',
      'guardian_occupation',
      'phone_1',
      'phone_2',
      'email',
      'status'
    ];
    const csvRows = rows.map((s) => [
      s.admission_no ?? '',
      s.full_name ?? '',
      s.name_with_initials ?? '',
      s.dob ?? '',
      s.gender ?? '',
      s.address ?? '',
      s.class_name ?? '',
      s.guardian_name ?? '',
      s.guardian_relation ?? '',
      s.guardian_occupation ?? '',
      s.guardian_phone ?? '',
      s.guardian_phone_2 ?? '',
      s.guardian_email ?? '',
      s.status ?? 'Active'
    ]);
    return {
      csv: buildCsvDocument(headers, csvRows),
      filename: `skoolsys-students-import-ready-${dateStamp}.csv`,
      exportedCount: rows.length,
      exportScope: 'full',
      exportFormat: 'import_template'
    };
  }

  const headers = [
    'Roll No',
    'Index No',
    'Full Name',
    'Name with Initials',
    'Calling Name',
    'Date of Birth',
    'Gender',
    'Address',
    'Grade',
    'Class',
    'Academic Year',
    'Guardian Name',
    'Guardian Relation',
    'Guardian Occupation',
    'Phone 1',
    'Phone 2',
    'Email',
    'Status'
  ];
  const csvRows = rows.map((s) => [
    s.roll_number ?? '',
    s.admission_no ?? '',
    s.full_name ?? '',
    s.name_with_initials ?? '',
    s.calling_name ?? '',
    s.dob ?? '',
    s.gender ?? '',
    s.address ?? '',
    s.grade ?? '',
    s.class_name ?? '',
    s.academic_year ?? currentYear.name,
    s.guardian_name ?? '',
    s.guardian_relation ?? '',
    s.guardian_occupation ?? '',
    s.guardian_phone ?? '',
    s.guardian_phone_2 ?? '',
    s.guardian_email ?? '',
    s.status ?? ''
  ]);

  return {
    csv: buildCsvDocument(headers, csvRows),
    filename: `skoolsys-students-registry-${dateStamp}.csv`,
    exportedCount: rows.length,
    exportScope: 'full',
    exportFormat: 'registry'
  };
}

/**
 * Computes registry integrity diagnostics for checking student records.
 */
export function getStudentRegistryIntegrityCheck(user: AuthUser) {
  const currentYear = getSingleActiveAcademicYear();
  if (!currentYear) {
    throw new StudentBulkError(409, 'Exactly one active academic year is required.', 'NO_ACTIVE_YEAR');
  }

  const capability = getStudentExportCapability(user, currentYear.id);
  const canViewSchoolWide = capability.canExportFull && capability.fullClassIds === 'all';
  const scopedClassIds =
    capability.fullClassIds === 'all'
      ? null
      : capability.basicClassIds === 'all'
        ? null
        : Array.from(new Set([...(Array.isArray(capability.fullClassIds) ? capability.fullClassIds : []), ...(Array.isArray(capability.basicClassIds) ? capability.basicClassIds : [])]));

  if (!canViewSchoolWide && (!scopedClassIds || scopedClassIds.length === 0)) {
    throw new StudentBulkError(403, 'Access denied. Insufficient permissions for student registry check.', 'CHECK_FORBIDDEN');
  }

  let whereScope = '';
  const scopeParams: any[] = [currentYear.id];
  if (scopedClassIds !== null) {
    const placeholders = scopedClassIds.map(() => '?').join(',');
    whereScope = ` AND c.id IN (${placeholders})`;
    scopeParams.push(...scopedClassIds);
  }

  const totals = db
    .prepare(
      `SELECT
         COUNT(*) as totalStudents,
         COUNT(CASE WHEN s.status = 'Active' THEN 1 END) as activeStudents
       FROM students s
       LEFT JOIN enrollments e ON s.id = e.student_id AND e.status = 'enrolled' AND e.academic_year_id = ?
       LEFT JOIN classes c ON e.class_id = c.id AND e.academic_year_id = c.academic_year_id
       WHERE 1=1 ${whereScope}`
    )
    .get(...scopeParams) as { totalStudents: number; activeStudents: number };

  const unassignedStudents = canViewSchoolWide
    ? (db
        .prepare(
          `SELECT s.id, s.admission_no, s.full_name, s.gender, s.status
           FROM students s
           WHERE s.status = 'Active'
             AND NOT EXISTS (
               SELECT 1 FROM enrollments e
               WHERE e.student_id = s.id AND e.academic_year_id = ? AND e.status = 'enrolled'
             )
           ORDER BY s.admission_no ASC`
        )
        .all(currentYear.id) as any[])
    : [];

  const missingDataStudents = db
    .prepare(
      `SELECT s.id, s.admission_no, s.full_name, c.id as class_id, c.name as class_name,
              e.roll_number,
              CASE WHEN TRIM(COALESCE(s.name_with_initials, '')) = '' THEN 1 ELSE 0 END as missing_initials,
              CASE WHEN TRIM(COALESCE(s.address, '')) = '' THEN 1 ELSE 0 END as missing_address,
              CASE WHEN TRIM(COALESCE(s.guardian_phone, '')) = '' THEN 1 ELSE 0 END as missing_phone,
              CASE WHEN e.id IS NOT NULL AND e.roll_number IS NULL AND s.status = 'Active' THEN 1 ELSE 0 END as missing_roll
       FROM students s
       LEFT JOIN enrollments e ON s.id = e.student_id AND e.status = 'enrolled' AND e.academic_year_id = ?
       LEFT JOIN classes c ON e.class_id = c.id AND e.academic_year_id = c.academic_year_id
       WHERE s.status = 'Active' ${whereScope}
         AND (
           TRIM(COALESCE(s.name_with_initials, '')) = '' OR
           TRIM(COALESCE(s.address, '')) = '' OR
           TRIM(COALESCE(s.guardian_phone, '')) = '' OR
           (e.id IS NOT NULL AND e.roll_number IS NULL)
         )
       ORDER BY c.grade ASC, c.name ASC, s.admission_no ASC`
    )
    .all(...scopeParams) as any[];

  const duplicateIndexGroups = canViewSchoolWide
    ? (db
        .prepare(
          `SELECT LOWER(TRIM(admission_no)) as norm_index, COUNT(*) as match_count,
                  GROUP_CONCAT(full_name, ', ') as student_names
           FROM students
           GROUP BY LOWER(TRIM(admission_no))
           HAVING COUNT(*) > 1
           ORDER BY norm_index ASC`
        )
        .all() as any[])
    : [];

  return {
    academicYear: currentYear,
    scope: canViewSchoolWide ? 'school' : 'assigned',
    summary: {
      totalStudents: Number(totals?.totalStudents || 0),
      activeStudents: Number(totals?.activeStudents || 0),
      unassignedCount: unassignedStudents.length,
      missingDataCount: missingDataStudents.length,
      missingRollCount: missingDataStudents.filter((s) => Number(s.missing_roll) === 1).length,
      duplicateIndexGroupsCount: duplicateIndexGroups.length
    },
    unassignedStudents,
    missingDataStudents,
    duplicateIndexGroups
  };
}

export interface StudentImportChange {
  field: string;
  label: string;
  oldValue: string | null;
  newValue: string | null;
}

export interface StudentImportPreviewItem {
  index: number;
  mode: ImportMode;
  data: {
    admission_no: string;
    full_name: string;
    name_with_initials: string | null;
    calling_name: string | null;
    dob: string | null;
    gender: 'Male' | 'Female' | null;
    address: string | null;
    guardian_name: string | null;
    guardian_relation: string | null;
    guardian_occupation: string | null;
    guardian_phone: string | null;
    guardian_phone_2: string | null;
    guardian_email: string | null;
    status: string | null;
    class_id: number | null;
    class_name: string | null;
  };
  rawRow: Record<string, any>;
  errors: string[];
  warnings: string[];
  changes: StudentImportChange[];
  hasEnrollmentChange: boolean;
  isValid: boolean;
  existingStudentId?: number;
}

export interface StudentImportEvaluation {
  importMode: ImportMode;
  errorPolicy: ImportErrorPolicy;
  academicYear: { id: number; name: string };
  totalRows: number;
  validCount: number;
  duplicateCount: number;
  errorCount: number;
  warningCount: number;
  enrollmentChangeCount: number;
  unchangedCount: number;
  requiresDuplicateReview: boolean;
  requiresEnrollmentConfirmation: boolean;
  previewHash: string;
  errorCsv: string | null;
  preview: StudentImportPreviewItem[];
}

function buildImportErrorCsv(previewItems: StudentImportPreviewItem[]): string | null {
  const failed = previewItems.filter((p) => !p.isValid);
  if (failed.length === 0) return null;

  const headers = [
    'Row',
    'Errors',
    'index_no',
    'full_name',
    'name_with_initials',
    'dob',
    'gender',
    'address',
    'class_name',
    'guardian_name',
    'guardian_relation',
    'guardian_occupation',
    'phone_1',
    'phone_2',
    'email',
    'status'
  ];

  const csvRows = failed.map((item) => [
    item.index,
    item.errors.join(' | '),
    item.data.admission_no || '',
    item.data.full_name || getField(item.rawRow, ['full_name', 'Full Name']),
    item.data.name_with_initials || getField(item.rawRow, ['name_with_initials', 'Name with Initials', 'Name with Initial']),
    item.data.dob || getField(item.rawRow, ['dob', 'DOB', 'Date of Birth']),
    item.data.gender || getField(item.rawRow, ['gender', 'Gender']),
    item.data.address || getField(item.rawRow, ['address', 'Address']),
    item.data.class_name || getField(item.rawRow, ['class_name', 'class', 'Class', 'enrolled_class']),
    item.data.guardian_name || getField(item.rawRow, ['guardian_name', 'Guardian Name']),
    item.data.guardian_relation || getField(item.rawRow, ['guardian_relation', 'Guardian Relation']),
    item.data.guardian_occupation || getField(item.rawRow, ['guardian_occupation', 'Guardian Occupation', 'Occupation']),
    item.data.guardian_phone || getField(item.rawRow, ['guardian_phone', 'phone_1', 'Phone Number 1', 'Phone 1']),
    item.data.guardian_phone_2 || getField(item.rawRow, ['guardian_phone_2', 'phone_2', 'Phone Number 2', 'Phone 2']),
    item.data.guardian_email || getField(item.rawRow, ['guardian_email', 'email', 'Guardian Email', 'Email']),
    item.data.status || getField(item.rawRow, ['status', 'Status'])
  ]);

  return buildCsvDocument(headers, csvRows);
}

export function normalizeInputRows(input: { rows?: any[]; csvText?: string }): Array<Record<string, any>> {
  if (typeof input.csvText === 'string' && input.csvText.trim().length > 0) {
    const parsed = parseCsvWithMeta(input.csvText);
    if (parsed.headers.length === 0 || parsed.rows.length === 0) {
      throw new StudentBulkError(
        400,
        'CSV must include a header row and at least one student data row.',
        'EMPTY_CSV'
      );
    }
    return parsed.rows;
  }

  if (Array.isArray(input.rows) && input.rows.length > 0) {
    return input.rows;
  }

  throw new StudentBulkError(400, 'Please provide a CSV file/text or non-empty rows array.', 'MISSING_ROWS');
}

/**
 * Evaluates and validates a student bulk import batch (Create or Update mode)
 * against the live active academic year and database state.
 */
export function evaluateStudentImport(params: {
  rows?: any[];
  csvText?: string;
  importMode?: ImportMode;
  errorPolicy?: ImportErrorPolicy;
}): StudentImportEvaluation {
  const importMode: ImportMode = params.importMode === 'update' ? 'update' : 'create';
  const errorPolicy: ImportErrorPolicy = params.errorPolicy === 'valid_only' ? 'valid_only' : 'reject_all';

  const rawRows = normalizeInputRows({ rows: params.rows, csvText: params.csvText });
  if (rawRows.length > MAX_IMPORT_ROWS) {
    throw new StudentBulkError(
      400,
      `Import batch exceeds maximum limit of ${MAX_IMPORT_ROWS} rows per upload.`,
      'BATCH_TOO_LARGE'
    );
  }

  const currentYear = getSingleActiveAcademicYear();
  if (!currentYear) {
    throw new StudentBulkError(
      409,
      'Exactly one active academic year is required for import.',
      'NO_ACTIVE_YEAR'
    );
  }

  const allClasses = db
    .prepare('SELECT id, name FROM classes WHERE academic_year_id = ?')
    .all(currentYear.id) as Array<{ id: number; name: string }>;
  const classMap = new Map<string, Array<{ id: number; name: string }>>();
  for (const entry of allClasses) {
    const key = entry.name.toLowerCase().trim();
    classMap.set(key, [...(classMap.get(key) || []), entry]);
  }

  const preview: StudentImportPreviewItem[] = [];
  const seenAdmissions = new Map<string, string>();

  let validCount = 0;
  let duplicateCount = 0;
  let errorCount = 0;
  let warningCount = 0;
  let enrollmentChangeCount = 0;
  let unchangedCount = 0;

  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i] && typeof rawRows[i] === 'object' ? rawRows[i] : {};
    const errors: string[] = [];
    const warnings: string[] = [];
    const changes: StudentImportChange[] = [];

    const adm = getField(row, ['admission_no', 'index_no', 'Index No', 'Index Number', 'Admission No']);
    const fullName = getField(row, ['full_name', 'Full Name']);
    const initialsRaw = getField(row, ['name_with_initials', 'Name with Initial', 'Name with Initials']);
    const callingNameRaw = getField(row, ['calling_name', 'Calling Name']);
    const dob = getField(row, ['dob', 'DOB', 'Date of Birth']);
    const rawGenderVal = hasAnyField(row, ['gender', 'Gender'])
      ? getField(row, ['gender', 'Gender'])
      : '';
    const rawGender = rawGenderVal.toLowerCase();
    const gName = getField(row, ['guardian_name', 'Guardian Name']);
    const gRel = getField(row, ['guardian_relation', 'Guardian Relation']);
    const gOcc = getField(row, ['guardian_occupation', 'Guardian Occupation', 'Occupation']);
    const phone1 = getField(row, ['guardian_phone', 'phone_1', 'Phone Number 1', 'Phone 1']);
    const phone2 = getField(row, ['guardian_phone_2', 'phone_2', 'Phone Number 2', 'Phone 2']);
    const email = getField(row, ['guardian_email', 'email', 'Guardian Email', 'Email']);
    const addr = getField(row, ['address', 'Address']);
    const className = getField(row, ['class_name', 'class', 'Class', 'enrolled_class']);
    const rawStatus = getField(row, ['status', 'Status']);

    // Guard against attempts to alter permanent identifiers via bulk import
    const attemptedNewIndex = getField(row, ['new_admission_no', 'new_index_no', 'New Index No', 'New Admission No']);
    const attemptedId = getField(row, ['student_id', 'id']);
    if (attemptedNewIndex && attemptedNewIndex !== adm) {
      errors.push('Permanent student identifiers (admission_no / index_no) cannot be altered via bulk import.');
    }

    if (importMode === 'create') {
      // 1. Index validation (strict 5 digits, leading zeros preserved)
      if (!adm) {
        errors.push('5-digit Index Number is required.');
      } else if (!/^\d{5}$/.test(adm)) {
        errors.push(`Index Number "${adm}" must be exactly 5 digits (e.g. 00123 or 16087).`);
      }

      // 2. Full Name & Initials
      if (!fullName) {
        errors.push('Full name is required.');
      }
      const finalInitials = initialsRaw || (fullName ? deriveInitials(fullName) : '');
      const finalCalling = callingNameRaw || (finalInitials.split(' ').pop() || fullName.split(' ')[0] || '');

      // 3. DOB
      if (!validBirthDate(dob)) {
        errors.push('A valid date of birth in YYYY-MM-DD format is required.');
      }

      // 4. Gender
      if (rawGender !== 'male' && rawGender !== 'female') {
        errors.push('Gender must be strictly "Male" or "Female".');
      }
      const cleanGender: 'Male' | 'Female' | null =
        rawGender === 'female' ? 'Female' : rawGender === 'male' ? 'Male' : null;

      // 5. Guardian & Contacts
      if (!gName) errors.push('Guardian name is required.');
      if (!validPhone(phone1)) errors.push('A valid Phone Number 1 is required.');
      if (phone2 && !validPhone(phone2)) errors.push('Phone Number 2 must be a valid telephone number.');
      if (email && !validEmail(email)) errors.push('Guardian Email must be a valid email address.');

      // 6. Address
      if (!addr) errors.push('Address is required.');

      // 7. Status
      let finalStatus = 'Active';
      if (rawStatus) {
        const matchedStatus = normalizeStatus(rawStatus);
        if (!matchedStatus) {
          errors.push(`Invalid status "${rawStatus}". Allowed: ${VALID_STUDENT_STATUSES.join(', ')}.`);
        } else {
          finalStatus = matchedStatus;
        }
      }

      // 8. Duplicate Index Number & Name + Index No check (in batch & DB; DOB duplication is allowed)
      if (adm && /^\d{5}$/.test(adm)) {
        const priorName = seenAdmissions.get(adm);
        if (priorName !== undefined) {
          const sameName = fullName && priorName.toLowerCase() === fullName.toLowerCase();
          errors.push(
            sameName
              ? `Duplicate student: "${fullName}" with Index No ${adm} appears multiple times in this CSV file.`
              : `Index No ${adm} appears multiple times in this CSV file.`
          );
          duplicateCount++;
        } else {
          seenAdmissions.set(adm, fullName);
          const existing = db
            .prepare('SELECT id, full_name FROM students WHERE admission_no = ?')
            .get(adm) as { id: number; full_name: string } | undefined;
          if (existing) {
            const sameName = fullName && existing.full_name.trim().toLowerCase() === fullName.toLowerCase();
            errors.push(
              sameName
                ? `Duplicate student: "${existing.full_name}" with Index No ${adm} already exists.`
                : `Index No ${adm} already assigned to: ${existing.full_name}`
            );
            duplicateCount++;
          }
        }
      }

      // 9. Class lookup
      let matchedClassId: number | null = null;
      if (className) {
        const matches = classMap.get(className.toLowerCase()) || [];
        if (matches.length === 1) {
          matchedClassId = matches[0].id;
        } else {
          errors.push(`Class "${className}" must match exactly one class in the active academic year.`);
        }
      } else {
        errors.push('Class assignment is required.');
      }

      const isValid = errors.length === 0;
      if (isValid) validCount++;
      else errorCount++;
      if (warnings.length > 0 && isValid) warningCount++;

      preview.push({
        index: i + 1,
        mode: 'create',
        data: {
          admission_no: adm,
          full_name: fullName,
          name_with_initials: finalInitials || null,
          calling_name: finalCalling || null,
          dob: dob || null,
          gender: cleanGender,
          address: addr || null,
          guardian_name: gName || null,
          guardian_relation: gRel || 'Father',
          guardian_occupation: gOcc || null,
          guardian_phone: phone1 || null,
          guardian_phone_2: phone2 || null,
          guardian_email: email || null,
          status: finalStatus,
          class_id: matchedClassId,
          class_name: className || null
        },
        rawRow: row,
        errors,
        warnings,
        changes: [],
        hasEnrollmentChange: false,
        isValid
      });
      continue;
    }

    // ==================== UPDATE MODE ====================
    if (!adm) {
      errors.push('Index Number (admission_no) is required to identify an existing student in Update mode.');
    }

    let existingStudent: any = null;
    let currentEnrollment: { id: number; class_id: number; class_name: string; status: string } | undefined;

    if (adm) {
      if (seenAdmissions.has(adm)) {
        errors.push(`Index No ${adm} appears multiple times in this CSV file.`);
        duplicateCount++;
      } else {
        seenAdmissions.set(adm, fullName);
        existingStudent = db.prepare('SELECT * FROM students WHERE admission_no = ?').get(adm);
        if (!existingStudent) {
          errors.push(`Unknown Index No "${adm}". Update mode only updates existing students.`);
        } else {
          if (attemptedId && Number(attemptedId) !== Number(existingStudent.id)) {
            errors.push(`Permanent student ID mismatch for Index No ${adm}. Permanent identifiers cannot be modified.`);
          }
          currentEnrollment = db
            .prepare(
              `SELECT e.id, e.class_id, c.name as class_name, e.status
               FROM enrollments e
               JOIN classes c ON e.class_id = c.id
               WHERE e.student_id = ? AND e.academic_year_id = ?`
            )
            .get(existingStudent.id, currentYear.id) as
            | { id: number; class_id: number; class_name: string; status: string }
            | undefined;
        }
      }
    }

    // Validate only non-empty fields; empty fields preserve existing DB values
    if (dob && !validBirthDate(dob)) {
      errors.push('Date of birth must be a valid YYYY-MM-DD date not in the future.');
    }

    let nextGender: 'Male' | 'Female' | null = existingStudent?.gender ?? null;
    if (rawGenderVal) {
      if (rawGender !== 'male' && rawGender !== 'female') {
        errors.push('Gender must be strictly "Male" or "Female".');
        nextGender = null;
      } else {
        nextGender = rawGender === 'female' ? 'Female' : 'Male';
      }
    }

    if (phone1 && !validPhone(phone1)) {
      errors.push('Phone Number 1 must be a valid telephone number.');
    }
    if (phone2 && !validPhone(phone2)) {
      errors.push('Phone Number 2 must be a valid telephone number.');
    }
    if (email && !validEmail(email)) {
      errors.push('Guardian Email must be a valid email address.');
    }

    let nextStatus: string | null = existingStudent?.status ?? null;
    if (rawStatus) {
      const matchedStatus = normalizeStatus(rawStatus);
      if (!matchedStatus) {
        errors.push(`Invalid status "${rawStatus}". Allowed: ${VALID_STUDENT_STATUSES.join(', ')}.`);
      } else {
        nextStatus = matchedStatus;
      }
    }

    let nextClassId: number | null = currentEnrollment?.class_id ?? null;
    let nextClassName: string | null = currentEnrollment?.class_name ?? null;
    let hasEnrollmentChange = false;

    if (className) {
      const matches = classMap.get(className.toLowerCase()) || [];
      if (matches.length === 1) {
        nextClassId = matches[0].id;
        nextClassName = matches[0].name;
        if (!currentEnrollment || currentEnrollment.class_id !== nextClassId || currentEnrollment.status !== 'enrolled') {
          hasEnrollmentChange = true;
        }
      } else {
        errors.push(`Class "${className}" must match exactly one class in the active academic year.`);
      }
    }

    if (existingStudent) {
      const compareField = (
        field: string,
        label: string,
        oldVal: string | null | undefined,
        newVal: string | null | undefined
      ) => {
        const o = oldVal ?? null;
        const n = newVal ?? null;
        if ((o ?? '') !== (n ?? '')) {
          changes.push({ field, label, oldValue: o, newValue: n });
        }
      };

      const resolvedFullName = fullName || existingStudent.full_name;
      const resolvedInitials = initialsRaw || existingStudent.name_with_initials;
      const resolvedCalling = callingNameRaw || existingStudent.calling_name;
      const resolvedDob = dob || existingStudent.dob;
      const resolvedAddress = addr || existingStudent.address;
      const resolvedGName = gName || existingStudent.guardian_name;
      const resolvedGRel = gRel || existingStudent.guardian_relation;
      const resolvedGOcc = gOcc || existingStudent.guardian_occupation;
      const resolvedPhone1 = phone1 || existingStudent.guardian_phone;
      const resolvedPhone2 = phone2 || existingStudent.guardian_phone_2;
      const resolvedEmail = email || existingStudent.guardian_email;

      compareField('full_name', 'Full Name', existingStudent.full_name, resolvedFullName);
      compareField('name_with_initials', 'Name with Initials', existingStudent.name_with_initials, resolvedInitials);
      compareField('calling_name', 'Calling Name', existingStudent.calling_name, resolvedCalling);
      compareField('dob', 'Date of Birth', existingStudent.dob, resolvedDob);
      if (nextGender) compareField('gender', 'Gender', existingStudent.gender, nextGender);
      compareField('address', 'Address', existingStudent.address, resolvedAddress);
      compareField('guardian_name', 'Guardian Name', existingStudent.guardian_name, resolvedGName);
      compareField('guardian_relation', 'Guardian Relation', existingStudent.guardian_relation, resolvedGRel);
      compareField('guardian_occupation', 'Guardian Occupation', existingStudent.guardian_occupation, resolvedGOcc);
      compareField('guardian_phone', 'Phone 1', existingStudent.guardian_phone, resolvedPhone1);
      compareField('guardian_phone_2', 'Phone 2', existingStudent.guardian_phone_2, resolvedPhone2);
      compareField('guardian_email', 'Email', existingStudent.guardian_email, resolvedEmail);
      if (nextStatus) {
        compareField('status', 'Status', existingStudent.status, nextStatus);
        if (nextStatus !== existingStudent.status) {
          hasEnrollmentChange = true;
        }
      }
      if (className && nextClassId && nextClassName !== (currentEnrollment?.class_name ?? null)) {
        changes.push({
          field: 'class_id',
          label: 'Class Placement',
          oldValue: currentEnrollment?.class_name ?? 'Unassigned',
          newValue: nextClassName
        });
      }

      if (errors.length === 0 && changes.length === 0) {
        warnings.push('No field changes detected compared to current record.');
      }
    }

    const isValid = errors.length === 0;
    if (isValid) {
      validCount++;
      if (hasEnrollmentChange) enrollmentChangeCount++;
      if (changes.length === 0) unchangedCount++;
    } else {
      errorCount++;
    }

    preview.push({
      index: i + 1,
      mode: 'update',
      data: {
        admission_no: adm,
        full_name: fullName || existingStudent?.full_name || '',
        name_with_initials: initialsRaw || existingStudent?.name_with_initials || null,
        calling_name: callingNameRaw || existingStudent?.calling_name || null,
        dob: dob || existingStudent?.dob || null,
        gender: nextGender,
        address: addr || existingStudent?.address || null,
        guardian_name: gName || existingStudent?.guardian_name || null,
        guardian_relation: gRel || existingStudent?.guardian_relation || null,
        guardian_occupation: gOcc || existingStudent?.guardian_occupation || null,
        guardian_phone: phone1 || existingStudent?.guardian_phone || null,
        guardian_phone_2: phone2 || existingStudent?.guardian_phone_2 || null,
        guardian_email: email || existingStudent?.guardian_email || null,
        status: nextStatus,
        class_id: nextClassId,
        class_name: nextClassName
      },
      rawRow: row,
      errors,
      warnings,
      changes,
      hasEnrollmentChange,
      isValid,
      existingStudentId: existingStudent?.id
    });
  }

  const previewHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        importMode,
        academicYearId: currentYear.id,
        rows: preview.map((p) => ({ idx: p.index, data: p.data, isValid: p.isValid }))
      })
    )
    .digest('hex')
    .slice(0, 16);

  return {
    importMode,
    errorPolicy,
    academicYear: currentYear,
    totalRows: rawRows.length,
    validCount,
    duplicateCount,
    errorCount,
    warningCount,
    enrollmentChangeCount,
    unchangedCount,
    requiresDuplicateReview: false,
    requiresEnrollmentConfirmation: importMode === 'update' && enrollmentChangeCount > 0,
    previewHash,
    errorCsv: buildImportErrorCsv(preview),
    preview
  };
}

export function commitStudentImport(params: {
  actor: AuthUser;
  ipAddress: string;
  rows?: any[];
  csvText?: string;
  importMode?: ImportMode;
  errorPolicy?: ImportErrorPolicy;
  confirmPotentialDuplicates?: boolean;
  confirmEnrollmentChanges?: boolean;
  idempotencyKey?: string;
  isLegacyCaller?: boolean;
}) {
  ensureStudentImportBatchTable(db);

  const trimmedKey = params.idempotencyKey ? String(params.idempotencyKey).trim().slice(0, 128) : null;
  if (trimmedKey) {
    const prior = db
      .prepare('SELECT id, imported_count, updated_count, skipped_count, created_at FROM student_import_batches WHERE idempotency_key = ?')
      .get(trimmedKey) as any;
    if (prior) {
      throw new StudentBulkError(
        409,
        `This import batch was already committed (Batch #${prior.id} at ${prior.created_at}). Duplicate submission blocked.`,
        'DUPLICATE_SUBMISSION',
        { batchId: prior.id }
      );
    }
  }

  const evaluation = evaluateStudentImport({
    rows: params.rows,
    csvText: params.csvText,
    importMode: params.importMode,
    errorPolicy: params.errorPolicy
  });

  if (evaluation.errorPolicy === 'reject_all' && evaluation.errorCount > 0) {
    throw new StudentBulkError(
      400,
      `Import aborted: ${evaluation.errorCount} row(s) contain validation errors under 'reject_all' policy. Fix errors or explicitly select partial import ('valid_only').`,
      'IMPORT_REJECTED_WITH_ERRORS',
      {
        validCount: evaluation.validCount,
        errorCount: evaluation.errorCount,
        duplicateCount: evaluation.duplicateCount,
        errorCsv: evaluation.errorCsv,
        preview: evaluation.preview
      }
    );
  }

  if (evaluation.validCount === 0) {
    throw new StudentBulkError(400, 'No valid student rows to import.', 'NO_VALID_ROWS', {
      validCount: evaluation.validCount,
      errorCount: evaluation.errorCount,
      errorCsv: evaluation.errorCsv,
      preview: evaluation.preview
    });
  }

  if (
    evaluation.requiresEnrollmentConfirmation &&
    !params.confirmEnrollmentChanges
  ) {
    throw new StudentBulkError(
      400,
      `Update includes ${evaluation.enrollmentChangeCount} class or enrollment status change(s). Explicit confirmation is required before committing.`,
      'ENROLLMENT_CONFIRMATION_REQUIRED',
      {
        enrollmentChangeCount: evaluation.enrollmentChangeCount,
        preview: evaluation.preview
      }
    );
  }

  const affectedClassIds = new Set<number>();
  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = evaluation.errorCount;
  let batchId: number | null = null;

  try {
    db.exec('BEGIN IMMEDIATE;');

    if (trimmedKey) {
      const priorInTx = db
        .prepare('SELECT id FROM student_import_batches WHERE idempotency_key = ?')
        .get(trimmedKey) as { id: number } | undefined;
      if (priorInTx) {
        throw new StudentBulkError(
          409,
          `This import batch was already committed (Batch #${priorInTx.id}).`,
          'DUPLICATE_SUBMISSION'
        );
      }
    }

    if (evaluation.importMode === 'create') {
      const studentInsert = db.prepare(`
        INSERT INTO students (
          admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
          guardian_name, guardian_relation, guardian_occupation, guardian_phone, guardian_phone_2, guardian_email,
          status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const enrollInsert = db.prepare(`
        INSERT INTO enrollments (student_id, class_id, academic_year_id, status)
        VALUES (?, ?, ?, 'enrolled')
      `);

      for (const item of evaluation.preview) {
        if (!item.isValid) continue;
        const resIns = studentInsert.run(
          item.data.admission_no,
          item.data.full_name,
          item.data.name_with_initials,
          item.data.calling_name || item.data.full_name.split(' ')[0],
          item.data.dob,
          item.data.gender,
          item.data.address,
          item.data.guardian_name,
          item.data.guardian_relation || 'Father',
          item.data.guardian_occupation,
          item.data.guardian_phone,
          item.data.guardian_phone_2,
          item.data.guardian_email,
          item.data.status || 'Active'
        );
        const studentId = Number(resIns.lastInsertRowid);
        if (item.data.class_id) {
          enrollInsert.run(studentId, item.data.class_id, evaluation.academicYear.id);
          affectedClassIds.add(item.data.class_id);
        }
        importedCount++;
      }
    } else {
      const studentUpdate = db.prepare(`
        UPDATE students SET
          full_name = ?,
          name_with_initials = ?,
          calling_name = ?,
          dob = ?,
          gender = ?,
          address = ?,
          guardian_name = ?,
          guardian_relation = ?,
          guardian_occupation = ?,
          guardian_phone = ?,
          guardian_phone_2 = ?,
          guardian_email = ?,
          status = ?,
          updated_at = datetime('now')
        WHERE id = ?
      `);

      for (const item of evaluation.preview) {
        if (!item.isValid || !item.existingStudentId) continue;
        if (item.changes.length === 0) {
          skippedCount++;
          continue;
        }

        const current = db.prepare('SELECT * FROM students WHERE id = ?').get(item.existingStudentId) as any;
        studentUpdate.run(
          item.data.full_name,
          item.data.name_with_initials,
          item.data.calling_name,
          item.data.dob,
          item.data.gender,
          item.data.address,
          item.data.guardian_name,
          item.data.guardian_relation,
          item.data.guardian_occupation,
          item.data.guardian_phone,
          item.data.guardian_phone_2,
          item.data.guardian_email,
          item.data.status,
          item.existingStudentId
        );

        const enrollment = db
          .prepare('SELECT id, class_id, status FROM enrollments WHERE student_id = ? AND academic_year_id = ?')
          .get(item.existingStudentId, evaluation.academicYear.id) as
          | { id: number; class_id: number; status: string }
          | undefined;

        const oldClassId = enrollment?.class_id;
        const targetClassId = item.data.class_id;

        if (targetClassId && (!enrollment || targetClassId !== oldClassId || enrollment.status !== 'enrolled')) {
          if (enrollment) {
            db.prepare("UPDATE enrollments SET class_id = ?, status = 'enrolled' WHERE id = ?").run(
              targetClassId,
              enrollment.id
            );
            if (oldClassId && oldClassId !== targetClassId) {
              db.prepare(
                `UPDATE student_subject_enrollments SET enrollment_status = 'transferred'
                 WHERE student_id = ? AND academic_year_id = ? AND class_id = ?
                   AND enrollment_status IN ('provisional_unverified', 'confirmed')`
              ).run(item.existingStudentId, evaluation.academicYear.id, oldClassId);
              affectedClassIds.add(oldClassId);
            }
          } else {
            db.prepare(
              "INSERT INTO enrollments (student_id, class_id, academic_year_id, status) VALUES (?, ?, ?, 'enrolled')"
            ).run(item.existingStudentId, targetClassId, evaluation.academicYear.id);
          }
          affectedClassIds.add(targetClassId);
        } else if (
          oldClassId &&
          (item.data.gender !== current.gender || item.data.status !== current.status)
        ) {
          affectedClassIds.add(oldClassId);
        }

        updatedCount++;
      }
    }

    for (const classId of affectedClassIds) {
      recalculateClassRollNumbers(db, classId, evaluation.academicYear.id);
    }

    const batchRes = db
      .prepare(
        `INSERT INTO student_import_batches (
          idempotency_key, import_mode, error_policy, academic_year_id,
          actor_staff_id, actor_username, total_rows, valid_count,
          imported_count, updated_count, skipped_count, warning_count,
          affected_classes_json, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trimmedKey,
        evaluation.importMode,
        evaluation.errorPolicy,
        evaluation.academicYear.id,
        params.actor.id,
        params.actor.username,
        evaluation.totalRows,
        evaluation.validCount,
        importedCount,
        updatedCount,
        skippedCount,
        evaluation.warningCount,
        JSON.stringify(Array.from(affectedClassIds)),
        JSON.stringify({
          previewHash: evaluation.previewHash,
          enrollmentChangeCount: evaluation.enrollmentChangeCount,
          confirmPotentialDuplicates: Boolean(params.confirmPotentialDuplicates),
          confirmEnrollmentChanges: Boolean(params.confirmEnrollmentChanges)
        })
      );

    batchId = Number(batchRes.lastInsertRowid);

    logAuditTx(
      db,
      params.actor.id,
      params.actor.username,
      'STUDENT_CSV_IMPORT',
      'students',
      batchId,
      {
        batchId,
        importMode: evaluation.importMode,
        errorPolicy: evaluation.errorPolicy,
        importedCount,
        updatedCount,
        skippedCount,
        warningCount: evaluation.warningCount,
        totalRows: evaluation.totalRows,
        affectedClasses: Array.from(affectedClassIds)
      },
      params.ipAddress
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK;');
    } catch {}
    if (err instanceof StudentBulkError) throw err;
    throw new StudentBulkError(500, err.message || 'CSV import transaction failed.', 'IMPORT_TRANSACTION_FAILED');
  }

  return {
    success: true,
    batchId,
    importMode: evaluation.importMode,
    errorPolicy: evaluation.errorPolicy,
    importedCount,
    updatedCount,
    skippedCount,
    totalRows: evaluation.totalRows,
    affectedClasses: Array.from(affectedClassIds),
    errorCsv: evaluation.errorCsv
  };
}

export function getStudentImportTemplateCsv(mode: ImportMode = 'create'): string {
  if (mode === 'update') {
    const headers = [
      'index_no',
      'full_name',
      'name_with_initials',
      'dob',
      'gender',
      'address',
      'class_name',
      'guardian_name',
      'guardian_relation',
      'guardian_occupation',
      'phone_1',
      'phone_2',
      'email',
      'status'
    ];
    const sampleRows = [
      ['16001', '', '', '', '', 'No 88 New Beach Rd Kattankudy', '', '', '', 'Senior Engineer', '0771234567', '', '', 'Active'],
      ['00125', 'Fathima Zahra Careem', 'F.Z. Careem', '', '', '', 'Grade 8-A', '', '', '', '', '', '', '']
    ];
    return buildCsvDocument(headers, sampleRows);
  }

  const headers = [
    'index_no',
    'full_name',
    'name_with_initials',
    'dob',
    'gender',
    'address',
    'class_name',
    'guardian_name',
    'guardian_relation',
    'guardian_occupation',
    'phone_1',
    'phone_2',
    'email'
  ];
  const sampleRows = [
    [
      '00125',
      'Mohamed Rinas Shihab',
      'M.R. Shihab',
      '2012-05-15',
      'Male',
      'No 45 Beach Rd Kattankudy',
      'Grade 6-A',
      'Mohamed Shihab',
      'Father',
      'Businessman',
      '0771234567',
      '0652245678',
      'shihab@example.com'
    ],
    [
      '16088',
      'Fathima Zahra Careem',
      'F.Z. Careem',
      '2012-08-20',
      'Female',
      'No 12 Station Rd Kattankudy',
      'Grade 6-A',
      'Abdul Careem',
      'Father',
      'Teacher',
      '0777654321',
      '',
      'careem@example.com'
    ]
  ];
  return buildCsvDocument(headers, sampleRows);
}

export function listStudentImportBatches(limit: number = 25) {
  ensureStudentImportBatchTable(db);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  return db
    .prepare(
      `SELECT id, idempotency_key, import_mode, error_policy, academic_year_id,
              actor_staff_id, actor_username, total_rows, valid_count,
              imported_count, updated_count, skipped_count, warning_count,
              affected_classes_json, summary_json, created_at
       FROM student_import_batches
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit);
}
