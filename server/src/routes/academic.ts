import { Router } from 'express';
import { db } from '../db/database.js';
import {
  requireAuth,
  requireRole,
  canAccessClass,
  canAccessStudent,
  canAccessSection,
  getUserAssignments,
  isAdminRole
} from '../middleware/auth.js';
import { logAudit } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import {
  getStudentSubjectEnrollments,
  getClassSubjectEnrollments,
  enrollStudentInSubject,
  verifyStudentEnrollment,
  dropStudentEnrollment,
  EnrollmentCategory
} from '../services/studentEnrollmentService.js';
import { getActiveStaffAuthorizations } from '../services/academicAuthorizationService.js';
import { getEnrichedStaffRecord } from '../services/staffService.js';
import {
  StaffBulkError,
  buildStaffExportCsv,
  getStaffExportCapability
} from '../services/staffBulkService.js';

const router = Router();

function resolveClassYearScope(academicYearParam: unknown): number | null {
  if (academicYearParam === 'all') return null;
  if (academicYearParam !== undefined && String(academicYearParam).trim() !== '') {
    const parsed = Number(academicYearParam);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  const currentYear = db
    .prepare('SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1')
    .get() as { id: number } | undefined;
  return currentYear ? Number(currentYear.id) : null;
}

// Academic Years
router.get('/years', requireAuth, (req, res) => {
  const years = db.prepare('SELECT * FROM academic_years ORDER BY name DESC').all();
  res.json({ years });
});

// Academic Terms
router.get('/terms', requireAuth, (req, res) => {
  const { academic_year_id } = req.query;
  try {
    let query = 'SELECT * FROM academic_terms';
    const params: any[] = [];
    if (academic_year_id) {
      query += ' WHERE academic_year_id = ?';
      params.push(Number(academic_year_id));
    }
    query += ' ORDER BY term_number ASC';
    const terms = db.prepare(query).all(...params);
    res.json({ terms });
  } catch {
    res.json({ terms: [] });
  }
});

// Grades (6 to 13)
router.get('/grades', requireAuth, (req, res) => {
  const grades = [6, 7, 8, 9, 10, 11, 12, 13];
  res.json({ grades });
});

// Classes list
router.get('/classes', requireAuth, (req, res) => {
  const { grade, section_id, academic_year_id } = req.query;
  const scopedYearId = resolveClassYearScope(academic_year_id);

  let query = `
    SELECT c.*, sec.name as section_name,
      ay.name as academic_year_name,
      u.full_name as class_teacher_name,
      (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count
    FROM classes c
    LEFT JOIN sections sec ON c.section_id = sec.id
    LEFT JOIN academic_years ay ON c.academic_year_id = ay.id
    LEFT JOIN staff u ON c.class_teacher_id = u.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (scopedYearId !== null) {
    query += ' AND (c.academic_year_id = ? OR c.academic_year_id IS NULL)';
    params.push(scopedYearId);
  }

  if (grade) {
    query += ' AND c.grade = ?';
    params.push(Number(grade));
  }

  if (section_id) {
    query += ' AND c.section_id = ?';
    params.push(Number(section_id));
  }

  query += ' ORDER BY c.grade ASC, c.name ASC';

  const rawClasses = db.prepare(query).all(...params) as any[];
  const classes = isAdminRole(req.user!.role)
    ? rawClasses
    : rawClasses.filter((cls: any) => canAccessClass(req.user!, cls.id));

  // Also attach all assigned class teachers per class
  for (const cls of classes) {
    const teachers = db.prepare(`
      SELECT DISTINCT u.id, u.full_name, u.contact_email as email
      FROM teacher_assignments ta
      JOIN staff u ON ta.teacher_id = u.id
      WHERE ta.class_id = ? AND ta.assignment_type = 'class_teacher'
    `).all(cls.id) as any[];

    // Include primary class_teacher_id if not in list
    if (cls.class_teacher_id && !teachers.some((t: any) => t.id === cls.class_teacher_id)) {
      const primaryTeacher = db.prepare('SELECT id, full_name, contact_email as email FROM staff WHERE id = ?').get(cls.class_teacher_id) as any;
      if (primaryTeacher) teachers.unshift(primaryTeacher);
    }
    cls.class_teachers = teachers;
  }

  res.json({ classes });
});

// Class Roster
router.get('/classes/:id/roster', requireAuth, (req, res) => {
  const classId = Number(req.params.id);

  const classInfo = db.prepare(`
    SELECT c.*, u.full_name as class_teacher_name
    FROM classes c
    LEFT JOIN staff u ON c.class_teacher_id = u.id
    WHERE c.id = ?
  `).get(classId) as any;

  if (!classInfo) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  // Record-level permission check: teachers can only view rosters for their assigned classes
  if (!canAccessClass(req.user!, classId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to this class.' });
    return;
  }

  const students = db.prepare(`
    SELECT s.*, e.roll_number, e.status as enrollment_status
    FROM enrollments e
    JOIN students s ON e.student_id = s.id
    WHERE e.class_id = ? AND e.status = 'enrolled'
    ORDER BY e.roll_number ASC, s.admission_no ASC
  `).all(classId);

  res.json({
    class: classInfo,
    students
  });
});

// Subjects list
router.get('/subjects', requireAuth, (req, res) => {
  const { gradeLevel } = req.query;
  const catalog = db.prepare('SELECT * FROM subjects ORDER BY name ASC').all();
  const grade = Number(gradeLevel);
  const subjects = !gradeLevel ? catalog : catalog.filter(subject => {
    if (!Number.isInteger(grade) || grade < 6 || grade > 13) return false;
    const level = String(subject.grade_level).trim();
    if (level.toLowerCase() === 'all') return true;
    const range = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(level);
    return range && grade >= Number(range[1]) && grade <= Number(range[2] ?? range[1]);
  });
  res.json({ subjects });
});

// Class Subjects
router.get('/classes/:id/subjects', requireAuth, (req, res) => {
  const classId = Number(req.params.id);
  if (!classId || isNaN(classId)) {
    res.status(400).json({ error: 'Valid class ID is required.' });
    return;
  }

  if (!canAccessClass(req.user!, classId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to this class.' });
    return;
  }

  const subjects = db.prepare(`
    SELECT s.*, cs.id as class_subject_id
    FROM class_subjects cs
    JOIN subjects s ON cs.subject_id = s.id
    WHERE cs.class_id = ?
    ORDER BY s.category ASC, s.name ASC
  `).all(classId);

  res.json({ subjects });
});

// ============================================================================
// Class Management (Phase 2)
// ============================================================================

// 1. Create Class (Admin only)
router.post('/classes', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const { grade, name, class_teacher_id, section_id, academic_year_id } = req.body;

  if (grade === undefined || grade === null || !name || !String(name).trim()) {
    res.status(400).json({ error: 'Grade and Name are required.', code: 'VALIDATION_ERROR' });
    return;
  }

  const numGrade = Number(grade);
  if (isNaN(numGrade) || numGrade < 6 || numGrade > 13) {
    res.status(400).json({ error: 'Grade must be an integer between 6 and 13.', code: 'INVALID_GRADE' });
    return;
  }

  const cleanName = String(name).trim();

  // Resolve target academic year
  let targetYearId = academic_year_id ? Number(academic_year_id) : null;
  if (!targetYearId) {
    const currentYear = db.prepare('SELECT id FROM academic_years WHERE is_current = 1').get() as { id: number } | undefined;
    targetYearId = currentYear ? currentYear.id : null;
  }

  // Check duplicate class name in same grade and academic year
  const existingClass = db.prepare(`
    SELECT id FROM classes 
    WHERE grade = ? AND LOWER(name) = LOWER(?) AND (academic_year_id = ? OR (? IS NULL AND academic_year_id IS NULL))
  `).get(numGrade, cleanName, targetYearId, targetYearId) as any;

  if (existingClass) {
    res.status(400).json({
      error: `A class named "${cleanName}" already exists for Grade ${numGrade}.`,
      code: 'DUPLICATE_CLASS_NAME'
    });
    return;
  }

  // Validate section_id if provided
  let targetSectionId: number | null = null;
  if (section_id !== undefined && section_id !== null && section_id !== '') {
    targetSectionId = Number(section_id);
    if (isNaN(targetSectionId)) {
      res.status(400).json({ error: 'Invalid section_id.', code: 'INVALID_SECTION_ID' });
      return;
    }
    const secExists = db.prepare('SELECT id, name FROM sections WHERE id = ?').get(targetSectionId);
    if (!secExists) {
      res.status(400).json({ error: `Section with ID ${targetSectionId} does not exist.`, code: 'SECTION_NOT_FOUND' });
      return;
    }
  }

  // Validate class_teacher_id if provided
  let targetTeacherId: number | null = null;
  if (class_teacher_id !== undefined && class_teacher_id !== null && class_teacher_id !== '') {
    targetTeacherId = Number(class_teacher_id);
    if (isNaN(targetTeacherId)) {
      res.status(400).json({ error: 'Invalid class_teacher_id.', code: 'INVALID_TEACHER_ID' });
      return;
    }
    const teacherExists = db.prepare('SELECT id, full_name, is_active FROM staff WHERE id = ?').get(targetTeacherId) as any;
    if (!teacherExists || !teacherExists.is_active) {
      res.status(400).json({ error: 'Assigned teacher not found or is deactivated.', code: 'TEACHER_NOT_ACTIVE' });
      return;
    }
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const stmt = db.prepare(`
      INSERT INTO classes (grade, name, academic_year_id, class_teacher_id, section_id)
      VALUES (?, ?, ?, ?, ?)
    `);

    const result = stmt.run(numGrade, cleanName, targetYearId, targetTeacherId, targetSectionId);
    const classId = Number(result.lastInsertRowid);

    // If a class teacher was assigned, ensure entry in teacher_assignments table
    if (targetTeacherId) {
      db.prepare(`
        INSERT OR IGNORE INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id)
        VALUES (?, ?, 'class_teacher', ?)
      `).run(targetTeacherId, classId, targetYearId);
    }

    db.exec('COMMIT;');

    logAudit(
      req.user!.id,
      req.user!.username,
      'CLASS_CREATE',
      'classes',
      String(classId),
      { grade: numGrade, name: cleanName, sectionId: targetSectionId, classTeacherId: targetTeacherId },
      req.ip
    );

    const createdClass = db.prepare(`
      SELECT c.*, sec.name as section_name, u.full_name as class_teacher_name
      FROM classes c
      LEFT JOIN sections sec ON c.section_id = sec.id
      LEFT JOIN staff u ON c.class_teacher_id = u.id
      WHERE c.id = ?
    `).get(classId);

    res.status(201).json({ success: true, id: classId, class: createdClass });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to create class.' });
  }
});

// 2. Update Class (Admin only)
router.put('/classes/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const classId = Number(req.params.id);
  if (!classId || isNaN(classId)) {
    res.status(400).json({ error: 'Valid class ID is required.' });
    return;
  }

  const cls = db.prepare('SELECT * FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.', code: 'CLASS_NOT_FOUND' });
    return;
  }

  const { grade, name, class_teacher_id, section_id } = req.body;

  const numGrade = grade !== undefined ? Number(grade) : cls.grade;
  if (isNaN(numGrade) || numGrade < 6 || numGrade > 13) {
    res.status(400).json({ error: 'Grade must be an integer between 6 and 13.', code: 'INVALID_GRADE' });
    return;
  }

  const cleanName = name !== undefined ? String(name).trim() : cls.name;
  if (!cleanName) {
    res.status(400).json({ error: 'Class name cannot be empty.', code: 'VALIDATION_ERROR' });
    return;
  }

  // Check duplicate class name if name or grade changed
  if (cleanName.toLowerCase() !== cls.name.toLowerCase() || numGrade !== cls.grade) {
    const existing = db.prepare(`
      SELECT id FROM classes
      WHERE grade = ? AND LOWER(name) = LOWER(?) AND academic_year_id = ? AND id != ?
    `).get(numGrade, cleanName, cls.academic_year_id, classId);

    if (existing) {
      res.status(400).json({
        error: `A class named "${cleanName}" already exists for Grade ${numGrade}.`,
        code: 'DUPLICATE_CLASS_NAME'
      });
      return;
    }
  }

  // Validate section_id
  let targetSectionId: number | null = cls.section_id;
  if (section_id !== undefined) {
    if (section_id === null || section_id === '' || section_id === 0) {
      targetSectionId = null;
    } else {
      targetSectionId = Number(section_id);
      if (isNaN(targetSectionId)) {
        res.status(400).json({ error: 'Invalid section_id.', code: 'INVALID_SECTION_ID' });
        return;
      }
      const secExists = db.prepare('SELECT id FROM sections WHERE id = ?').get(targetSectionId);
      if (!secExists) {
        res.status(400).json({ error: `Section with ID ${targetSectionId} does not exist.`, code: 'SECTION_NOT_FOUND' });
        return;
      }
    }
  }

  // Validate class_teacher_id
  let targetTeacherId: number | null = cls.class_teacher_id;
  if (class_teacher_id !== undefined) {
    if (class_teacher_id === null || class_teacher_id === '' || class_teacher_id === 0) {
      targetTeacherId = null;
    } else {
      targetTeacherId = Number(class_teacher_id);
      if (isNaN(targetTeacherId)) {
        res.status(400).json({ error: 'Invalid class_teacher_id.', code: 'INVALID_TEACHER_ID' });
        return;
      }
      const teacherExists = db.prepare('SELECT id, full_name, is_active FROM staff WHERE id = ?').get(targetTeacherId) as any;
      if (!teacherExists || !teacherExists.is_active) {
        res.status(400).json({ error: 'Assigned teacher not found or is deactivated.', code: 'TEACHER_NOT_ACTIVE' });
        return;
      }
    }
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    db.prepare(`
      UPDATE classes SET
        grade = ?,
        name = ?,
        section_id = ?,
        class_teacher_id = ?
      WHERE id = ?
    `).run(numGrade, cleanName, targetSectionId, targetTeacherId, classId);

    // If class_teacher_id was updated to a new teacher, ensure entry in teacher_assignments
    if (targetTeacherId && targetTeacherId !== cls.class_teacher_id) {
      db.prepare(`
        INSERT OR IGNORE INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id)
        VALUES (?, ?, 'class_teacher', ?)
      `).run(targetTeacherId, classId, cls.academic_year_id);
    }

    db.exec('COMMIT;');

    logAudit(
      req.user!.id,
      req.user!.username,
      'CLASS_UPDATE',
      'classes',
      String(classId),
      {
        previous: { grade: cls.grade, name: cls.name, sectionId: cls.section_id, teacherId: cls.class_teacher_id },
        updated: { grade: numGrade, name: cleanName, sectionId: targetSectionId, teacherId: targetTeacherId }
      },
      req.ip
    );

    const updatedClass = db.prepare(`
      SELECT c.*, sec.name as section_name, u.full_name as class_teacher_name,
        (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled') as student_count
      FROM classes c
      LEFT JOIN sections sec ON c.section_id = sec.id
      LEFT JOIN staff u ON c.class_teacher_id = u.id
      WHERE c.id = ?
    `).get(classId);

    res.json({ success: true, message: `Class "${cleanName}" updated successfully.`, class: updatedClass });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to update class.' });
  }
});

// 3. Delete Class (Admin only, with strict safe deletion rules)
router.delete('/classes/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const classId = Number(req.params.id);
  if (!classId || isNaN(classId)) {
    res.status(400).json({ error: 'Valid class ID is required.' });
    return;
  }

  const cls = db.prepare('SELECT id, name, grade, section_id FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.', code: 'CLASS_NOT_FOUND' });
    return;
  }

  // Safe Deletion Rules: Check referential dependencies before permitting deletion
  // 1. Enrolled Students
  const enrollmentsCount = (db.prepare('SELECT COUNT(*) as count FROM enrollments WHERE class_id = ?').get(classId) as any)?.count || 0;
  if (enrollmentsCount > 0) {
    res.status(409).json({
      error: `Cannot delete class "${cls.name}": It has ${enrollmentsCount} enrolled student(s). Reassign or transfer students before deleting this class.`,
      code: 'CLASS_HAS_STUDENTS',
      count: enrollmentsCount
    });
    return;
  }

  // 2. Historical Attendance Registers
  const attendanceSessionsCount = (db.prepare('SELECT COUNT(*) as count FROM attendance_sessions WHERE class_id = ?').get(classId) as any)?.count || 0;
  if (attendanceSessionsCount > 0) {
    res.status(409).json({
      error: `Cannot delete class "${cls.name}": It has ${attendanceSessionsCount} historical attendance register(s). Classes with historical attendance records cannot be deleted to preserve audit integrity.`,
      code: 'CLASS_HAS_ATTENDANCE',
      count: attendanceSessionsCount
    });
    return;
  }

  // 3. Classroom Period Status Records
  const periodStatusesCount = (db.prepare('SELECT COUNT(*) as count FROM classroom_period_statuses WHERE class_id = ?').get(classId) as any)?.count || 0;
  if (periodStatusesCount > 0) {
    res.status(409).json({
      error: `Cannot delete class "${cls.name}": It has ${periodStatusesCount} recorded period teaching status(es). Historical monitoring records cannot be deleted.`,
      code: 'CLASS_HAS_PERIOD_STATUSES',
      count: periodStatusesCount
    });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    // Safely remove teacher assignments for this empty class
    db.prepare('DELETE FROM teacher_assignments WHERE class_id = ?').run(classId);

    // Safely remove class_subjects mappings for this empty class
    db.prepare('DELETE FROM class_subjects WHERE class_id = ?').run(classId);

    // Delete the class
    db.prepare('DELETE FROM classes WHERE id = ?').run(classId);

    db.exec('COMMIT;');

    logAudit(
      req.user!.id,
      req.user!.username,
      'CLASS_DELETE',
      'classes',
      String(classId),
      { className: cls.name, grade: cls.grade, sectionId: cls.section_id },
      req.ip
    );

    res.json({ success: true, message: `Class "${cls.name}" deleted successfully.` });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to delete class.' });
  }
});

// Create Subject (Admin)
router.post('/subjects', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const { code, name, category, grade_level } = req.body;
  if (!code || !String(code).trim() || !name || !String(name).trim()) {
    res.status(400).json({ error: 'Subject code and name are required.' });
    return;
  }

  const normalizedCode = String(code).trim().toUpperCase();
  const existing = db.prepare('SELECT id FROM subjects WHERE UPPER(code) = ?').get(normalizedCode);
  if (existing) {
    res.status(409).json({ error: `Subject code "${normalizedCode}" already exists.` });
    return;
  }

  const stmt = db.prepare(`
    INSERT INTO subjects (code, name, category, grade_level)
    VALUES (?, ?, ?, ?)
  `);

  const result = stmt.run(normalizedCode, String(name).trim(), category || 'Core', grade_level || '6-11');
  const subjectId = Number(result.lastInsertRowid);

  logAudit(req.user!.id, req.user!.username, 'SUBJECT_CREATE', 'subjects', subjectId, { code: normalizedCode, name }, req.ip);

  res.status(201).json({ success: true, id: subjectId });
});

// Student Subject Enrollments
router.get('/enrollments/student/:studentId', requireAuth, (req, res) => {
  const studentId = Number(req.params.studentId);
  const { academic_year_id } = req.query;

  if (!canAccessStudent(req.user!, studentId)) {
    res.status(403).json({ error: 'Access denied. You do not have permission to view this student.' });
    return;
  }

  const yearId = academic_year_id ? Number(academic_year_id) : undefined;
  const enrollments = getStudentSubjectEnrollments(studentId, yearId);
  res.json({ enrollments });
});

// Class Subject Enrollments Roster
router.get('/enrollments/class/:classId/subject/:subjectId', requireAuth, (req, res) => {
  const classId = Number(req.params.classId);
  const subjectId = Number(req.params.subjectId);
  const { academic_year_id } = req.query;

  if (!canAccessClass(req.user!, classId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to this class.' });
    return;
  }

  const yearId = academic_year_id ? Number(academic_year_id) : undefined;
  const enrollments = getClassSubjectEnrollments(classId, subjectId, yearId);
  res.json({ enrollments });
});

// Enroll Student in Subject (Admin, Principal, Section Head, or assigned Class Teacher)
router.post('/enrollments', requireAuth, (req, res) => {
  const {
    student_id,
    subject_id,
    class_id,
    academic_year_id,
    enrollment_category
    // Note: is_verified, verified_by_user_id, status, enrollment_status are intentionally ignored/stripped
  } = req.body;

  if (!student_id || !subject_id || !class_id || !academic_year_id || !enrollment_category) {
    res.status(400).json({ error: 'student_id, subject_id, class_id, academic_year_id, and enrollment_category are required.' });
    return;
  }

  // Permission check: admin, or assigned class teacher, or leadership role
  if (!canAccessClass(req.user!, Number(class_id))) {
    res.status(403).json({ error: 'Access denied. You do not have authority over this class.' });
    return;
  }

  try {
    const result = enrollStudentInSubject({
      studentId: Number(student_id),
      subjectId: Number(subject_id),
      classId: Number(class_id),
      academicYearId: Number(academic_year_id),
      enrollmentCategory: enrollment_category as EnrollmentCategory
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'STUDENT_SUBJECT_ENROLL',
      'student_subject_enrollments',
      result.id,
      { student_id, subject_id, class_id, academic_year_id, enrollment_category, status: result.status },
      req.ip
    );

    res.status(201).json({ success: true, id: result.id, status: result.status });
  } catch (err: any) {
    const statusCode = err.statusCode || (err.message?.includes('already exists') ? 409 : 400);
    res.status(statusCode).json({ error: err.message || 'Failed to enroll student in subject.' });
  }
});

// Verify Student Subject Enrollment (Requires active Section Head, Vice Principal Academic, or Principal appointment)
router.patch('/enrollments/:id/verify', requireAuth, (req, res) => {
  const enrollmentId = Number(req.params.id);
  if (!enrollmentId || isNaN(enrollmentId)) {
    res.status(400).json({ error: 'Valid enrollment ID is required.' });
    return;
  }

  try {
    const result = verifyStudentEnrollment(enrollmentId, req.user!, { ipAddress: req.ip });
    res.json({
      success: true,
      message: 'Student subject enrollment confirmed.',
      previous_status: result.previousStatus,
      status: 'confirmed'
    });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('Access denied') ? 403 : 400);
    res.status(status).json({ error: err.message || 'Failed to verify enrollment.' });
  }
});

// Drop Student Subject Enrollment (Requires active Section Head, Vice Principal Academic, or Principal appointment)
router.patch('/enrollments/:id/drop', requireAuth, (req, res) => {
  const enrollmentId = Number(req.params.id);
  if (!enrollmentId || isNaN(enrollmentId)) {
    res.status(400).json({ error: 'Valid enrollment ID is required.' });
    return;
  }

  try {
    const result = dropStudentEnrollment(enrollmentId, req.user!, {
      ipAddress: req.ip,
      reason: req.body?.reason
    });
    res.json({
      success: true,
      message: 'Student subject enrollment marked as dropped.',
      previous_status: result.previousStatus,
      status: 'dropped'
    });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('Access denied') ? 403 : 400);
    res.status(status).json({ error: err.message || 'Failed to drop enrollment.' });
  }
});

// ============================================================================
// School Sections & Organizational Management (Phase 1)
// ============================================================================

// List Sections (Principal sees all; Section Head sees assigned sections)
router.get('/sections', requireAuth, (req, res) => {
  const user = req.user!;
  try {
    const scopedYearId = resolveClassYearScope(req.query.academic_year_id);
    const sectionsSql = `
      SELECT s.*
      FROM sections s
      ORDER BY s.name ASC
    `;
    const allSections = db.prepare(sectionsSql).all() as any[];

    // Scoping: non-admin can only see sections they are assigned to
    const visibleSections = isAdminRole(user.role)
      ? allSections
      : allSections.filter((s: any) => canAccessSection(user, s.id));

    // Enrich each section with assigned classes and section heads
    for (const sec of visibleSections) {
      // Assigned classes (scoped to active academic year)
      const secClasses = db.prepare(`
        SELECT c.*, ay.name as academic_year_name, u.full_name as class_teacher_name,
          (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count
        FROM classes c
        LEFT JOIN academic_years ay ON c.academic_year_id = ay.id
        LEFT JOIN staff u ON c.class_teacher_id = u.id
        WHERE c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(sec.id, scopedYearId, scopedYearId) as any[];

      for (const cls of secClasses) {
        const teachers = db.prepare(`
          SELECT DISTINCT u.id, u.full_name, u.contact_email as email
          FROM teacher_assignments ta
          JOIN staff u ON ta.teacher_id = u.id
          WHERE ta.class_id = ? AND ta.assignment_type = 'class_teacher'
        `).all(cls.id) as any[];
        if (cls.class_teacher_id && !teachers.some((t: any) => t.id === cls.class_teacher_id)) {
          const pt = db.prepare('SELECT id, full_name, contact_email as email FROM staff WHERE id = ?').get(cls.class_teacher_id) as any;
          if (pt) teachers.unshift(pt);
        }
        cls.class_teachers = teachers;
      }
      sec.classes = secClasses;

      // Assigned section heads
      sec.section_heads = db.prepare(`
        SELECT sha.id as assignment_id, u.id, u.full_name, u.contact_email as email,
               COALESCE(sp.staff_id, 'staff-' || u.id) as username, sha.assigned_at
        FROM section_head_assignments sha
        JOIN staff u ON sha.user_id = u.id
        LEFT JOIN staff_profiles sp ON sp.user_id = u.id
        WHERE sha.section_id = ?
        ORDER BY u.full_name ASC
      `).all(sec.id);
    }

    res.json({ sections: visibleSections });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to list sections.' });
  }
});

