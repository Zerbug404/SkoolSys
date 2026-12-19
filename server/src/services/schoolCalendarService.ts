import { DatabaseSync } from 'node:sqlite';
import { db } from '../db/database.js';
import { isValidCivilDate } from '../utils/dateUtils.js';
import { parseCsvRows } from '../utils/csv.js';
import { VALID_DAYS_OF_WEEK, DayOfWeek } from './schoolSettingsService.js';

export type CalendarDayType = 'holiday' | 'exam_day' | 'special_school_day' | 'other_override';

export const VALID_CALENDAR_DAY_TYPES: readonly CalendarDayType[] = [
  'holiday',
  'exam_day',
  'special_school_day',
  'other_override'
] as const;

export interface SchoolCalendarOverride {
  id: number;
  calendar_date: string;
  academic_year_id: number | null;
  day_type: CalendarDayType;
  title: string;
  description: string | null;
  is_school_day: number; // 0 | 1
  timetable_day_override: DayOfWeek | null;
  created_by_user_id: number | null;
  updated_by_user_id: number | null;
  created_at: string;
  updated_at: string;
}

export class CalendarServiceError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string = 'CALENDAR_ERROR') {
    super(message);
    this.name = 'CalendarServiceError';
    this.status = status;
    this.code = code;
  }
}

