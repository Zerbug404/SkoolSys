import { Router } from 'express';
import { db } from '../db/database.js';
import { requireAuth, requireRole, getUserAssignments, isAdminRole, canAccessStudent, canAccessClass } from '../middleware/auth.js';
import { logAudit, logAuditTx } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import { recalculateClassRollNumbers, recalculateAllClasses } from '../services/rollNumberService.js';
import { getActiveStaffAuthorizations, doesBandCoverGrade } from '../services/academicAuthorizationService.js';
import {
  StudentBulkError,
  buildStudentsExportCsv,
  commitStudentImport,
  evaluateStudentImport,
  getStudentExportCapability,
  getStudentImportTemplateCsv,
  getStudentRegistryIntegrityCheck,
  listStudentImportBatches
} from '../services/studentBulkService.js';

const router = Router();

const currentYearQuery = 'SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 2';

function currentAcademicYear() {
  const years = db.prepare(currentYearQuery).all() as Array<{ id: number }>;
  return years.length === 1 ? years[0] : undefined;
}

function validBirthDate(value: unknown): value is string {
  return typeof value === 'string' && isValidCivilDate(value) && value <= getColomboCivilDate();
}

function validPhone(value: string) {
  const digits = value.replace(/\D/g, '');
  return /^\+?[\d ()-]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
}

// List Students with Search and Filters
router.get('/', requireAuth, (req, res) => {
  const { q, grade, classId, status, unassigned, missingData } = req.query;
  const user = req.user!;
  const currentYear = currentAcademicYear();

  let sql = `
    SELECT s.*, c.id as class_id, c.name as class_name, c.grade, e.roll_number,
           ay.name as academic_year
    FROM students s
    LEFT JOIN enrollments e ON s.id = e.student_id AND e.status = 'enrolled' AND e.academic_year_id = ?
    LEFT JOIN classes c ON e.class_id = c.id AND e.academic_year_id = c.academic_year_id
    LEFT JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE 1=1
  `;
  const params: any[] = [currentYear?.id ?? null];

  // Role Scoping: Non-admins only see students in their assigned classes / authorized bands
  if (!isAdminRole(user.role)) {
    const assignments = getUserAssignments(user.id);
    const accessibleClassIds = new Set<number>(assignments.assignedClassIds.map(Number));

    if (currentYear) {
      const activeAuths = getActiveStaffAuthorizations(user.id, currentYear.id).filter((a) =>
        ['principal', 'vice_principal_academic', 'section_head'].includes(a.auth_role)
      );
      if (activeAuths.length > 0 || assignments.sectionHeadSectionIds.length > 0) {
        const yearClasses = db
          .prepare('SELECT id, grade, section_id FROM classes WHERE academic_year_id = ?')
          .all(currentYear.id) as Array<{ id: number; grade: number; section_id: number | null }>;
        for (const cls of yearClasses) {
          if (cls.section_id && assignments.sectionHeadSectionIds.includes(Number(cls.section_id))) {
            accessibleClassIds.add(Number(cls.id));
          }
          if (activeAuths.some((a) => doesBandCoverGrade(a.grade_band, cls.grade))) {
            accessibleClassIds.add(Number(cls.id));
          }
        }
      }
    }

    const classIdList = Array.from(accessibleClassIds);
    if (classIdList.length > 0) {
      const placeholders = classIdList.map(() => '?').join(',');
      sql += ` AND c.id IN (${placeholders})`;
      params.push(...classIdList);
    } else {
      sql += ` AND 1=0`; // No assigned classes
    }

    // If teacher explicitly requested a classId, verify authorization
    if (classId && !accessibleClassIds.has(Number(classId))) {
      res.status(403).json({ error: 'Access denied. You are not assigned to this class.' });
      return;
    }
  }

  // Filters
  if (q && typeof q === 'string') {
    const searchPattern = `%${q.trim()}%`;
    sql += ` AND (s.admission_no LIKE ? OR s.full_name LIKE ? OR s.name_with_initials LIKE ? OR s.calling_name LIKE ? OR s.guardian_phone LIKE ? OR s.guardian_name LIKE ?)`;
    params.push(searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern);
  }

  if (grade) {
    sql += ` AND c.grade = ?`;
    params.push(Number(grade));
  }

  if (classId) {
    sql += ` AND c.id = ?`;
    params.push(Number(classId));
  }

  if (status) {
    sql += ` AND s.status = ?`;
    params.push(status);
  }

  if (unassigned === '1' || unassigned === 'true') {
    sql += ` AND s.status = 'Active' AND e.id IS NULL`;
  }

  if (missingData === '1' || missingData === 'true') {
    sql += ` AND s.status = 'Active' AND (
      TRIM(COALESCE(s.name_with_initials, '')) = '' OR
      TRIM(COALESCE(s.address, '')) = '' OR
      TRIM(COALESCE(s.guardian_phone, '')) = '' OR
      (e.id IS NOT NULL AND e.roll_number IS NULL)
    )`;
  }

  sql += ` ORDER BY c.grade ASC, c.name ASC, e.roll_number ASC, s.admission_no ASC`;

  const students = db.prepare(sql).all(...params);
  res.json({ students, count: students.length });
});

