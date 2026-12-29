import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { logAudit } from '../utils/audit.js';
import {
  getSchoolProfile,
  updateSchoolProfile,
  getTimetableSchedules,
  updateDailyTimetableSchedule,
  copyTimetableSchedule,
  resetTimetableSchedule,
  DailyPeriodScheduleItem
} from '../services/schoolSettingsService.js';
import {
  listCalendarOverrides,
  getCalendarOverrideByDate,
  upsertCalendarOverride,
  importCalendarOverridesCsv,
  updateCalendarOverrideById,
  deleteCalendarOverride,
  CalendarServiceError
} from '../services/schoolCalendarService.js';
import {
  listAcademicPeriods,
  upsertAcademicPeriod,
  activateAcademicPeriod,
  upsertAcademicTerms,
  AcademicPeriodError
} from '../services/academicPeriodService.js';
import { resolveActivePeriodContext } from '../services/timetableService.js';
import { getColomboCivilDate, isValidCivilDate } from '../utils/dateUtils.js';

const router = Router();

// ============================================================================
// 1. School Information & Metadata Endpoints
// ============================================================================

/**
 * GET /api/admin/settings/school-profile
 * Retrieve official school profile, institutional metadata, and identity info.
 * Requires authentication.
 */
router.get('/school-profile', requireAuth, (req, res) => {
  try {
    const profile = getSchoolProfile();
    res.json({ profile });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to retrieve school profile.' });
  }
});

/**
 * PUT /api/admin/settings/school-profile
 * Update official school profile and institutional metadata.
 * Strictly restricted to Administrator (Principal).
 */
router.put('/school-profile', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const updated = updateSchoolProfile(req.body, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'UPDATE_SCHOOL_PROFILE',
      'school_information',
      1,
      {
        schoolName: updated.school_name_en,
        censusNo: updated.census_no,
        principal: updated.principal_name
      },
      req.ip
    );

    res.json({
      success: true,
      message: 'School profile and institutional metadata updated successfully.',
      profile: updated
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update school profile.' });
  }
});

// ============================================================================
// 2. Daily Timetable & Period Schedule Endpoints
// ============================================================================

/**
 * GET /api/admin/settings/timetable-schedules
 * Retrieve day-by-day timetable schedules (Monday - Sunday).
 * Optional query parameter: ?day=monday
 * Requires authentication.
 */
router.get('/timetable-schedules', requireAuth, (req, res) => {
  try {
    const { day } = req.query;
    const result = getTimetableSchedules(day ? String(day) : undefined);
    if (day) {
      res.json({ day, periods: result });
    } else {
      res.json(result);
    }
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to retrieve timetable schedules.' });
  }
});

/**
 * PUT /api/admin/settings/timetable-schedules/:day
 * Atomically update the period timetable schedule for a specific day.
 * Strictly restricted to Administrator (Principal).
 */
router.put('/timetable-schedules/:day', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const day = String(req.params.day);
    const { periods } = req.body;

    if (!Array.isArray(periods)) {
      res.status(400).json({ error: 'Request body must contain an array of periods.' });
      return;
    }

    const result = updateDailyTimetableSchedule(day, periods as DailyPeriodScheduleItem[], req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'UPDATE_DAILY_TIMETABLE',
      'school_daily_period_schedules',
      null,
      { day, periodsCount: periods.length },
      req.ip
    );

    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update timetable schedule.' });
  }
});

/**
 * POST /api/admin/settings/timetable-schedules/copy
 * Copy a source day's period schedule to one or more target days.
 * Strictly restricted to Administrator (Principal).
 */
router.post('/timetable-schedules/copy', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const { sourceDay, targetDays } = req.body;
    if (!sourceDay || !Array.isArray(targetDays) || targetDays.length === 0) {
      res.status(400).json({ error: 'sourceDay and a non-empty targetDays array are required.' });
      return;
    }

    const result = copyTimetableSchedule(sourceDay, targetDays, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'COPY_DAILY_TIMETABLE',
      'school_daily_period_schedules',
      null,
      { sourceDay, targetDays },
      req.ip
    );

    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to copy timetable schedule.' });
  }
});

/**
 * POST /api/admin/settings/timetable-schedules/reset-default
 * Reset timetable schedules for a specific day or all weekdays to the pilot default.
 * Strictly restricted to Administrator (Principal).
 */
