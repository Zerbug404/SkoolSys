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

export function activateAcademicPeriod(
  academicYearId: number,
  targetDb: DatabaseSync = db
): {
  previousCurrent: { id: number; name: string } | null;
  year: AcademicPeriodRecord;
  years: AcademicPeriodRecord[];
  currentYear: AcademicPeriodRecord | null;
} {
  if (!Number.isInteger(academicYearId) || academicYearId <= 0) {
    throw new AcademicPeriodError(400, 'A valid academic year ID is required.', 'INVALID_ACADEMIC_YEAR_ID');
  }

  const target = targetDb
    .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
    .get(academicYearId) as { id: number; name: string; start_date: string; end_date: string; is_current: number } | undefined;

  if (!target) {
    throw new AcademicPeriodError(404, 'Academic year not found.', 'ACADEMIC_YEAR_NOT_FOUND');
  }

  const previousCurrent = targetDb
    .prepare('SELECT id, name FROM academic_years WHERE is_current = 1 LIMIT 1')
    .get() as { id: number; name: string } | undefined;

  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    targetDb.prepare('UPDATE academic_years SET is_current = 0').run();
    targetDb.prepare('UPDATE academic_years SET is_current = 1 WHERE id = ?').run(academicYearId);

    // Ensure the newly active year has an active term if terms exist and none are marked current
    const yearTerms = targetDb
      .prepare('SELECT id, is_current FROM academic_terms WHERE academic_year_id = ? ORDER BY term_number ASC')
      .all(academicYearId) as Array<{ id: number; is_current: number }>;

    if (yearTerms.length > 0 && !yearTerms.some((t) => Number(t.is_current) === 1)) {
      targetDb.prepare('UPDATE academic_terms SET is_current = 0 WHERE academic_year_id = ?').run(academicYearId);
      targetDb.prepare('UPDATE academic_terms SET is_current = 1 WHERE id = ?').run(yearTerms[0].id);
    }

    targetDb.exec('COMMIT;');

    const { years, currentYear } = listAcademicPeriods(targetDb);
    const activatedYear = years.find((y) => y.id === academicYearId)!;

    return {
      previousCurrent: previousCurrent || null,
      year: activatedYear,
      years,
      currentYear
    };
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}

export interface UpsertAcademicTermItem {
  term_number: number;
  name?: string;
  start_date?: string | null;
  end_date?: string | null;
  is_current?: boolean | number;
}

