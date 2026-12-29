import { DatabaseSync } from 'node:sqlite';
import { db } from '../db/database.js';
import { logAuditTx } from '../utils/audit.js';
import { recalculateAllClasses } from './rollNumberService.js';
import { createManagedBackup, BackupHistoryRecord } from './backupManagerService.js';

export type RolloverAction = 'promote' | 'retain' | 'graduate' | 'pending_stream';

export interface AcademicYearRow {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  is_current: number;
}

export interface RolloverClassActionInput {
  sourceClassId: number;
  action: RolloverAction;
  targetClassId?: number | null;
}

export interface RolloverStudentOverrideInput {
  studentId: number;
  action: RolloverAction;
  targetClassId?: number | null;
}

export interface RolloverClassMappingPreview {
  sourceClassId: number;
  sourceClassName: string;
  sourceGrade: number;
  sectionId: number | null;
  sectionName: string | null;
  classTeacherId: number | null;
  classTeacherName: string | null;
  enrolledCount: number;
  defaultAction: RolloverAction;
  suggestedNextGrade: number | null;
  suggestedTargetClassName: string | null;
  existingTargetClassId: number | null;
  existingTargetClassName: string | null;
  cloneTargetClassId: number | null;
  cloneTargetClassName: string;
}

export interface RolloverPreviewResult {
  sourceYear: AcademicYearRow;
  targetYear: AcademicYearRow;
  sourceClassCount: number;
  targetClassCount: number;
  targetYearAlreadyHasClasses: boolean;
  targetYearAlreadyHasEnrollments: boolean;
  sourceAlreadyRolledOverCount: number;
  totalEnrolledStudents: number;
  summary: {
    willPromoteCount: number;
    grade11Count: number;
    willGraduateCount: number;
    homeroomTeachersToCopyCount: number;
    authorizationsToCopyCount: number;
  };
  classMappings: RolloverClassMappingPreview[];
  targetClasses: Array<{
    id: number;
    grade: number;
    name: string;
    section_id: number | null;
    class_teacher_id: number | null;
  }>;
  grade11Students: Array<{
    studentId: number;
    admissionNo: string;
    fullName: string;
    sourceClassId: number;
    sourceClassName: string;
  }>;
}

export interface ExecuteRolloverParams {
  sourceYearId: number;
  targetYearId: number;
  cloneClasses?: boolean;
  copyTeacherAssignments?: boolean;
  activateTargetYear?: boolean;
  createPreRolloverBackup?: boolean;
  allowIncremental?: boolean;
  classActions?: RolloverClassActionInput[];
  studentOverrides?: RolloverStudentOverrideInput[];
}

export interface ExecuteRolloverResult {
  sourceYear: AcademicYearRow;
  targetYear: AcademicYearRow;
  backup: {
    id: number;
    fileName: string | null;
    targetDate: string;
    sha256: string | null;
  } | null;
  clonedClassesCount: number;
  copiedHomeroomCount: number;
  copiedAuthorizationsCount: number;
  promotedCount: number;
  retainedCount: number;
  pendingStreamCount: number;
  graduatedCount: number;
  skippedAlreadyEnrolledCount: number;
  rollNumberClassesProcessed: number;
  rollNumbersUpdated: number;
  targetYearActivated: boolean;
}

export class AcademicRolloverError extends Error {
  status: number;
  code: string;
  details?: Record<string, any>;

