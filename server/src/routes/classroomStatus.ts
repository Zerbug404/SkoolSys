import { Router } from 'express';
import { db } from '../db/database.js';
import { requireAuth, requireRole, canAccessSection, isAdminRole } from '../middleware/auth.js';
import { logAudit } from '../utils/audit.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';
import { formatCsvCell } from '../utils/csv.js';
import {
  resolveActivePeriodContext,
  getTimetableConfig,
  updateTimetableConfig,
  matchPeriodByTime
} from '../services/timetableService.js';

const router = Router();

// ============================================================================
// GET /api/classroom-status/context
// Retrieve active period, civil date, time, and timetable configuration context
// ============================================================================
router.get('/context', requireAuth, (req, res) => {
  try {
    const { date, period, time } = req.query;
    const overrideDate = date && isValidCivilDate(String(date)) ? String(date) : undefined;
    const overridePeriod = period && !isNaN(Number(period)) ? Number(period) : undefined;
    const customTime = time ? String(time) : undefined;

    const context = resolveActivePeriodContext(overrideDate, overridePeriod, customTime);
    if (!context.periodNumber && overridePeriod === undefined && context.availablePeriods.length > 0 && context.state === 'active') {
      const teachingPeriods = context.availablePeriods.filter((p) => p.isTeaching && p.periodNumber !== null);
      context.autoSelectedPeriod = matchPeriodByTime(context.currentTime, teachingPeriods);
    }
    const liveCtx = overridePeriod !== undefined
      ? resolveActivePeriodContext(overrideDate, undefined, customTime)
      : context;
    context.livePeriodNumber = liveCtx.isBreak ? null : (liveCtx.periodNumber ?? liveCtx.autoSelectedPeriod ?? null);
    res.json({ context });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to resolve period context.' });
  }
});

