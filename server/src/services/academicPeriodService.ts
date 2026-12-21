import { DatabaseSync } from 'node:sqlite';
import { db } from '../db/database.js';
import { isValidCivilDate } from '../utils/dateUtils.js';

export interface AcademicTermSummary {
  id: number;
  academic_year_id: number;
  term_number: number;
  name: string;
  start_date: string | null;
  end_date: string | null;
  is_current: number;
}

export interface AcademicPeriodRecord {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  is_current: number;
  terms: AcademicTermSummary[];
  attendance_session_count: number;
  min_attendance_date: string | null;
  max_attendance_date: string | null;
}

export class AcademicPeriodError extends Error {
  status: number;
  code: string;
  details?: Record<string, any>;

  constructor(
    status: number,
    message: string,
    code: string = 'ACADEMIC_PERIOD_ERROR',
    details?: Record<string, any>
  ) {
    super(message);
    this.name = 'AcademicPeriodError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function listAcademicPeriods(targetDb: DatabaseSync = db): {
  years: AcademicPeriodRecord[];
  currentYear: AcademicPeriodRecord | null;
} {
  const yearRows = targetDb
    .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years ORDER BY is_current DESC, start_date DESC, id DESC')
    .all() as Array<{ id: number; name: string; start_date: string; end_date: string; is_current: number }>;

  let termRows: AcademicTermSummary[] = [];
  try {
    termRows = targetDb
      .prepare('SELECT id, academic_year_id, term_number, name, start_date, end_date, is_current FROM academic_terms ORDER BY term_number ASC')
      .all() as unknown as AcademicTermSummary[];
  } catch {
    termRows = [];
  }

  let attStatsRows: Array<{
    academic_year_id: number;
    session_count: number;
    min_attendance_date: string | null;
    max_attendance_date: string | null;
  }> = [];
  try {
    attStatsRows = targetDb
      .prepare(`
        SELECT c.academic_year_id,
               COUNT(s.id) AS session_count,
               MIN(s.date) AS min_attendance_date,
               MAX(s.date) AS max_attendance_date
        FROM attendance_sessions s
        JOIN classes c ON c.id = s.class_id
        WHERE c.academic_year_id IS NOT NULL
        GROUP BY c.academic_year_id
      `)
      .all() as any[];
  } catch {
    attStatsRows = [];
  }

  const termsByYear = new Map<number, AcademicTermSummary[]>();
  for (const term of termRows) {
    const bucket = termsByYear.get(term.academic_year_id) || [];
    bucket.push(term);
    termsByYear.set(term.academic_year_id, bucket);
  }

  const statsByYear = new Map(attStatsRows.map((row) => [row.academic_year_id, row]));

  const years: AcademicPeriodRecord[] = yearRows.map((yr) => {
    const stats = statsByYear.get(yr.id);
    return {
      ...yr,
      terms: termsByYear.get(yr.id) || [],
      attendance_session_count: Number(stats?.session_count || 0),
      min_attendance_date: stats?.min_attendance_date ?? null,
      max_attendance_date: stats?.max_attendance_date ?? null
    };
  });

  const currentYear = years.find((y) => Number(y.is_current) === 1) || years[0] || null;
  return { years, currentYear };
}

function clampDate(dateStr: string | null, minDate: string, maxDate: string): string | null {
  if (!dateStr) return null;
  if (dateStr < minDate) return minDate;
  if (dateStr > maxDate) return maxDate;
  return dateStr;
}

export function upsertAcademicPeriod(
  raw: {
    id?: number | string | null;
    name?: string;
    start_date?: string;
    end_date?: string;
    confirmOutOfBoundsAttendance?: boolean;
    adjustTermsToFit?: boolean;
  },
  _userId: number,
  targetDb: DatabaseSync = db
): {
  created: boolean;
  previous: { id: number; name: string; start_date: string; end_date: string } | null;
  year: AcademicPeriodRecord;
  years: AcademicPeriodRecord[];
  currentYear: AcademicPeriodRecord | null;
  outOfBoundsTerms: AcademicTermSummary[];
  termsAdjusted: boolean;
} {
  const startDate = String(raw?.start_date || '').trim();
  const endDate = String(raw?.end_date || '').trim();

  if (!isValidCivilDate(startDate)) {
    throw new AcademicPeriodError(
      400,
      `Invalid start_date '${startDate}'. Expected YYYY-MM-DD.`,
      'INVALID_ACADEMIC_PERIOD'
    );
  }
  if (!isValidCivilDate(endDate)) {
    throw new AcademicPeriodError(
      400,
      `Invalid end_date '${endDate}'. Expected YYYY-MM-DD.`,
      'INVALID_ACADEMIC_PERIOD'
    );
  }
  if (endDate < startDate) {
    throw new AcademicPeriodError(
      400,
      `End date (${endDate}) cannot precede start date (${startDate}).`,
      'INVALID_ACADEMIC_PERIOD'
    );
  }

  const parsedId =
    raw?.id !== undefined && raw?.id !== null && String(raw.id).trim() !== ''
      ? Number(raw.id)
      : null;

  if (parsedId !== null && (!Number.isInteger(parsedId) || parsedId <= 0)) {
    throw new AcademicPeriodError(400, 'Invalid academic year ID.', 'INVALID_ACADEMIC_YEAR_ID');
  }

  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    let existing: { id: number; name: string; start_date: string; end_date: string; is_current: number } | undefined;
    if (parsedId !== null) {
      existing = targetDb
        .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
        .get(parsedId) as any;
      if (!existing) {
        throw new AcademicPeriodError(404, `Academic year ID ${parsedId} not found.`, 'ACADEMIC_YEAR_NOT_FOUND');
      }
    }

    const trimmedName = raw?.name !== undefined ? String(raw.name).trim() : existing?.name || '';
    if (!trimmedName || trimmedName.length > 40) {
      throw new AcademicPeriodError(
        400,
        'Academic year name is required and must be 1 to 40 characters.',
        'INVALID_ACADEMIC_YEAR_NAME'
      );
    }

    const dupName = targetDb
      .prepare('SELECT id FROM academic_years WHERE LOWER(name) = LOWER(?) AND (? IS NULL OR id != ?)')
      .get(trimmedName, parsedId, parsedId) as { id: number } | undefined;
    if (dupName) {
      throw new AcademicPeriodError(
        409,
        `An academic year named '${trimmedName}' already exists.`,
        'DUPLICATE_ACADEMIC_YEAR_NAME'
      );
    }

    const overlapping = targetDb
      .prepare(`
        SELECT id, name, start_date, end_date
        FROM academic_years
        WHERE (? IS NULL OR id != ?)
          AND start_date <= ?
          AND end_date >= ?
        ORDER BY start_date ASC
        LIMIT 1
      `)
      .get(parsedId, parsedId, endDate, startDate) as
      | { id: number; name: string; start_date: string; end_date: string }
      | undefined;

    if (overlapping) {
      throw new AcademicPeriodError(
        409,
        `Dates (${startDate} to ${endDate}) overlap with Academic Year '${overlapping.name}' (${overlapping.start_date} to ${overlapping.end_date}).`,
        'ACADEMIC_PERIOD_OVERLAP',
        { conflictingYear: overlapping }
      );
    }

    let outOfBoundsTerms: AcademicTermSummary[] = [];
    let termsAdjusted = false;
    let targetYearId = parsedId;

    if (existing) {
      // Check whether recorded attendance sessions fall outside the proposed range
      let attCheck: { cnt: number; minDate: string | null; maxDate: string | null } | undefined;
      try {
        attCheck = targetDb
          .prepare(`
            SELECT COUNT(*) AS cnt, MIN(s.date) AS minDate, MAX(s.date) AS maxDate
            FROM attendance_sessions s
            JOIN classes c ON c.id = s.class_id
            WHERE c.academic_year_id = ?
              AND (s.date < ? OR s.date > ?)
          `)
          .get(existing.id, startDate, endDate) as any;
      } catch {
        attCheck = undefined;
      }

      if (Number(attCheck?.cnt || 0) > 0 && !raw?.confirmOutOfBoundsAttendance) {
        throw new AcademicPeriodError(
          409,
          `${attCheck!.cnt} recorded attendance session(s) (${attCheck!.minDate} to ${attCheck!.maxDate}) fall outside the proposed period (${startDate} to ${endDate}). Confirm explicitly to proceed without deleting those records.`,
          'ATTENDANCE_OUTSIDE_PROPOSED_PERIOD',
          {
            count: Number(attCheck!.cnt),
            minDate: attCheck!.minDate,
            maxDate: attCheck!.maxDate
          }
        );
      }

      // Inspect linked terms for out-of-range dates
      try {
        outOfBoundsTerms = targetDb
          .prepare(`
            SELECT id, academic_year_id, term_number, name, start_date, end_date, is_current
            FROM academic_terms
            WHERE academic_year_id = ?
              AND (
                (start_date IS NOT NULL AND (start_date < ? OR start_date > ?))
                OR (end_date IS NOT NULL AND (end_date < ? OR end_date > ?))
              )
            ORDER BY term_number ASC
          `)
          .all(existing.id, startDate, endDate, startDate, endDate) as unknown as AcademicTermSummary[];

        if (raw?.adjustTermsToFit && outOfBoundsTerms.length > 0) {
          const updateTermStmt = targetDb.prepare(
            'UPDATE academic_terms SET start_date = ?, end_date = ? WHERE id = ?'
          );
          for (const term of outOfBoundsTerms) {
            const nextStart = clampDate(term.start_date, startDate, endDate);
            let nextEnd = clampDate(term.end_date, startDate, endDate);
            if (nextStart && nextEnd && nextEnd < nextStart) {
              nextEnd = nextStart;
            }
            updateTermStmt.run(nextStart, nextEnd, term.id);
          }
          termsAdjusted = true;
          outOfBoundsTerms = [];
        }
      } catch {
        outOfBoundsTerms = [];
      }

      targetDb
        .prepare('UPDATE academic_years SET name = ?, start_date = ?, end_date = ? WHERE id = ?')
        .run(trimmedName, startDate, endDate, existing.id);
      targetYearId = existing.id;
    } else {
      const insertRes = targetDb
        .prepare('INSERT INTO academic_years (name, start_date, end_date, is_current) VALUES (?, ?, ?, 0)')
        .run(trimmedName, startDate, endDate);
      targetYearId = Number(insertRes.lastInsertRowid);
    }

    // Best-effort sync of calendar overrides academic_year_id associations without altering overrides themselves
    try {
      targetDb
        .prepare(`
          UPDATE school_calendar_overrides
          SET academic_year_id = NULL
          WHERE academic_year_id = ?
            AND (calendar_date < ? OR calendar_date > ?)
        `)
        .run(targetYearId, startDate, endDate);
      targetDb
        .prepare(`
          UPDATE school_calendar_overrides
          SET academic_year_id = ?
          WHERE calendar_date >= ? AND calendar_date <= ?
            AND (academic_year_id IS NULL OR academic_year_id = ?)
        `)
        .run(targetYearId, startDate, endDate, targetYearId);
    } catch {
      // school_calendar_overrides may not exist on fresh DBs before ensureCalendarSchema runs
    }

    targetDb.exec('COMMIT;');

    const { years, currentYear } = listAcademicPeriods(targetDb);
    const savedYear = years.find((y) => y.id === targetYearId)!;

    return {
      created: !existing,
      previous: existing
        ? {
            id: existing.id,
            name: existing.name,
            start_date: existing.start_date,
            end_date: existing.end_date
          }
        : null,
      year: savedYear,
      years,
      currentYear,
      outOfBoundsTerms,
      termsAdjusted
    };
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}