  constructor(
    status: number,
    message: string,
    code: string = 'ACADEMIC_ROLLOVER_ERROR',
    details?: Record<string, any>
  ) {
    super(message);
    this.name = 'AcademicRolloverError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function computeNextClassName(sourceName: string, fromGrade: number, toGrade: number): string {
  const trimmed = String(sourceName || '').trim();
  if (!trimmed) {
    return `Grade ${toGrade}`;
  }
  const regex = new RegExp(`(^|[^0-9])${fromGrade}(?=[^0-9]|$)`);
  if (regex.test(trimmed)) {
    return trimmed.replace(regex, `$1${toGrade}`);
  }
  return `${toGrade} - ${trimmed}`;
}

function getDefaultActionForGrade(grade: number): RolloverAction {
  if (grade >= 13) return 'graduate';
  if (grade === 11) return 'pending_stream';
  return 'promote';
}

function resolveYearPair(
  sourceYearId: number,
  targetYearId: number,
  targetDb: DatabaseSync
): { sourceYear: AcademicYearRow; targetYear: AcademicYearRow } {
  if (!Number.isInteger(sourceYearId) || sourceYearId <= 0) {
    throw new AcademicRolloverError(400, 'A valid source academic year ID is required.', 'INVALID_SOURCE_YEAR');
  }
  if (!Number.isInteger(targetYearId) || targetYearId <= 0) {
    throw new AcademicRolloverError(400, 'A valid target academic year ID is required.', 'INVALID_TARGET_YEAR');
  }
  if (sourceYearId === targetYearId) {
    throw new AcademicRolloverError(400, 'Source and target academic years must be different.', 'SAME_YEAR_ROLLOVER');
  }

  const sourceYear = targetDb
    .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
    .get(sourceYearId) as AcademicYearRow | undefined;
  if (!sourceYear) {
    throw new AcademicRolloverError(404, 'Source academic year not found.', 'SOURCE_YEAR_NOT_FOUND');
  }

  const targetYear = targetDb
    .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
    .get(targetYearId) as AcademicYearRow | undefined;
  if (!targetYear) {
    throw new AcademicRolloverError(404, 'Target academic year not found.', 'TARGET_YEAR_NOT_FOUND');
  }

  return { sourceYear, targetYear };
}

function buildClassLookupKey(grade: number, name: string): string {
  return `${grade}::${String(name || '').trim().toLowerCase()}`;
}

export function getRolloverPreview(
  params: { sourceYearId: number; targetYearId: number },
  targetDb: DatabaseSync = db
): RolloverPreviewResult {
  const { sourceYear, targetYear } = resolveYearPair(params.sourceYearId, params.targetYearId, targetDb);

  const sourceClasses = targetDb
    .prepare(
      `
      SELECT c.id, c.grade, c.name, c.section_id, c.class_teacher_id,
             s.name as section_name, u.full_name as class_teacher_name
      FROM classes c
      LEFT JOIN sections s ON c.section_id = s.id
      LEFT JOIN staff u ON c.class_teacher_id = u.id
      WHERE c.academic_year_id = ?
      ORDER BY c.grade ASC, c.name ASC
    `
    )
    .all(sourceYear.id) as Array<{
      id: number;
      grade: number;
      name: string;
      section_id: number | null;
      class_teacher_id: number | null;
      section_name: string | null;
      class_teacher_name: string | null;
    }>;

  const targetClasses = targetDb
    .prepare(
      `
      SELECT id, grade, name, section_id, class_teacher_id
      FROM classes
      WHERE academic_year_id = ?
      ORDER BY grade ASC, name ASC
    `
    )
    .all(targetYear.id) as Array<{
      id: number;
      grade: number;
      name: string;
      section_id: number | null;
      class_teacher_id: number | null;
    }>;

  const targetByKey = new Map<string, { id: number; grade: number; name: string }>();
  for (const tc of targetClasses) {
    targetByKey.set(buildClassLookupKey(tc.grade, tc.name), tc);
  }

  const enrollmentCountsRows = targetDb
    .prepare(
      `
      SELECT e.class_id, COUNT(*) as cnt
      FROM enrollments e
      JOIN students st ON e.student_id = st.id
      WHERE e.academic_year_id = ? AND e.status = 'enrolled' AND st.status = 'Active'
      GROUP BY e.class_id
    `
    )
    .all(sourceYear.id) as Array<{ class_id: number; cnt: number }>;

  const countByClassId = new Map<number, number>();
  for (const row of enrollmentCountsRows) {
    countByClassId.set(Number(row.class_id), Number(row.cnt));
  }

  const targetEnrollCountRow = targetDb
    .prepare('SELECT COUNT(*) as cnt FROM enrollments WHERE academic_year_id = ?')
    .get(targetYear.id) as { cnt: number };

  const sourceAlreadyRolledRow = targetDb
    .prepare(
      `
      SELECT COUNT(*) as cnt
      FROM enrollments e_src
      JOIN enrollments e_tgt ON e_tgt.student_id = e_src.student_id AND e_tgt.academic_year_id = ?
      WHERE e_src.academic_year_id = ?
    `
    )
    .get(targetYear.id, sourceYear.id) as { cnt: number };

  const authCountRow = targetDb
    .prepare('SELECT COUNT(*) as cnt FROM academic_staff_authorizations WHERE academic_year_id = ? AND is_active = 1')
    .get(sourceYear.id) as { cnt: number };

  let willPromoteCount = 0;
  let grade11Count = 0;
  let willGraduateCount = 0;
  let homeroomTeachersToCopyCount = 0;
  let totalEnrolledStudents = 0;

  const classMappings: RolloverClassMappingPreview[] = sourceClasses.map((sc) => {
    const enrolledCount = countByClassId.get(sc.id) || 0;
    totalEnrolledStudents += enrolledCount;
    if (sc.class_teacher_id) {
      homeroomTeachersToCopyCount += 1;
    }

    const defaultAction = getDefaultActionForGrade(sc.grade);
    if (defaultAction === 'graduate') {
      willGraduateCount += enrolledCount;
    } else if (defaultAction === 'pending_stream') {
      grade11Count += enrolledCount;
    } else {
      willPromoteCount += enrolledCount;
    }

    const suggestedNextGrade = sc.grade < 13 ? sc.grade + 1 : null;
    const suggestedTargetClassName = suggestedNextGrade
      ? computeNextClassName(sc.name, sc.grade, suggestedNextGrade)
      : null;

    const matchedNextClass =
      suggestedNextGrade && suggestedTargetClassName
        ? targetByKey.get(buildClassLookupKey(suggestedNextGrade, suggestedTargetClassName))
        : undefined;

    const matchedCloneClass = targetByKey.get(buildClassLookupKey(sc.grade, sc.name));

    return {
      sourceClassId: sc.id,
      sourceClassName: sc.name,
      sourceGrade: sc.grade,
      sectionId: sc.section_id ?? null,
      sectionName: sc.section_name ?? null,
      classTeacherId: sc.class_teacher_id ?? null,
      classTeacherName: sc.class_teacher_name ?? null,
      enrolledCount,
      defaultAction,
      suggestedNextGrade,
      suggestedTargetClassName,
      existingTargetClassId: matchedNextClass?.id ?? null,
      existingTargetClassName: matchedNextClass?.name ?? null,
      cloneTargetClassId: matchedCloneClass?.id ?? null,
      cloneTargetClassName: sc.name
    };
  });

  const grade11Students = targetDb
    .prepare(
      `
      SELECT st.id as studentId, st.admission_no as admissionNo, st.full_name as fullName,
             c.id as sourceClassId, c.name as sourceClassName
      FROM enrollments e
      JOIN students st ON e.student_id = st.id
      JOIN classes c ON e.class_id = c.id
      WHERE e.academic_year_id = ? AND e.status = 'enrolled' AND st.status = 'Active' AND c.grade = 11
      ORDER BY c.name ASC, st.admission_no ASC
    `
    )
    .all(sourceYear.id) as unknown as RolloverPreviewResult['grade11Students'];

  return {
    sourceYear,
    targetYear,
    sourceClassCount: sourceClasses.length,
    targetClassCount: targetClasses.length,
    targetYearAlreadyHasClasses: targetClasses.length > 0,
    targetYearAlreadyHasEnrollments: Number(targetEnrollCountRow?.cnt || 0) > 0,
    sourceAlreadyRolledOverCount: Number(sourceAlreadyRolledRow?.cnt || 0),
    totalEnrolledStudents,
    summary: {
      willPromoteCount,
      grade11Count,
      willGraduateCount,
      homeroomTeachersToCopyCount,
      authorizationsToCopyCount: Number(authCountRow?.cnt || 0)
    },
    classMappings,
    targetClasses,
    grade11Students
  };
}

export function executeRollover(
  params: ExecuteRolloverParams,
  actor: { id: number; username: string | null },
  ipAddress: string = '127.0.0.1',
  targetDb: DatabaseSync = db
): ExecuteRolloverResult {
  const { sourceYear, targetYear } = resolveYearPair(params.sourceYearId, params.targetYearId, targetDb);
  const cloneClasses = params.cloneClasses !== false;
  const copyTeacherAssignments = params.copyTeacherAssignments !== false;
  const activateTargetYear = params.activateTargetYear !== false;
  const createPreRolloverBackup = params.createPreRolloverBackup !== false;
  const allowIncremental = Boolean(params.allowIncremental);

  const sourceClasses = targetDb
    .prepare(
      `
      SELECT id, grade, name, section_id, class_teacher_id
      FROM classes
      WHERE academic_year_id = ?
      ORDER BY grade ASC, name ASC
    `
    )
    .all(sourceYear.id) as Array<{
      id: number;
      grade: number;
      name: string;
      section_id: number | null;
      class_teacher_id: number | null;
    }>;

  if (sourceClasses.length === 0) {
    throw new AcademicRolloverError(
      400,
      `Academic Year ${sourceYear.name} has no classes configured to roll over.`,
      'NO_SOURCE_CLASSES'
    );
  }

  const overlapCountRow = targetDb
    .prepare(
      `
      SELECT COUNT(*) as cnt
      FROM enrollments e_src
      JOIN enrollments e_tgt ON e_tgt.student_id = e_src.student_id AND e_tgt.academic_year_id = ?
      WHERE e_src.academic_year_id = ?
    `
    )
    .get(targetYear.id, sourceYear.id) as { cnt: number };

  if (!allowIncremental && Number(overlapCountRow?.cnt || 0) > 0) {
    throw new AcademicRolloverError(
      409,
      `Rollover into Academic Year ${targetYear.name} has already been executed for ${overlapCountRow.cnt} student(s).`,
      'ROLLOVER_ALREADY_EXECUTED',
      { existingOverlapCount: Number(overlapCountRow.cnt) }
    );
  }

  // Also guard against duplicate click when all active source enrollments are already marked promoted
  // and target year already has classes/enrollments (e.g. graduating-only or already committed batches)
  const activeSourceEnrollCountRow = targetDb
    .prepare(
      `
      SELECT COUNT(*) as cnt
      FROM enrollments e
      JOIN students st ON e.student_id = st.id
      WHERE e.academic_year_id = ? AND e.status = 'enrolled' AND st.status = 'Active'
    `
    )
    .get(sourceYear.id) as { cnt: number };

  const targetClassesPreCountRow = targetDb
    .prepare('SELECT COUNT(*) as cnt FROM classes WHERE academic_year_id = ?')
    .get(targetYear.id) as { cnt: number };

  if (
    !allowIncremental &&
    Number(activeSourceEnrollCountRow?.cnt || 0) === 0 &&
    Number(targetClassesPreCountRow?.cnt || 0) > 0
  ) {
    throw new AcademicRolloverError(
      409,
      `Academic Year ${targetYear.name} already has classes configured and no pending active enrollments remain in ${sourceYear.name}.`,
      'ROLLOVER_ALREADY_EXECUTED'
    );
  }

  // Create automatic pre-rollover Master Backup before mutating enrollment or class data
  let preBackup: BackupHistoryRecord | null = null;
  if (createPreRolloverBackup) {
    preBackup = createManagedBackup({
      kind: 'master',
      triggerSource: 'manual_master',
      actor: { id: actor.id, username: actor.username || 'admin' },
      ipAddress,
      targetDb
    });
  }

  const classActionMap = new Map<number, RolloverClassActionInput>();
  for (const item of params.classActions || []) {
    if (Number.isInteger(item?.sourceClassId)) {
      classActionMap.set(Number(item.sourceClassId), item);
    }
  }

  const studentOverrideMap = new Map<number, RolloverStudentOverrideInput>();
  for (const item of params.studentOverrides || []) {
    if (Number.isInteger(item?.studentId)) {
      studentOverrideMap.set(Number(item.studentId), item);
    }
  }

  let clonedClassesCount = 0;
  let copiedHomeroomCount = 0;
  let copiedAuthorizationsCount = 0;
  let promotedCount = 0;
  let retainedCount = 0;
  let pendingStreamCount = 0;
  let graduatedCount = 0;
  let skippedAlreadyEnrolledCount = 0;

  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    // 1. Load existing target classes and index by (grade, normalized name) and id
    const targetClasses = targetDb
      .prepare('SELECT id, grade, name, section_id, class_teacher_id FROM classes WHERE academic_year_id = ?')
      .all(targetYear.id) as Array<{
        id: number;
        grade: number;
        name: string;
        section_id: number | null;
        class_teacher_id: number | null;
      }>;

    const targetByKey = new Map<string, { id: number; grade: number; name: string; section_id: number | null; class_teacher_id: number | null }>();
    const targetById = new Map<number, { id: number; grade: number; name: string; section_id: number | null; class_teacher_id: number | null }>();
    for (const tc of targetClasses) {
      targetByKey.set(buildClassLookupKey(tc.grade, tc.name), tc);
      targetById.set(tc.id, tc);
    }

    const sourceToSameGradeTargetId = new Map<number, number>();
    const insertClassStmt = targetDb.prepare(
      'INSERT INTO classes (grade, name, academic_year_id, class_teacher_id, section_id) VALUES (?, ?, ?, ?, ?)'
    );

    // 2. Clone class structures into targetYear
    for (const sc of sourceClasses) {
      const key = buildClassLookupKey(sc.grade, sc.name);
      let matched = targetByKey.get(key);
      if (!matched && cloneClasses) {
        const res = insertClassStmt.run(
          sc.grade,
          sc.name,
          targetYear.id,
          copyTeacherAssignments ? sc.class_teacher_id : null,
          sc.section_id
        );
        const newId = Number(res.lastInsertRowid);
        matched = {
          id: newId,
          grade: sc.grade,
          name: sc.name,
          section_id: sc.section_id,
          class_teacher_id: copyTeacherAssignments ? sc.class_teacher_id : null
        };
        targetByKey.set(key, matched);
        targetById.set(newId, matched);
        clonedClassesCount += 1;
      }
      if (matched) {
        sourceToSameGradeTargetId.set(sc.id, matched.id);
      }
    }

    // 3. Optionally carry forward homeroom teacher assignments & academic staff authorizations
    if (copyTeacherAssignments) {
      const srcTeacherAssignments = targetDb
        .prepare(
          `
          SELECT teacher_id, class_id, subject_id, assignment_type
          FROM teacher_assignments
          WHERE academic_year_id = ? AND assignment_type = 'class_teacher'
        `
        )
        .all(sourceYear.id) as Array<{
          teacher_id: number;
          class_id: number;
          subject_id: number | null;
          assignment_type: string;
        }>;

      const existingTargetTeacherAssignStmt = targetDb.prepare(
        `
        SELECT 1 FROM teacher_assignments
        WHERE teacher_id = ? AND class_id = ? AND assignment_type = 'class_teacher' AND academic_year_id = ?
        LIMIT 1
      `
      );
      const insertTeacherAssignStmt = targetDb.prepare(
        `
        INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id)
        VALUES (?, ?, ?, 'class_teacher', ?)
      `
      );

      for (const ta of srcTeacherAssignments) {
        const mappedTargetClassId = sourceToSameGradeTargetId.get(ta.class_id);
        if (!mappedTargetClassId) continue;
        const already = existingTargetTeacherAssignStmt.get(ta.teacher_id, mappedTargetClassId, targetYear.id);
        if (!already) {
          insertTeacherAssignStmt.run(ta.teacher_id, mappedTargetClassId, ta.subject_id ?? null, targetYear.id);
          copiedHomeroomCount += 1;
        }
      }

      // Ensure classes with class_teacher_id have a class_teacher assignment row if source had only class_teacher_id or synced
      for (const sc of sourceClasses) {
        if (!sc.class_teacher_id) continue;
        const mappedTargetClassId = sourceToSameGradeTargetId.get(sc.id);
        if (!mappedTargetClassId) continue;
        const targetCls = targetById.get(mappedTargetClassId);
        if (targetCls && !targetCls.class_teacher_id) {
          targetDb.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(sc.class_teacher_id, mappedTargetClassId);
          targetCls.class_teacher_id = sc.class_teacher_id;
        }
        const already = existingTargetTeacherAssignStmt.get(sc.class_teacher_id, mappedTargetClassId, targetYear.id);
        if (!already) {
          insertTeacherAssignStmt.run(sc.class_teacher_id, mappedTargetClassId, null, targetYear.id);
          copiedHomeroomCount += 1;
        }
      }

      const srcAuthorizations = targetDb
        .prepare(
          `
          SELECT asa.user_id, asa.auth_role, asa.grade_band
          FROM academic_staff_authorizations asa
          JOIN staff u ON asa.user_id = u.id
          WHERE asa.academic_year_id = ? AND asa.is_active = 1 AND u.is_active = 1
        `
        )
        .all(sourceYear.id) as Array<{
          user_id: number;
          auth_role: string;
          grade_band: string;
        }>;

      const existingAuthStmt = targetDb.prepare(
        `
        SELECT 1 FROM academic_staff_authorizations
        WHERE user_id = ? AND academic_year_id = ? AND auth_role = ? AND grade_band = ? AND is_active = 1
        LIMIT 1
      `
      );
      const insertAuthStmt = targetDb.prepare(
        `
        INSERT INTO academic_staff_authorizations (
          user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id
        ) VALUES (?, ?, ?, ?, 1, ?)
      `
      );

      for (const auth of srcAuthorizations) {
        const exists = existingAuthStmt.get(auth.user_id, targetYear.id, auth.auth_role, auth.grade_band);
        if (!exists) {
          insertAuthStmt.run(auth.user_id, targetYear.id, auth.auth_role, auth.grade_band, actor.id || auth.user_id);
          copiedAuthorizationsCount += 1;
        }
      }
    }

    // 4. Resolve helper to ensure a target class exists for promote/retain
    const resolveTargetClassId = (
      sourceClass: { id: number; grade: number; name: string; section_id: number | null; class_teacher_id: number | null },
      action: 'promote' | 'retain',
      explicitTargetClassId?: number | null
    ): number => {
      if (explicitTargetClassId) {
        const explicit = targetById.get(Number(explicitTargetClassId));
        if (!explicit) {
          throw new AcademicRolloverError(
            400,
            `Target class ID ${explicitTargetClassId} does not belong to Academic Year ${targetYear.name}.`,
            'INVALID_TARGET_CLASS'
          );
        }
        return explicit.id;
      }

      if (action === 'retain') {
        const sameId = sourceToSameGradeTargetId.get(sourceClass.id);
        if (sameId) return sameId;
        const res = insertClassStmt.run(
          sourceClass.grade,
          sourceClass.name,
          targetYear.id,
          copyTeacherAssignments ? sourceClass.class_teacher_id : null,
          sourceClass.section_id
        );
        const newId = Number(res.lastInsertRowid);
        const created = {
          id: newId,
          grade: sourceClass.grade,
          name: sourceClass.name,
          section_id: sourceClass.section_id,
          class_teacher_id: copyTeacherAssignments ? sourceClass.class_teacher_id : null
        };
        targetByKey.set(buildClassLookupKey(created.grade, created.name), created);
        targetById.set(newId, created);
        sourceToSameGradeTargetId.set(sourceClass.id, newId);
        clonedClassesCount += 1;
        return newId;
      }

      // action === 'promote'
      const nextGrade = sourceClass.grade + 1;
      if (nextGrade > 13) {
        throw new AcademicRolloverError(
          400,
          `Class ${sourceClass.name} (Grade ${sourceClass.grade}) cannot be promoted above Grade 13.`,
          'INVALID_PROMOTION_GRADE'
        );
      }

      const nextName = computeNextClassName(sourceClass.name, sourceClass.grade, nextGrade);
      const exactMatch = targetByKey.get(buildClassLookupKey(nextGrade, nextName));
      if (exactMatch) {
        return exactMatch.id;
      }

      // Fallback: if exact predicted name isn't present, look for any class in target year with same suffix or auto-create
      const res = insertClassStmt.run(
        nextGrade,
        nextName,
        targetYear.id,
        null,
        null
      );
      const newId = Number(res.lastInsertRowid);
      const created = {
        id: newId,
        grade: nextGrade,
        name: nextName,
        section_id: null,
        class_teacher_id: null
      };
      targetByKey.set(buildClassLookupKey(nextGrade, nextName), created);
      targetById.set(newId, created);
      clonedClassesCount += 1;
      return newId;
    };

    // 5. Transition active students from sourceYear
    const sourceClassById = new Map(sourceClasses.map((sc) => [sc.id, sc]));
    const activeEnrollments = targetDb
      .prepare(
        `
        SELECT e.id as enrollment_id, e.student_id, e.class_id, st.status as student_status
        FROM enrollments e
        JOIN students st ON e.student_id = st.id
        WHERE e.academic_year_id = ? AND e.status = 'enrolled' AND st.status = 'Active'
      `
      )
      .all(sourceYear.id) as Array<{
        enrollment_id: number;
        student_id: number;
        class_id: number;
        student_status: string;
      }>;

    const markSourcePromotedStmt = targetDb.prepare("UPDATE enrollments SET status = 'promoted' WHERE id = ?");
    const markStudentGraduatedStmt = targetDb.prepare("UPDATE students SET status = 'Graduated' WHERE id = ?");
    const checkTargetEnrolledStmt = targetDb.prepare(
      'SELECT id FROM enrollments WHERE student_id = ? AND academic_year_id = ? LIMIT 1'
    );
    const insertTargetEnrollmentStmt = targetDb.prepare(
      "INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, ?, NULL, 'enrolled')"
    );

    for (const enr of activeEnrollments) {
      const sc = sourceClassById.get(enr.class_id);
      if (!sc) continue;

      const existingTarget = checkTargetEnrolledStmt.get(enr.student_id, targetYear.id) as { id: number } | undefined;
      if (existingTarget) {
        skippedAlreadyEnrolledCount += 1;
        continue;
      }

      const studentOverride = studentOverrideMap.get(enr.student_id);
      const classOverride = classActionMap.get(sc.id);

      const action: RolloverAction =
        studentOverride?.action ||
        classOverride?.action ||
        getDefaultActionForGrade(sc.grade);

      const explicitTargetClassId =
        studentOverride?.targetClassId ??
        classOverride?.targetClassId ??
        null;

      if (action === 'graduate') {
        markSourcePromotedStmt.run(enr.enrollment_id);
        markStudentGraduatedStmt.run(enr.student_id);
        graduatedCount += 1;
      } else if (action === 'pending_stream') {
        if (explicitTargetClassId) {
          const resolvedId = resolveTargetClassId(sc, 'promote', explicitTargetClassId);
          markSourcePromotedStmt.run(enr.enrollment_id);
          insertTargetEnrollmentStmt.run(enr.student_id, resolvedId, targetYear.id);
          promotedCount += 1;
        } else {
          markSourcePromotedStmt.run(enr.enrollment_id);
          pendingStreamCount += 1;
        }
      } else if (action === 'retain') {
        const resolvedId = resolveTargetClassId(sc, 'retain', explicitTargetClassId);
        markSourcePromotedStmt.run(enr.enrollment_id);
        insertTargetEnrollmentStmt.run(enr.student_id, resolvedId, targetYear.id);
        retainedCount += 1;
      } else {
        // promote
        if (sc.grade >= 13) {
          markSourcePromotedStmt.run(enr.enrollment_id);
          markStudentGraduatedStmt.run(enr.student_id);
          graduatedCount += 1;
        } else {
          const resolvedId = resolveTargetClassId(sc, 'promote', explicitTargetClassId);
          markSourcePromotedStmt.run(enr.enrollment_id);
          insertTargetEnrollmentStmt.run(enr.student_id, resolvedId, targetYear.id);
          promotedCount += 1;
        }
      }
    }

    // 6. Recalculate Boys-then-Girls index-sorted roll numbers in targetYear
    const rollRes = recalculateAllClasses(targetDb, targetYear.id);

    // 7. Activate target year if requested
    if (activateTargetYear) {
      targetDb.prepare('UPDATE academic_years SET is_current = 0').run();
      targetDb.prepare('UPDATE academic_years SET is_current = 1 WHERE id = ?').run(targetYear.id);

      const yearTerms = targetDb
        .prepare('SELECT id, is_current FROM academic_terms WHERE academic_year_id = ? ORDER BY term_number ASC')
        .all(targetYear.id) as Array<{ id: number; is_current: number }>;
      if (yearTerms.length > 0 && !yearTerms.some((t) => Number(t.is_current) === 1)) {
        targetDb.prepare('UPDATE academic_terms SET is_current = 0 WHERE academic_year_id = ?').run(targetYear.id);
        targetDb.prepare('UPDATE academic_terms SET is_current = 1 WHERE id = ?').run(yearTerms[0].id);
      }
    }

    // 8. Transactional audit log
    logAuditTx(
      targetDb,
      actor.id,
      actor.username,
      'ACADEMIC_YEAR_ROLLOVER',
      'academic_years',
      targetYear.id,
      {
        sourceYearId: sourceYear.id,
        sourceYearName: sourceYear.name,
        targetYearId: targetYear.id,
        targetYearName: targetYear.name,
        clonedClassesCount,
        copiedHomeroomCount,
        copiedAuthorizationsCount,
        promotedCount,
        retainedCount,
        pendingStreamCount,
        graduatedCount,
        skippedAlreadyEnrolledCount,
        rollNumberClassesProcessed: rollRes.classesProcessed,
        rollNumbersUpdated: rollRes.totalUpdated,
        activateTargetYear,
        preBackupId: preBackup?.id ?? null,
        preBackupFile: preBackup?.file_name ?? null
      },
      ipAddress
    );

    targetDb.exec('COMMIT;');

    const updatedSource = targetDb
      .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
      .get(sourceYear.id) as unknown as AcademicYearRow;
    const updatedTarget = targetDb
      .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
      .get(targetYear.id) as unknown as AcademicYearRow;

    return {
      sourceYear: updatedSource,
      targetYear: updatedTarget,
      backup: preBackup
        ? {
            id: preBackup.id,
            fileName: preBackup.file_name,
            targetDate: preBackup.target_date,
            sha256: preBackup.sha256
          }
        : null,
      clonedClassesCount,
      copiedHomeroomCount,
      copiedAuthorizationsCount,
      promotedCount,
      retainedCount,
      pendingStreamCount,
      graduatedCount,
      skippedAlreadyEnrolledCount,
      rollNumberClassesProcessed: rollRes.classesProcessed,
      rollNumbersUpdated: rollRes.totalUpdated,
      targetYearActivated: activateTargetYear
    };
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}
