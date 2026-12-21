import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { setupIsolatedTestDb, teardownIsolatedTestDb } from './helpers/testDb.js';
import { startTestServer } from './helpers/testServer.js';
import { db, closeDatabase, initDatabase, switchDatabase } from '../src/db/database.js';
import { runMigration011, TARGET_SCHEMA_VERSION } from '../src/db/migrations/011_google_auth_and_staff_linking.js';
import { createSafeDatabaseBackup, restoreFromBackup } from '../src/db/backupUtils.js';

describe('Migration 011: Separate Staff Roster, Google Linking & Rollback Safety', () => {
  it('upgrades V10 database cleanly preserving IDs, assignments, attendance, audit logs and quarantining unverified rows', async () => {
    const fixture = setupIsolatedTestDb({ schemaVersion: 10 });
    const v10Db = new DatabaseSync(fixture.dbPath);
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoolsys_mig11_bak_'));
    const backupPath = path.join(backupDir, 'pre_v11_snapshot.db');
    const rollbackPath = path.join(backupDir, 'restored_v10.db');

    let preMigrationClassId: number;
    let preMigrationTeacherId: number;
    let pendingUserId: number;
    let rejectedUserId: number;
    let preSessionId: number;
    let preAuditCount: number;

    try {
      preMigrationTeacherId = fixture.classTeacher.id;
      preMigrationClassId = fixture.testClassA.id;

      // Update existing test profile row, attendance session/records, section & audit history on V10
      v10Db.prepare(
        `INSERT OR REPLACE INTO staff_profiles (user_id, staff_id, phone_number, description)
         VALUES (?, 'STF-CLASS-1', '+94770001122', 'Senior Homeroom Teacher')`
      ).run(preMigrationTeacherId);

      const sessRes = v10Db.prepare(
        `INSERT INTO attendance_sessions (class_id, date, academic_year_id, taken_by_user_id, status, revision)
         VALUES (?, '2026-05-18', 1, ?, 'submitted', 1)`
      ).run(preMigrationClassId, preMigrationTeacherId);
      preSessionId = Number(sessRes.lastInsertRowid);

      v10Db.prepare(
        `INSERT INTO attendance_records (session_id, student_id, status)
         VALUES (?, ?, 'present')`
      ).run(preSessionId, fixture.studentA.id);

      const passHash = bcrypt.hashSync('LegacyPending123', 8);
      pendingUserId = Number(
        v10Db.prepare(
          `INSERT INTO users (username, email, password_hash, full_name, role, is_active, account_status)
           VALUES ('pending_legacy_1', 'pending1@kcc.lk', ?, 'Legacy Pending Applicant', 'teacher', 0, 'pending_verification')`
        ).run(passHash).lastInsertRowid
      );
      rejectedUserId = Number(
        v10Db.prepare(
          `INSERT INTO users (username, email, password_hash, full_name, role, is_active, account_status, rejection_reason)
           VALUES ('rejected_legacy_1', 'rejected1@kcc.lk', ?, 'Legacy Rejected Applicant', 'teacher', 0, 'rejected', 'Invalid ID')`
        ).run(passHash).lastInsertRowid
      );

      v10Db.prepare(
        `INSERT INTO audit_logs (user_id, username, action, entity_type, entity_id, details)
         VALUES (?, ?, 'LEGACY_ACTION', 'attendance_sessions', ?, '{"note":"historical"}')`
      ).run(preMigrationTeacherId, fixture.classTeacher.username, String(preSessionId));

      preAuditCount = (v10Db.prepare('SELECT COUNT(*) as c FROM audit_logs').get() as { c: number }).c;

      // Capture verified pre-migration backup snapshot
      createSafeDatabaseBackup(v10Db, backupPath);
    } finally {
      v10Db.close();
    }

    const prevDbPath = process.env.DB_PATH;
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.DB_PATH = fixture.dbPath;
    process.env.NODE_ENV = 'test';

    const server = await startTestServer();
    try {
      // 1. Verify schema version and tables
      const ver = (db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version;
      assert.equal(ver, TARGET_SCHEMA_VERSION);

      const hasUsers = db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='users'").get() as { c: number };
      assert.equal(hasUsers.c, 0, 'Legacy users table must no longer exist');

      for (const tbl of [
        'staff',
        'user_accounts',
        'staff_account_links',
        'access_requests',
        'legacy_credentials',
        'google_auth_challenges',
        'quarantined_legacy_registrations'
      ]) {
        const row = db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name=?").get(tbl) as { c: number };
        assert.equal(row.c, 1, `Table ${tbl} must exist`);
      }

      // 2. Preserved staff IDs, profiles, assignments, attendance & audit logs
      const teacherRow = db.prepare('SELECT * FROM staff WHERE id = ?').get(preMigrationTeacherId) as any;
      assert.ok(teacherRow);
      assert.equal(teacherRow.role, 'teacher');
      assert.equal(teacherRow.is_active, 1);
      assert.equal(teacherRow.is_quarantined, 0);

      const profileRow = db.prepare('SELECT * FROM staff_profiles WHERE user_id = ?').get(preMigrationTeacherId) as any;
      assert.equal(profileRow.staff_id, 'STF-CLASS-1');

      const assignmentRow = db.prepare(
        `SELECT * FROM teacher_assignments WHERE teacher_id = ? AND class_id = ? AND assignment_type = 'class_teacher'`
      ).get(preMigrationTeacherId, preMigrationClassId) as any;
      assert.ok(assignmentRow, 'Historical teacher assignment must be preserved');

      const sessionRow = db.prepare('SELECT * FROM attendance_sessions WHERE id = ?').get(preSessionId) as any;
      assert.equal(sessionRow.taken_by_user_id, preMigrationTeacherId, 'Attendance author ID preserved');

      const auditCountAfter = (db.prepare('SELECT COUNT(*) as c FROM audit_logs').get() as { c: number }).c;
      assert.ok(auditCountAfter >= preAuditCount, 'Historical audit logs must be preserved');

      // 3. Verified active user received backfilled legacy user_account & active link
      const linkRow = db.prepare(
        'SELECT * FROM staff_account_links WHERE staff_id = ? AND ended_at IS NULL'
      ).get(preMigrationTeacherId) as any;
      assert.ok(linkRow);
      const accountRow = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(linkRow.account_id) as any;
      assert.equal(accountRow.provider, 'legacy');
      assert.equal(accountRow.status, 'active');

      // 4. Unverified pending/rejected registrations are quarantined without active login accounts
      for (const qId of [pendingUserId, rejectedUserId]) {
        const sRow = db.prepare('SELECT * FROM staff WHERE id = ?').get(qId) as any;
        assert.equal(sRow.is_quarantined, 1);
        assert.equal(sRow.is_active, 0);
        assert.equal(
          (db.prepare('SELECT COUNT(*) as c FROM staff_account_links WHERE staff_id = ?').get(qId) as any).c,
          0
        );
        assert.equal(
          (db.prepare('SELECT COUNT(*) as c FROM quarantined_legacy_registrations WHERE staff_id = ?').get(qId) as any).c,
          1
        );
      }

      // Blocked login attempt for quarantined pending applicant
      const quarantinedLogin = await server.request('/api/auth/login', {
        method: 'POST',
        body: { username: 'pending_legacy_1', password: 'LegacyPending123' }
      });
      assert.equal(quarantinedLogin.status, 401);

      // Verified legacy teacher can still log in during transition
      const validLogin = await server.request('/api/auth/login', {
        method: 'POST',
        body: { username: fixture.classTeacher.username, password: fixture.classTeacher.password }
      });
      assert.equal(validLogin.status, 200);

      // 5. Foreign key & integrity checks
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check;').all(), []);
      const ic = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      assert.equal(ic.integrity_check, 'ok');

      // 6. Repeat migration idempotency & repeat startup safety
      const rerun = runMigration011(db);
      assert.equal(rerun.applied, false);
      assert.equal(rerun.version, TARGET_SCHEMA_VERSION);
    } finally {
      await server.close();
      closeDatabase();
      if (prevDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = prevDbPath;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // 7. Repeat startup against already-V11 DB must not recreate users
    process.env.DB_PATH = fixture.dbPath;
    process.env.NODE_ENV = 'test';
    switchDatabase(fixture.dbPath);
    initDatabase();
    try {
      const hasUsersAgain = db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='users'").get() as { c: number };
      assert.equal(hasUsersAgain.c, 0, 'Repeat startup must never recreate legacy users table');
    } finally {
      closeDatabase();
      if (prevDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = prevDbPath;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // 8. Rollback rehearsal restores V10 backup intact
    const restored = restoreFromBackup(backupPath, rollbackPath);
    assert.equal(restored.restored, true);
    const rbDb = new DatabaseSync(rollbackPath);
    try {
      const rbVer = (rbDb.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version;
      assert.equal(rbVer, 10, 'Restored backup must revert cleanly to schema version 10');
      const rbUsers = (rbDb.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
      assert.ok(rbUsers >= 7);
      const rbSessions = (rbDb.prepare('SELECT COUNT(*) as c FROM attendance_sessions').get() as { c: number }).c;
      assert.equal(rbSessions, 1);
    } finally {
      rbDb.close();
      fs.rmSync(backupDir, { recursive: true, force: true });
      teardownIsolatedTestDb(fixture.dbPath);
    }
  });

  it('fresh database install initializes cleanly at schema V11 without legacy users table', () => {
    const tempPath = path.join(os.tmpdir(), `skoolsys_fresh_v11_${Date.now()}.db`);
    const prevDbPath = process.env.DB_PATH;
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.DB_PATH = tempPath;
    process.env.NODE_ENV = 'development';
    try {
      switchDatabase(tempPath);
      initDatabase();
      const ver = (db.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version;
      assert.equal(ver, TARGET_SCHEMA_VERSION);
      const hasUsers = (db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='users'").get() as { c: number }).c;
      assert.equal(hasUsers, 0);
      const hasStaff = (db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='staff'").get() as { c: number }).c;
      assert.equal(hasStaff, 1);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check;').all(), []);
      const ic = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      assert.equal(ic.integrity_check, 'ok');
    } finally {
      closeDatabase();
      if (prevDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = prevDbPath;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      teardownIsolatedTestDb(tempPath);
    }
  });
});