// Export Capability Check for Current User
router.get('/export-capabilities', requireAuth, (req, res) => {
  const currentYear = currentAcademicYear();
  const cap = getStudentExportCapability(req.user!, currentYear?.id);
  res.json({
    canExportFull: cap.canExportFull,
    canExportBasicRoster: cap.canExportBasicRoster,
    roleSummary: cap.roleSummary
  });
});

// Registry Integrity Check (Admin / Principal / Section Head)
router.get('/integrity-check', requireAuth, (req, res) => {
  try {
    const report = getStudentRegistryIntegrityCheck(req.user!);
    res.json(report);
  } catch (err: any) {
    if (err instanceof StudentBulkError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to run student registry integrity check.' });
  }
});

// Download CSV Import Template (Admin / Super Admin only)
router.get('/import-template', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const mode = req.query.mode === 'update' ? 'update' : 'create';
  const csv = getStudentImportTemplateCsv(mode);
  const filename =
    mode === 'update'
      ? 'skoolsys_students_update_template.csv'
      : 'skoolsys_students_import_template.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.status(200).send(csv);
});

// Import Batch History (Admin / Super Admin only)
router.get('/import-batches', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 25;
  const batches = listStudentImportBatches(limit);
  res.json({ batches });
});

// Bulk CSV Export (RBAC Enforced + Audited)
router.get('/export', requireAuth, (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const grade =
      req.query.grade !== undefined && String(req.query.grade).trim() !== ''
        ? Number(req.query.grade)
        : undefined;
    const classId =
      req.query.classId !== undefined && String(req.query.classId).trim() !== ''
        ? Number(req.query.classId)
        : undefined;
    const status =
      typeof req.query.status === 'string' && req.query.status.trim() !== ''
        ? req.query.status.trim()
        : undefined;
    const scope = typeof req.query.scope === 'string' ? req.query.scope : undefined;
    const format = typeof req.query.format === 'string' ? req.query.format : undefined;

    if (grade !== undefined && (!Number.isInteger(grade) || grade < 6 || grade > 13)) {
      res.status(400).json({ error: 'Invalid grade filter (expected 6–13).', code: 'INVALID_GRADE_FILTER' });
      return;
    }

    const result = buildStudentsExportCsv({
      user: req.user!,
      q,
      grade,
      classId,
      status,
      scope,
      format
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'STUDENT_CSV_EXPORT',
      'students',
      null,
      {
        exportScope: result.exportScope,
        exportFormat: result.exportFormat,
        exportedCount: result.exportedCount,
        filters: { q: q || null, grade: grade ?? null, classId: classId ?? null, status: status ?? null }
      },
      req.ip
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.status(200).send(result.csv);
  } catch (err: any) {
    if (err instanceof StudentBulkError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to export students CSV.' });
  }
});

// Get Single Student Detail
router.get('/:id', requireAuth, (req, res) => {
  const studentId = Number(req.params.id);

  const student = db.prepare(`
    SELECT s.*, c.id as class_id, c.name as class_name, c.grade,
           e.roll_number, ay.name as academic_year,
           u.full_name as class_teacher_name
    FROM students s
    LEFT JOIN enrollments e ON s.id = e.student_id AND e.status = 'enrolled' AND e.academic_year_id = ?
    LEFT JOIN classes c ON e.class_id = c.id AND e.academic_year_id = c.academic_year_id
    LEFT JOIN staff u ON c.class_teacher_id = u.id
    LEFT JOIN academic_years ay ON e.academic_year_id = ay.id
    WHERE s.id = ?
  `).get(currentAcademicYear()?.id ?? null, studentId) as any;

  if (!student) {
    res.status(404).json({ error: 'Student not found.' });
    return;
  }

  // Record-level permission check: non-admin staff can only view students in their authorized scope
  if (!canAccessStudent(req.user!, studentId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to teach this student.' });
    return;
  }

  // Attendance stats for student
  const attendanceStats = db.prepare(`
    SELECT 
      COUNT(CASE WHEN ar.status <> 'needs_review' THEN 1 END) as total_days,
      COUNT(CASE WHEN ar.status = 'present' THEN 1 END) as present_days,
      COUNT(CASE WHEN ar.status = 'absent' THEN 1 END) as absent_days,
      COUNT(CASE WHEN ar.status = 'late' THEN 1 END) as late_days,
      COUNT(CASE WHEN ar.status = 'excused' THEN 1 END) as excused_days,
      COUNT(CASE WHEN ar.status = 'needs_review' THEN 1 END) as needs_review_days
    FROM effective_daily_attendance ar JOIN attendance_sessions sess ON sess.id = ar.session_id
    WHERE ar.student_id = ? AND sess.status = 'submitted'
  `).get(studentId) as any;

  const total = Number(attendanceStats?.total_days || 0);
  const present = Number(attendanceStats?.present_days || 0);
  const attendedDays = present + Number(attendanceStats?.late_days || 0);
  const attendanceRate = total > 0 ? Math.round((attendedDays / total) * 100) : null;

  // Detailed attendance logs for student across the academic year
  const attendanceHistory = db.prepare(`
    SELECT ar.status, CASE WHEN ar.status <> 'needs_review' THEN ar.remarks END as remarks,
      sess.date, CASE WHEN ar.status <> 'needs_review' THEN c.name END as class_name
    FROM effective_daily_attendance ar
    JOIN attendance_sessions sess ON ar.session_id = sess.id
    JOIN classes c ON sess.class_id = c.id
    WHERE ar.student_id = ? AND sess.status = 'submitted'
    ORDER BY sess.date DESC
  `).all(studentId);

  res.json({
    student,
    attendance: {
      ...attendanceStats,
      attended_days: attendedDays,
      attendanceRate,
      history: attendanceHistory
    }
  });
});


// Create Student (Admin, Super Admin, Sectional Head, and assigned Teacher)
router.post('/', requireAuth, requireRole(['admin', 'super_admin', 'section_head', 'teacher']), (req, res) => {
  const {
    admission_no,
    full_name,
    name_with_initials,
    dob,
    gender,
    address,
    guardian_name,
    guardian_relation,
    guardian_occupation,
    guardian_phone,
    guardian_phone_2,
    guardian_email,
    class_id
  } = req.body;

  // 1. Validate 5-digit Index Number
  const trimmedIndex = String(admission_no || '').trim();
  if (!/^\d{5}$/.test(trimmedIndex)) {
    res.status(400).json({ error: 'Index Number must be exactly 5 digits (e.g. 16087).' });
    return;
  }

  // 2. Validate Gender: Strictly Male or Female only
  const normGender = String(gender || '').trim().toLowerCase();
  if (normGender !== 'male' && normGender !== 'female') {
    res.status(400).json({ error: 'Gender must be strictly Male or Female.' });
    return;
  }
  const cleanGender = normGender === 'female' ? 'Female' : 'Male';

  // 3. Validate Required Fields
  if (!full_name?.trim() || !name_with_initials?.trim() || !dob || !address?.trim() || !class_id || !guardian_name?.trim() || !guardian_phone?.trim()) {
    res.status(400).json({ error: 'Missing required student or guardian fields.' });
    return;
  }
  if (!validBirthDate(dob)) {
    res.status(400).json({ error: 'Enter a valid date of birth in YYYY-MM-DD format.' });
    return;
  }

  // 4. Check Unique Index Number (and Name + Index No duplicate blocking; DOB duplication is allowed)
  const existing = db.prepare('SELECT id, full_name FROM students WHERE admission_no = ?').get(trimmedIndex) as
    | { id: number; full_name: string }
    | undefined;
  if (existing) {
    const sameName = existing.full_name.trim().toLowerCase() === full_name.trim().toLowerCase();
    res.status(400).json({
      error: sameName
        ? `Duplicate student: "${existing.full_name}" with Index Number ${trimmedIndex} already exists.`
        : `Index Number ${trimmedIndex} is already assigned to ${existing.full_name}.`
    });
    return;
  }

  const currentYear = currentAcademicYear();
  if (!currentYear) {
    res.status(409).json({ error: 'Exactly one active academic year is required.' });
    return;
  }

  const targetClassId = Number(class_id);
  if (!Number.isInteger(targetClassId) || targetClassId <= 0) {
    res.status(400).json({ error: 'Valid class_id is required.' });
    return;
  }
  const targetClass = db.prepare('SELECT academic_year_id FROM classes WHERE id = ?').get(targetClassId);
  if (!targetClass) {
    res.status(404).json({ error: `Class with ID ${targetClassId} does not exist.` });
    return;
  }
  if (targetClass.academic_year_id !== currentYear.id) {
    res.status(400).json({ error: 'The selected class is outside the active academic year.' });
    return;
  }
  if (!isAdminRole(req.user!.role) && !canAccessClass(req.user!, targetClassId)) {
    res.status(403).json({ error: 'Access denied. You can only add students to your assigned classes or sections.' });
    return;
  }

  let newStudentId: number;
  let assignedRoll: number | undefined;

  try {
    db.exec('BEGIN IMMEDIATE;');

    const insertStudent = db.prepare(`
      INSERT INTO students (
        admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
        guardian_name, guardian_relation, guardian_occupation, guardian_phone, guardian_phone_2, guardian_email,
        status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active')
    `);

    const result = insertStudent.run(
      trimmedIndex,
      full_name.trim(),
      name_with_initials.trim(),
      name_with_initials.trim().split(' ').pop() || full_name.split(' ')[0],
      dob,
      cleanGender,
      address.trim(),
      guardian_name.trim(),
      guardian_relation?.trim() || 'Parent',
      guardian_occupation?.trim() || null,
      guardian_phone.trim(),
      guardian_phone_2?.trim() || null,
      guardian_email?.trim() || null
    );

    newStudentId = Number(result.lastInsertRowid);

    // Enroll in class
    db.prepare(`
      INSERT INTO enrollments (student_id, class_id, academic_year_id, status)
      VALUES (?, ?, ?, 'enrolled')
    `).run(newStudentId, targetClassId, currentYear.id);

    // Automatically compute and assign roll numbers (Boys then Girls by Index No)
    recalculateClassRollNumbers(db, targetClassId, currentYear.id);

    // Query assigned roll number
    assignedRoll = (
      db
        .prepare('SELECT roll_number FROM enrollments WHERE student_id = ? AND academic_year_id = ?')
        .get(newStudentId, currentYear.id) as { roll_number: number } | undefined
    )?.roll_number;

    db.exec('COMMIT;');
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to create student record.' });
    return;
  }

  logAudit(
    req.user!.id,
    req.user!.username,
    'STUDENT_CREATE',
    'students',
    newStudentId,
    { admission_no: trimmedIndex, full_name, class_id: targetClassId, roll_number: assignedRoll },
    req.ip
  );

  res.status(201).json({ success: true, studentId: newStudentId, roll_number: assignedRoll });
});

// Update Student (Admin, Super Admin, Sectional Head, and assigned Teacher)
router.put('/:id', requireAuth, requireRole(['admin', 'super_admin', 'section_head', 'teacher']), (req, res) => {
  const studentId = Number(req.params.id);
  const {
    admission_no,
    full_name,
    name_with_initials,
    dob,
    gender,
    address,
    guardian_name,
    guardian_relation,
    guardian_occupation,
    guardian_phone,
    guardian_phone_2,
    guardian_email,
    status,
    class_id
  } = req.body;

  const current = db.prepare('SELECT * FROM students WHERE id = ?').get(studentId) as any;
  if (!current) {
    res.status(404).json({ error: 'Student not found.' });
    return;
  }
  if (!isAdminRole(req.user!.role) && !canAccessStudent(req.user!, studentId)) {
    res.status(403).json({ error: 'Access denied. You can only edit students in your assigned classes or sections.' });
    return;
  }
  if (dob !== undefined && dob !== current.dob && !validBirthDate(dob)) {
    res.status(400).json({ error: 'Enter a valid date of birth in YYYY-MM-DD format.' });
    return;
  }
  const currentYear = currentAcademicYear();
  const classProvided = class_id !== undefined && class_id !== null && class_id !== '';
  const targetClassId = classProvided ? Number(class_id) : null;
  if (classProvided && (!currentYear || !Number.isSafeInteger(targetClassId) ||
      !db.prepare('SELECT 1 FROM classes WHERE id = ? AND academic_year_id = ?').get(targetClassId, currentYear.id))) {
    res.status(400).json({ error: 'Select a valid class in the active academic year.' });
    return;
  }
  if (!isAdminRole(req.user!.role) && targetClassId && !canAccessClass(req.user!, targetClassId)) {
    res.status(403).json({ error: 'Access denied. You cannot assign a student to a class outside your assigned scope.' });
    return;
  }

  // Validate index number if changed
  let newIndex = current.admission_no;
  if (admission_no && String(admission_no).trim() !== current.admission_no) {
    const trimmed = String(admission_no).trim();
    if (!/^\d{5}$/.test(trimmed)) {
      res.status(400).json({ error: 'Index Number must be exactly 5 digits (e.g. 16087).' });
      return;
    }
    const dup = db.prepare('SELECT id FROM students WHERE admission_no = ? AND id != ?').get(trimmed, studentId);
    if (dup) {
      res.status(400).json({ error: `Index Number ${trimmed} is already assigned to another student.` });
      return;
    }
    newIndex = trimmed;
  }

  let cleanGender = current.gender;
  if (gender) {
    const gLower = String(gender).trim().toLowerCase();
    if (gLower !== 'male' && gLower !== 'female') {
      res.status(400).json({ error: 'Gender must be strictly Male or Female.' });
      return;
    }
    cleanGender = gLower === 'female' ? 'Female' : 'Male';
  }

  const updateStmt = db.prepare(`
    UPDATE students SET
      admission_no = ?,
      full_name = ?,
      name_with_initials = ?,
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

  try {
    db.exec('BEGIN IMMEDIATE;');
    updateStmt.run(
    newIndex,
    full_name?.trim() || current.full_name,
    name_with_initials?.trim() || current.name_with_initials || current.calling_name || current.full_name,
    dob || current.dob,
    cleanGender,
    address !== undefined ? address : current.address,
    guardian_name?.trim() || current.guardian_name,
    guardian_relation?.trim() || current.guardian_relation,
    guardian_occupation !== undefined ? guardian_occupation : current.guardian_occupation,
    guardian_phone?.trim() || current.guardian_phone,
    guardian_phone_2 !== undefined ? guardian_phone_2 : current.guardian_phone_2,
    guardian_email !== undefined ? guardian_email : current.guardian_email,
    status || current.status,
    studentId
    );

    if (currentYear) {
      const enrollment = db.prepare('SELECT id, class_id, status FROM enrollments WHERE student_id = ? AND academic_year_id = ?')
        .get(studentId, currentYear.id) as { id: number; class_id: number; status: string } | undefined;
      const oldClassId = enrollment?.class_id;
      if (targetClassId && (!enrollment || targetClassId !== oldClassId || enrollment.status !== 'enrolled')) {
        if (enrollment) {
          db.prepare("UPDATE enrollments SET class_id = ?, status = 'enrolled' WHERE id = ?").run(targetClassId, enrollment.id);
          if (oldClassId && oldClassId !== targetClassId) {
            db.prepare(`UPDATE student_subject_enrollments SET enrollment_status = 'transferred'
              WHERE student_id = ? AND academic_year_id = ? AND class_id = ?
                AND enrollment_status IN ('provisional_unverified', 'confirmed')`)
              .run(studentId, currentYear.id, oldClassId);
            recalculateClassRollNumbers(db, oldClassId, currentYear.id);
          }
        } else {
          db.prepare('INSERT INTO enrollments (student_id, class_id, academic_year_id, status) VALUES (?, ?, ?, ?)')
            .run(studentId, targetClassId, currentYear.id, 'enrolled');
        }
        recalculateClassRollNumbers(db, targetClassId, currentYear.id);
      } else if (oldClassId && (cleanGender !== current.gender || newIndex !== current.admission_no || (status && status !== current.status))) {
        recalculateClassRollNumbers(db, oldClassId, currentYear.id);
      }
    }
    logAuditTx(db, req.user!.id, req.user!.username, 'STUDENT_UPDATE', 'students', studentId,
      { fields: Object.keys(req.body), class_id: targetClassId }, req.ip);
    db.exec('COMMIT;');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK;');
    console.error('Student update transaction failed:', err);
    res.status(500).json({ error: 'Unable to save the student update. No changes were saved.' });
    return;
  }

  res.json({ success: true, message: 'Student record updated successfully.' });
});

// CSV Import & Validation Endpoint (Create & Update modes, reject_all & valid_only policies)
router.post('/import-csv', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const {
    rows,
    csvText,
    execute,
    importMode,
    errorPolicy,
    confirmPotentialDuplicates,
    confirmEnrollmentChanges,
    idempotencyKey
  } = req.body || {};

  // Preserve backward compatibility for legacy `{ rows, execute }` callers
  const isLegacyCaller =
    importMode === undefined &&
    csvText === undefined &&
    errorPolicy === undefined &&
    idempotencyKey === undefined;

  const resolvedMode = importMode === 'update' ? 'update' : 'create';
  const resolvedPolicy =
    errorPolicy === 'valid_only' || errorPolicy === 'reject_all'
      ? errorPolicy
      : isLegacyCaller
        ? 'valid_only'
        : 'reject_all';

  try {
    if (execute) {
      const committed = commitStudentImport({
        actor: req.user!,
        ipAddress: req.ip || '127.0.0.1',
        rows,
        csvText,
        importMode: resolvedMode,
        errorPolicy: resolvedPolicy,
        confirmPotentialDuplicates: Boolean(confirmPotentialDuplicates),
        confirmEnrollmentChanges: Boolean(confirmEnrollmentChanges),
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
        isLegacyCaller
      });
      res.json(committed);
      return;
    }

    const evaluation = evaluateStudentImport({
      rows,
      csvText,
      importMode: resolvedMode,
      errorPolicy: resolvedPolicy
    });
    res.json(evaluation);
  } catch (err: any) {
    if (err instanceof StudentBulkError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.details || {})
      });
      return;
    }
    res.status(500).json({ error: err.message || 'CSV import failed.' });
  }
});

// Resequence Roll Numbers for a Class or School-wide
router.post('/recalculate-rolls', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const { class_id } = req.body;
  const currentYear = db.prepare('SELECT id FROM academic_years WHERE is_current = 1').get() as { id: number };

  if (!currentYear) {
    res.status(500).json({ error: 'No active academic year found.' });
    return;
  }

  if (class_id) {
    const result = recalculateClassRollNumbers(db, Number(class_id), currentYear.id);
    res.json({ success: true, ...result });
  } else {
    const result = recalculateAllClasses(db, currentYear.id);
    res.json({ success: true, ...result });
  }
});

export default router;