router.post('/timetable-schedules/reset-default', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const { day } = req.body;
    const result = resetTimetableSchedule(day ? String(day) : undefined, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'RESET_DAILY_TIMETABLE',
      'school_daily_period_schedules',
      null,
      { day: day || 'all_weekdays' },
      req.ip
    );

    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to reset timetable schedule.' });
  }
});

// ============================================================================
// 3. Yearly School Calendar & Day Format Overrides Endpoints
// ============================================================================

router.get('/calendar', requireAuth, (req, res) => {
  try {
    const { year, month, dayType, isSchoolDay, search } = req.query;
    const result = listCalendarOverrides({
      year: year ? Number(year) : undefined,
      month: month ? Number(month) : undefined,
      dayType: dayType ? String(dayType) : undefined,
      isSchoolDay: isSchoolDay !== undefined ? String(isSchoolDay) : undefined,
      search: search ? String(search) : undefined
    });
    res.json(result);
  } catch (err: any) {
    if (err instanceof CalendarServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to retrieve school calendar overrides.' });
  }
});

router.get('/calendar/date/:date', requireAuth, (req, res) => {
  const dateStr = String(req.params.date || '');
  if (!isValidCivilDate(dateStr)) {
    res.status(400).json({ error: `Invalid date '${dateStr}'. Expected YYYY-MM-DD.` });
    return;
  }
  try {
    const override = getCalendarOverrideByDate(dateStr);
    const context = resolveActivePeriodContext(dateStr);
    res.json({ date: dateStr, override, context });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to resolve calendar date.' });
  }
});

router.post('/calendar', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const result = upsertCalendarOverride(req.body, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'CALENDAR_OVERRIDE_UPSERT',
      'school_calendar_overrides',
      result.saved[0]?.id ?? null,
      {
        datesCount: result.count,
        firstDate: result.saved[0]?.calendar_date,
        lastDate: result.saved[result.saved.length - 1]?.calendar_date,
        dayType: result.saved[0]?.day_type,
        title: result.saved[0]?.title
      },
      req.ip
    );

    res.status(201).json({
      success: true,
      ...result,
      message:
        result.count > 1
          ? `Saved ${result.count} calendar overrides.`
          : `Saved calendar override for ${result.saved[0]?.calendar_date}.`
    });
  } catch (err: any) {
    if (err instanceof CalendarServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to save calendar override.' });
  }
});

