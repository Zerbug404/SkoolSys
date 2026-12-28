import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { closeDatabase } from '../src/db/database.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb, createTestStaffLogin, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';

describe('Daily & Master Backup Automation, Catch-Up, Retention & RBAC', () => {
  let fixture: TestFixtureData;
  let server: TestServerInstance;
  let sqlite: DatabaseSync;
  let backupDir = '';
  let prevBackupDirEnv: string | undefined;

  let superAdminToken = '';
  let adminToken = '';
  let sectionHeadToken = '';
  let classTeacherToken = '';
  let subjectTeacherToken = '';

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username, password } as any
    });
    assert.equal(res.status, 200, `Login failed for ${username}`);
    return (await res.json()).token;
  }

  before(async () => {
    fixture = setupIsolatedTestDb();
    sqlite = new DatabaseSync(fixture.dbPath);

    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoolsys_managed_backups_'));
    prevBackupDirEnv = process.env.BACKUP_DIR;
    process.env.BACKUP_DIR = backupDir;

    // Seed Monday daily timetable ending at 14:00 and school_days 1..5
    sqlite.exec(`
      INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('timezone', 'Asia/Colombo');
      INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('school_days', '1,2,3,4,5');
      INSERT OR REPLACE INTO timetable_settings (setting_key, setting_value) VALUES ('is_configured', '1');
      INSERT OR REPLACE INTO school_daily_period_schedules (day_of_week, period_number, name, start_time, end_time, period_type, is_active, sort_order)
      VALUES ('monday', 1, 'Period 1', '07:50', '08:30', 'teaching', 1, 1),
             ('monday', 8, 'Period 8', '13:20', '14:00', 'teaching', 1, 8),
             ('tuesday', 8, 'Period 8', '13:20', '14:00', 'teaching', 1, 8),
             ('wednesday', 8, 'Period 8', '13:20', '14:00', 'teaching', 1, 8),
             ('thursday', 8, 'Period 8', '13:20', '14:00', 'teaching', 1, 8);
    `);

    const passHash = bcrypt.hashSync('TestPass123!', 10);
    createTestStaffLogin(sqlite, {
      username: 'backup_section_head',
      email: 'backup_sh@test.local',
      passwordHash: passHash,
      fullName: 'Backup Section Head',
      role: 'section_head',
      staffCode: 'STF-BSH-01'
    });

    server = await startTestServer({ DB_PATH: fixture.dbPath, BACKUP_DIR: backupDir });

    superAdminToken = await loginAs(fixture.superAdminUser.username, fixture.superAdminUser.password);
    adminToken = await loginAs(fixture.adminUser.username, fixture.adminUser.password);
    sectionHeadToken = await loginAs('backup_section_head', 'TestPass123!');
    classTeacherToken = await loginAs(fixture.classTeacher.username, fixture.classTeacher.password);
    subjectTeacherToken = await loginAs(fixture.subjectTeacher.username, fixture.subjectTeacher.password);
  });

  after(async () => {
    sqlite.close();
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixture.dbPath);
    if (prevBackupDirEnv === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = prevBackupDirEnv;
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {}
  });

  it('enforces strict Admin and Super Admin RBAC across all /api/admin/backups endpoints', async () => {
    const unauth = await server.request('/api/admin/backups/status');
    assert.equal(unauth.status, 401);

    for (const token of [sectionHeadToken, classTeacherToken, subjectTeacherToken]) {
      assert.equal(
        (await server.request('/api/admin/backups/status', { headers: { Authorization: `Bearer ${token}` } })).status,
        403
      );
      assert.equal(
        (await server.request('/api/admin/backups/history', { headers: { Authorization: `Bearer ${token}` } })).status,
        403
      );
      assert.equal(
        (
          await server.request('/api/admin/backups/run', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: { mode: 'daily' } as any
          })
        ).status,
        403
      );
      assert.equal(
        (
          await server.request('/api/admin/backups/policy', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}` },
            body: { retention_daily_count: 5 } as any
          })
        ).status,
        403
      );
    }

    assert.equal(
      (await server.request('/api/admin/backups/policy', { headers: { Authorization: `Bearer ${adminToken}` } })).status,
      200
    );
    assert.equal(
      (await server.request('/api/admin/backups/policy', { headers: { Authorization: `Bearer ${superAdminToken}` } })).status,
      200
    );
  });

  it('detects school-end time, auto-creates gzip-compressed verified daily backup, and skips holidays', async () => {
    // 2026-12-28 is a Monday; before 14:00 -> no auto daily backup
    const beforeEndRes = await server.request('/api/admin/backups/status?testDate=2026-12-28&testTime=12:00', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(beforeEndRes.status, 200);
    const beforeEnd = await beforeEndRes.json();
    assert.equal(beforeEnd.schedule.isSchoolDay, true);
    assert.equal(beforeEnd.schedule.schoolEndTime, '14:00');
    assert.equal(beforeEnd.schedule.isSchoolEndedNow, false);
    assert.equal(beforeEnd.dailyStatus.todayCovered, false);

    // After 14:00 -> auto daily backup triggers and compresses SQLite snapshot
    const afterEndRes = await server.request('/api/admin/backups/status?testDate=2026-12-28&testTime=14:05', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(afterEndRes.status, 200);
    const afterEnd = await afterEndRes.json();
    assert.equal(afterEnd.schedule.isSchoolEndedNow, true);
    assert.equal(afterEnd.dailyStatus.todayCovered, true);
    assert.equal(afterEnd.notification.visible, true);

    const daily = afterEnd.dailyStatus.latestDaily;
    assert.ok(daily);
    assert.equal(daily.backup_kind, 'daily');
    assert.equal(daily.trigger_source, 'auto_scheduled');
    assert.equal(daily.storage_format, 'sqlite_gzip');
    assert.ok(daily.compressed_bytes > 0 && daily.compressed_bytes < daily.raw_bytes);
    assert.ok(fs.existsSync(daily.file_path));

    // Verify compressed file decompresses to a valid SQLite DB with integrity_check = ok
    const gzBytes = fs.readFileSync(daily.file_path);
    assert.equal(crypto.createHash('sha256').update(gzBytes).digest('hex'), daily.sha256);
    const rawDbBuf = zlib.gunzipSync(gzBytes);
    const verifyPath = path.join(os.tmpdir(), `verify_backup_${Date.now()}.db`);
    fs.writeFileSync(verifyPath, rawDbBuf);
    try {
      const checkDb = new DatabaseSync(verifyPath, { readOnly: true });
      try {
        assert.equal((checkDb.prepare('PRAGMA integrity_check;').get() as any)?.integrity_check, 'ok');
        assert.equal(checkDb.prepare('PRAGMA foreign_key_check;').all().length, 0);
      } finally {
        checkDb.close();
      }
    } finally {
      try { fs.unlinkSync(verifyPath); } catch {}
    }

    // Holiday override on Tuesday 2026-12-29 -> not a school day
    sqlite.exec(`
      INSERT INTO school_calendar_overrides (calendar_date, day_type, title, is_school_day)
      VALUES ('2026-12-29', 'holiday', 'Test Holiday', 0);
    `);
    const holidayRes = await server.request('/api/admin/backups/status?testDate=2026-12-29&testTime=15:00', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const holidayJson = await holidayRes.json();
    assert.equal(holidayJson.schedule.isSchoolDay, false);
    assert.equal(holidayJson.dailyStatus.todayCovered, false);
  });

  it('automatically covers missed prior school days on next-day catch-up without duplicating', async () => {
    // Reset history and set tracking_start_date = 2026-12-21 (Mon); 2026-12-22 (Tue) and 2026-12-23 (Wed) missed
    sqlite.exec('DELETE FROM backup_history;');
    sqlite.exec("UPDATE backup_policies SET tracking_start_date = '2026-12-21', reminder_dismissed_date = NULL WHERE id = 1;");

    // Mark 2026-12-21 as already backed up
    sqlite.exec(`
      INSERT INTO backup_history (backup_kind, trigger_source, target_date, covered_dates_json, status, integrity_verified)
      VALUES ('daily', 'auto_scheduled', '2026-12-21', '["2026-12-21"]', 'completed', 1);
    `);

    // Thursday 2026-12-24 at 08:30 (before school end) -> catches up 2026-12-22 & 2026-12-23
    const catchupRes = await server.request('/api/admin/backups/status?testDate=2026-12-24&testTime=08:30', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(catchupRes.status, 200);
    const catchup = await catchupRes.json();
    assert.ok(catchup.dailyStatus.latestCatchupToday);
    assert.deepEqual(catchup.dailyStatus.latestCatchupToday.coveredDates, ['2026-12-22', '2026-12-23']);
    assert.deepEqual(catchup.dailyStatus.remainingMissedDates, []);

    // Second check on same day does NOT create a duplicate catchup snapshot
    const countBefore = (sqlite.prepare("SELECT COUNT(*) as cnt FROM backup_history WHERE backup_kind = 'catchup'").get() as any).cnt;
    await server.request('/api/admin/backups/status?testDate=2026-12-24&testTime=09:00', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const countAfter = (sqlite.prepare("SELECT COUNT(*) as cnt FROM backup_history WHERE backup_kind = 'catchup'").get() as any).cnt;
    assert.equal(countAfter, countBefore);
  });

  it('supports manual Daily/Master runs, download, retention pruning, and last-Master delete guard', async () => {
    // Run manual daily_and_master
    const runRes = await server.request('/api/admin/backups/run', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: { mode: 'daily_and_master', testDate: '2026-12-24' } as any
    });
    assert.equal(runRes.status, 201);
    const runJson = await runRes.json();
    assert.ok(runJson.dailyBackup?.id);
    assert.ok(runJson.masterBackup?.id);
    assert.equal(runJson.masterBackup.is_pinned, 1);

    // Download master backup
    const dlRes = await server.request(`/api/admin/backups/${runJson.masterBackup.id}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-type') || '', /gzip/i);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBuf, fs.readFileSync(runJson.masterBackup.file_path));

    // Cannot delete the sole active Master backup
    const delMasterRes = await server.request(`/api/admin/backups/${runJson.masterBackup.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(delMasterRes.status, 409);
    assert.equal((await delMasterRes.json()).code, 'LAST_MASTER_PROTECTED');

    // Create additional daily backups and tighten retention_daily_count = 2
    await server.request('/api/admin/backups/run', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { mode: 'daily', testDate: '2026-12-25' } as any
    });
    await server.request('/api/admin/backups/run', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { mode: 'daily', testDate: '2026-12-26' } as any
    });

    const policyUpdateRes = await server.request('/api/admin/backups/policy', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { retention_daily_count: 2, retention_master_count: 1, max_storage_mb: 100 } as any
    });
    assert.equal(policyUpdateRes.status, 200);
    const policyJson = await policyUpdateRes.json();
    assert.ok(policyJson.pruneResult.prunedCount >= 1);

    // Master backup remains active; active non-master count <= 2
    const activeNonMasters = sqlite
      .prepare("SELECT COUNT(*) as cnt FROM backup_history WHERE backup_kind != 'master' AND status = 'completed'")
      .get() as { cnt: number };
    assert.ok(activeNonMasters.cnt <= 2);

    const activeMasters = sqlite
      .prepare("SELECT COUNT(*) as cnt FROM backup_history WHERE backup_kind = 'master' AND status = 'completed'")
      .get() as { cnt: number };
    assert.equal(activeMasters.cnt, 1);

    // History lists both active and pruned records
    const histRes = await server.request('/api/admin/backups/history', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(histRes.status, 200);
    const histJson = await histRes.json();
    assert.ok(histJson.history.some((h: any) => h.status === 'pruned'));
    assert.ok(histJson.history.some((h: any) => h.backup_kind === 'master' && h.status === 'completed'));

    // Once admin runs today's manual backup (2026-12-28), dashboard notification disappears
    const manualTodayRes = await server.request('/api/admin/backups/run', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { mode: 'daily_and_master', testDate: '2026-12-28' } as any
    });
    assert.equal(manualTodayRes.status, 201);
    const afterManualRes = await server.request('/api/admin/backups/status?testDate=2026-12-28&testTime=14:15', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(afterManualRes.status, 200);
    const afterManualJson = await afterManualRes.json();
    assert.equal(afterManualJson.dailyStatus.manualBackupTakenToday, true);
    assert.equal(afterManualJson.notification.visible, false);

    // Acknowledge today's reminder endpoint remains functional
    const ackRes = await server.request('/api/admin/backups/acknowledge-reminder', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(ackRes.status, 200);
  });
});
