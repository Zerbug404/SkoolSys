import { db, ensureStaffImportBatchTable, ensureStaffProfileMetaColumns } from '../db/database.js';
import { AuthUser, SystemRole, getUserAssignments, isAdminRole } from '../middleware/auth.js';
import { getActiveStaffAuthorizations, doesBandCoverGrade } from './academicAuthorizationService.js';
import {
  StaffServiceError,
  assertCanManageTargetAccount,
  ensureStaffProfileTx,
  getEnrichedStaffRecord
} from './staffService.js';
import { buildCsvDocument, parseCsvWithMeta } from '../utils/csv.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import { logAuditTx } from '../utils/audit.js';

export type StaffImportMode = 'create' | 'update';
export type StaffImportErrorPolicy = 'reject_all' | 'valid_only';
export type StaffExportScope = 'full' | 'basic_roster';
export type StaffExportFormat = 'registry' | 'import_template';

export const MAX_STAFF_IMPORT_ROWS = 1000;
const STAFF_DIRECTORY_ROLES: SystemRole[] = ['admin', 'section_head', 'teacher'];

export class StaffBulkError extends Error {
  status: number;
  code: string;
  details?: any;

  constructor(status: number, message: string, code: string, details?: any) {
    super(message);
    this.name = 'StaffBulkError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function normalizeStaffImportRole(rawRole: string): SystemRole | 'super_admin' {
  const r = rawRole.trim().toLowerCase();
  if (r === 'super_admin' || r === 'superadmin') return 'super_admin';
  if (r === 'admin' || r === 'principal') return 'admin';
  if (['section_head', 'section_head_junior', 'section_head_senior', 'vp_academic', 'sectional_head', 'sectional head'].includes(r)) {
    return 'section_head';
  }
  return 'teacher';
}

function validPhone(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return /^\+?[\d ()-]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
}

function validEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validCivilDateNotFuture(value: string): boolean {
  return isValidCivilDate(value) && value <= getColomboCivilDate();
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

function parseStaffActiveStatus(raw: string): { valid: boolean; isActive?: number; label?: string } {
  const s = raw.trim().toLowerCase();
  if (!s) return { valid: true };
  if (['active', 'verified', '1', 'true', 'yes'].includes(s)) {
    return { valid: true, isActive: 1, label: 'Active' };
  }
  if (['inactive', 'suspended', 'deactivated', '0', 'false', 'no'].includes(s)) {
    return { valid: true, isActive: 0, label: 'Inactive' };
  }
  return { valid: false };
}

export interface StaffExportCapability {
  canExportFull: boolean;
  canExportBasicRoster: boolean;
  allowedSectionIds: number[] | 'all';
  roleSummary: string;
}

export function getStaffExportCapability(user: AuthUser): StaffExportCapability {
  if (isAdminRole(user.role)) {
    return {
      canExportFull: true,
      canExportBasicRoster: true,
      allowedSectionIds: 'all',
      roleSummary: user.role
    };
  }

  const currentYear = db.prepare('SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1').get() as
    | { id: number }
    | undefined;
  const activeAuths = currentYear ? getActiveStaffAuthorizations(user.id, currentYear.id) : [];

  const isPrincipal = activeAuths.some((a) => a.auth_role === 'principal');
  if (isPrincipal) {
    return {
      canExportFull: true,
      canExportBasicRoster: true,
      allowedSectionIds: 'all',
      roleSummary: 'principal'
    };
  }

  const assignments = getUserAssignments(user.id);
  const sectionIds = new Set<number>(assignments.sectionHeadSectionIds.map(Number));

  const sectionAuths = activeAuths.filter(
    (a) => a.auth_role === 'section_head' || a.auth_role === 'vice_principal_academic'
  );
  if (sectionAuths.length > 0 && currentYear) {
    const classesWithSections = db
      .prepare('SELECT DISTINCT grade, section_id FROM classes WHERE academic_year_id = ? AND section_id IS NOT NULL')
      .all(currentYear.id) as Array<{ grade: number; section_id: number }>;
    for (const c of classesWithSections) {
      if (sectionAuths.some((a) => doesBandCoverGrade(a.grade_band, c.grade))) {
        sectionIds.add(Number(c.section_id));
      }
    }
  }

  if (user.role === 'section_head' || sectionIds.size > 0 || sectionAuths.length > 0) {
    return {
      canExportFull: false,
      canExportBasicRoster: true,
      allowedSectionIds: Array.from(sectionIds),
      roleSummary: 'section_head'
    };
  }

  return {
    canExportFull: false,
    canExportBasicRoster: false,
    allowedSectionIds: [],
    roleSummary: user.role
  };
}

export function buildStaffExportCsv(params: {
  user: AuthUser;
  search?: string;
  role?: string;
  status?: string;
  sectionId?: number;
  scope?: string;
  format?: string;
}): {
  csv: string;
  filename: string;
  exportedCount: number;
  exportScope: StaffExportScope;
  exportFormat: StaffExportFormat;
} {
  ensureStaffProfileMetaColumns(db);
  const capability = getStaffExportCapability(params.user);

  if (!capability.canExportFull && !capability.canExportBasicRoster) {
    throw new StaffBulkError(
      403,
      'Access denied. Only Administrators, Principals, or Section Heads may export staff records.',
      'STAFF_EXPORT_FORBIDDEN'
    );
  }

  const requestedScope: StaffExportScope =
    params.scope === 'basic_roster'
      ? 'basic_roster'
      : params.scope === 'full'
        ? 'full'
        : capability.canExportFull
          ? 'full'
          : 'basic_roster';

  if (requestedScope === 'full' && !capability.canExportFull) {
    throw new StaffBulkError(
      403,
      'Access denied. Full staff directory export requires Admin, Super Admin, or Principal authorization.',
      'STAFF_FULL_EXPORT_FORBIDDEN'
    );
  }

  const requestedFormat: StaffExportFormat =
    params.format === 'import_template' ? 'import_template' : 'registry';

  if (requestedFormat === 'import_template' && requestedScope !== 'full') {
    throw new StaffBulkError(
      403,
      'Access denied. Import-compatible staff CSV export requires full directory export privileges.',
      'STAFF_IMPORT_FORMAT_FORBIDDEN'
    );
  }

  if (params.sectionId !== undefined) {
    if (!Number.isInteger(params.sectionId) || params.sectionId <= 0) {
      throw new StaffBulkError(400, 'Invalid sectionId filter.', 'INVALID_SECTION_FILTER');
    }
    if (
      capability.allowedSectionIds !== 'all' &&
      !capability.allowedSectionIds.includes(params.sectionId)
    ) {
      throw new StaffBulkError(
        403,
        'Access denied. You are not authorized to export staff for this section.',
        'SECTION_EXPORT_FORBIDDEN'
      );
    }
  }

  const allowedRolesSql =
    requestedScope === 'basic_roster' && capability.allowedSectionIds !== 'all'
      ? "('section_head', 'teacher')"
      : "('admin', 'section_head', 'teacher')";

  let query = `
    SELECT DISTINCT s.id, s.full_name
    FROM staff s
    LEFT JOIN staff_profiles sp ON s.id = sp.user_id
    WHERE s.role IN ${allowedRolesSql}
      AND s.is_quarantined = 0
  `;
  const sqlParams: any[] = [];

  if (capability.allowedSectionIds !== 'all') {
    const targetSections =
      params.sectionId !== undefined ? [params.sectionId] : capability.allowedSectionIds;
    if (targetSections.length === 0) {
      query += ' AND 1=0';
    } else {
      const placeholders = targetSections.map(() => '?').join(',');
      query += `
        AND (
          EXISTS (SELECT 1 FROM section_head_assignments sha WHERE sha.user_id = s.id AND sha.section_id IN (${placeholders}))
          OR EXISTS (SELECT 1 FROM classes c WHERE c.class_teacher_id = s.id AND c.section_id IN (${placeholders}))
          OR EXISTS (
            SELECT 1 FROM teacher_assignments ta
            JOIN classes c ON ta.class_id = c.id
            WHERE ta.teacher_id = s.id AND c.section_id IN (${placeholders})
          )
        )
      `;
      sqlParams.push(...targetSections, ...targetSections, ...targetSections);
    }
  } else if (params.sectionId !== undefined) {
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
    sqlParams.push(params.sectionId, params.sectionId, params.sectionId);
  }

  if (params.role && params.role !== 'all') {
    query += ' AND s.role = ?';
    sqlParams.push(params.role);
  }

  if (params.status && params.status !== 'all') {
    if (params.status === 'active' || params.status === 'verified') {
      query += ' AND s.is_active = 1';
    } else if (params.status === 'inactive' || params.status === 'suspended') {
      query += ' AND s.is_active = 0';
    }
  }

  if (params.search && params.search.trim()) {
    const term = `%${params.search.trim().toLowerCase()}%`;
    query += ` AND (
      LOWER(s.full_name) LIKE ? OR
      LOWER(COALESCE(s.contact_email, '')) LIKE ? OR
      LOWER(COALESCE(sp.staff_id, '')) LIKE ? OR
      LOWER(COALESCE(sp.phone_number, '')) LIKE ?
    )`;
    sqlParams.push(term, term, term, term);
  }

  query += ' ORDER BY s.full_name ASC';

  const ids = db.prepare(query).all(...sqlParams) as Array<{ id: number }>;
  const staffRecords = ids
    .map((r) => getEnrichedStaffRecord(Number(r.id)))
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const dateStamp = getColomboCivilDate();

  if (requestedScope === 'basic_roster') {
    const headers = [
      'Staff ID',
      'Full Name',
      'Role',
      'Designation',
      'Contact Email',
      'Phone Number',
      'Assigned Classes',
      'Assigned Sections',
      'Status'
    ];
    const rows = staffRecords.map((st) => [
      st.staff_id || '',
      st.full_name || '',
      st.role || '',
      st.designation || '',
      st.contact_email || '',
      st.phone_number || '',
      (st.assigned_classes || []).map((c: any) => c.name).join('; '),
      (st.assigned_sections || []).map((s: any) => s.name).join('; '),
      st.is_active ? 'Active' : 'Inactive'
    ]);
    return {
      csv: buildCsvDocument(headers, rows),
      filename: `skoolsys-staff-roster-${dateStamp}.csv`,
      exportedCount: staffRecords.length,
      exportScope: 'basic_roster',
      exportFormat: 'registry'
    };
  }

  if (requestedFormat === 'import_template') {
    const headers = [
      'full_name',
      'staff_id',
      'email',
      'phone_number',
      'role',
      'description',
      'designation',
      'qualifications',
      'joined_date',
      'date_of_birth',
      'address',
      'emergency_contact_name',
      'emergency_contact_phone',
      'status'
    ];
    const rows = staffRecords.map((st) => [
      st.full_name || '',
      st.staff_id || '',
      st.contact_email || '',
      st.phone_number || '',
      st.role || 'teacher',
      st.description || '',
      st.designation || '',
      st.qualifications || '',
      st.joined_date || '',
      st.date_of_birth || '',
      st.address || '',
      st.emergency_contact_name || '',
      st.emergency_contact_phone || '',
      st.is_active ? 'active' : 'inactive'
    ]);
    return {
      csv: buildCsvDocument(headers, rows),
      filename: `skoolsys-staff-import-ready-${dateStamp}.csv`,
      exportedCount: staffRecords.length,
      exportScope: 'full',
      exportFormat: 'import_template'
    };
  }

  const headers = [
    'Staff ID',
    'Full Name',
    'Role',
    'Status',
    'Contact Email',
    'Phone Number',
    'Designation',
    'Qualifications',
    'Joined Date',
    'Date of Birth',
    'Address',
    'Emergency Contact Name',
    'Emergency Contact Phone',
    'Description',
    'Assigned Classes',
    'Assigned Sections',
    'Linked Accounts'
  ];
  const rows = staffRecords.map((st) => [
    st.staff_id || '',
    st.full_name || '',
    st.role || '',
    st.is_active ? 'Active' : 'Inactive',
    st.contact_email || '',
    st.phone_number || '',
    st.designation || '',
    st.qualifications || '',
    st.joined_date || '',
    st.date_of_birth || '',
    st.address || '',
    st.emergency_contact_name || '',
    st.emergency_contact_phone || '',
    st.description || '',
    (st.assigned_classes || []).map((c: any) => c.name).join('; '),
    (st.assigned_sections || []).map((s: any) => s.name).join('; '),
    st.linked_accounts_count ?? 0
  ]);

  return {
    csv: buildCsvDocument(headers, rows),
    filename: `skoolsys-staff-directory-${dateStamp}.csv`,
    exportedCount: staffRecords.length,
    exportScope: 'full',
    exportFormat: 'registry'
  };
}

export function getStaffImportTemplateCsv(mode: StaffImportMode = 'create'): string {
  if (mode === 'update') {
    const headers = [
      'staff_id',
      'full_name',
      'email',
      'phone_number',
      'role',
      'description',
      'designation',
      'qualifications',
      'joined_date',
      'date_of_birth',
      'address',
      'emergency_contact_name',
      'emergency_contact_phone',
      'status'
    ];
    const rows = [
      [
        'STF-006',
        '',
        '',
        '+94 77 201 9999',
        '',
        '',
        'Senior English Coordinator',
        'B.A. (Hons), PGDE',
        '',
        '',
        'No 18 Main St, Kattankudy',
        '',
        '',
        'active'
      ]
    ];
    return buildCsvDocument(headers, rows);
  }

  // Keep leading 6 canonical column names first for backward compatibility with existing tests
  const headers = [
    'full_name',
    'staff_id',
    'email',
    'phone_number',
    'role',
    'description',
    'designation',
    'qualifications',
    'joined_date',
    'date_of_birth',
    'address',
    'emergency_contact_name',
    'emergency_contact_phone'
  ];
  const rows = [
    [
      'M. I. Mohamed Rifas',
      'STF-101',
      'rifas@kcc.lk',
      '+94 77 111 2233',
      'teacher',
      'Senior Mathematics & Class Teacher',
      'Teacher of Mathematics',
      'B.Sc. Mathematics, PGDE',
      '2022-01-10',
      '1990-04-12',
      'No 14 Beach Rd, Kattankudy',
      'M. I. Fareena',
      '+94 77 111 0000'
    ],
    [
      'A. L. Fathima Rizna',
      'STF-102',
      'rizna@kcc.lk',
      '+94 77 222 3344',
      'section_head',
      'Secondary Section 1 Head',
      'Sectional Head (Grades 6-9)',
      'M.Ed., B.A.',
      '2018-05-02',
      '1985-08-21',
      'No 29 Station Rd, Kattankudy',
      'A. L. Careem',
      '+94 77 222 0000'
    ],
    [
      'S. H. Ahmad Farhan',
      'STF-103',
      '',
      '+94 77 333 4455',
      'teacher',
      'Science Class Teacher (no email yet)',
      'Teacher of Science',
      'B.Sc. Biological Science',
      '2024-02-01',
      '1995-11-03',
      'No 7 Mosque Rd, Kattankudy',
      'S. H. Haleema',
      '+94 77 333 0000'
    ]
  ];
  const headerLine = headers.join(',');
  const dataLines = rows.map((row) =>
    row.map((cell) => `"${String(cell ?? '').trim().replace(/"/g, '""')}"`).join(',')
  );
  return `\uFEFF${[headerLine, ...dataLines].join('\r\n')}\r\n`;
}

export interface StaffImportChange {
  field: string;
  label: string;
  oldValue: string | null;
  newValue: string | null;
}

export interface StaffImportPreviewItem {
  rowNumber: number;
  mode: StaffImportMode;
  full_name: string;
  staff_id: string;
  email: string | null;
  phone_number: string | null;
  description: string | null;
  designation: string | null;
  qualifications: string | null;
  joined_date: string | null;
  date_of_birth: string | null;
  address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  role: SystemRole;
  is_active: number;
  status: 'valid' | 'duplicate' | 'invalid';
  error?: string;
  errors: string[];
  changes: StaffImportChange[];
  hasGovernanceChange: boolean;
  existingStaffId?: number;
  rawRow: Record<string, any>;
}

export interface StaffImportEvaluation {
  importMode: StaffImportMode;
  errorPolicy: StaffImportErrorPolicy;
  totalRows: number;
  validCount: number;
  duplicateCount: number;
  invalidCount: number;
  errorCount: number;
  governanceChangeCount: number;
  unchangedCount: number;
  requiresGovernanceConfirmation: boolean;
  errorCsv: string | null;
  preview: StaffImportPreviewItem[];
}

function buildStaffImportErrorCsv(preview: StaffImportPreviewItem[]): string | null {
  const failed = preview.filter((p) => p.status !== 'valid');
  if (failed.length === 0) return null;

  const headers = [
    'Row',
    'Status',
    'Errors',
    'full_name',
    'staff_id',
    'email',
    'phone_number',
    'role',
    'description',
    'designation',
    'qualifications',
    'joined_date',
    'date_of_birth',
    'address',
    'emergency_contact_name',
    'emergency_contact_phone',
    'status'
  ];

  const rows = failed.map((item) => [
    item.rowNumber,
    item.status,
    item.errors.join(' | '),
    item.full_name || getField(item.rawRow, ['full_name', 'name', 'Full Name']),
    item.staff_id || getField(item.rawRow, ['staff_id', 'username', 'id', 'Staff ID']),
    item.email || getField(item.rawRow, ['email', 'contact_email', 'Email', 'Contact Email']),
    item.phone_number || getField(item.rawRow, ['phone_number', 'phone', 'Phone Number']),
    getField(item.rawRow, ['role', 'Role']) || item.role,
    item.description || getField(item.rawRow, ['description', 'Description']),
    item.designation || getField(item.rawRow, ['designation', 'Designation']),
    item.qualifications || getField(item.rawRow, ['qualifications', 'Qualifications']),
    item.joined_date || getField(item.rawRow, ['joined_date', 'Joined Date']),
    item.date_of_birth || getField(item.rawRow, ['date_of_birth', 'dob', 'Date of Birth']),
    item.address || getField(item.rawRow, ['address', 'Address']),
    item.emergency_contact_name || getField(item.rawRow, ['emergency_contact_name', 'Emergency Contact Name']),
    item.emergency_contact_phone || getField(item.rawRow, ['emergency_contact_phone', 'Emergency Contact Phone']),
    getField(item.rawRow, ['status', 'Status'])
  ]);

  const headerLine = headers.join(',');
  const dataLines = rows.map((row) =>
    row.map((cell) => `"${String(cell ?? '').trim().replace(/"/g, '""')}"`).join(',')
  );
  return `\uFEFF${[headerLine, ...dataLines].join('\r\n')}\r\n`;
}

export function evaluateStaffImport(params: {
  csvData: string;
  actor: AuthUser;
  importMode?: StaffImportMode;
  errorPolicy?: StaffImportErrorPolicy;
}): StaffImportEvaluation {
  ensureStaffProfileMetaColumns(db);
  const importMode: StaffImportMode = params.importMode === 'update' ? 'update' : 'create';
  const errorPolicy: StaffImportErrorPolicy = params.errorPolicy === 'valid_only' ? 'valid_only' : 'reject_all';

  if (!params.csvData || typeof params.csvData !== 'string') {
    throw new StaffBulkError(400, 'Valid csvData text is required.', 'MISSING_CSV');
  }

  const parsed = parseCsvWithMeta(params.csvData);
  const rows = parsed.rows;
  if (rows.length === 0) {
    throw new StaffBulkError(400, 'CSV file contains no data rows.', 'EMPTY_CSV');
  }
  if (rows.length > MAX_STAFF_IMPORT_ROWS) {
    throw new StaffBulkError(
      400,
      `Import batch exceeds maximum limit of ${MAX_STAFF_IMPORT_ROWS} rows per upload.`,
      'BATCH_TOO_LARGE'
    );
  }

  const preview: StaffImportPreviewItem[] = [];
  const seenStaffIds = new Set<string>();
  const seenEmails = new Set<string>();

  let validCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;
  let governanceChangeCount = 0;
  let unchangedCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 1;

    const fullNameRaw = getField(row, ['full_name', 'name', 'Full Name']);
    const emailRaw = getField(row, ['email', 'contact_email', 'Email', 'Contact Email']);
    const staffIdRaw = getField(row, ['staff_id', 'username', 'id', 'Staff ID']);
    const phoneRaw = getField(row, ['phone_number', 'phone', 'Phone Number']);
    const descriptionRaw = getField(row, ['description', 'Description']);
    const designationRaw = getField(row, ['designation', 'Designation']);
    const qualificationsRaw = getField(row, ['qualifications', 'Qualifications']);
    const joinedDateRaw = getField(row, ['joined_date', 'Joined Date']);
    const dobRaw = getField(row, ['date_of_birth', 'dob', 'Date of Birth']);
    const addressRaw = getField(row, ['address', 'Address']);
    const emergencyNameRaw = getField(row, ['emergency_contact_name', 'Emergency Contact Name']);
    const emergencyPhoneRaw = getField(row, ['emergency_contact_phone', 'Emergency Contact Phone']);
    const roleRaw = getField(row, ['role', 'Role']);
    const statusRaw = getField(row, ['status', 'Status']);
    const attemptedNewStaffId = getField(row, ['new_staff_id', 'New Staff ID']);

    const fullName = fullNameRaw.trim();
    const email = emailRaw.trim().toLowerCase();
    const derivedStaffId = (staffIdRaw.trim() || (importMode === 'create' && email ? email.split('@')[0] : '')).toUpperCase().trim();

    const errors: string[] = [];
    const changes: StaffImportChange[] = [];
    let statusType: 'valid' | 'duplicate' | 'invalid' = 'valid';

    if (attemptedNewStaffId && attemptedNewStaffId.toUpperCase() !== derivedStaffId) {
      errors.push('Permanent Staff ID identifiers cannot be modified via bulk import.');
      statusType = 'invalid';
    }

    if (importMode === 'create') {
      if (!fullName) {
        errors.push('Full name is required');
        statusType = 'invalid';
      }
      if (!derivedStaffId) {
        errors.push('Staff ID is required');
        statusType = 'invalid';
      }
      if (email && !validEmail(email)) {
        errors.push('Invalid email format');
        statusType = 'invalid';
      }
      if (phoneRaw && !validPhone(phoneRaw)) {
        errors.push('Invalid phone number (7-15 digits)');
        statusType = 'invalid';
      }
      if (emergencyPhoneRaw && !validPhone(emergencyPhoneRaw)) {
        errors.push('Invalid emergency contact phone');
        statusType = 'invalid';
      }
      if (joinedDateRaw && !validCivilDateNotFuture(joinedDateRaw)) {
        errors.push('Joined Date must be YYYY-MM-DD and not in the future');
        statusType = 'invalid';
      }
      if (dobRaw && !validCivilDateNotFuture(dobRaw)) {
        errors.push('Date of Birth must be YYYY-MM-DD and not in the future');
        statusType = 'invalid';
      }

      const normalizedCandidate = normalizeStaffImportRole(roleRaw || 'teacher');
      if (normalizedCandidate === 'super_admin') {
        errors.push('Super Admin accounts cannot be created via bulk CSV import.');
        statusType = 'invalid';
      }
      let role: SystemRole = normalizedCandidate === 'super_admin' ? 'teacher' : normalizedCandidate;
      if (role === 'admin' && params.actor.role !== 'super_admin') {
        role = 'teacher';
      }

      const parsedStatus = parseStaffActiveStatus(statusRaw);
      if (!parsedStatus.valid) {
        errors.push('Invalid status (use active or inactive)');
        statusType = 'invalid';
      }
      const isActive = parsedStatus.isActive ?? 1;

      if (errors.length === 0) {
        if (seenStaffIds.has(derivedStaffId) || (email && seenEmails.has(email))) {
          statusType = 'duplicate';
          errors.push('Duplicate record in CSV file');
        } else {
          const existingDb = db
            .prepare(
              `SELECT s.id, s.full_name
               FROM staff s
               LEFT JOIN staff_profiles sp ON s.id = sp.user_id
               WHERE LOWER(COALESCE(sp.staff_id, '')) = ?
                  OR (? != '' AND LOWER(COALESCE(s.contact_email, '')) = ?)`
            )
            .get(derivedStaffId.toLowerCase(), email, email) as any;

          if (existingDb) {
            statusType = 'duplicate';
            errors.push(`Already exists in database (${existingDb.full_name})`);
          }
        }
      }

      if (statusType === 'valid') {
        seenStaffIds.add(derivedStaffId);
        if (email) seenEmails.add(email);
        validCount++;
      } else if (statusType === 'duplicate') {
        duplicateCount++;
      } else {
        invalidCount++;
      }

      preview.push({
        rowNumber: rowNum,
        mode: 'create',
        full_name: fullName,
        staff_id: derivedStaffId,
        email: email || null,
        phone_number: phoneRaw || null,
        description: descriptionRaw || null,
        designation: designationRaw || null,
        qualifications: qualificationsRaw || null,
        joined_date: joinedDateRaw || null,
        date_of_birth: dobRaw || null,
        address: addressRaw || null,
        emergency_contact_name: emergencyNameRaw || null,
        emergency_contact_phone: emergencyPhoneRaw || null,
        role,
        is_active: isActive,
        status: statusType,
        error: errors[0],
        errors,
        changes: [],
        hasGovernanceChange: false,
        rawRow: row
      });
      continue;
    }

    // ==================== UPDATE MODE ====================
    if (!derivedStaffId) {
      errors.push('Staff ID is required to identify an existing staff member in Update mode.');
      statusType = 'invalid';
    }

    let existing: any = null;
    if (derivedStaffId) {
      if (seenStaffIds.has(derivedStaffId)) {
        statusType = 'duplicate';
        errors.push(`Staff ID ${derivedStaffId} appears multiple times in this CSV file.`);
      } else {
        seenStaffIds.add(derivedStaffId);
        existing = db
          .prepare(
            `SELECT s.*, sp.staff_id as profile_staff_id, sp.phone_number, sp.description,
                    sp.designation, sp.qualifications, sp.joined_date, sp.date_of_birth,
                    sp.address, sp.emergency_contact_name, sp.emergency_contact_phone
             FROM staff s
             JOIN staff_profiles sp ON s.id = sp.user_id
             WHERE LOWER(sp.staff_id) = LOWER(?) AND s.is_quarantined = 0`
          )
          .get(derivedStaffId) as any;

        if (!existing) {
          statusType = 'invalid';
          errors.push(`Unknown Staff ID "${derivedStaffId}". Update mode only modifies existing staff.`);
        } else if (existing.role === 'super_admin' || !STAFF_DIRECTORY_ROLES.includes(existing.role)) {
          statusType = 'invalid';
          errors.push(`Staff ID "${derivedStaffId}" cannot be modified via bulk directory import.`);
        }
      }
    }

    if (email && !validEmail(email)) {
      errors.push('Invalid email format');
      statusType = 'invalid';
    } else if (email && existing) {
      if (seenEmails.has(email)) {
        statusType = 'duplicate';
        errors.push(`Duplicate email "${email}" in CSV file.`);
      } else {
        seenEmails.add(email);
        const dupEmail = db
          .prepare('SELECT id, full_name FROM staff WHERE LOWER(COALESCE(contact_email, \'\')) = ? AND id != ?')
          .get(email, existing.id) as any;
        if (dupEmail) {
          statusType = 'duplicate';
          errors.push(`Email "${email}" is already assigned to ${dupEmail.full_name}`);
        }
      }
    }

    if (phoneRaw && !validPhone(phoneRaw)) {
      errors.push('Invalid phone number (7-15 digits)');
      statusType = 'invalid';
    }
    if (emergencyPhoneRaw && !validPhone(emergencyPhoneRaw)) {
      errors.push('Invalid emergency contact phone');
      statusType = 'invalid';
    }
    if (joinedDateRaw && !validCivilDateNotFuture(joinedDateRaw)) {
      errors.push('Joined Date must be YYYY-MM-DD and not in the future');
      statusType = 'invalid';
    }
    if (dobRaw && !validCivilDateNotFuture(dobRaw)) {
      errors.push('Date of Birth must be YYYY-MM-DD and not in the future');
      statusType = 'invalid';
    }

    let nextRole: SystemRole = (existing?.role as SystemRole) || 'teacher';
    if (roleRaw) {
      const normalizedCandidate = normalizeStaffImportRole(roleRaw);
      if (normalizedCandidate === 'super_admin') {
        errors.push('Cannot assign Super Admin role via bulk CSV import.');
        statusType = 'invalid';
      } else {
        nextRole = normalizedCandidate;
      }
    }

    const parsedStatus = parseStaffActiveStatus(statusRaw);
    if (!parsedStatus.valid) {
      errors.push('Invalid status (use active or inactive)');
      statusType = 'invalid';
    }
    const nextIsActive = parsedStatus.isActive ?? (existing ? Number(existing.is_active) : 1);

    let hasGovernanceChange = false;
    if (existing && errors.length === 0) {
      try {
        assertCanManageTargetAccount(
          params.actor,
          {
            id: existing.id,
            role: existing.role,
            account_status: existing.is_active === 1 ? 'verified' : 'suspended'
          },
          {
            nextRole,
            nextStatus: nextIsActive === 1 ? 'verified' : 'suspended'
          }
        );
      } catch (err: any) {
        statusType = 'invalid';
        errors.push(err.message || 'Not authorized to modify this staff member.');
      }
    }

    const resolvedFullName = fullName || existing?.full_name || '';
    const resolvedEmail = email || existing?.contact_email || null;
    const resolvedPhone = phoneRaw || existing?.phone_number || null;
    const resolvedDescription = descriptionRaw || existing?.description || null;
    const resolvedDesignation = designationRaw || existing?.designation || null;
    const resolvedQualifications = qualificationsRaw || existing?.qualifications || null;
    const resolvedJoinedDate = joinedDateRaw || existing?.joined_date || null;
    const resolvedDob = dobRaw || existing?.date_of_birth || null;
    const resolvedAddress = addressRaw || existing?.address || null;
    const resolvedEmergencyName = emergencyNameRaw || existing?.emergency_contact_name || null;
    const resolvedEmergencyPhone = emergencyPhoneRaw || existing?.emergency_contact_phone || null;

    if (existing && errors.length === 0) {
      const addDiff = (field: string, label: string, oldVal: any, newVal: any) => {
        const o = oldVal !== undefined && oldVal !== null ? String(oldVal) : null;
        const n = newVal !== undefined && newVal !== null ? String(newVal) : null;
        if ((o ?? '') !== (n ?? '')) {
          changes.push({ field, label, oldValue: o, newValue: n });
        }
      };

      addDiff('full_name', 'Full Name', existing.full_name, resolvedFullName);
      addDiff('contact_email', 'Email', existing.contact_email, resolvedEmail);
      addDiff('phone_number', 'Phone', existing.phone_number, resolvedPhone);
      addDiff('description', 'Description', existing.description, resolvedDescription);
      addDiff('designation', 'Designation', existing.designation, resolvedDesignation);
      addDiff('qualifications', 'Qualifications', existing.qualifications, resolvedQualifications);
      addDiff('joined_date', 'Joined Date', existing.joined_date, resolvedJoinedDate);
      addDiff('date_of_birth', 'Date of Birth', existing.date_of_birth, resolvedDob);
      addDiff('address', 'Address', existing.address, resolvedAddress);
      addDiff('emergency_contact_name', 'Emergency Name', existing.emergency_contact_name, resolvedEmergencyName);
      addDiff('emergency_contact_phone', 'Emergency Phone', existing.emergency_contact_phone, resolvedEmergencyPhone);
      addDiff('role', 'Role', existing.role, nextRole);
      addDiff('is_active', 'Status', existing.is_active ? 'active' : 'inactive', nextIsActive ? 'active' : 'inactive');

      if (nextRole !== existing.role || nextIsActive !== Number(existing.is_active)) {
        hasGovernanceChange = true;
      }
    }

    if (errors.length === 0) {
      statusType = 'valid';
      validCount++;
      if (hasGovernanceChange) governanceChangeCount++;
      if (changes.length === 0) unchangedCount++;
    } else if (statusType === 'duplicate') {
      duplicateCount++;
    } else {
      statusType = 'invalid';
      invalidCount++;
    }

    preview.push({
      rowNumber: rowNum,
      mode: 'update',
      full_name: resolvedFullName,
      staff_id: existing?.profile_staff_id || derivedStaffId,
      email: resolvedEmail,
      phone_number: resolvedPhone,
      description: resolvedDescription,
      designation: resolvedDesignation,
      qualifications: resolvedQualifications,
      joined_date: resolvedJoinedDate,
      date_of_birth: resolvedDob,
      address: resolvedAddress,
      emergency_contact_name: resolvedEmergencyName,
      emergency_contact_phone: resolvedEmergencyPhone,
      role: nextRole,
      is_active: nextIsActive,
      status: statusType,
      error: errors[0],
      errors,
      changes,
      hasGovernanceChange,
      existingStaffId: existing?.id,
      rawRow: row
    });
  }

  return {
    importMode,
    errorPolicy,
    totalRows: rows.length,
    validCount,
    duplicateCount,
    invalidCount,
    errorCount: duplicateCount + invalidCount,
    governanceChangeCount,
    unchangedCount,
    requiresGovernanceConfirmation: importMode === 'update' && governanceChangeCount > 0,
    errorCsv: buildStaffImportErrorCsv(preview),
    preview
  };
}

export function commitStaffImport(params: {
  csvData: string;
  actor: AuthUser;
  accountId: number;
  ipAddress: string;
  importMode?: StaffImportMode;
  errorPolicy?: StaffImportErrorPolicy;
  confirmGovernanceChanges?: boolean;
  idempotencyKey?: string;
  isLegacyCaller?: boolean;
}) {
  ensureStaffImportBatchTable(db);

  const trimmedKey = params.idempotencyKey ? String(params.idempotencyKey).trim().slice(0, 128) : null;
  if (trimmedKey) {
    const prior = db
      .prepare('SELECT id, created_at FROM staff_import_batches WHERE idempotency_key = ?')
      .get(trimmedKey) as { id: number; created_at: string } | undefined;
    if (prior) {
      throw new StaffBulkError(
        409,
        `This staff import batch was already committed (Batch #${prior.id} at ${prior.created_at}). Duplicate submission blocked.`,
        'DUPLICATE_SUBMISSION',
        { batchId: prior.id }
      );
    }
  }

  const evaluation = evaluateStaffImport({
    csvData: params.csvData,
    actor: params.actor,
    importMode: params.importMode,
    errorPolicy: params.errorPolicy
  });

  if (evaluation.errorPolicy === 'reject_all' && evaluation.errorCount > 0) {
    throw new StaffBulkError(
      400,
      `Staff import aborted: ${evaluation.errorCount} row(s) contain duplicates or validation errors under 'reject_all' policy.`,
      'STAFF_IMPORT_REJECTED_WITH_ERRORS',
      {
        validCount: evaluation.validCount,
        duplicateCount: evaluation.duplicateCount,
        invalidCount: evaluation.invalidCount,
        errorCount: evaluation.errorCount,
        errorCsv: evaluation.errorCsv,
        preview: evaluation.preview
      }
    );
  }

  const eligibleRows = evaluation.preview.filter((r) => r.status === 'valid');
  if (eligibleRows.length === 0) {
    throw new StaffBulkError(400, 'No valid, non-duplicate rows found to import.', 'NO_VALID_ROWS', {
      validCount: evaluation.validCount,
      duplicateCount: evaluation.duplicateCount,
      invalidCount: evaluation.invalidCount,
      errorCsv: evaluation.errorCsv,
      preview: evaluation.preview
    });
  }

  if (evaluation.requiresGovernanceConfirmation && !params.confirmGovernanceChanges) {
    throw new StaffBulkError(
      400,
      `Update includes ${evaluation.governanceChangeCount} staff role or active status change(s). Explicit confirmation is required before committing.`,
      'GOVERNANCE_CONFIRMATION_REQUIRED',
      {
        governanceChangeCount: evaluation.governanceChangeCount,
        preview: evaluation.preview
      }
    );
  }

  const importedIds: number[] = [];
  const updatedIds: number[] = [];
  let skippedCount = evaluation.errorCount;
  let batchId: number | null = null;

  try {
    db.exec('BEGIN IMMEDIATE;');

    if (trimmedKey) {
      const priorTx = db
        .prepare('SELECT id FROM staff_import_batches WHERE idempotency_key = ?')
        .get(trimmedKey) as { id: number } | undefined;
      if (priorTx) {
        throw new StaffBulkError(409, `This staff import batch was already committed (Batch #${priorTx.id}).`, 'DUPLICATE_SUBMISSION');
      }
    }

    if (evaluation.importMode === 'create') {
      const insertStaffStmt = db.prepare(`
        INSERT INTO staff (full_name, role, is_active, contact_email, is_quarantined)
        VALUES (?, ?, ?, ?, 0)
      `);

      for (const r of eligibleRows) {
        const sRes = insertStaffStmt.run(r.full_name, r.role, r.is_active, r.email || null);
        const newId = Number(sRes.lastInsertRowid);
        ensureStaffProfileTx(db, {
          userId: newId,
          staffId: r.staff_id,
          phoneNumber: r.phone_number,
          description: r.description,
          designation: r.designation,
          qualifications: r.qualifications,
          joinedDate: r.joined_date,
          dateOfBirth: r.date_of_birth,
          address: r.address,
          emergencyContactName: r.emergency_contact_name,
          emergencyContactPhone: r.emergency_contact_phone
        });
        importedIds.push(newId);
      }
    } else {
      const updateStaffStmt = db.prepare(`
        UPDATE staff SET
          full_name = ?,
          role = ?,
          is_active = ?,
          contact_email = ?,
          updated_at = datetime('now')
        WHERE id = ?
      `);

      for (const r of eligibleRows) {
        if (!r.existingStaffId) continue;
        if (r.changes.length === 0) {
          skippedCount++;
          continue;
        }

        const before = db.prepare('SELECT role, is_active, contact_email FROM staff WHERE id = ?').get(r.existingStaffId) as {
          role: string;
          is_active: number;
          contact_email: string | null;
        };

        updateStaffStmt.run(r.full_name, r.role, r.is_active, r.email, r.existingStaffId);

        ensureStaffProfileTx(db, {
          userId: r.existingStaffId,
          staffId: r.staff_id,
          phoneNumber: r.phone_number,
          description: r.description,
          designation: r.designation,
          qualifications: r.qualifications,
          joinedDate: r.joined_date,
          dateOfBirth: r.date_of_birth,
          address: r.address,
          emergencyContactName: r.emergency_contact_name,
          emergencyContactPhone: r.emergency_contact_phone
        });

        const shouldBumpToken =
          r.role !== before.role ||
          r.is_active !== Number(before.is_active) ||
          (r.email ?? null) !== (before.contact_email ?? null);

        if (shouldBumpToken) {
          db.prepare(
            `UPDATE user_accounts SET token_version = token_version + 1, updated_at = datetime('now')
             WHERE id IN (SELECT account_id FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL)`
          ).run(r.existingStaffId);
        }

        updatedIds.push(r.existingStaffId);
      }
    }

    const batchRes = db
      .prepare(
        `INSERT INTO staff_import_batches (
          idempotency_key, import_mode, error_policy, actor_staff_id, actor_username,
          total_rows, valid_count, imported_count, updated_count, skipped_count,
          duplicate_count, invalid_count, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trimmedKey,
        evaluation.importMode,
        evaluation.errorPolicy,
        params.actor.id,
        params.actor.username,
        evaluation.totalRows,
        evaluation.validCount,
        importedIds.length,
        updatedIds.length,
        skippedCount,
        evaluation.duplicateCount,
        evaluation.invalidCount,
        JSON.stringify({
          governanceChangeCount: evaluation.governanceChangeCount,
          confirmGovernanceChanges: Boolean(params.confirmGovernanceChanges)
        })
      );

    batchId = Number(batchRes.lastInsertRowid);

    logAuditTx(
      db,
      params.actor.id,
      params.actor.username,
      evaluation.importMode === 'update' ? 'STAFF_BULK_UPDATE' : 'STAFF_BULK_IMPORT',
      'staff',
      batchId,
      {
        batchId,
        importMode: evaluation.importMode,
        errorPolicy: evaluation.errorPolicy,
        importedCount: importedIds.length,
        updatedCount: updatedIds.length,
        skippedDuplicates: evaluation.duplicateCount,
        invalidRows: evaluation.invalidCount,
        totalRows: evaluation.totalRows,
        accountsCreated: 0
      },
      params.ipAddress,
      { actingAccountId: params.accountId, actingStaffId: params.actor.id }
    );

    db.exec('COMMIT;');
  } catch (err: any) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK;');
    } catch {}
    if (err instanceof StaffBulkError) throw err;
    throw new StaffBulkError(500, err.message || 'Failed to complete staff import transaction.', 'STAFF_IMPORT_FAILED');
  }

  return {
    success: true,
    batchId,
    importMode: evaluation.importMode,
    errorPolicy: evaluation.errorPolicy,
    importedCount: importedIds.length,
    updatedCount: updatedIds.length,
    skippedCount,
    importedIds,
    updatedIds,
    duplicateCount: evaluation.duplicateCount,
    invalidCount: evaluation.invalidCount,
    errorCsv: evaluation.errorCsv,
    message:
      evaluation.importMode === 'update'
        ? `Updated ${updatedIds.length} staff member(s) in the school directory.`
        : `Imported ${importedIds.length} staff member(s) into the school roster without login accounts.`
  };
}

export function listStaffImportBatches(limit: number = 25) {
  ensureStaffImportBatchTable(db);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  return db
    .prepare(
      `SELECT id, idempotency_key, import_mode, error_policy, actor_staff_id, actor_username,
              total_rows, valid_count, imported_count, updated_count, skipped_count,
              duplicate_count, invalid_count, summary_json, created_at
       FROM staff_import_batches
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit);
}
