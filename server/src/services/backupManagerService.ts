import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { db, getActiveDbPath, ensureBackupManagementTables } from '../db/database.js';
import { createSafeDatabaseBackup } from '../db/backupUtils.js';
import { getColomboCivilDate } from '../utils/dateUtils.js';
import { getCalendarOverrideByDate } from './schoolCalendarService.js';
import { getTimetableConfig, getColomboCivilTime, getColomboDayOfWeek } from './timetableService.js';
import { logAudit } from '../utils/audit.js';

export type BackupKind = 'daily' | 'master' | 'catchup';
export type BackupTriggerSource =
  | 'auto_scheduled'
  | 'auto_catchup'
  | 'manual_daily'
  | 'manual_master'
  | 'promoted_master';

export interface BackupPolicy {
  id: number;
  auto_backup_enabled: number;
  auto_catchup_enabled: number;
  use_school_end_time: number;
  fallback_trigger_time: string;
  compression_enabled: number;
  retention_daily_count: number;
  retention_master_count: number;
  max_storage_mb: number;
  reminder_dismissed_date: string | null;
  tracking_start_date: string | null;
  updated_by_staff_id: number | null;
  updated_at: string;
}

export interface BackupHistoryRecord {
  id: number;
  backup_kind: BackupKind;
  trigger_source: BackupTriggerSource;
  target_date: string;
  covered_dates_json: string;
  coveredDates: string[];
  status: 'completed' | 'failed' | 'pruned';
  file_name: string | null;
  file_path: string | null;
  storage_format: 'sqlite_gzip' | 'sqlite_raw';
  raw_bytes: number;
  compressed_bytes: number;
  sha256: string | null;
  integrity_verified: number;
  is_pinned: number;
  error_message: string | null;
  created_by_staff_id: number | null;
  created_by_username: string | null;
  created_at: string;
  pruned_at: string | null;
}

export class BackupManagerError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code: string = 'BACKUP_ERROR') {
    super(message);
    this.name = 'BackupManagerError';
    this.status = status;
    this.code = code;
  }
}

let activeEvaluationLock = false;