// ============================================================================
// GET /api/classroom-status/overview
// School-wide or section-scoped classroom monitoring grid for active period
// ============================================================================
router.get('/overview', requireAuth, (req, res) => {
  const user = req.user!;
  try {
    const { date, period, time } = req.query;
    const overrideDate = date && isValidCivilDate(String(date)) ? String(date) : undefined;
    if (period !== undefined && (typeof period !== 'string' || !/^[1-9]$/.test(period))) {
      res.status(400).json({ error: 'Invalid period parameter (expected 1..9).', code: 'INVALID_PERIOD' });
      return;
    }
    const overridePeriod = period === undefined ? undefined : Number(period);
    const customTime = time ? String(time) : undefined;

    let context = resolveActivePeriodContext(overrideDate, overridePeriod, customTime);
    const todayCivil = getColomboCivilDate();
    if (
      overrideDate &&
      overrideDate < todayCivil &&
      overridePeriod === undefined &&
      !customTime &&
      context.state !== 'holiday' &&
      context.state !== 'weekend' &&
      context.state !== 'exam_day' &&
      context.state !== 'unconfigured'
    ) {
      context = resolveActivePeriodContext(overrideDate, 1, customTime);
    }
    const activeDate = context.schoolDate;

    const isSchoolEnded =
      context.state === 'after_school' ||
      context.state === 'weekend' ||
      context.state === 'holiday' ||
      context.state === 'exam_day';

    const liveCtx = overridePeriod !== undefined
      ? resolveActivePeriodContext(overrideDate, undefined, customTime)
      : context;
    context.livePeriodNumber = liveCtx.isBreak ? null : (liveCtx.periodNumber ?? liveCtx.autoSelectedPeriod ?? null);

    // Period auto-selection according to current civil time:
    // Only teaching periods can be tracked for classroom status
    let activePeriod = context.periodNumber;
    if (overridePeriod !== undefined) {
      activePeriod = overridePeriod;
      context.periodNumber = activePeriod;
      const matched = context.availablePeriods.find((p) => p.periodNumber === activePeriod && p.isTeaching);
      if (matched) {
        context.periodName = matched.name;
        context.startTime = matched.startTime;
        context.endTime = matched.endTime;
      }
    }

    // Fetch accessible sections
    const allSections = db.prepare(`
      SELECT id, name, description, grade_range
      FROM sections
      ORDER BY name ASC
    `).all() as any[];

    const visibleSections = isAdminRole(user.role)
      ? allSections
      : allSections.filter((s: any) => canAccessSection(user, s.id));

    const activeYearRow = (
      db
        .prepare('SELECT id FROM academic_years WHERE start_date <= ? AND end_date >= ? ORDER BY is_current DESC LIMIT 1')
        .get(activeDate, activeDate) ||
      db.prepare('SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1').get()
    ) as { id: number } | undefined;
    const activeYearId = activeYearRow ? Number(activeYearRow.id) : null;

    let totalClasses = 0;
    let teachingCount = 0;
    let notTeachingCount = 0;
    let otherActivityCount = 0;
    let pendingCount = 0;
    let schoolEndedCount = 0;

    const sectionsWithClasses = visibleSections.map((sec: any) => {
      const classes = db.prepare(`
        SELECT c.id, c.name, c.grade, c.class_teacher_id,
               u.full_name as class_teacher_name
        FROM classes c
        LEFT JOIN staff u ON c.class_teacher_id = u.id
        WHERE c.section_id = ?
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(sec.id, activeYearId, activeYearId) as any[];

      const classesWithStatus = classes.map((cls: any) => {
        totalClasses++;

        let statusRecord: any = null;
        if (activePeriod) {
          statusRecord = db.prepare(`
            SELECT cps.id, cps.status, cps.activity_note, cps.revision, cps.updated_at,
                   u.full_name as recorded_by_name, u.full_name as recorded_by_username
            FROM classroom_period_statuses cps
            JOIN staff u ON cps.recorded_by_user_id = u.id
            WHERE cps.class_id = ? AND cps.school_date = ? AND cps.period_number = ?
          `).get(cls.id, activeDate, activePeriod) as any;
        }

        const displayStatus = statusRecord ? statusRecord.status : 'pending';

        if (displayStatus === 'teaching') teachingCount++;
        else if (displayStatus === 'not_teaching') notTeachingCount++;
        else if (displayStatus === 'other_activity') otherActivityCount++;
        else {
          pendingCount++;
          if (isSchoolEnded && overridePeriod === undefined) {
            schoolEndedCount++;
          }
        }

        return {
          id: cls.id,
          name: cls.name,
          grade: cls.grade,
          classTeacherId: cls.class_teacher_id,
          classTeacherName: cls.class_teacher_name,
          status: displayStatus,
          statusRecordId: statusRecord?.id || null,
          revision: statusRecord?.revision || 0,
          activityNote: statusRecord?.activity_note || null,
          recordedBy: statusRecord?.recorded_by_name || null,
          recordedAt: statusRecord?.updated_at || null
        };
      });

      return {
        id: sec.id,
        name: sec.name,
        description: sec.description,
        gradeRange: sec.grade_range,
        classes: classesWithStatus
      };
    });

    // For Principal: report any unassigned classes (section_id IS NULL)
    let unassignedClasses: any[] = [];
    if (isAdminRole(user.role)) {
      const unassigned = db.prepare(`
        SELECT c.id, c.name, c.grade, c.class_teacher_id,
               u.full_name as class_teacher_name
        FROM classes c
        LEFT JOIN staff u ON c.class_teacher_id = u.id
        WHERE c.section_id IS NULL
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(activeYearId, activeYearId) as any[];

      unassignedClasses = unassigned.map((cls: any) => {
        let statusRecord: any = null;
        if (activePeriod) {
          statusRecord = db.prepare(`
            SELECT cps.id, cps.status, cps.activity_note, cps.revision, cps.updated_at,
                   u.full_name as recorded_by_name
            FROM classroom_period_statuses cps
            JOIN staff u ON cps.recorded_by_user_id = u.id
            WHERE cps.class_id = ? AND cps.school_date = ? AND cps.period_number = ?
          `).get(cls.id, activeDate, activePeriod) as any;
        }

        return {
          id: cls.id,
          name: cls.name,
          grade: cls.grade,
          classTeacherId: cls.class_teacher_id,
          classTeacherName: cls.class_teacher_name,
          status: statusRecord ? statusRecord.status : 'pending',
          statusRecordId: statusRecord?.id || null,
          revision: statusRecord?.revision || 0,
          activityNote: statusRecord?.activity_note || null,
          recordedBy: statusRecord?.recorded_by_name || null,
          recordedAt: statusRecord?.updated_at || null
        };
      });
    }

    res.json({
      context,
      sections: sectionsWithClasses,
      unassignedClasses,
      summary: {
        total: totalClasses,
        teaching: teachingCount,
        notTeaching: notTeachingCount,
        otherActivity: otherActivityCount,
        pending: pendingCount,
        schoolEnded: schoolEndedCount
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to retrieve classroom status overview.' });
  }
});

// ============================================================================
// POST /api/classroom-status/record
// Record or edit teaching status for a classroom during a period
// ============================================================================
router.post('/record', requireAuth, (req, res) => {
  const user = req.user!;
  const { classId, status, periodNumber, schoolDate, activityNote, expectedRevision } = req.body;

  // 1. Validate Class
  const cId = Number(classId);
  if (!classId || isNaN(cId) || cId <= 0) {
    res.status(400).json({ error: 'Valid classId is required.', code: 'INVALID_CLASS_ID' });
    return;
  }

  const cls = db.prepare(`
    SELECT c.id, c.name, c.section_id, s.name as section_name
    FROM classes c
    LEFT JOIN sections s ON c.section_id = s.id
    WHERE c.id = ?
  `).get(cId) as any;

  if (!cls) {
    res.status(404).json({ error: 'Classroom not found.', code: 'CLASS_NOT_FOUND' });
    return;
  }

  // 2. Validate Status
  const validStatuses = ['teaching', 'not_teaching', 'other_activity'];
  if (!status || !validStatuses.includes(status)) {
    res.status(400).json({
      error: `Invalid status "${status}". Allowed values: teaching, not_teaching, other_activity.`,
      code: 'INVALID_STATUS'
    });
    return;
  }

  // 3. Authorization Check
  if (!isAdminRole(user.role)) {
    if (!cls.section_id || !canAccessSection(user, cls.section_id)) {
      res.status(403).json({
        error: 'Access denied. You are not authorized to record status for this section.',
        code: 'FORBIDDEN_SECTION_CLASS'
      });
      return;
    }
  }

  // 4. Resolve Target Period & Date
  let targetDate = schoolDate;
  if (!targetDate) {
    targetDate = getColomboCivilDate();
  } else if (!isValidCivilDate(targetDate)) {
    res.status(400).json({ error: 'Invalid schoolDate format (YYYY-MM-DD).', code: 'INVALID_DATE' });
    return;
  }

  const dateCtx = resolveActivePeriodContext(targetDate);
  if (dateCtx.state === 'holiday' || dateCtx.state === 'exam_day') {
    res.status(400).json({
      error:
        dateCtx.message ||
        `Classroom status monitoring is closed on ${dateCtx.state === 'exam_day' ? 'Exam Days' : 'Holidays'}.`,
      code: dateCtx.state === 'exam_day' ? 'EXAM_DAY_WALKTHROUGH_DISABLED' : 'HOLIDAY_WALKTHROUGH_DISABLED',
      context: dateCtx
    });
    return;
  }

  let targetPeriod = periodNumber ? Number(periodNumber) : null;
  if (!targetPeriod || isNaN(targetPeriod)) {
    if (!dateCtx.periodNumber || dateCtx.isBreak) {
      res.status(400).json({
        error: dateCtx.message || 'No active teaching period currently in progress.',
        code: 'NO_ACTIVE_PERIOD',
        context: dateCtx
      });
      return;
    }
    targetPeriod = dateCtx.periodNumber;
  }

  // Enforce: ONLY teaching periods can have status recorded
  const periodCtx = resolveActivePeriodContext(targetDate, targetPeriod);
  const targetPeriodInfo = periodCtx.availablePeriods.find((p) => p.periodNumber === targetPeriod && p.isTeaching);
  if (!targetPeriodInfo) {
    res.status(400).json({
      error: `Period ${targetPeriod} is not an active teaching period on ${targetDate}. Only teaching periods can be tracked for classroom status.`,
      code: 'NOT_A_TEACHING_PERIOD'
    });
    return;
  }

  if (targetPeriod < 1 || targetPeriod > 9) {
    res.status(400).json({ error: 'periodNumber must be between 1 and 9.', code: 'INVALID_PERIOD' });
    return;
  }

  try {
    db.exec('BEGIN IMMEDIATE;');

    const existing = db.prepare(`
      SELECT cps.id, cps.status, cps.revision, cps.activity_note, cps.updated_at,
             u.full_name as recorded_by_name
      FROM classroom_period_statuses cps
      JOIN staff u ON cps.recorded_by_user_id = u.id
      WHERE cps.class_id = ? AND cps.school_date = ? AND cps.period_number = ?
    `).get(cId, targetDate, targetPeriod) as any;

    // 5. Concurrency & Revision Conflict Check
    if (existing && existing.revision !== Number(expectedRevision ?? 0)) {
      db.exec('ROLLBACK;');
      res.status(409).json({
        error: 'Conflict: Classroom status has been updated by another user.',
        code: 'STATUS_REVISION_CONFLICT',
        currentStatus: {
          id: existing.id,
          classId: cId,
          periodNumber: targetPeriod,
          schoolDate: targetDate,
          status: existing.status,
          activityNote: existing.activity_note,
          revision: existing.revision,
          recordedBy: existing.recorded_by_name,
          updatedAt: existing.updated_at
        }
      });
      return;
    }

    let statusId: number;
    let newRevision: number;

    const cleanNote = activityNote !== undefined ? (activityNote ? String(activityNote).trim() : null) : null;

    if (existing) {
      newRevision = existing.revision + 1;
      db.prepare(`
        UPDATE classroom_period_statuses SET
          status = ?,
          activity_note = ?,
          recorded_by_user_id = ?,
          recorded_by_account_id = ?,
          revision = ?,
          updated_at = datetime('now')
        WHERE id = ?
      `).run(status, cleanNote, user.id, user.accountId ?? null, newRevision, existing.id);
      statusId = existing.id;
    } else {
      newRevision = 1;
      const insRes = db.prepare(`
        INSERT INTO classroom_period_statuses (
          class_id, school_date, period_number, status, activity_note, recorded_by_user_id, recorded_by_account_id, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).run(cId, targetDate, targetPeriod, status, cleanNote, user.id, user.accountId ?? null);
      statusId = Number(insRes.lastInsertRowid);
    }

    db.exec('COMMIT;');

    // 6. Audit Trail Logging
    const auditAction = existing ? 'CLASSROOM_STATUS_UPDATE' : 'CLASSROOM_STATUS_RECORD';
    logAudit(
      user.id,
      user.username,
      auditAction,
      'classroom_period_statuses',
      String(statusId),
      {
        classId: cId,
        className: cls.name,
        sectionId: cls.section_id,
        sectionName: cls.section_name,
        schoolDate: targetDate,
        periodNumber: targetPeriod,
        previousStatus: existing?.status || null,
        newStatus: status,
        activityNote: cleanNote,
        revision: newRevision
      },
      req.ip
    );

    res.status(existing ? 200 : 201).json({
      success: true,
      message: `Classroom "${cls.name}" status recorded as "${status}".`,
      record: {
        id: statusId,
        classId: cId,
        className: cls.name,
        sectionId: cls.section_id,
        schoolDate: targetDate,
        periodNumber: targetPeriod,
        status,
        activityNote: cleanNote,
        revision: newRevision,
        recordedBy: user.full_name,
        updatedAt: new Date().toISOString()
      }
    });
  } catch (err: any) {
    try { db.exec('ROLLBACK;'); } catch {}
    res.status(500).json({ error: err.message || 'Failed to record classroom status.' });
  }
});

// ============================================================================
// GET /api/classroom-status/timetable
// Retrieve school timetable configuration and 9 periods
// ============================================================================
router.get('/timetable', requireAuth, (req, res) => {
  try {
    const config = getTimetableConfig();
    res.json({ config });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to retrieve timetable configuration.' });
  }
});

// ============================================================================
// PUT /api/classroom-status/timetable
// Configure official 9 teaching periods and break interval (Principal only)
// ============================================================================
router.put('/timetable', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const result = updateTimetableConfig(req.body);

    logAudit(
      req.user!.id,
      req.user!.username,
      'TIMETABLE_CONFIG_UPDATE',
      'timetable_settings',
      'primary',
      { periodsCount: req.body?.periods?.length, breakAfterPeriod: req.body?.breakAfterPeriod },
      req.ip
    );

    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update timetable configuration.' });
  }
});

// ============================================================================
// GET /api/classroom-status/history
// Historical status change events for a class and period (Audit review)
// ============================================================================
router.get('/history', requireAuth, (req, res) => {
  const user = req.user!;
  const { classId, date, period } = req.query;

  if (!classId) {
    res.status(400).json({ error: 'classId is required.' });
    return;
  }

  const cId = Number(classId);
  if (isNaN(cId) || cId <= 0) {
    res.status(400).json({ error: 'Valid classId is required.' });
    return;
  }

  const cls = db.prepare('SELECT id, name, section_id FROM classes WHERE id = ?').get(cId) as any;
  if (!cls) {
    res.status(404).json({ error: 'Classroom not found.' });
    return;
  }

  if (!isAdminRole(user.role) && (!cls.section_id || !canAccessSection(user, cls.section_id))) {
    res.status(403).json({ error: 'Access denied.' });
    return;
  }

  if (date !== undefined && date !== '') {
    if (!isValidCivilDate(String(date))) {
      res.status(400).json({ error: 'Invalid date parameter (expected YYYY-MM-DD).' });
      return;
    }
  }

  let periodNum: number | null = null;
  if (period !== undefined && period !== '') {
    periodNum = Number(period);
    if (!Number.isInteger(periodNum) || periodNum < 1 || periodNum > 9) {
      res.status(400).json({ error: 'Invalid period parameter (expected 1..9).' });
      return;
    }
  }

  try {
    let sql = `
      SELECT id, username, action, entity_type, entity_id, details, timestamp
      FROM audit_logs
      WHERE entity_type = 'classroom_period_statuses'
        AND json_valid(details)
        AND CAST(json_extract(details, '$.classId') AS INTEGER) = ?
    `;
    const params: any[] = [cId];

    if (date) {
      sql += ` AND json_extract(details, '$.schoolDate') = ?`;
      params.push(String(date));
    }

    if (periodNum !== null) {
      sql += ` AND CAST(json_extract(details, '$.periodNumber') AS INTEGER) = ?`;
      params.push(periodNum);
    }

    sql += ` ORDER BY id DESC LIMIT 50`;

    const logs = db.prepare(sql).all(...params) as any[];
    const parsedLogs = logs.map((l) => ({
      ...l,
      parsedDetails: l.details ? JSON.parse(l.details) : null
    }));

    res.json({ logs: parsedLogs });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to retrieve status history.' });
  }
});

// ============================================================================
// GET /api/classroom-status/export
// Single-day or multi-day bulk CSV export of classroom teaching statuses
// ============================================================================
const STATUS_LABELS: Record<string, string> = {
  teaching: 'Teaching',
  not_teaching: 'Not Teaching',
  other_activity: 'Other Activity'
};

function enumerateCivilDates(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${startDate}T12:00:00Z`);
  const limit = new Date(`${endDate}T12:00:00Z`);
  while (cursor.getTime() <= limit.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

router.get('/export', requireAuth, (req, res) => {
  const user = req.user!;
  try {
    const { date, startDate, endDate, period, sectionId } = req.query;

    let rangeStart: string;
    let rangeEnd: string;

    if (startDate !== undefined || endDate !== undefined) {
      const startStr = String(startDate || '');
      const endStr = String(endDate || '');
      if (!isValidCivilDate(startStr) || !isValidCivilDate(endStr)) {
        res.status(400).json({ error: 'startDate and endDate must both be valid YYYY-MM-DD dates.' });
        return;
      }
      if (startStr > endStr) {
        res.status(400).json({ error: 'startDate must be on or before endDate.' });
        return;
      }
      const diffDays = Math.round(
        (Date.parse(`${endStr}T12:00:00Z`) - Date.parse(`${startStr}T12:00:00Z`)) / 86400000
      );
      if (diffDays > 30) {
        res.status(400).json({ error: 'Bulk export range cannot exceed 31 days.' });
        return;
      }
      rangeStart = startStr;
      rangeEnd = endStr;
    } else {
      const targetDate = date !== undefined && String(date) !== '' ? String(date) : getColomboCivilDate();
      if (!isValidCivilDate(targetDate)) {
        res.status(400).json({ error: 'Invalid date parameter (expected YYYY-MM-DD).' });
        return;
      }
      rangeStart = targetDate;
      rangeEnd = targetDate;
    }

    let periodFilter: number | null = null;
    if (period !== undefined && String(period) !== '' && String(period) !== 'all') {
      const parsedPeriod = Number(period);
      if (!Number.isInteger(parsedPeriod) || parsedPeriod < 1 || parsedPeriod > 9) {
        res.status(400).json({ error: 'Invalid period parameter (expected 1-9 or all).' });
        return;
      }
      periodFilter = parsedPeriod;
    }

    let sectionFilter: number | null = null;
    if (sectionId !== undefined && String(sectionId) !== '' && String(sectionId) !== 'all') {
      const parsedSection = Number(sectionId);
      if (!Number.isInteger(parsedSection) || parsedSection <= 0) {
        res.status(400).json({ error: 'Invalid sectionId parameter.' });
        return;
      }
      if (!isAdminRole(user.role) && !canAccessSection(user, parsedSection)) {
        res.status(403).json({ error: 'Access denied for this section.' });
        return;
      }
      sectionFilter = parsedSection;
    }

    const allSections = db.prepare(`
      SELECT id, name, grade_range
      FROM sections
      ORDER BY name ASC
    `).all() as Array<{ id: number; name: string; grade_range: string | null }>;

    if (sectionFilter !== null && !allSections.some((s) => s.id === sectionFilter)) {
      res.status(404).json({ error: 'Section not found.' });
      return;
    }

    const visibleSections = isAdminRole(user.role)
      ? allSections
      : allSections.filter((s) => canAccessSection(user, s.id));

    if (!isAdminRole(user.role) && visibleSections.length === 0) {
      res.status(403).json({ error: 'No assigned sections available to export.' });
      return;
    }

    const targetSections = sectionFilter !== null
      ? visibleSections.filter((s) => s.id === sectionFilter)
      : visibleSections;

    const sectionIds = targetSections.map((s) => s.id);
    const sectionMap = new Map(targetSections.map((s) => [s.id, s.name]));

    let classes: Array<{
      id: number;
      name: string;
      grade: number | null;
      section_id: number | null;
      class_teacher_name: string | null;
    }> = [];

    const exportYearRow = (
      db
        .prepare('SELECT id FROM academic_years WHERE start_date <= ? AND end_date >= ? ORDER BY is_current DESC LIMIT 1')
        .get(rangeStart, rangeStart) ||
      db.prepare('SELECT id FROM academic_years WHERE is_current = 1 ORDER BY id LIMIT 1').get()
    ) as { id: number } | undefined;
    const exportYearId = exportYearRow ? Number(exportYearRow.id) : null;

    if (sectionIds.length > 0) {
      const placeholders = sectionIds.map(() => '?').join(',');
      classes = db.prepare(`
        SELECT c.id, c.name, c.grade, c.section_id, u.full_name as class_teacher_name
        FROM classes c
        LEFT JOIN staff u ON c.class_teacher_id = u.id
        WHERE c.section_id IN (${placeholders})
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(...sectionIds, exportYearId, exportYearId) as typeof classes;
    }

    if (isAdminRole(user.role) && sectionFilter === null) {
      const unassigned = db.prepare(`
        SELECT c.id, c.name, c.grade, c.section_id, u.full_name as class_teacher_name
        FROM classes c
        LEFT JOIN staff u ON c.class_teacher_id = u.id
        WHERE c.section_id IS NULL
          AND (? IS NULL OR c.academic_year_id = ? OR c.academic_year_id IS NULL)
        ORDER BY c.grade ASC, c.name ASC
      `).all(exportYearId, exportYearId) as typeof classes;
      classes = [...classes, ...unassigned];
    }

    let statusSql = `
      SELECT cps.class_id, cps.school_date, cps.period_number, cps.status, cps.activity_note,
             cps.revision, cps.updated_at, u.full_name as recorded_by_name
      FROM classroom_period_statuses cps
      JOIN staff u ON cps.recorded_by_user_id = u.id
      WHERE cps.school_date >= ? AND cps.school_date <= ?
    `;
    const statusParams: Array<string | number> = [rangeStart, rangeEnd];
    if (periodFilter !== null) {
      statusSql += ' AND cps.period_number = ?';
      statusParams.push(periodFilter);
    }

    const statusRows = db.prepare(statusSql).all(...statusParams) as Array<{
      class_id: number;
      school_date: string;
      period_number: number;
      status: string;
      activity_note: string | null;
      revision: number;
      updated_at: string | null;
      recorded_by_name: string | null;
    }>;

    const statusMap = new Map<string, (typeof statusRows)[number]>();
    for (const row of statusRows) {
      statusMap.set(`${row.class_id}|${row.school_date}|${row.period_number}`, row);
    }

    const headers = [
      'Date',
      'Calendar Day Type',
      'Period Number',
      'Period Name',
      'Section',
      'Grade',
      'Class',
      'Class Teacher',
      'Status',
      'Activity Note',
      'Recorded By',
      'Recorded At',
      'Revision'
    ];

    const lines: string[] = [headers.map((h) => formatCsvCell(h, false)).join(',')];
    const exportDates = enumerateCivilDates(rangeStart, rangeEnd);

    for (const d of exportDates) {
      const dayCtx = resolveActivePeriodContext(d);
      let dayTypeLabel = 'Regular School Day';
      if (dayCtx.state === 'holiday') {
        dayTypeLabel = dayCtx.calendarOverride?.title
          ? `Holiday: ${dayCtx.calendarOverride.title}`
          : 'Holiday';
      } else if (dayCtx.state === 'exam_day') {
        dayTypeLabel = dayCtx.calendarOverride?.title
          ? `Exam Day: ${dayCtx.calendarOverride.title}`
          : 'Exam Day';
      } else if (dayCtx.state === 'weekend') {
        dayTypeLabel = 'Weekend';
      } else if (dayCtx.calendarOverride) {
        const prefix = dayCtx.calendarOverride.dayType === 'special_school_day'
          ? 'Special School Day'
          : 'Calendar Override';
        dayTypeLabel = `${prefix}: ${dayCtx.calendarOverride.title}`;
      }

      const dayTeachingPeriods = dayCtx.availablePeriods
        .filter((p) => p.isTeaching && p.periodNumber !== null)
        .map((p) => ({ periodNumber: p.periodNumber as number, name: p.name }));

      const fallbackPeriods = Array.from({ length: 9 }, (_, i) => ({
        periodNumber: i + 1,
        name: `Period ${i + 1}`
      }));

      const periodsPool = dayTeachingPeriods.length > 0 ? dayTeachingPeriods : fallbackPeriods;
      const periodsToExport = periodFilter !== null
        ? [periodsPool.find((p) => p.periodNumber === periodFilter) || { periodNumber: periodFilter, name: `Period ${periodFilter}` }]
        : periodsPool;

      for (const periodInfo of periodsToExport) {
        for (const cls of classes) {
          const rec = statusMap.get(`${cls.id}|${d}|${periodInfo.periodNumber}`);
          const sectionName = cls.section_id ? (sectionMap.get(cls.section_id) || 'Section') : 'Unassigned Classes';
          const statusLabel = rec ? (STATUS_LABELS[rec.status] || rec.status) : 'Pending';

          const cells = [
            d,
            dayTypeLabel,
            periodInfo.periodNumber,
            periodInfo.name,
            sectionName,
            cls.grade ?? '',
            cls.name,
            cls.class_teacher_name || '',
            statusLabel,
            rec?.activity_note || '',
            rec?.recorded_by_name || '',
            rec?.updated_at || '',
            rec?.revision ?? 0
          ];

          lines.push(cells.map((cell) => formatCsvCell(cell, true)).join(','));
        }
      }
    }

    const rowCount = lines.length - 1;
    logAudit(
      user.id,
      user.username,
      'CLASSROOM_STATUS_CSV_EXPORT',
      'classroom_period_statuses',
      rangeStart === rangeEnd ? rangeStart : `${rangeStart}:${rangeEnd}`,
      {
        rangeStart,
        rangeEnd,
        periodFilter,
        sectionFilter,
        rowCount
      },
      req.ip
    );

    const filename = rangeStart === rangeEnd
      ? `classroom-status-${rangeStart}.csv`
      : `classroom-status-${rangeStart}_to_${rangeEnd}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(`\uFEFF${lines.join('\r\n')}`);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to export classroom status CSV.' });
  }
});

export default router;