export function upsertAcademicTerms(
  academicYearId: number,
  termsInput: UpsertAcademicTermItem[],
  targetDb: DatabaseSync = db
): {
  year: AcademicPeriodRecord;
  years: AcademicPeriodRecord[];
  currentYear: AcademicPeriodRecord | null;
} {
  if (!Number.isInteger(academicYearId) || academicYearId <= 0) {
    throw new AcademicPeriodError(400, 'A valid academic year ID is required.', 'INVALID_ACADEMIC_YEAR_ID');
  }

  const academicYear = targetDb
    .prepare('SELECT id, name, start_date, end_date, is_current FROM academic_years WHERE id = ?')
    .get(academicYearId) as { id: number; name: string; start_date: string; end_date: string; is_current: number } | undefined;

  if (!academicYear) {
    throw new AcademicPeriodError(404, 'Academic year not found.', 'ACADEMIC_YEAR_NOT_FOUND');
  }

  if (!Array.isArray(termsInput) || termsInput.length === 0) {
    throw new AcademicPeriodError(400, 'At least one term entry is required.', 'INVALID_TERMS_PAYLOAD');
  }

  const seenNumbers = new Set<number>();
  const normalizedTerms: Array<{
    term_number: number;
    name: string;
    start_date: string | null;
    end_date: string | null;
    is_current: number;
  }> = [];

  for (const raw of termsInput) {
    const termNum = Number(raw?.term_number);
    if (!Number.isInteger(termNum) || termNum < 1 || termNum > 3) {
      throw new AcademicPeriodError(400, 'Each term_number must be 1, 2, or 3.', 'INVALID_TERM_NUMBER');
    }
    if (seenNumbers.has(termNum)) {
      throw new AcademicPeriodError(400, `Duplicate term_number ${termNum} in request.`, 'DUPLICATE_TERM_NUMBER');
    }
    seenNumbers.add(termNum);

    const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : `Term ${termNum}`;
    const startDate = typeof raw?.start_date === 'string' && raw.start_date.trim() ? raw.start_date.trim() : null;
    const endDate = typeof raw?.end_date === 'string' && raw.end_date.trim() ? raw.end_date.trim() : null;

    if (startDate && !isValidCivilDate(startDate)) {
      throw new AcademicPeriodError(400, `${name} start_date must be a valid YYYY-MM-DD date.`, 'INVALID_TERM_DATE');
    }
    if (endDate && !isValidCivilDate(endDate)) {
      throw new AcademicPeriodError(400, `${name} end_date must be a valid YYYY-MM-DD date.`, 'INVALID_TERM_DATE');
    }
    if (startDate && endDate && endDate < startDate) {
      throw new AcademicPeriodError(400, `${name} end_date cannot be earlier than start_date.`, 'INVALID_TERM_RANGE');
    }
    if (startDate && (startDate < academicYear.start_date || startDate > academicYear.end_date)) {
      throw new AcademicPeriodError(
        400,
        `${name} start date (${startDate}) must lie within Academic Year ${academicYear.name} (${academicYear.start_date} to ${academicYear.end_date}).`,
        'ACADEMIC_TERM_OUT_OF_BOUNDS'
      );
    }
    if (endDate && (endDate < academicYear.start_date || endDate > academicYear.end_date)) {
      throw new AcademicPeriodError(
        400,
        `${name} end date (${endDate}) must lie within Academic Year ${academicYear.name} (${academicYear.start_date} to ${academicYear.end_date}).`,
        'ACADEMIC_TERM_OUT_OF_BOUNDS'
      );
    }

    normalizedTerms.push({
      term_number: termNum,
      name,
      start_date: startDate,
      end_date: endDate,
      is_current: raw?.is_current === true || Number(raw?.is_current) === 1 ? 1 : 0
    });
  }

  normalizedTerms.sort((a, b) => a.term_number - b.term_number);

  // Check chronological ordering & non-overlap for terms that define both start_date and end_date
  for (let i = 1; i < normalizedTerms.length; i++) {
    const prev = normalizedTerms[i - 1];
    const curr = normalizedTerms[i];
    if (prev.end_date && curr.start_date && prev.end_date >= curr.start_date) {
      throw new AcademicPeriodError(
        400,
        `${curr.name} (${curr.start_date}) must start after ${prev.name} ends (${prev.end_date}).`,
        'ACADEMIC_TERM_OVERLAP'
      );
    }
  }

  // Enforce at most one current term (or keep the first requested one if multiple flagged)
  const explicitCurrent = normalizedTerms.find((t) => t.is_current === 1);
  if (explicitCurrent) {
    normalizedTerms.forEach((t) => {
      t.is_current = t.term_number === explicitCurrent.term_number ? 1 : 0;
    });
  }

  targetDb.exec('BEGIN IMMEDIATE;');
  try {
    if (explicitCurrent) {
      targetDb.prepare('UPDATE academic_terms SET is_current = 0 WHERE academic_year_id = ?').run(academicYearId);
    }

    const upsertStmt = targetDb.prepare(`
      INSERT INTO academic_terms (academic_year_id, term_number, name, start_date, end_date, is_current)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(academic_year_id, term_number) DO UPDATE SET
        name = excluded.name,
        start_date = excluded.start_date,
        end_date = excluded.end_date,
        is_current = CASE WHEN ? = 1 THEN excluded.is_current ELSE academic_terms.is_current END
    `);

    const hasExplicitCurrentFlag = explicitCurrent ? 1 : 0;
    for (const term of normalizedTerms) {
      upsertStmt.run(
        academicYearId,
        term.term_number,
        term.name,
        term.start_date,
        term.end_date,
        term.is_current,
        hasExplicitCurrentFlag
      );
    }

    // If none are current for this year after save, activate Term 1 (or lowest saved term)
    const remainingCurrent = targetDb
      .prepare('SELECT id FROM academic_terms WHERE academic_year_id = ? AND is_current = 1 LIMIT 1')
      .get(academicYearId) as { id: number } | undefined;
    if (!remainingCurrent) {
      const firstTerm = targetDb
        .prepare('SELECT id FROM academic_terms WHERE academic_year_id = ? ORDER BY term_number ASC LIMIT 1')
        .get(academicYearId) as { id: number } | undefined;
      if (firstTerm) {
        targetDb.prepare('UPDATE academic_terms SET is_current = 1 WHERE id = ?').run(firstTerm.id);
      }
    }

    targetDb.exec('COMMIT;');

    const { years, currentYear } = listAcademicPeriods(targetDb);
    const updatedYear = years.find((y) => y.id === academicYearId)!;

    return {
      year: updatedYear,
      years,
      currentYear
    };
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {}
    throw err;
  }
}