export function ensureCalendarSchema(targetDb: DatabaseSync = db): void {
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS school_calendar_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      calendar_date TEXT UNIQUE NOT NULL,
      academic_year_id INTEGER REFERENCES academic_years(id) ON DELETE SET NULL,
      day_type TEXT NOT NULL CHECK(day_type IN ('holiday', 'exam_day', 'special_school_day', 'other_override')),
      title TEXT NOT NULL,
      description TEXT,
      is_school_day INTEGER NOT NULL CHECK(is_school_day IN (0, 1)),
      timetable_day_override TEXT CHECK(
        timetable_day_override IN ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')
        OR timetable_day_override IS NULL
      ),
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_school_calendar_date ON school_calendar_overrides(calendar_date);
    CREATE INDEX IF NOT EXISTS idx_school_calendar_type ON school_calendar_overrides(day_type, calendar_date);
  `);
}

function expandCivilDateRange(startDate: string, endDate: string, maxDays: number = 90): string[] {
  if (!isValidCivilDate(startDate)) {
    throw new CalendarServiceError(400, `Invalid start date '${startDate}'. Expected YYYY-MM-DD.`, 'INVALID_DATE');
  }
  if (!isValidCivilDate(endDate)) {
    throw new CalendarServiceError(400, `Invalid end date '${endDate}'. Expected YYYY-MM-DD.`, 'INVALID_DATE');
  }
  if (endDate < startDate) {
    throw new CalendarServiceError(400, 'End date cannot be earlier than start date.', 'INVALID_DATE_RANGE');
  }

  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  const dayCount = Math.floor((endMs - startMs) / 86400000) + 1;

  if (dayCount > maxDays) {
    throw new CalendarServiceError(
      400,
      `Date range spans ${dayCount} days, exceeding the maximum batch limit of ${maxDays} days.`,
      'DATE_RANGE_TOO_LARGE'
    );
  }

  const dates: string[] = [];
  for (let i = 0; i < dayCount; i++) {
    const dt = new Date(startMs + i * 86400000);
    dates.push(dt.toISOString().slice(0, 10));
  }
  return dates;
}

function validateAndNormalizePayload(raw: any): {
  dayType: CalendarDayType;
  title: string;
  description: string | null;
  isSchoolDay: number;
  timetableDayOverride: DayOfWeek | null;
} {
  const dayType = String(raw?.day_type || '').trim() as CalendarDayType;
  if (!VALID_CALENDAR_DAY_TYPES.includes(dayType)) {
    throw new CalendarServiceError(
      400,
      `Invalid day_type '${raw?.day_type}'. Must be one of: ${VALID_CALENDAR_DAY_TYPES.join(', ')}.`,
      'INVALID_DAY_TYPE'
    );
  }

  const title = String(raw?.title || '').trim();
  if (!title || title.length < 2) {
    throw new CalendarServiceError(400, 'Title is required (at least 2 characters).', 'INVALID_TITLE');
  }
  if (title.length > 140) {
    throw new CalendarServiceError(400, 'Title must not exceed 140 characters.', 'TITLE_TOO_LONG');
  }

  const description = raw?.description ? String(raw.description).trim().slice(0, 500) : null;

  let isSchoolDay: number;
  if (raw?.is_school_day !== undefined && raw?.is_school_day !== null) {
    isSchoolDay = raw.is_school_day === true || raw.is_school_day === 1 || raw.is_school_day === '1' ? 1 : 0;
  } else {
    isSchoolDay = dayType === 'holiday' ? 0 : 1;
  }

  let timetableDayOverride: DayOfWeek | null = null;
  if (isSchoolDay === 1 && raw?.timetable_day_override) {
    const candidate = String(raw.timetable_day_override).trim().toLowerCase() as DayOfWeek;
    if (!VALID_DAYS_OF_WEEK.includes(candidate)) {
      throw new CalendarServiceError(
        400,
        `Invalid timetable_day_override '${raw.timetable_day_override}'.`,
        'INVALID_TIMETABLE_DAY'
      );
    }
    timetableDayOverride = candidate;
  }

  return {
    dayType,
    title,
    description: description || null,
    isSchoolDay,
    timetableDayOverride
  };
}

function resolveAcademicYearId(dateStr: string, targetDb: DatabaseSync): number | null {
  const match = targetDb
    .prepare('SELECT id FROM academic_years WHERE start_date <= ? AND end_date >= ? ORDER BY is_current DESC LIMIT 1')
    .get(dateStr, dateStr) as { id: number } | undefined;
  if (match) return match.id;
  const current = targetDb.prepare('SELECT id FROM academic_years WHERE is_current = 1 LIMIT 1').get() as
    | { id: number }
    | undefined;
  return current?.id ?? null;
}

export function getCalendarOverrideByDate(
  dateStr: string,
  targetDb: DatabaseSync = db
): SchoolCalendarOverride | null {
  if (!isValidCivilDate(dateStr)) return null;
  ensureCalendarSchema(targetDb);
  const row = targetDb
    .prepare('SELECT * FROM school_calendar_overrides WHERE calendar_date = ?')
    .get(dateStr) as SchoolCalendarOverride | undefined;
  return row || null;
}

export function listCalendarOverrides(
  filters: {
    year?: number;
    month?: number;
    dayType?: string;
    isSchoolDay?: string;
    search?: string;
  } = {},
  targetDb: DatabaseSync = db
): {
  overrides: SchoolCalendarOverride[];
  counts: {
    total: number;
    holiday: number;
    exam_day: number;
    special_school_day: number;
    other_override: number;
  };
} {
  ensureCalendarSchema(targetDb);

  const conditions: string[] = [];
  const params: any[] = [];

  if (filters.year && Number.isInteger(filters.year)) {
    const yearPrefix = String(filters.year).padStart(4, '0');
    if (filters.month && Number.isInteger(filters.month) && filters.month >= 1 && filters.month <= 12) {
      const monthStr = String(filters.month).padStart(2, '0');
      conditions.push('calendar_date LIKE ?');
      params.push(`${yearPrefix}-${monthStr}-%`);
    } else {
      conditions.push('calendar_date LIKE ?');
      params.push(`${yearPrefix}-%`);
    }
  } else if (filters.month && Number.isInteger(filters.month) && filters.month >= 1 && filters.month <= 12) {
    const monthStr = String(filters.month).padStart(2, '0');
    conditions.push('calendar_date LIKE ?');
    params.push(`%-${monthStr}-%`);
  }

  if (filters.dayType && filters.dayType !== 'all') {
    if (!VALID_CALENDAR_DAY_TYPES.includes(filters.dayType as CalendarDayType)) {
      throw new CalendarServiceError(400, `Invalid dayType filter '${filters.dayType}'.`, 'INVALID_DAY_TYPE');
    }
    conditions.push('day_type = ?');
    params.push(filters.dayType);
  }

  if (filters.isSchoolDay === '0' || filters.isSchoolDay === '1' || filters.isSchoolDay === 'true' || filters.isSchoolDay === 'false') {
    const flag = filters.isSchoolDay === '1' || filters.isSchoolDay === 'true' ? 1 : 0;
    conditions.push('is_school_day = ?');
    params.push(flag);
  }

  if (filters.search && filters.search.trim()) {
    const term = `%${filters.search.trim().toLowerCase()}%`;
    conditions.push('(LOWER(title) LIKE ? OR LOWER(COALESCE(description, "")) LIKE ?)');
    params.push(term, term);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const overrides = targetDb
    .prepare(`SELECT * FROM school_calendar_overrides ${whereClause} ORDER BY calendar_date ASC`)
    .all(...params) as unknown as SchoolCalendarOverride[];

  // Summary counts for the requested year (unfiltered by type/search so legend counts stay accurate)
  const summaryWhere = filters.year && Number.isInteger(filters.year)
    ? `WHERE calendar_date LIKE '${String(filters.year).padStart(4, '0')}-%'`
    : '';
  const summaryRows = targetDb
    .prepare(`SELECT day_type, COUNT(*) as cnt FROM school_calendar_overrides ${summaryWhere} GROUP BY day_type`)
    .all() as Array<{ day_type: CalendarDayType; cnt: number }>;

  const counts = {
    total: 0,
    holiday: 0,
    exam_day: 0,
    special_school_day: 0,
    other_override: 0
  };
  for (const r of summaryRows) {
    const c = Number(r.cnt || 0);
    counts[r.day_type] = c;
    counts.total += c;
  }

  return { overrides, counts };
}

function buildOverrideUpsertStatement(targetDb: DatabaseSync) {
  return targetDb.prepare(`
    INSERT INTO school_calendar_overrides (
      calendar_date, academic_year_id, day_type, title, description,
      is_school_day, timetable_day_override, created_by_user_id, updated_by_user_id,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(calendar_date) DO UPDATE SET
      academic_year_id = excluded.academic_year_id,
      day_type = excluded.day_type,
      title = excluded.title,
      description = excluded.description,
      is_school_day = excluded.is_school_day,
      timetable_day_override = excluded.timetable_day_override,
      updated_by_user_id = excluded.updated_by_user_id,
      updated_at = datetime('now')
  `);
}

export function upsertCalendarOverride(
  raw: {
    calendar_date?: string;
    start_date?: string;
    end_date?: string;
    day_type: string;
    title: string;
    description?: string | null;
    is_school_day?: boolean | number | string;
    timetable_day_override?: string | null;
  },
  userId: number,
  targetDb: DatabaseSync = db
): { saved: SchoolCalendarOverride[]; count: number } {
  ensureCalendarSchema(targetDb);

  const startDate = String(raw?.start_date || raw?.calendar_date || '').trim();
  const endDate = String(raw?.end_date || startDate).trim();
  if (!startDate) {
    throw new CalendarServiceError(400, 'A calendar date (or start_date) is required.', 'MISSING_DATE');
  }

  const dates = expandCivilDateRange(startDate, endDate);
  const { dayType, title, description, isSchoolDay, timetableDayOverride } = validateAndNormalizePayload(raw);

  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    const upsertStmt = buildOverrideUpsertStatement(targetDb);

    for (const d of dates) {
      const yearId = resolveAcademicYearId(d, targetDb);
      upsertStmt.run(
        d,
        yearId,
        dayType,
        title,
        description,
        isSchoolDay,
        timetableDayOverride,
        userId,
        userId
      );
    }

    targetDb.exec('COMMIT;');

    const placeholders = dates.map(() => '?').join(',');
    const saved = targetDb
      .prepare(`SELECT * FROM school_calendar_overrides WHERE calendar_date IN (${placeholders}) ORDER BY calendar_date ASC`)
      .all(...dates) as unknown as SchoolCalendarOverride[];

    return { saved, count: saved.length };
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}

const CSV_DAY_TYPE_ALIASES: Record<string, CalendarDayType> = {
  holiday: 'holiday',
  closed: 'holiday',
  public_holiday: 'holiday',
  school_holiday: 'holiday',
  exam: 'exam_day',
  exam_day: 'exam_day',
  examination: 'exam_day',
  examinations: 'exam_day',
  special: 'special_school_day',
  special_school_day: 'special_school_day',
  special_saturday: 'special_school_day',
  saturday_school: 'special_school_day',
  makeup_day: 'special_school_day',
  other: 'other_override',
  other_override: 'other_override',
  event: 'other_override',
  special_event: 'other_override'
};

function parseCsvSchoolDayFlag(rawVal: string | undefined, defaultFlag: number): number | null {
  if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
    return defaultFlag;
  }
  const normalized = String(rawVal).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'open'].includes(normalized)) return 1;
  if (['0', 'false', 'no', 'n', 'closed'].includes(normalized)) return 0;
  return null;
}

export interface CalendarCsvPreviewRow {
  rowNumber: number;
  start_date: string;
  end_date: string;
  dayCount: number;
  day_type: CalendarDayType | string;
  title: string;
  description: string | null;
  is_school_day: number;
  timetable_day_override: DayOfWeek | null;
  status: 'valid' | 'overwrite' | 'duplicate' | 'invalid';
  error?: string;
  dates?: string[];
}

export function importCalendarOverridesCsv(
  csvData: string,
  options: { mode?: 'preview' | 'commit'; overwriteExisting?: boolean } = {},
  userId: number,
  targetDb: DatabaseSync = db
) {
  ensureCalendarSchema(targetDb);

  if (!csvData || typeof csvData !== 'string' || !csvData.trim()) {
    throw new CalendarServiceError(400, 'CSV data is required.', 'INVALID_CSV');
  }

  const mode = options.mode === 'commit' ? 'commit' : 'preview';
  const overwriteExisting = options.overwriteExisting !== undefined ? Boolean(options.overwriteExisting) : true;
  const rows = parseCsvRows(csvData);

  if (rows.length === 0) {
    throw new CalendarServiceError(400, 'CSV file contains no data rows.', 'EMPTY_CSV');
  }
  if (rows.length > 500) {
    throw new CalendarServiceError(400, 'CSV upload cannot exceed 500 rows per batch.', 'CSV_TOO_LARGE');
  }

  const existingRows = targetDb
    .prepare('SELECT id, calendar_date, title, day_type FROM school_calendar_overrides')
    .all() as Array<{ id: number; calendar_date: string; title: string; day_type: string }>;
  const existingByDate = new Map(existingRows.map((r) => [r.calendar_date, r]));
  const seenCsvDates = new Map<string, number>();

  const preview: CalendarCsvPreviewRow[] = [];
  let validCount = 0;
  let overwriteCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;
  let totalExpandedDates = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 1;
    const startDate = String(row.start_date || row.calendar_date || row.date || '').trim();
    const endDate = String(row.end_date || startDate).trim();
    const rawDayType = String(row.day_type || row.category || row.type || '').trim();
    const normalizedDayType = CSV_DAY_TYPE_ALIASES[rawDayType.toLowerCase().replace(/[\s-]+/g, '_')] || '';
    const titleRaw = String(row.title || row.event || row.name || '').trim();
    const descriptionRaw = String(row.description || row.notes || row.remarks || '').trim();
    const rawSchoolDay = row.is_school_day ?? row.school_open ?? row.open;
    const rawTimetableDay = String(row.timetable_day_override || row.timetable_day || row.timetable || row.schedule_day || '').trim();

    if (!startDate) {
      invalidCount++;
      preview.push({
        rowNumber,
        start_date: '',
        end_date: '',
        dayCount: 0,
        day_type: rawDayType || 'holiday',
        title: titleRaw,
        description: descriptionRaw || null,
        is_school_day: 0,
        timetable_day_override: null,
        status: 'invalid',
        error: 'Missing date / start_date (expected YYYY-MM-DD).'
      });
      continue;
    }

    if (!normalizedDayType) {
      invalidCount++;
      preview.push({
        rowNumber,
        start_date: startDate,
        end_date: endDate,
        dayCount: 0,
        day_type: rawDayType || 'invalid',
        title: titleRaw,
        description: descriptionRaw || null,
        is_school_day: 0,
        timetable_day_override: null,
        status: 'invalid',
        error: `Invalid day_type '${rawDayType}'. Use holiday, exam_day, special_school_day, or other_override.`
      });
      continue;
    }

    const parsedSchoolDay = parseCsvSchoolDayFlag(rawSchoolDay, normalizedDayType === 'holiday' ? 0 : 1);
    if (parsedSchoolDay === null) {
      invalidCount++;
      preview.push({
        rowNumber,
        start_date: startDate,
        end_date: endDate,
        dayCount: 0,
        day_type: normalizedDayType,
        title: titleRaw,
        description: descriptionRaw || null,
        is_school_day: 0,
        timetable_day_override: null,
        status: 'invalid',
        error: `Invalid is_school_day value '${rawSchoolDay}'. Use 1/0, true/false, or yes/no.`
      });
      continue;
    }

    try {
      const dates = expandCivilDateRange(startDate, endDate, 90);
      const normalized = validateAndNormalizePayload({
        day_type: normalizedDayType,
        title: titleRaw,
        description: descriptionRaw || null,
        is_school_day: parsedSchoolDay,
        timetable_day_override: rawTimetableDay || null
      });

      if (totalExpandedDates + dates.length > 366) {
        throw new CalendarServiceError(
          400,
          'Total expanded dates across CSV batch cannot exceed 366 days.',
          'BATCH_DATE_LIMIT'
        );
      }

      const duplicateInCsv = dates.find((d) => seenCsvDates.has(d));
      if (duplicateInCsv) {
        duplicateCount++;
        preview.push({
          rowNumber,
          start_date: startDate,
          end_date: endDate,
          dayCount: dates.length,
          day_type: normalized.dayType,
          title: normalized.title,
          description: normalized.description,
          is_school_day: normalized.isSchoolDay,
          timetable_day_override: normalized.timetableDayOverride,
          status: 'duplicate',
          error: `Date ${duplicateInCsv} duplicates earlier CSV row ${seenCsvDates.get(duplicateInCsv)}.`
        });
        continue;
      }

      for (const d of dates) {
        seenCsvDates.set(d, rowNumber);
      }
      totalExpandedDates += dates.length;

      const existingMatch = dates.find((d) => existingByDate.has(d));
      if (existingMatch) {
        const existingInfo = existingByDate.get(existingMatch)!;
        if (!overwriteExisting) {
          duplicateCount++;
          preview.push({
            rowNumber,
            start_date: startDate,
            end_date: endDate,
            dayCount: dates.length,
            day_type: normalized.dayType,
            title: normalized.title,
            description: normalized.description,
            is_school_day: normalized.isSchoolDay,
            timetable_day_override: normalized.timetableDayOverride,
            status: 'duplicate',
            error: `Already configured on ${existingMatch} ("${existingInfo.title}").`
          });
          continue;
        }

        overwriteCount++;
        preview.push({
          rowNumber,
          start_date: startDate,
          end_date: endDate,
          dayCount: dates.length,
          day_type: normalized.dayType,
          title: normalized.title,
          description: normalized.description,
          is_school_day: normalized.isSchoolDay,
          timetable_day_override: normalized.timetableDayOverride,
          status: 'overwrite',
          error: `Replaces existing override on ${existingMatch} ("${existingInfo.title}").`,
          dates
        });
        continue;
      }

      validCount++;
      preview.push({
        rowNumber,
        start_date: startDate,
        end_date: endDate,
        dayCount: dates.length,
        day_type: normalized.dayType,
        title: normalized.title,
        description: normalized.description,
        is_school_day: normalized.isSchoolDay,
        timetable_day_override: normalized.timetableDayOverride,
        status: 'valid',
        dates
      });
    } catch (err: any) {
      invalidCount++;
      preview.push({
        rowNumber,
        start_date: startDate,
        end_date: endDate,
        dayCount: 0,
        day_type: normalizedDayType,
        title: titleRaw,
        description: descriptionRaw || null,
        is_school_day: parsedSchoolDay,
        timetable_day_override: null,
        status: 'invalid',
        error: err.message || 'Invalid calendar row.'
      });
    }
  }

  const eligibleRows = preview.filter(
    (r) => r.status === 'valid' || (overwriteExisting && r.status === 'overwrite')
  );

  if (mode === 'preview') {
    return {
      totalRows: rows.length,
      validCount,
      overwriteCount,
      duplicateCount,
      invalidCount,
      eligibleCount: eligibleRows.length,
      totalExpandedDates,
      preview: preview.map(({ dates: _dates, ...rest }) => rest)
    };
  }

  if (eligibleRows.length === 0) {
    throw new CalendarServiceError(400, 'No valid calendar override rows found to import.', 'NO_VALID_ROWS');
  }

  const committedDates: string[] = [];
  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    const upsertStmt = buildOverrideUpsertStatement(targetDb);
    for (const row of eligibleRows) {
      const dates = row.dates || expandCivilDateRange(row.start_date, row.end_date, 90);
      for (const d of dates) {
        const yearId = resolveAcademicYearId(d, targetDb);
        upsertStmt.run(
          d,
          yearId,
          row.day_type,
          row.title,
          row.description,
          row.is_school_day,
          row.timetable_day_override,
          userId,
          userId
        );
        committedDates.push(d);
      }
    }
    targetDb.exec('COMMIT;');
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }

  return {
    success: true,
    importedRows: eligibleRows.length,
    savedCount: committedDates.length,
    overwriteCount: overwriteExisting ? overwriteCount : 0,
    duplicateCount,
    invalidCount,
    firstDate: committedDates[0] || null,
    lastDate: committedDates[committedDates.length - 1] || null,
    message: `Imported ${eligibleRows.length} override row(s) covering ${committedDates.length} calendar date(s).`
  };
}

export function updateCalendarOverrideById(
  id: number,
  raw: any,
  userId: number,
  targetDb: DatabaseSync = db
): SchoolCalendarOverride {
  ensureCalendarSchema(targetDb);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CalendarServiceError(400, 'Valid override ID is required.', 'INVALID_ID');
  }

  const existing = targetDb.prepare('SELECT * FROM school_calendar_overrides WHERE id = ?').get(id) as
    | SchoolCalendarOverride
    | undefined;
  if (!existing) {
    throw new CalendarServiceError(404, 'Calendar override not found.', 'NOT_FOUND');
  }

  const nextDate = raw?.calendar_date ? String(raw.calendar_date).trim() : existing.calendar_date;
  if (!isValidCivilDate(nextDate)) {
    throw new CalendarServiceError(400, `Invalid calendar_date '${nextDate}'. Expected YYYY-MM-DD.`, 'INVALID_DATE');
  }

  if (nextDate !== existing.calendar_date) {
    const conflict = targetDb
      .prepare('SELECT id FROM school_calendar_overrides WHERE calendar_date = ? AND id != ?')
      .get(nextDate, id);
    if (conflict) {
      throw new CalendarServiceError(
        409,
        `An override already exists for ${nextDate}. Edit or remove that date first.`,
        'DATE_CONFLICT'
      );
    }
  }

  const { dayType, title, description, isSchoolDay, timetableDayOverride } = validateAndNormalizePayload({
    day_type: raw?.day_type ?? existing.day_type,
    title: raw?.title ?? existing.title,
    description: raw?.description !== undefined ? raw.description : existing.description,
    is_school_day: raw?.is_school_day !== undefined ? raw.is_school_day : existing.is_school_day,
    timetable_day_override:
      raw?.timetable_day_override !== undefined ? raw.timetable_day_override : existing.timetable_day_override
  });

  const yearId = resolveAcademicYearId(nextDate, targetDb);

  targetDb
    .prepare(`
      UPDATE school_calendar_overrides SET
        calendar_date = ?,
        academic_year_id = ?,
        day_type = ?,
        title = ?,
        description = ?,
        is_school_day = ?,
        timetable_day_override = ?,
        updated_by_user_id = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `)
    .run(nextDate, yearId, dayType, title, description, isSchoolDay, timetableDayOverride, userId, id);

  return targetDb
    .prepare('SELECT * FROM school_calendar_overrides WHERE id = ?')
    .get(id) as unknown as SchoolCalendarOverride;
}

export function deleteCalendarOverride(
  id: number,
  targetDb: DatabaseSync = db
): SchoolCalendarOverride {
  ensureCalendarSchema(targetDb);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CalendarServiceError(400, 'Valid override ID is required.', 'INVALID_ID');
  }

  const existing = targetDb.prepare('SELECT * FROM school_calendar_overrides WHERE id = ?').get(id) as
    | SchoolCalendarOverride
    | undefined;
  if (!existing) {
    throw new CalendarServiceError(404, 'Calendar override not found.', 'NOT_FOUND');
  }

  targetDb.prepare('DELETE FROM school_calendar_overrides WHERE id = ?').run(id);
  return existing;
}