// Get Single Section Details
router.get('/sections/:id', requireAuth, (req, res) => {
  const sectionId = Number(req.params.id);
  if (!sectionId || isNaN(sectionId)) {
    res.status(400).json({ error: 'Valid section ID is required.' });
    return;
  }

  if (!canAccessSection(req.user!, sectionId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to this section.', code: 'FORBIDDEN_SECTION' });
    return;
  }

  const section = db.prepare(`
    SELECT s.*
    FROM sections s
    WHERE s.id = ?
  `).get(sectionId) as any;

  if (!section) {
    res.status(404).json({ error: 'Section not found.' });
    return;
  }

  const scopedYearId = resolveClassYearScope(req.query.academic_year_id);
  const secClasses = db.prepare(`
    SELECT c.*, ay.name as academic_year_name, u.full_name as class_teacher_name,
      (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count
    FROM classes c
    LEFT JOIN academic_years ay ON c.academic_year_id = ay.id
    LEFT JOIN staff u ON c.class_teacher_id = u.id
    WHERE c.section_id = ?
      AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
    ORDER BY c.grade ASC, c.name ASC
  `).all(sectionId, scopedYearId, scopedYearId) as any[];

  for (const cls of secClasses) {
    const teachers = db.prepare(`
      SELECT DISTINCT u.id, u.full_name, u.contact_email as email
      FROM teacher_assignments ta
      JOIN staff u ON ta.teacher_id = u.id
      WHERE ta.class_id = ? AND ta.assignment_type = 'class_teacher'
    `).all(cls.id) as any[];
    if (cls.class_teacher_id && !teachers.some((t: any) => t.id === cls.class_teacher_id)) {
      const pt = db.prepare('SELECT id, full_name, contact_email as email FROM staff WHERE id = ?').get(cls.class_teacher_id) as any;
      if (pt) teachers.unshift(pt);
    }
    cls.class_teachers = teachers;
  }
  section.classes = secClasses;

  section.section_heads = db.prepare(`
    SELECT sha.id as assignment_id, u.id, u.full_name, u.contact_email as email,
           COALESCE(sp.staff_id, 'staff-' || u.id) as username, sha.assigned_at
    FROM section_head_assignments sha
    JOIN staff u ON sha.user_id = u.id
    LEFT JOIN staff_profiles sp ON sp.user_id = u.id
    WHERE sha.section_id = ?
    ORDER BY u.full_name ASC
  `).all(sectionId);

  res.json({ section });
});

// Create Section (Admin only)
router.post('/sections', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const { name, description, grade_range } = req.body;

  if (!name || !String(name).trim()) {
    res.status(400).json({ error: 'Section name is required.', code: 'VALIDATION_ERROR' });
    return;
  }

  const existing = db.prepare('SELECT id FROM sections WHERE LOWER(name) = LOWER(?)').get(String(name).trim());
  if (existing) {
    res.status(409).json({ error: `A section with name "${String(name).trim()}" already exists.`, code: 'SECTION_NAME_EXISTS' });
    return;
  }

  try {
    const stmt = db.prepare(`
      INSERT INTO sections (name, description, grade_range)
      VALUES (?, ?, ?)
    `);
    const result = stmt.run(
      String(name).trim(),
      description ? String(description).trim() : null,
      grade_range ? String(grade_range).trim() : null
    );
    const sectionId = Number(result.lastInsertRowid);
    const section = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId);

    logAudit(req.user!.id, req.user!.username, 'SECTION_CREATE', 'sections', String(sectionId), { name, grade_range }, req.ip);

    res.status(201).json({ success: true, section, sectionId, message: 'Section created successfully.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to create section.' });
  }
});