router.get('/calendar/template', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  const requestedYear = Number(req.query.year);
  let sampleYear = Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= 2100 ? String(requestedYear) : '';
  if (!sampleYear) {
    try {
      const { currentYear } = listAcademicPeriods();
      if (currentYear && /^\d{4}/.test(currentYear.name)) {
        sampleYear = currentYear.name.slice(0, 4);
      }
    } catch {}
  }
  if (!sampleYear) {
    sampleYear = getColomboCivilDate().slice(0, 4);
  }

  const headers = [
    'start_date',
    'end_date',
    'day_type',
    'title',
    'description',
    'is_school_day',
    'timetable_day_override'
  ].join(',');
  const sampleRows = [
    `${sampleYear}-01-15,,holiday,Thai Pongal Holiday,Public & School Holiday,0,`,
    `${sampleYear}-08-10,${sampleYear}-08-14,exam_day,Term 2 Examinations,Morning exam sessions,1,`,
    `${sampleYear}-09-12,,special_school_day,Saturday Makeup Classes,Follows Monday bell schedule,1,monday`,
    `${sampleYear}-10-02,,other_override,Annual Sports Meet,Special event schedule,1,`
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="kcc_calendar_overrides_template_${sampleYear}.csv"`);
  res.status(200).send(`${headers}\n${sampleRows.join('\n')}\n`);
});

router.post('/calendar/import', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const { csvData, mode = 'preview', overwriteExisting = true } = req.body || {};
    const result = importCalendarOverridesCsv(
      csvData,
      { mode: mode === 'commit' ? 'commit' : 'preview', overwriteExisting },
      req.user!.id
    );

    if (mode === 'commit' && 'savedCount' in result) {
      logAudit(
        req.user!.id,
        req.user!.username,
        'CALENDAR_OVERRIDE_BULK_IMPORT',
        'school_calendar_overrides',
        null,
        {
          importedRows: result.importedRows,
          savedCount: result.savedCount,
          overwriteCount: result.overwriteCount,
          duplicateCount: result.duplicateCount,
          invalidCount: result.invalidCount,
          firstDate: result.firstDate,
          lastDate: result.lastDate
        },
        req.ip
      );
      res.status(201).json(result);
      return;
    }

    res.json(result);
  } catch (err: any) {
    if (err instanceof CalendarServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to import calendar overrides CSV.' });
  }
});

router.put('/calendar/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const id = Number(req.params.id);
    const updated = updateCalendarOverrideById(id, req.body, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'CALENDAR_OVERRIDE_UPDATE',
      'school_calendar_overrides',
      id,
      {
        calendar_date: updated.calendar_date,
        day_type: updated.day_type,
        title: updated.title,
        is_school_day: updated.is_school_day,
        timetable_day_override: updated.timetable_day_override
      },
      req.ip
    );

    res.json({
      success: true,
      override: updated,
      message: `Updated calendar override for ${updated.calendar_date}.`
    });
  } catch (err: any) {
    if (err instanceof CalendarServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to update calendar override.' });
  }
});

router.delete('/calendar/:id', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const id = Number(req.params.id);
    const removed = deleteCalendarOverride(id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'CALENDAR_OVERRIDE_DELETE',
      'school_calendar_overrides',
      id,
      {
        calendar_date: removed.calendar_date,
        day_type: removed.day_type,
        title: removed.title
      },
      req.ip
    );

    res.json({
      success: true,
      message: `Removed calendar override for ${removed.calendar_date}. Reverted to regular weekly format.`
    });
  } catch (err: any) {
    if (err instanceof CalendarServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to delete calendar override.' });
  }
});

// ============================================================================
// 4. Academic Period (Start Date - End Date) Endpoints
// ============================================================================

router.get('/academic-period', requireAuth, (_req, res) => {
  try {
    const result = listAcademicPeriods();
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to retrieve academic periods.' });
  }
});

router.put('/academic-period', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const result = upsertAcademicPeriod(req.body || {}, req.user!.id);

    logAudit(
      req.user!.id,
      req.user!.username,
      result.created ? 'CREATE_ACADEMIC_PERIOD' : 'UPDATE_ACADEMIC_PERIOD',
      'academic_years',
      result.year.id,
      {
        name: result.year.name,
        previous: result.previous,
        start_date: result.year.start_date,
        end_date: result.year.end_date,
        termsAdjusted: result.termsAdjusted,
        outOfBoundsTermsCount: result.outOfBoundsTerms.length
      },
      req.ip
    );

    res.status(result.created ? 201 : 200).json({
      success: true,
      ...result,
      message: result.created
        ? `Academic period ${result.year.name} (${result.year.start_date} to ${result.year.end_date}) created.`
        : `Academic period for ${result.year.name} updated (${result.year.start_date} to ${result.year.end_date}).`
    });
  } catch (err: any) {
    if (err instanceof AcademicPeriodError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        details: err.details
      });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to save academic period.' });
  }
});

router.put('/academic-period/:id/activate', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const result = activateAcademicPeriod(id);

    logAudit(
      req.user!.id,
      req.user!.username,
      'ACTIVATE_ACADEMIC_YEAR',
      'academic_years',
      result.year.id,
      {
        name: result.year.name,
        previousCurrent: result.previousCurrent
      },
      req.ip
    );

    res.json({
      success: true,
      ...result,
      message: `Academic Year ${result.year.name} is now the active system year.`
    });
  } catch (err: any) {
    if (err instanceof AcademicPeriodError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        details: err.details
      });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to activate academic year.' });
  }
});

router.put('/academic-period/:id/terms', requireAuth, requireRole(['admin', 'super_admin']), (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const terms = Array.isArray(req.body?.terms) ? req.body.terms : [];
    const result = upsertAcademicTerms(id, terms);

    logAudit(
      req.user!.id,
      req.user!.username,
      'UPDATE_ACADEMIC_TERMS',
      'academic_years',
      result.year.id,
      {
        name: result.year.name,
        terms: result.year.terms
      },
      req.ip
    );

    res.json({
      success: true,
      ...result,
      message: `Academic terms for ${result.year.name} updated.`
    });
  } catch (err: any) {
    if (err instanceof AcademicPeriodError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        details: err.details
      });
      return;
    }
    res.status(400).json({ error: err.message || 'Failed to update academic terms.' });
  }
});

export default router;