export function resolveManagedBackupDir(targetDb: DatabaseSync = db): string {
  if (process.env.BACKUP_DIR && process.env.BACKUP_DIR.trim() !== '') {
    const dir = path.resolve(process.env.BACKUP_DIR.trim());
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  const activeDbPath = getActiveDbPath(targetDb);
  if (activeDbPath && activeDbPath !== ':memory:') {
    const dir = path.join(path.dirname(path.resolve(activeDbPath)), 'backups', 'managed');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  const dir = path.join(os.tmpdir(), 'skoolsys-memory-backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function addDaysToCivilDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getDateRangeInclusive(startDate: string, endDate: string, maxDays: number = 31): string[] {
  if (endDate < startDate) return [];
  const dates: string[] = [];
  let cursor = startDate;
  while (cursor <= endDate && dates.length < maxDays) {
    dates.push(cursor);
    cursor = addDaysToCivilDate(cursor, 1);
  }
  return dates;
}

function parseCoveredDates(jsonStr: string | null | undefined, fallbackTargetDate: string): string[] {
  try {
    const parsed = JSON.parse(jsonStr || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((x) => typeof x === 'string');
    }
  } catch {}
  return fallbackTargetDate ? [fallbackTargetDate] : [];
}

function mapHistoryRow(row: any): BackupHistoryRecord {
  return {
    ...row,
    coveredDates: parseCoveredDates(row.covered_dates_json, row.target_date)
  };
}

export function getOrInitBackupPolicy(targetDb: DatabaseSync = db, todayOverride?: string): BackupPolicy {
  ensureBackupManagementTables(targetDb);
  const today = todayOverride || getColomboCivilDate();

  let row = targetDb.prepare('SELECT * FROM backup_policies WHERE id = 1').get() as unknown as BackupPolicy | undefined;
  if (!row) {
    targetDb
      .prepare(
        `INSERT OR IGNORE INTO backup_policies (
          id, auto_backup_enabled, auto_catchup_enabled, use_school_end_time,
          fallback_trigger_time, compression_enabled, retention_daily_count,
          retention_master_count, max_storage_mb, tracking_start_date
        ) VALUES (1, 1, 1, 1, '13:30', 1, 14, 3, 250, ?)`
      )
      .run(today);
    row = targetDb.prepare('SELECT * FROM backup_policies WHERE id = 1').get() as unknown as BackupPolicy;
  } else if (!row.tracking_start_date) {
    targetDb
      .prepare("UPDATE backup_policies SET tracking_start_date = ?, updated_at = datetime('now') WHERE id = 1")
      .run(today);
    row = targetDb.prepare('SELECT * FROM backup_policies WHERE id = 1').get() as unknown as BackupPolicy;
  }

  return row;
}

export function updateBackupPolicy(
  updates: Partial<{
    auto_backup_enabled: boolean | number;
    auto_catchup_enabled: boolean | number;
    use_school_end_time: boolean | number;
    fallback_trigger_time: string;
    compression_enabled: boolean | number;
    retention_daily_count: number;
    retention_master_count: number;
    max_storage_mb: number;
  }>,
  actor: { id: number; username: string },
  ipAddress: string = '127.0.0.1',
  targetDb: DatabaseSync = db
): BackupPolicy {
  const current = getOrInitBackupPolicy(targetDb);

  const toBit = (val: boolean | number | undefined, fallback: number) =>
    val === undefined ? fallback : val === true || val === 1 ? 1 : 0;

  const autoBackup = toBit(updates.auto_backup_enabled, current.auto_backup_enabled);
  const autoCatchup = toBit(updates.auto_catchup_enabled, current.auto_catchup_enabled);
  const useSchoolEnd = toBit(updates.use_school_end_time, current.use_school_end_time);
  const compression = toBit(updates.compression_enabled, current.compression_enabled);

  let fallbackTime = current.fallback_trigger_time;
  if (updates.fallback_trigger_time !== undefined) {
    const trimmed = String(updates.fallback_trigger_time).trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) {
      throw new BackupManagerError(400, 'fallback_trigger_time must be valid HH:MM (24-hour).', 'INVALID_TIME');
    }
    fallbackTime = trimmed;
  }

  const dailyKeep =
    updates.retention_daily_count !== undefined
      ? Number(updates.retention_daily_count)
      : current.retention_daily_count;
  if (!Number.isInteger(dailyKeep) || dailyKeep < 1 || dailyKeep > 90) {
    throw new BackupManagerError(400, 'retention_daily_count must be an integer between 1 and 90.', 'INVALID_RETENTION');
  }

  const masterKeep =
    updates.retention_master_count !== undefined
      ? Number(updates.retention_master_count)
      : current.retention_master_count;
  if (!Number.isInteger(masterKeep) || masterKeep < 1 || masterKeep > 20) {
    throw new BackupManagerError(400, 'retention_master_count must be an integer between 1 and 20.', 'INVALID_RETENTION');
  }

  const maxStorageMb =
    updates.max_storage_mb !== undefined ? Number(updates.max_storage_mb) : current.max_storage_mb;
  if (!Number.isInteger(maxStorageMb) || maxStorageMb < 20 || maxStorageMb > 10240) {
    throw new BackupManagerError(400, 'max_storage_mb must be an integer between 20 and 10240 MB.', 'INVALID_STORAGE_CAP');
  }

  targetDb
    .prepare(
      `UPDATE backup_policies SET
        auto_backup_enabled = ?,
        auto_catchup_enabled = ?,
        use_school_end_time = ?,
        fallback_trigger_time = ?,
        compression_enabled = ?,
        retention_daily_count = ?,
        retention_master_count = ?,
        max_storage_mb = ?,
        updated_by_staff_id = ?,
        updated_at = datetime('now')
       WHERE id = 1`
    )
    .run(
      autoBackup,
      autoCatchup,
      useSchoolEnd,
      fallbackTime,
      compression,
      dailyKeep,
      masterKeep,
      maxStorageMb,
      actor.id
    );

  const updated = getOrInitBackupPolicy(targetDb);

  logAudit(
    actor.id,
    actor.username,
    'BACKUP_POLICY_UPDATE',
    'backup_policies',
    1,
    {
      auto_backup_enabled: updated.auto_backup_enabled,
      auto_catchup_enabled: updated.auto_catchup_enabled,
      use_school_end_time: updated.use_school_end_time,
      fallback_trigger_time: updated.fallback_trigger_time,
      compression_enabled: updated.compression_enabled,
      retention_daily_count: updated.retention_daily_count,
      retention_master_count: updated.retention_master_count,
      max_storage_mb: updated.max_storage_mb
    },
    ipAddress
  );

  return updated;
}

export function resolveBackupScheduleForDate(
  dateStr: string,
  policy: BackupPolicy,
  targetDb: DatabaseSync = db
): {
  date: string;
  isSchoolDay: boolean;
  schoolEndTime: string;
  reason: string;
} {
  const config = getTimetableConfig(targetDb);
  const dayOfWeek = getColomboDayOfWeek(new Date(`${dateStr}T12:00:00Z`));
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const dayName = dayNames[dayOfWeek];

  let calendarOverride: ReturnType<typeof getCalendarOverrideByDate> = null;
  try {
    calendarOverride = getCalendarOverrideByDate(dateStr, targetDb);
  } catch {
    calendarOverride = null;
  }

  if (calendarOverride && calendarOverride.is_school_day === 0) {
    return {
      date: dateStr,
      isSchoolDay: false,
      schoolEndTime: policy.fallback_trigger_time,
      reason: `Holiday/Closed: ${calendarOverride.title}`
    };
  }

  const isOverrideOpen = Boolean(calendarOverride && calendarOverride.is_school_day === 1);
  if (!isOverrideOpen && !config.schoolDays.includes(dayOfWeek)) {
    return {
      date: dateStr,
      isSchoolDay: false,
      schoolEndTime: policy.fallback_trigger_time,
      reason: 'Weekend / non-school day'
    };
  }

  let schoolEndTime = policy.fallback_trigger_time;
  if (policy.use_school_end_time === 1) {
    const effectiveDay =
      calendarOverride?.is_school_day === 1 && calendarOverride.timetable_day_override
        ? calendarOverride.timetable_day_override
        : dayName;

    try {
      let maxRow = targetDb
        .prepare(
          `SELECT MAX(end_time) as max_end
           FROM school_daily_period_schedules
           WHERE day_of_week = ? AND is_active = 1`
        )
        .get(effectiveDay) as { max_end?: string } | undefined;

      if (!maxRow?.max_end && isOverrideOpen && (effectiveDay === 'saturday' || effectiveDay === 'sunday')) {
        maxRow = targetDb
          .prepare(
            `SELECT MAX(end_time) as max_end
             FROM school_daily_period_schedules
             WHERE day_of_week = 'monday' AND is_active = 1`
          )
          .get() as { max_end?: string } | undefined;
      }

      if (maxRow?.max_end && /^([01]\d|2[0-3]):[0-5]\d$/.test(maxRow.max_end)) {
        schoolEndTime = maxRow.max_end;
      } else {
        const legacyMax = targetDb
          .prepare('SELECT MAX(end_time) as max_end FROM school_periods WHERE is_active = 1')
          .get() as { max_end?: string } | undefined;
        if (legacyMax?.max_end && /^([01]\d|2[0-3]):[0-5]\d$/.test(legacyMax.max_end)) {
          schoolEndTime = legacyMax.max_end;
        }
      }
    } catch {
      // Fall back to configured fallback_trigger_time
    }
  }

  return {
    date: dateStr,
    isSchoolDay: true,
    schoolEndTime,
    reason: calendarOverride ? `School Day (${calendarOverride.title})` : 'Regular school day'
  };
}

export function createManagedBackup(params: {
  kind: BackupKind;
  triggerSource: BackupTriggerSource;
  targetDate?: string;
  coveredDates?: string[];
  actor?: { id: number; username: string } | null;
  ipAddress?: string;
  targetDb?: DatabaseSync;
}): BackupHistoryRecord {
  const targetDb = params.targetDb || db;
  ensureBackupManagementTables(targetDb);

  const targetDate = params.targetDate || getColomboCivilDate();
  const coveredDates =
    params.coveredDates && params.coveredDates.length > 0 ? params.coveredDates : [targetDate];

  const policy = getOrInitBackupPolicy(targetDb, targetDate);
  const backupDir = resolveManagedBackupDir(targetDb);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const nonce = crypto.randomBytes(4).toString('hex');
  const rawTempPath = path.join(backupDir, `.tmp_${params.kind}_${targetDate}_${stamp}_${nonce}.db`);

  const useCompression = policy.compression_enabled === 1;
  const finalFileName = useCompression
    ? `skoolsys_${params.kind}_${targetDate}_${stamp}_${nonce}.db.gz`
    : `skoolsys_${params.kind}_${targetDate}_${stamp}_${nonce}.db`;
  const finalPath = path.join(backupDir, finalFileName);

  try {
    const snap = createSafeDatabaseBackup(targetDb, rawTempPath);
    const rawBytes = snap.bytes;

    let finalBytes = rawBytes;
    if (useCompression) {
      const rawBuf = fs.readFileSync(rawTempPath);
      const gzBuf = zlib.gzipSync(rawBuf, { level: 9 });
      fs.writeFileSync(finalPath, gzBuf);
      finalBytes = gzBuf.length;
      try {
        fs.unlinkSync(rawTempPath);
      } catch {}
    } else {
      fs.renameSync(rawTempPath, finalPath);
    }

    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(finalPath)).digest('hex');
    const isPinned = params.kind === 'master' ? 1 : 0;

    const insertRes = targetDb
      .prepare(
        `INSERT INTO backup_history (
          backup_kind, trigger_source, target_date, covered_dates_json,
          status, file_name, file_path, storage_format,
          raw_bytes, compressed_bytes, sha256, integrity_verified,
          is_pinned, created_by_staff_id, created_by_username
        ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        params.kind,
        params.triggerSource,
        targetDate,
        JSON.stringify(coveredDates),
        finalFileName,
        finalPath,
        useCompression ? 'sqlite_gzip' : 'sqlite_raw',
        rawBytes,
        finalBytes,
        sha256,
        isPinned,
        params.actor?.id ?? null,
        params.actor?.username ?? 'system'
      );

    const recordId = Number(insertRes.lastInsertRowid);
    const auditAction =
      params.kind === 'master'
        ? 'MASTER_BACKUP_UPDATED'
        : params.kind === 'catchup'
          ? 'CATCHUP_BACKUP_CREATED'
          : 'DAILY_BACKUP_CREATED';

    logAudit(
      params.actor?.id ?? null,
      params.actor?.username ?? 'system',
      auditAction,
      'backup_history',
      recordId,
      {
        backupId: recordId,
        kind: params.kind,
        triggerSource: params.triggerSource,
        targetDate,
        coveredDates,
        storageFormat: useCompression ? 'sqlite_gzip' : 'sqlite_raw',
        rawBytes,
        compressedBytes: finalBytes,
        sha256
      },
      params.ipAddress || '127.0.0.1'
    );

    enforceBackupRetentionPolicy({
      actor: params.actor ?? null,
      ipAddress: params.ipAddress,
      targetDb
    });

    const row = targetDb.prepare('SELECT * FROM backup_history WHERE id = ?').get(recordId);
    return mapHistoryRow(row);
  } catch (err: any) {
    try {
      if (fs.existsSync(rawTempPath)) fs.unlinkSync(rawTempPath);
    } catch {}
    try {
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
    } catch {}

    targetDb
      .prepare(
        `INSERT INTO backup_history (
          backup_kind, trigger_source, target_date, covered_dates_json,
          status, storage_format, integrity_verified, is_pinned,
          error_message, created_by_staff_id, created_by_username
        ) VALUES (?, ?, ?, ?, 'failed', ?, 0, 0, ?, ?, ?)`
      )
      .run(
        params.kind,
        params.triggerSource,
        targetDate,
        JSON.stringify(coveredDates),
        useCompression ? 'sqlite_gzip' : 'sqlite_raw',
        err.message || 'Backup failed',
        params.actor?.id ?? null,
        params.actor?.username ?? 'system'
      );

    throw new BackupManagerError(500, err.message || 'Failed to create verified backup.', 'BACKUP_CREATE_FAILED');
  }
}

export function enforceBackupRetentionPolicy(params: {
  actor?: { id: number; username: string } | null;
  ipAddress?: string;
  targetDb?: DatabaseSync;
} = {}): { prunedCount: number; freedBytes: number } {
  const targetDb = params.targetDb || db;
  const policy = getOrInitBackupPolicy(targetDb);

  const activeRows = targetDb
    .prepare("SELECT * FROM backup_history WHERE status = 'completed' ORDER BY id DESC")
    .all() as any[];

  let prunedCount = 0;
  let freedBytes = 0;
  const prunedIds: number[] = [];

  const pruneRow = (row: any) => {
    if (row.file_path && fs.existsSync(row.file_path)) {
      try {
        fs.unlinkSync(row.file_path);
      } catch {}
    }
    targetDb
      .prepare("UPDATE backup_history SET status = 'pruned', is_pinned = 0, pruned_at = datetime('now') WHERE id = ?")
      .run(row.id);
    prunedCount++;
    freedBytes += Number(row.compressed_bytes || row.raw_bytes || 0);
    prunedIds.push(row.id);
  };

  // 1. Keep at most retention_master_count Master backups (always keep >= 1)
  const masters = activeRows.filter((r) => r.backup_kind === 'master');
  if (masters.length > policy.retention_master_count) {
    const excessMasters = masters.slice(policy.retention_master_count);
    for (const m of excessMasters) {
      pruneRow(m);
    }
  }

  // 2. Keep at most retention_daily_count non-master backups (daily + catchup)
  const dailies = activeRows.filter((r) => r.backup_kind !== 'master');
  if (dailies.length > policy.retention_daily_count) {
    const excessDailies = dailies.slice(policy.retention_daily_count);
    for (const d of excessDailies) {
      if (d.is_pinned === 1) continue;
      pruneRow(d);
    }
  }

  // 3. Enforce max_storage_mb cap by pruning oldest unpinned non-master backups (keeping at least the newest 1 backup)
  const maxBytes = policy.max_storage_mb * 1024 * 1024;
  const remainingActive = targetDb
    .prepare("SELECT * FROM backup_history WHERE status = 'completed' ORDER BY id DESC")
    .all() as any[];

  let totalBytes = remainingActive.reduce((sum, r) => sum + Number(r.compressed_bytes || 0), 0);
  if (totalBytes > maxBytes && remainingActive.length > 1) {
    const prunableOldestFirst = [...remainingActive]
      .reverse()
      .filter((r) => r.backup_kind !== 'master' && r.is_pinned === 0);

    // Always retain at least the newest daily/catchup if no master exists
    const newestOverallId = remainingActive[0]?.id;
    for (const candidate of prunableOldestFirst) {
      if (totalBytes <= maxBytes) break;
      if (candidate.id === newestOverallId && masters.length === 0) continue;
      pruneRow(candidate);
      totalBytes -= Number(candidate.compressed_bytes || 0);
    }
  }

  if (prunedCount > 0) {
    logAudit(
      params.actor?.id ?? null,
      params.actor?.username ?? 'system',
      'BACKUP_RETENTION_PRUNE',
      'backup_history',
      null,
      { prunedCount, freedBytes, prunedIds },
      params.ipAddress || '127.0.0.1'
    );
  }

  return { prunedCount, freedBytes };
}

export function getCoveredDatesSet(targetDb: DatabaseSync = db): Set<string> {
  const rows = targetDb
    .prepare("SELECT target_date, covered_dates_json FROM backup_history WHERE status IN ('completed', 'pruned')")
    .all() as Array<{ target_date: string; covered_dates_json: string }>;

  const set = new Set<string>();
  for (const r of rows) {
    if (r.target_date) set.add(r.target_date);
    for (const d of parseCoveredDates(r.covered_dates_json, r.target_date)) {
      set.add(d);
    }
  }
  return set;
}

export function evaluateBackupScheduleAndCatchup(options: {
  overrideDate?: string;
  overrideTime?: string;
  actor?: { id: number; username: string } | null;
  targetDb?: DatabaseSync;
} = {}) {
  const targetDb = options.targetDb || db;
  if (activeEvaluationLock) {
    return getBackupStatusSnapshot({
      overrideDate: options.overrideDate,
      overrideTime: options.overrideTime,
      targetDb
    });
  }

  activeEvaluationLock = true;
  try {
    const today = options.overrideDate || getColomboCivilDate();
    const currentTime = options.overrideTime || getColomboCivilTime();
    const policy = getOrInitBackupPolicy(targetDb, today);
    const scheduleToday = resolveBackupScheduleForDate(today, policy, targetDb);
    const isSchoolEndedNow = scheduleToday.isSchoolDay && currentTime >= scheduleToday.schoolEndTime;

    const coveredDates = getCoveredDatesSet(targetDb);
    const startScan = policy.tracking_start_date && policy.tracking_start_date < today
      ? (policy.tracking_start_date > addDaysToCivilDate(today, -30)
          ? policy.tracking_start_date
          : addDaysToCivilDate(today, -30))
      : today;

    const yesterday = addDaysToCivilDate(today, -1);
    const priorDates = startScan <= yesterday ? getDateRangeInclusive(startScan, yesterday, 31) : [];
    const missedSchoolDates = priorDates.filter(
      (d) => !coveredDates.has(d) && resolveBackupScheduleForDate(d, policy, targetDb).isSchoolDay
    );

    const shouldIncludeToday = isSchoolEndedNow && !coveredDates.has(today) && policy.auto_backup_enabled === 1;

    if (missedSchoolDates.length > 0 && policy.auto_catchup_enabled === 1) {
      const covered = shouldIncludeToday ? [...missedSchoolDates, today] : [...missedSchoolDates];
      createManagedBackup({
        kind: 'catchup',
        triggerSource: 'auto_catchup',
        targetDate: today,
        coveredDates: covered,
        actor: options.actor ?? null,
        targetDb
      });
    } else if (shouldIncludeToday) {
      createManagedBackup({
        kind: 'daily',
        triggerSource: 'auto_scheduled',
        targetDate: today,
        coveredDates: [today],
        actor: options.actor ?? null,
        targetDb
      });
    }

    return getBackupStatusSnapshot({
      overrideDate: options.overrideDate,
      overrideTime: options.overrideTime,
      targetDb
    });
  } finally {
    activeEvaluationLock = false;
  }
}

export function getBackupStatusSnapshot(options: {
  overrideDate?: string;
  overrideTime?: string;
  targetDb?: DatabaseSync;
} = {}) {
  const targetDb = options.targetDb || db;
  const today = options.overrideDate || getColomboCivilDate();
  const currentTime = options.overrideTime || getColomboCivilTime();
  const policy = getOrInitBackupPolicy(targetDb, today);
  const scheduleToday = resolveBackupScheduleForDate(today, policy, targetDb);
  const isSchoolEndedNow = scheduleToday.isSchoolDay && currentTime >= scheduleToday.schoolEndTime;

  const coveredDates = getCoveredDatesSet(targetDb);
  const startScan = policy.tracking_start_date && policy.tracking_start_date < today
    ? (policy.tracking_start_date > addDaysToCivilDate(today, -30)
        ? policy.tracking_start_date
        : addDaysToCivilDate(today, -30))
    : today;
  const yesterday = addDaysToCivilDate(today, -1);
  const priorDates = startScan <= yesterday ? getDateRangeInclusive(startScan, yesterday, 31) : [];
  const remainingMissedDates = priorDates.filter(
    (d) => !coveredDates.has(d) && resolveBackupScheduleForDate(d, policy, targetDb).isSchoolDay
  );

  const todayHasBackup = coveredDates.has(today);
  const latestDaily = targetDb
    .prepare(
      "SELECT * FROM backup_history WHERE backup_kind IN ('daily', 'catchup') AND status = 'completed' ORDER BY id DESC LIMIT 1"
    )
    .get();
  const latestMaster = targetDb
    .prepare("SELECT * FROM backup_history WHERE backup_kind = 'master' AND status = 'completed' ORDER BY id DESC LIMIT 1")
    .get();
  const latestCatchupToday = targetDb
    .prepare(
      "SELECT * FROM backup_history WHERE backup_kind = 'catchup' AND target_date = ? AND status = 'completed' ORDER BY id DESC LIMIT 1"
    )
    .get(today);

  const activeFiles = targetDb
    .prepare("SELECT raw_bytes, compressed_bytes, backup_kind FROM backup_history WHERE status = 'completed'")
    .all() as Array<{ raw_bytes: number; compressed_bytes: number; backup_kind: string }>;

  const usedBytes = activeFiles.reduce((sum, f) => sum + Number(f.compressed_bytes || 0), 0);
  const totalRawBytes = activeFiles.reduce((sum, f) => sum + Number(f.raw_bytes || 0), 0);
  const quotaBytes = policy.max_storage_mb * 1024 * 1024;
  const usagePercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
  const compressionSavingsPercent =
    totalRawBytes > 0 ? Math.max(0, Math.round(((totalRawBytes - usedBytes) / totalRawBytes) * 100)) : 0;

  const masterUpdatedToday =
    Boolean(latestMaster && (latestMaster as any).target_date === today);
  const manualBackupTakenToday = Boolean(
    targetDb
      .prepare(
        "SELECT 1 FROM backup_history WHERE target_date = ? AND trigger_source IN ('manual_daily', 'manual_master', 'manual') AND status = 'completed' LIMIT 1"
      )
      .get(today)
  );
  const isDismissedToday = policy.reminder_dismissed_date === today;

  // Show a single compact dashboard reminder after school ends (or when catch-up / storage requires attention)
  // until the admin takes today's backup on the Backup page or dismisses the reminder.
  const shouldShowDashboardNotification =
    !manualBackupTakenToday &&
    !isDismissedToday &&
    (isSchoolEndedNow ||
      remainingMissedDates.length > 0 ||
      Boolean(latestCatchupToday) ||
      usagePercent >= 85);

  return {
    today,
    currentTime,
    schedule: {
      isSchoolDay: scheduleToday.isSchoolDay,
      schoolEndTime: scheduleToday.schoolEndTime,
      isSchoolEndedNow,
      reason: scheduleToday.reason
    },
    dailyStatus: {
      todayCovered: todayHasBackup,
      manualBackupTakenToday,
      masterUpdatedToday,
      remainingMissedDates,
      latestDaily: latestDaily ? mapHistoryRow(latestDaily) : null,
      latestMaster: latestMaster ? mapHistoryRow(latestMaster) : null,
      latestCatchupToday: latestCatchupToday ? mapHistoryRow(latestCatchupToday) : null
    },
    storage: {
      usedBytes,
      totalRawBytes,
      quotaBytes,
      maxStorageMb: policy.max_storage_mb,
      usagePercent,
      compressionSavingsPercent,
      activeFilesCount: activeFiles.length,
      dailyActiveCount: activeFiles.filter((f) => f.backup_kind !== 'master').length,
      masterActiveCount: activeFiles.filter((f) => f.backup_kind === 'master').length
    },
    notification: {
      visible: shouldShowDashboardNotification,
      dismissedToday: isDismissedToday,
      storageWarning: usagePercent >= 85
    },
    policy
  };
}

export function listBackupHistory(
  filters: { kind?: string; status?: string; limit?: number } = {},
  targetDb: DatabaseSync = db
): BackupHistoryRecord[] {
  ensureBackupManagementTables(targetDb);
  let sql = 'SELECT * FROM backup_history WHERE 1=1';
  const params: any[] = [];

  if (filters.kind && ['daily', 'master', 'catchup'].includes(filters.kind)) {
    sql += ' AND backup_kind = ?';
    params.push(filters.kind);
  }
  if (filters.status && ['completed', 'failed', 'pruned'].includes(filters.status)) {
    sql += ' AND status = ?';
    params.push(filters.status);
  }

  const safeLimit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  sql += ' ORDER BY id DESC LIMIT ?';
  params.push(safeLimit);

  return (targetDb.prepare(sql).all(...params) as any[]).map(mapHistoryRow);
}

export function promoteBackupToMaster(
  backupId: number,
  actor: { id: number; username: string },
  ipAddress: string = '127.0.0.1',
  targetDb: DatabaseSync = db
): BackupHistoryRecord {
  ensureBackupManagementTables(targetDb);
  const source = targetDb.prepare('SELECT * FROM backup_history WHERE id = ?').get(backupId) as any;
  if (!source || source.status !== 'completed' || !source.file_path || !fs.existsSync(source.file_path)) {
    throw new BackupManagerError(404, 'Source backup file is unavailable or already pruned.', 'BACKUP_NOT_FOUND');
  }

  const backupDir = resolveManagedBackupDir(targetDb);
  const today = getColomboCivilDate();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const nonce = crypto.randomBytes(4).toString('hex');
  const ext = source.storage_format === 'sqlite_gzip' ? '.db.gz' : '.db';
  const newName = `skoolsys_master_${today}_${stamp}_${nonce}${ext}`;
  const newPath = path.join(backupDir, newName);

  fs.copyFileSync(source.file_path, newPath);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(newPath)).digest('hex');

  const ins = targetDb
    .prepare(
      `INSERT INTO backup_history (
        backup_kind, trigger_source, target_date, covered_dates_json,
        status, file_name, file_path, storage_format,
        raw_bytes, compressed_bytes, sha256, integrity_verified,
        is_pinned, created_by_staff_id, created_by_username
      ) VALUES ('master', 'promoted_master', ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run(
      today,
      source.covered_dates_json,
      newName,
      newPath,
      source.storage_format,
      source.raw_bytes,
      source.compressed_bytes,
      sha256,
      source.integrity_verified,
      actor.id,
      actor.username
    );

  const newId = Number(ins.lastInsertRowid);

  logAudit(
    actor.id,
    actor.username,
    'MASTER_BACKUP_UPDATED',
    'backup_history',
    newId,
    { promotedFromId: backupId, fileName: newName, sha256 },
    ipAddress
  );

  enforceBackupRetentionPolicy({ actor, ipAddress, targetDb });
  return mapHistoryRow(targetDb.prepare('SELECT * FROM backup_history WHERE id = ?').get(newId));
}

export function deleteManagedBackupFile(
  backupId: number,
  actor: { id: number; username: string },
  ipAddress: string = '127.0.0.1',
  targetDb: DatabaseSync = db
): { deletedId: number; freedBytes: number } {
  ensureBackupManagementTables(targetDb);
  const row = targetDb.prepare('SELECT * FROM backup_history WHERE id = ?').get(backupId) as any;
  if (!row) {
    throw new BackupManagerError(404, 'Backup record not found.', 'BACKUP_NOT_FOUND');
  }
  if (row.status !== 'completed') {
    throw new BackupManagerError(400, 'Backup file is already pruned or not active.', 'BACKUP_NOT_ACTIVE');
  }
  if (row.backup_kind === 'master') {
    const activeMasters = Number(
      (
        targetDb
          .prepare("SELECT COUNT(*) as cnt FROM backup_history WHERE backup_kind = 'master' AND status = 'completed'")
          .get() as { cnt: number }
      )?.cnt || 0
    );
    if (activeMasters <= 1) {
      throw new BackupManagerError(
        409,
        'Cannot delete the only active Master Backup. Create or promote a new Master Backup first.',
        'LAST_MASTER_PROTECTED'
      );
    }
  }

  const backupDir = resolveManagedBackupDir(targetDb);
  if (row.file_path) {
    const resolvedFile = path.resolve(row.file_path);
    const resolvedDir = path.resolve(backupDir);
    if (resolvedFile.startsWith(resolvedDir) && fs.existsSync(resolvedFile)) {
      fs.unlinkSync(resolvedFile);
    }
  }

  const freedBytes = Number(row.compressed_bytes || row.raw_bytes || 0);
  targetDb
    .prepare("UPDATE backup_history SET status = 'pruned', is_pinned = 0, pruned_at = datetime('now') WHERE id = ?")
    .run(backupId);

  logAudit(
    actor.id,
    actor.username,
    'BACKUP_FILE_DELETE',
    'backup_history',
    backupId,
    { fileName: row.file_name, kind: row.backup_kind, freedBytes },
    ipAddress
  );

  return { deletedId: backupId, freedBytes };
}

export function getDownloadableBackupFile(
  backupId: number,
  targetDb: DatabaseSync = db
): { filePath: string; fileName: string; contentType: string; record: BackupHistoryRecord } {
  ensureBackupManagementTables(targetDb);
  const row = targetDb.prepare('SELECT * FROM backup_history WHERE id = ?').get(backupId) as any;
  if (!row || row.status !== 'completed' || !row.file_path) {
    throw new BackupManagerError(404, 'Backup file not found or already pruned.', 'BACKUP_NOT_FOUND');
  }

  const backupDir = path.resolve(resolveManagedBackupDir(targetDb));
  const resolvedFile = path.resolve(row.file_path);
  if (!resolvedFile.startsWith(backupDir) || !fs.existsSync(resolvedFile)) {
    throw new BackupManagerError(404, 'Backup file does not exist on disk.', 'BACKUP_FILE_MISSING');
  }

  return {
    filePath: resolvedFile,
    fileName: row.file_name || path.basename(resolvedFile),
    contentType: row.storage_format === 'sqlite_gzip' ? 'application/gzip' : 'application/x-sqlite3',
    record: mapHistoryRow(row)
  };
}

export function acknowledgeTodayBackupReminder(
  actor: { id: number; username: string },
  targetDb: DatabaseSync = db
): { dismissedDate: string } {
  const today = getColomboCivilDate();
  getOrInitBackupPolicy(targetDb, today);
  targetDb
    .prepare("UPDATE backup_policies SET reminder_dismissed_date = ?, updated_by_staff_id = ?, updated_at = datetime('now') WHERE id = 1")
    .run(today, actor.id);
  return { dismissedDate: today };
}

let schedulerInterval: NodeJS.Timeout | null = null;

export function startBackupScheduler(intervalMs: number = 10 * 60 * 1000): void {
  if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;
  if (schedulerInterval) return;

  // Initial startup catch-up check after 3 seconds
  const bootTimer = setTimeout(() => {
    try {
      evaluateBackupScheduleAndCatchup();
    } catch (err) {
      console.warn('[Backup Scheduler] Startup evaluation warning:', err);
    }
  }, 3000);
  bootTimer.unref();

  schedulerInterval = setInterval(() => {
    try {
      evaluateBackupScheduleAndCatchup();
    } catch (err) {
      console.warn('[Backup Scheduler] Periodic evaluation warning:', err);
    }
  }, intervalMs);
  schedulerInterval.unref();
}