// Update Section (Admin only)
router.put('/sections/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);
  const { name, description, grade_range } = req.body;

  const current = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId) as any;
  if (!current) {
    res.status(404).json({ error: 'Section not found.' });
    return;
  }

  try {
    const newName = name !== undefined ? String(name).trim() : current.name;
    const newDesc = description !== undefined ? (description ? String(description).trim() : null) : current.description;
    const newRange = grade_range !== undefined ? (grade_range ? String(grade_range).trim() : null) : current.grade_range;

    if (newName.toLowerCase() !== current.name.toLowerCase()) {
      const existing = db.prepare('SELECT id FROM sections WHERE LOWER(name) = LOWER(?) AND id != ?').get(newName, sectionId);
      if (existing) {
        res.status(409).json({ error: `A section with name "${newName}" already exists.`, code: 'SECTION_NAME_EXISTS' });
        return;
      }
    }

    db.prepare(`
      UPDATE sections SET
        name = ?, description = ?, grade_range = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(newName, newDesc, newRange, sectionId);

    const updated = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId);

    logAudit(req.user!.id, req.user!.username, 'SECTION_UPDATE', 'sections', String(sectionId), { previous: current, updated: { name: newName, grade_range: newRange } }, req.ip);

    res.json({ success: true, section: updated, message: 'Section updated successfully.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update section.' });
  }
});

// Delete Section (Admin only)
router.delete('/sections/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);

  const current = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId) as any;
  if (!current) {
    res.status(404).json({ error: 'Section not found.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');
    // 1. Unassign classes
    db.prepare('UPDATE classes SET section_id = NULL WHERE section_id = ?').run(sectionId);
    // 2. Remove section head assignments
    db.prepare('DELETE FROM section_head_assignments WHERE section_id = ?').run(sectionId);
    // 3. Delete section
    db.prepare('DELETE FROM sections WHERE id = ?').run(sectionId);
    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'SECTION_DELETE', 'sections', String(sectionId), { name: current.name }, req.ip);

    res.json({ success: true, message: 'Section deleted successfully.' });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch { }
    res.status(500).json({ error: err.message || 'Failed to delete section.' });
  }
});

// Assign Classes to Section (Admin only)
router.post('/sections/:id/classes', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);
  const rawIds = req.body.classIds || req.body.class_ids;

  const section = db.prepare('SELECT id, name FROM sections WHERE id = ?').get(sectionId) as any;
  if (!section) {
    res.status(404).json({ error: 'Section not found.' });
    return;
  }

  if (!Array.isArray(rawIds)) {
    res.status(400).json({ error: 'classIds array is required.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');
    const updateStmt = db.prepare('UPDATE classes SET section_id = ? WHERE id = ?');
    for (const cId of rawIds) {
      updateStmt.run(sectionId, Number(cId));
    }
    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'CLASS_SECTION_ASSIGN', 'sections', String(sectionId), { classIds: rawIds }, req.ip);

    res.json({ success: true, message: `${rawIds.length} class(es) assigned to section "${section.name}".` });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch { }
    res.status(500).json({ error: err.message || 'Failed to assign classes to section.' });
  }
});

// Unassign Class from Section (Admin only)
router.delete('/sections/:id/classes/:classId', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);
  const classId = Number(req.params.classId);

  const cls = db.prepare('SELECT id, name, section_id FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  try {
    db.prepare('UPDATE classes SET section_id = NULL WHERE id = ? AND section_id = ?').run(classId, sectionId);

    logAudit(req.user!.id, req.user!.username, 'CLASS_SECTION_UNASSIGN', 'sections', String(sectionId), { classId, className: cls.name }, req.ip);

    res.json({ success: true, message: `Class "${cls.name}" unassigned from section.` });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to unassign class from section.' });
  }
});

// Assign Section Head (Admin only)
router.post('/sections/:id/heads', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);
  const targetUserId = req.body.userId || req.body.user_id;

  if (!targetUserId || isNaN(Number(targetUserId))) {
    res.status(400).json({ error: 'Valid userId is required.' });
    return;
  }

  const section = db.prepare('SELECT id, name FROM sections WHERE id = ?').get(sectionId) as any;
  if (!section) {
    res.status(404).json({ error: 'Section not found.' });
    return;
  }

  const targetUser = db.prepare('SELECT id, full_name FROM staff WHERE id = ?').get(Number(targetUserId)) as any;
  if (!targetUser) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  try {
    // Idempotent assignment using INSERT OR IGNORE
    db.prepare(`
      INSERT OR IGNORE INTO section_head_assignments (section_id, user_id)
      VALUES (?, ?)
    `).run(sectionId, Number(targetUserId));

    logAudit(req.user!.id, req.user!.username, 'SECTION_HEAD_ASSIGN', 'section_head_assignments', String(sectionId), { userId: targetUserId, userName: targetUser.full_name, sectionName: section.name }, req.ip);

    res.status(200).json({ success: true, message: `"${targetUser.full_name}" assigned as Section Head for "${section.name}".` });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to assign section head.' });
  }
});

// Remove Section Head (Admin only)
router.delete('/sections/:id/heads/:userId', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const sectionId = Number(req.params.id);
  const userId = Number(req.params.userId);

  try {
    const result = db.prepare(`
      DELETE FROM section_head_assignments
      WHERE section_id = ? AND user_id = ?
    `).run(sectionId, userId);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Section head assignment not found.' });
      return;
    }

    logAudit(req.user!.id, req.user!.username, 'SECTION_HEAD_REMOVE', 'section_head_assignments', String(sectionId), { userId }, req.ip);

    res.json({ success: true, message: 'Section head assignment removed.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to remove section head.' });
  }
});

// List Class Teachers for a Class
router.get('/classes/:id/teachers', requireAuth, (req, res) => {
  const classId = Number(req.params.id);
  if (!classId || isNaN(classId)) {
    res.status(400).json({ error: 'Valid class ID is required.' });
    return;
  }

  if (!canAccessClass(req.user!, classId)) {
    res.status(403).json({ error: 'Access denied. You are not assigned to this class.' });
    return;
  }

  const cls = db.prepare('SELECT id, name, class_teacher_id FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  const teachers = db.prepare(`
    SELECT DISTINCT u.id, u.full_name, u.contact_email as email, COALESCE(sp.staff_id, 'staff-' || u.id) as username, ta.id as assignment_id
    FROM teacher_assignments ta
    JOIN staff u ON ta.teacher_id = u.id
    LEFT JOIN staff_profiles sp ON sp.user_id = u.id
    WHERE ta.class_id = ? AND ta.assignment_type = 'class_teacher'
    ORDER BY u.full_name ASC
  `).all(classId) as any[];

  // Also include primary class_teacher_id if set and not in list
  if (cls.class_teacher_id && !teachers.some((t: any) => t.id === cls.class_teacher_id)) {
    const pt = db.prepare(`
      SELECT u.id, u.full_name, u.contact_email as email, COALESCE(sp.staff_id, 'staff-' || u.id) as username
      FROM staff u
      LEFT JOIN staff_profiles sp ON sp.user_id = u.id
      WHERE u.id = ?
    `).get(cls.class_teacher_id) as any;
    if (pt) {
      pt.assignment_id = null;
      teachers.unshift(pt);
    }
  }

  res.json({ teachers });
});

// Assign Class Teacher to Class (Admin only)
router.post('/classes/:id/teachers', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const classId = Number(req.params.id);
  const targetTeacherId = req.body.teacherId || req.body.teacher_id;

  if (!targetTeacherId || isNaN(Number(targetTeacherId))) {
    res.status(400).json({ error: 'Valid teacherId is required.' });
    return;
  }

  const cls = db.prepare('SELECT id, name, academic_year_id, class_teacher_id FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  const teacher = db.prepare('SELECT id, full_name FROM staff WHERE id = ?').get(Number(targetTeacherId)) as any;
  if (!teacher) {
    res.status(404).json({ error: 'Teacher not found.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    // 1. Check if already assigned in teacher_assignments
    const existing = db.prepare(`
      SELECT id FROM teacher_assignments
      WHERE teacher_id = ? AND class_id = ? AND assignment_type = 'class_teacher'
    `).get(Number(targetTeacherId), classId);

    if (!existing) {
      db.prepare(`
        INSERT INTO teacher_assignments (teacher_id, class_id, assignment_type, academic_year_id)
        VALUES (?, ?, 'class_teacher', ?)
      `).run(Number(targetTeacherId), classId, cls.academic_year_id);
    }

    // 2. If classes.class_teacher_id is null, set for legacy compatibility
    if (!cls.class_teacher_id) {
      db.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(Number(targetTeacherId), classId);
    }

    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'CLASS_TEACHER_ASSIGN', 'classes', String(classId), { teacherId: targetTeacherId, teacherName: teacher.full_name, className: cls.name }, req.ip);

    res.status(200).json({ success: true, message: `"${teacher.full_name}" assigned as Class Teacher for "${cls.name}".` });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch { }
    res.status(500).json({ error: err.message || 'Failed to assign class teacher.' });
  }
});

// Remove Class Teacher from Class (Admin only)
router.delete('/classes/:id/teachers/:teacherId', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const classId = Number(req.params.id);
  const teacherId = Number(req.params.teacherId);

  const cls = db.prepare('SELECT id, name, class_teacher_id FROM classes WHERE id = ?').get(classId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Class not found.' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    // 1. Remove from teacher_assignments
    db.prepare(`
      DELETE FROM teacher_assignments
      WHERE class_id = ? AND teacher_id = ? AND assignment_type = 'class_teacher'
    `).run(classId, teacherId);

    // 2. If this was classes.class_teacher_id, update to another assigned teacher or null
    if (cls.class_teacher_id === teacherId) {
      const remaining = db.prepare(`
        SELECT teacher_id FROM teacher_assignments
        WHERE class_id = ? AND assignment_type = 'class_teacher'
        LIMIT 1
      `).get(classId) as any;

      const fallbackId = remaining ? remaining.teacher_id : null;
      db.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(fallbackId, classId);
    }

    db.exec('COMMIT;');

    logAudit(req.user!.id, req.user!.username, 'CLASS_TEACHER_REMOVE', 'classes', String(classId), { teacherId, className: cls.name }, req.ip);

    res.json({ success: true, message: 'Class teacher unassigned successfully.' });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch { }
    res.status(500).json({ error: err.message || 'Failed to remove class teacher.' });
  }
});

// ==========================================
// MODULE 4: DASHBOARD INTEGRATION
// Strict role-scoped summary for Principal & Section Heads
// ==========================================

router.get('/dashboard-summary', requireAuth, (req, res) => {
  const user = req.user!;
  const requestedDate = typeof req.query.date === 'string' && req.query.date.trim() ? req.query.date.trim() : null;
  if (requestedDate && !isValidCivilDate(requestedDate)) {
    res.status(400).json({ error: `Invalid date '${requestedDate}'. Expected YYYY-MM-DD.` });
    return;
  }
  const today = requestedDate || getColomboCivilDate();
  const currentYear = db
    .prepare('SELECT id, name, start_date, end_date FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1')
    .get() as { id: number; name: string; start_date: string; end_date: string } | undefined;
  const activeYearId = currentYear ? Number(currentYear.id) : null;

  if (isAdminRole(user.role)) {
    // Principal (School-Wide View scoped to active academic year when configured)
    // 1. Total enrolled students
    const totalStudentsRow = currentYear
      ? (db.prepare(`
          SELECT COUNT(*) as count FROM enrollments WHERE status = 'enrolled' AND academic_year_id = ?
        `).get(currentYear.id) as { count: number })
      : (db.prepare(`
          SELECT COUNT(*) as count FROM enrollments WHERE status = 'enrolled'
        `).get() as { count: number });
    const totalStudents = Number(totalStudentsRow?.count || 0);

    // 2. Attendance stats today
    const attStats = db.prepare(`
      SELECT
        COUNT(DISTINCT asess.id) as sessions_count,
        SUM(CASE WHEN ar.status = 'present' THEN 1 ELSE 0 END) as present_count,
        SUM(CASE WHEN ar.status = 'absent' THEN 1 ELSE 0 END) as absent_count,
        SUM(CASE WHEN ar.status = 'late' THEN 1 ELSE 0 END) as late_count,
        SUM(CASE WHEN ar.status = 'excused' THEN 1 ELSE 0 END) as excused_count
      FROM attendance_sessions asess
      JOIN effective_daily_attendance ar ON asess.id = ar.session_id
      JOIN classes c ON asess.class_id = c.id
      WHERE asess.date = ? AND asess.status = 'submitted'
        AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
    `).get(today, activeYearId, activeYearId) as any;

    const presentCount = Number(attStats?.present_count || 0);
    const absentCount = Number(attStats?.absent_count || 0);
    const lateCount = Number(attStats?.late_count || 0);
    const excusedCount = Number(attStats?.excused_count || 0);
    const totalMarked = presentCount + absentCount + lateCount + excusedCount;
    const attendanceRate = totalMarked > 0 ? Math.round(((presentCount + lateCount) / totalMarked) * 100) : null;

    // 3. Classes submission stats
    const totalClassesRow = currentYear
      ? (db.prepare('SELECT COUNT(*) as count FROM classes WHERE academic_year_id = ? OR academic_year_id IS NULL').get(currentYear.id) as { count: number })
      : (db.prepare('SELECT COUNT(*) as count FROM classes').get() as { count: number });
    const totalClasses = Number(totalClassesRow?.count || 0);

    const submittedClassesRow = db.prepare(`
      SELECT COUNT(DISTINCT asess.class_id) as count
      FROM attendance_sessions asess
      JOIN classes c ON asess.class_id = c.id
      WHERE asess.date = ? AND asess.status = 'submitted'
        AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
    `).get(today, activeYearId, activeYearId) as { count: number };
    const submittedClassesCount = Number(submittedClassesRow?.count || 0);
    const unsubmittedClassesCount = Math.max(0, totalClasses - submittedClassesCount);

    // 4. Section-wise breakdown
    const sections = db.prepare(`
      SELECT s.id, s.name, s.grade_range, s.description
      FROM sections s
      ORDER BY s.name ASC
    `).all() as any[];

    for (const sec of sections) {
      const secClasses = db.prepare(`
        SELECT c.id, c.name, c.grade,
          (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count,
          (SELECT COUNT(*) FROM attendance_sessions asess WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted') as is_submitted
        FROM classes c
        WHERE c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(today, sec.id, activeYearId, activeYearId) as any[];

      sec.classes_count = secClasses.length;
      sec.student_count = secClasses.reduce((sum, c) => sum + Number(c.student_count || 0), 0);
      sec.submitted_classes = secClasses.filter(c => c.is_submitted > 0).length;
      sec.unsubmitted_classes = sec.classes_count - sec.submitted_classes;

      const secAtt = db.prepare(`
        SELECT
          SUM(CASE WHEN ar.status = 'present' THEN 1 ELSE 0 END) as present,
          SUM(CASE WHEN ar.status = 'absent' THEN 1 ELSE 0 END) as absent,
          SUM(CASE WHEN ar.status = 'late' THEN 1 ELSE 0 END) as late,
          SUM(CASE WHEN ar.status = 'excused' THEN 1 ELSE 0 END) as excused
        FROM attendance_sessions asess
        JOIN effective_daily_attendance ar ON asess.id = ar.session_id
        JOIN classes c ON asess.class_id = c.id
        WHERE asess.date = ? AND asess.status = 'submitted' AND c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
      `).get(today, sec.id, activeYearId, activeYearId) as any;

      sec.present = Number(secAtt?.present || 0);
      sec.absent = Number(secAtt?.absent || 0);
      const secLate = Number(secAtt?.late || 0);
      const secTotal = sec.present + sec.absent + secLate + Number(secAtt?.excused || 0);
      sec.attendance_rate = secTotal > 0 ? Math.round(((sec.present + secLate) / secTotal) * 100) : null;

      const heads = db.prepare(`
        SELECT u.id, u.full_name, u.contact_email as email
        FROM section_head_assignments sha
        JOIN staff u ON sha.user_id = u.id
        WHERE sha.section_id = ?
      `).all(sec.id);
      sec.section_heads = heads;
      sec.classes = secClasses;
    }

    // 5. Pending Google access requests count (Admin/Super Admin only)
    const pendingRegRow = db.prepare(`
      SELECT COUNT(*) as count
      FROM access_requests
      WHERE status = 'pending'
    `).get() as { count: number };
    const pendingRegistrationsCount = Number(pendingRegRow?.count || 0);

    // 6. Recent audit logs
    const recentLogs = db.prepare(`
      SELECT id, username, action, entity_type, entity_id, timestamp, details
      FROM audit_logs
      ORDER BY timestamp DESC
      LIMIT 10
    `).all();

    res.json({
      role: 'admin',
      is_section_head: false,
      date: today,
      currentAcademicYear: currentYear || null,
      stats: {
        totalStudents,
        totalClasses,
        submittedClassesCount,
        unsubmittedClassesCount,
        presentCount,
        absentCount,
        lateCount,
        excusedCount,
        attendanceRate,
        pendingRegistrationsCount
      },
      pendingRegistrationsCount,
      sections,
      recentLogs
    });
    return;
  }

  // Non-Admin: Strictly Scoped View
  const assignments = getUserAssignments(user.id);
  const sectionIds = assignments.sectionHeadSectionIds;
  const isSectionHead = sectionIds.length > 0;

  // Check homeroom classes (dual-role support)
  const homeroomClassIds = assignments.classTeacherClassIds;
  const homeroomClasses: any[] = [];
  for (const cId of homeroomClassIds) {
    const cls = db.prepare(`
      SELECT c.id, c.name, c.grade, c.section_id, sec.name as section_name,
        (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count,
        (SELECT COUNT(*) FROM attendance_sessions asess WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted') as is_submitted,
        (SELECT COUNT(*) FROM effective_daily_attendance ar JOIN attendance_sessions asess ON ar.session_id = asess.id WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted' AND ar.status = 'present') as present_count,
        (SELECT COUNT(*) FROM effective_daily_attendance ar JOIN attendance_sessions asess ON ar.session_id = asess.id WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted' AND ar.status = 'absent') as absent_count,
        (SELECT COUNT(*) FROM effective_daily_attendance ar JOIN attendance_sessions asess ON ar.session_id = asess.id WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted' AND ar.status = 'late') as late_count,
        (SELECT COUNT(*) FROM effective_daily_attendance ar JOIN attendance_sessions asess ON ar.session_id = asess.id WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted' AND ar.status = 'excused') as excused_count
      FROM classes c
      LEFT JOIN sections sec ON c.section_id = sec.id
      WHERE c.id = ?
    `).get(today, today, today, today, today, cId) as any;
    if (cls) {
      const attended = Number(cls.present_count || 0) + Number(cls.late_count || 0);
      const marked = attended + Number(cls.absent_count || 0) + Number(cls.excused_count || 0);
      homeroomClasses.push({
        ...cls,
        is_submitted: cls.is_submitted > 0,
        present_count: Number(cls.present_count || 0),
        absent_count: Number(cls.absent_count || 0),
        late_count: Number(cls.late_count || 0),
        excused_count: Number(cls.excused_count || 0),
        attendance_rate: marked > 0 ? Math.round((attended / marked) * 100) : null
      });
    }
  }

  if (isSectionHead) {
    // Scoped section head metrics
    const placeholders = sectionIds.map(() => '?').join(',');
    const sections = db.prepare(`
      SELECT s.id, s.name, s.grade_range, s.description
      FROM sections s
      WHERE s.id IN (${placeholders})
      ORDER BY s.name ASC
    `).all(...sectionIds) as any[];

    let scopedTotalStudents = 0;
    let scopedTotalClasses = 0;
    let scopedSubmittedClasses = 0;
    let scopedPresent = 0;
    let scopedAbsent = 0;
    let scopedLate = 0;
    let scopedExcused = 0;

    for (const sec of sections) {
      const secClasses = db.prepare(`
        SELECT c.id, c.name, c.grade,
          (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id AND e.status = 'enrolled' AND (c.academic_year_id IS NULL OR e.academic_year_id = c.academic_year_id)) as student_count,
          (SELECT COUNT(*) FROM attendance_sessions asess WHERE asess.class_id = c.id AND asess.date = ? AND asess.status = 'submitted') as is_submitted
        FROM classes c
        WHERE c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(today, sec.id, activeYearId, activeYearId) as any[];

      sec.classes_count = secClasses.length;
      sec.student_count = secClasses.reduce((sum, c) => sum + Number(c.student_count || 0), 0);
      sec.submitted_classes = secClasses.filter(c => c.is_submitted > 0).length;
      sec.unsubmitted_classes = sec.classes_count - sec.submitted_classes;

      const secAtt = db.prepare(`
        SELECT
          SUM(CASE WHEN ar.status = 'present' THEN 1 ELSE 0 END) as present,
          SUM(CASE WHEN ar.status = 'absent' THEN 1 ELSE 0 END) as absent,
          SUM(CASE WHEN ar.status = 'late' THEN 1 ELSE 0 END) as late,
          SUM(CASE WHEN ar.status = 'excused' THEN 1 ELSE 0 END) as excused
        FROM attendance_sessions asess
        JOIN effective_daily_attendance ar ON asess.id = ar.session_id
        JOIN classes c ON asess.class_id = c.id
        WHERE asess.date = ? AND asess.status = 'submitted' AND c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
      `).get(today, sec.id, activeYearId, activeYearId) as any;

      sec.present = Number(secAtt?.present || 0);
      sec.absent = Number(secAtt?.absent || 0);
      sec.late = Number(secAtt?.late || 0);
      sec.excused = Number(secAtt?.excused || 0);
      const secTotal = sec.present + sec.absent + sec.late + sec.excused;
      sec.attendance_rate = secTotal > 0 ? Math.round(((sec.present + sec.late) / secTotal) * 100) : null;
      sec.classes = secClasses;

      scopedTotalStudents += sec.student_count;
      scopedTotalClasses += sec.classes_count;
      scopedSubmittedClasses += sec.submitted_classes;
      scopedPresent += sec.present;
      scopedAbsent += sec.absent;
      scopedLate += sec.late;
      scopedExcused += sec.excused;
    }

    const scopedTotalMarked = scopedPresent + scopedAbsent + scopedLate + scopedExcused;
    const scopedRate = scopedTotalMarked > 0 ? Math.round(((scopedPresent + scopedLate) / scopedTotalMarked) * 100) : null;

    res.json({
      role: user.role,
      is_section_head: true,
      date: today,
      stats: {
        totalStudents: scopedTotalStudents,
        totalClasses: scopedTotalClasses,
        submittedClassesCount: scopedSubmittedClasses,
        unsubmittedClassesCount: Math.max(0, scopedTotalClasses - scopedSubmittedClasses),
        presentCount: scopedPresent,
        absentCount: scopedAbsent,
        lateCount: scopedLate,
        excusedCount: scopedExcused,
        attendanceRate: scopedRate
      },
      sections,
      homeroom_classes: homeroomClasses
    });
    return;
  }

  // Ordinary Teacher
  res.json({
    role: user.role,
    is_section_head: false,
    date: today,
    stats: {
      totalStudents: 0,
      totalClasses: homeroomClasses.length,
      submittedClassesCount: homeroomClasses.filter(c => c.is_submitted).length,
      unsubmittedClassesCount: homeroomClasses.filter(c => !c.is_submitted).length,
      presentCount: 0,
      absentCount: 0,
      lateCount: 0,
      excusedCount: 0,
      attendanceRate: null
    },
    sections: [],
    homeroom_classes: homeroomClasses
  });
});

// ============================================================================
// Section-Scoped Staff Directory (for Sectional Heads & Admins)
// ============================================================================
function hasSectionHeadStaffAccess(user: Express.Request['user']): { allowed: boolean; sectionIds: number[] } {
  if (!user) return { allowed: false, sectionIds: [] };
  if (isAdminRole(user.role)) return { allowed: true, sectionIds: [] };
  const assignments = getUserAssignments(user.id);
  const allowed = user.role === 'section_head' || assignments.sectionHeadSectionIds.length > 0;
  return { allowed, sectionIds: assignments.sectionHeadSectionIds };
}

router.get('/staff', requireAuth, (req, res) => {
  const user = req.user!;
  const access = hasSectionHeadStaffAccess(user);
  if (!access.allowed) {
    res.status(403).json({ error: 'Access denied. Sectional Head or Administrator role required.' });
    return;
  }

  const { sectionId } = req.query;
  let targetSectionIds = access.sectionIds;

  if (sectionId && typeof sectionId === 'string' && sectionId !== 'all' && Number.isInteger(Number(sectionId))) {
    const sId = Number(sectionId);
    if (!isAdminRole(user.role) && !canAccessSection(user, sId)) {
      res.status(403).json({ error: 'Access denied for this section.' });
      return;
    }
    targetSectionIds = [sId];
  }

  if (!isAdminRole(user.role) && targetSectionIds.length === 0) {
    res.json({ staff: [], teachers: [] });
    return;
  }

  let sql = `
    SELECT DISTINCT u.id, u.full_name
    FROM staff u
    WHERE u.role IN ('section_head', 'teacher')
      AND u.is_quarantined = 0
  `;
  const params: number[] = [];

  if (!isAdminRole(user.role) || targetSectionIds.length > 0) {
    const placeholders = targetSectionIds.map(() => '?').join(',');
    sql += `
      AND (
        EXISTS (SELECT 1 FROM classes c WHERE c.class_teacher_id = u.id AND c.section_id IN (${placeholders}))
        OR EXISTS (
          SELECT 1 FROM teacher_assignments ta
          JOIN classes c ON ta.class_id = c.id
          WHERE ta.teacher_id = u.id AND c.section_id IN (${placeholders})
        )
        OR EXISTS (
          SELECT 1 FROM section_head_assignments sha
          WHERE sha.user_id = u.id AND sha.section_id IN (${placeholders})
        )
      )
    `;
    params.push(...targetSectionIds, ...targetSectionIds, ...targetSectionIds);
  }

  sql += ' ORDER BY u.full_name ASC';
  const rows = db.prepare(sql).all(...params) as Array<{ id: number }>;
  const staff = rows
    .map((r) => getEnrichedStaffRecord(Number(r.id)))
    .filter((item): item is NonNullable<typeof item> => item !== null);

  res.json({ staff, teachers: staff });
});

router.get('/staff/export-capabilities', requireAuth, (req, res) => {
  const cap = getStaffExportCapability(req.user!);
  res.json({
    canExportFull: cap.canExportFull,
    canExportBasicRoster: cap.canExportBasicRoster,
    roleSummary: cap.roleSummary
  });
});

router.get('/staff/export', requireAuth, (req, res) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const role = typeof req.query.role === 'string' ? req.query.role : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const sectionId =
      req.query.sectionId !== undefined &&
      String(req.query.sectionId).trim() !== '' &&
      String(req.query.sectionId) !== 'all'
        ? Number(req.query.sectionId)
        : undefined;
    const scope = typeof req.query.scope === 'string' ? req.query.scope : undefined;
    const format = typeof req.query.format === 'string' ? req.query.format : undefined;

    const result = buildStaffExportCsv({
      user: req.user!,
      search,
      role,
      status,
      sectionId,
      scope,
      format
    });

    logAudit(
      req.user!.id,
      req.user!.username,
      'STAFF_CSV_EXPORT',
      'staff',
      null,
      {
        exportScope: result.exportScope,
        exportFormat: result.exportFormat,
        exportedCount: result.exportedCount,
        filters: { search: search || null, role: role || null, status: status || null, sectionId: sectionId ?? null }
      },
      req.ip || '127.0.0.1'
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.status(200).send(result.csv);
  } catch (err: any) {
    if (err instanceof StaffBulkError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message || 'Failed to export staff CSV.' });
  }
});

router.get('/staff/:id', requireAuth, (req, res) => {
  const user = req.user!;
  const access = hasSectionHeadStaffAccess(user);
  if (!access.allowed) {
    res.status(403).json({ error: 'Access denied. Sectional Head or Administrator role required.' });
    return;
  }

  const targetId = Number(req.params.id);
  const staff = getEnrichedStaffRecord(targetId);

  if (!staff || !['section_head', 'teacher', ...(isAdminRole(user.role) ? ['admin'] : [])].includes(staff.role) || !['verified', 'suspended'].includes(staff.account_status)) {
    res.status(404).json({ error: 'Staff member not found.' });
    return;
  }

  if (!isAdminRole(user.role)) {
    const mySet = new Set(access.sectionIds.map(Number));
    const headsMySection = (staff.assigned_sections || []).some((s: any) => mySet.has(Number(s.id)));
    const teachesMyClass = (staff.assigned_classes || []).some((c: any) => c.section_id && mySet.has(Number(c.section_id)));
    const subjectInMySection = (() => {
      if ((staff.assigned_subjects || []).length === 0) return false;
      const classIds = (staff.assigned_subjects || []).map((sub: any) => Number(sub.class_id)).filter(Boolean);
      if (classIds.length === 0) return false;
      const placeholders = classIds.map(() => '?').join(',');
      const clsRows = db.prepare(`SELECT section_id FROM classes WHERE id IN (${placeholders})`).all(...classIds) as Array<{ section_id: number | null }>;
      return clsRows.some((r) => r.section_id && mySet.has(Number(r.section_id)));
    })();

    if (!headsMySection && !teachesMyClass && !subjectInMySection) {
      res.status(403).json({ error: 'Access denied. Staff member is not assigned to your section(s).' });
      return;
    }
  }

  let recent_activity: Array<{
    id: number;
    action: string;
    entity_type: string;
    entity_id: string | null;
    details: Record<string, any> | null;
    ip_address: string | null;
    timestamp: string;
  }> = [];

  try {
    const rows = db
      .prepare(
        `SELECT id, action, entity_type, entity_id, details, ip_address, timestamp
         FROM audit_logs
         WHERE user_id = ?
         ORDER BY timestamp DESC, id DESC
         LIMIT 25`
      )
      .all(targetId) as Array<{
      id: number;
      action: string;
      entity_type: string;
      entity_id: string | null;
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
        entity_id: r.entity_id || null,
        details: parsedDetails,
        ip_address: r.ip_address || null,
        timestamp: r.timestamp
      };
    });
  } catch {
    recent_activity = [];
  }

  const enrichedStaff = { ...staff, recent_activity };
  res.json({ staff: enrichedStaff, teacher: enrichedStaff });
});

export default router;
