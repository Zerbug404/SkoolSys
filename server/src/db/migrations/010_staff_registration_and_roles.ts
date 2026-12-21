import { DatabaseSync } from 'node:sqlite';

export const TARGET_SCHEMA_VERSION = 10;

export interface Migration010Result {
  applied: boolean;
  version: number;
  migratedUsersCount?: number;
  profilesCreatedCount?: number;
}

function deriveSafeStaffId(username: string, userId: number, usedIds: Set<string>): string {
  const base = (username || `STAFF_${userId}`)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '_');

  let candidate = base || `STAFF_${userId}`;
  if (!usedIds.has(candidate.toLowerCase())) {
    usedIds.add(candidate.toLowerCase());
    return candidate;
  }

  candidate = `${base}_${userId}`;
  let suffix = 1;
  while (usedIds.has(candidate.toLowerCase())) {
    candidate = `${base}_${userId}_${suffix}`;
    suffix++;
  }
  usedIds.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Migration 010: Strict 4-Role Model, Account Verification Lifecycle & 1:1 Staff Profiles
 *
 * 1. Normalizes `users.role` to ('super_admin', 'admin', 'section_head', 'teacher')
 *    using data-driven assignment/authorization inspection while preserving all IDs,
 *    password hashes, `teacher_assignments` (both `class_teacher` and `subject_teacher`),
 *    `classes.class_teacher_id`, `section_head_assignments`, and `academic_staff_authorizations`.
 * 2. Adds `account_status`, verification/rejection/suspension attribution columns,
 *    `must_change_password`, and `last_login_at` to `users`.
 * 3. Creates 1:1 `staff_profiles` table (with case-insensitive unique `staff_id`) and
 *    backfills school staff (`admin`, `section_head`, `teacher`), leaving system-only
 *    `super_admin` developer accounts separate from the school staff roster.
 * 4. Creates `assignment_history` audit table to track role and access changes.
 */
export function runMigration010(db: DatabaseSync): Migration010Result {
  const hasStaffTable =
    Number(
      (
        db
          .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = 'staff'")
          .get() as { cnt: number }
      )?.cnt || 0
    ) > 0;
  if (hasStaffTable) {
    const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version: number };
    return { applied: false, version: Number(versionRow?.user_version || 11) };
  }

  const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version: number };
  const currentVersion = Number(versionRow?.user_version || 0);

  const userCols = db.prepare("SELECT name FROM pragma_table_info('users')").all() as Array<{ name: string }>;
  const userColNames = userCols.map((c) => c.name);
  const usersTableDef = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get() as { sql?: string } | undefined;
  const usersSql = usersTableDef?.sql || '';

  const hasNewRoleConstraint =
    usersSql.includes("'super_admin'") &&
    usersSql.includes("'section_head'") &&
    usersSql.includes("'teacher'") &&
    !usersSql.includes("'class_teacher'");

  const hasStaffProfilesTable =
    Number(
      (
        db
          .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = 'staff_profiles'")
          .get() as { cnt: number }
      )?.cnt || 0
    ) > 0;

  const hasAssignmentHistoryTable =
    Number(
      (
        db
          .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = 'assignment_history'")
          .get() as { cnt: number }
      )?.cnt || 0
    ) > 0;

  const hasLifecycleCols =
    userColNames.includes('account_status') &&
    userColNames.includes('must_change_password') &&
    userColNames.includes('last_login_at') &&
    userColNames.includes('verified_at');

  if (
    currentVersion >= TARGET_SCHEMA_VERSION &&
    hasNewRoleConstraint &&
    hasLifecycleCols &&
    hasStaffProfilesTable &&
    hasAssignmentHistoryTable
  ) {
    return {
      applied: false,
      version: currentVersion
    };
  }

  // Must toggle foreign_keys OFF *outside* any active transaction before table swap
  const fkStateRow = db.prepare('PRAGMA foreign_keys;').get() as { foreign_keys?: number } | undefined;
  const originalFkState = fkStateRow?.foreign_keys ?? 1;
  db.exec('PRAGMA foreign_keys = OFF;');

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Gather assignment/authorization data before rebuilding users
    const sectionHeadUserIds = new Set<number>();
    try {
      const shaRows = db.prepare('SELECT DISTINCT user_id FROM section_head_assignments').all() as Array<{
        user_id: number;
      }>;
      shaRows.forEach((r) => sectionHeadUserIds.add(Number(r.user_id)));
    } catch {
      // section_head_assignments may not exist in an empty synthetic DB
    }

    const leadershipUserIds = new Set<number>();
    try {
      const authRows = db
        .prepare(
          "SELECT DISTINCT user_id FROM academic_staff_authorizations WHERE is_active = 1 AND revoked_at IS NULL AND auth_role IN ('section_head', 'vice_principal_academic')"
        )
        .all() as Array<{ user_id: number }>;
      authRows.forEach((r) => leadershipUserIds.add(Number(r.user_id)));
    } catch {
      // academic_staff_authorizations may not exist yet
    }

    const existingUsers = db.prepare('SELECT * FROM users ORDER BY id ASC').all() as Array<Record<string, any>>;

    // Step 1: Rebuild users table cleanly with strict 4-role CHECK & lifecycle columns
    if (!hasNewRoleConstraint || !hasLifecycleCols) {
      db.exec('DROP TABLE IF EXISTS users_v10;');
      db.exec(`
        CREATE TABLE users_v10 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('super_admin', 'admin', 'section_head', 'teacher')),
          is_active INTEGER DEFAULT 1,
          account_status TEXT NOT NULL DEFAULT 'verified' CHECK(account_status IN ('pending_verification', 'verified', 'suspended', 'rejected')),
          verified_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          verified_at TEXT,
          rejected_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          rejected_at TEXT,
          rejection_reason TEXT,
          suspended_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          suspended_at TEXT,
          suspension_reason TEXT,
          must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
          last_login_at TEXT,
          token_version INTEGER DEFAULT 1,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);

      const insertUserStmt = db.prepare(`
        INSERT INTO users_v10 (
          id, username, email, password_hash, full_name, role, is_active,
          account_status, verified_by_user_id, verified_at,
          rejected_by_user_id, rejected_at, rejection_reason,
          suspended_by_user_id, suspended_at, suspension_reason,
          must_change_password, last_login_at, token_version, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const u of existingUsers) {
        const uid = Number(u.id);
        let mappedRole: 'super_admin' | 'admin' | 'section_head' | 'teacher';

        if (u.role === 'super_admin') {
          mappedRole = 'super_admin';
        } else if (u.role === 'admin') {
          mappedRole = 'admin';
        } else if (
          u.role === 'section_head' ||
          sectionHeadUserIds.has(uid) ||
          leadershipUserIds.has(uid)
        ) {
          mappedRole = 'section_head';
        } else {
          mappedRole = 'teacher';
        }

        const isActive = u.is_active === undefined || u.is_active === null ? 1 : Number(u.is_active) ? 1 : 0;
        const validStatuses = ['pending_verification', 'verified', 'suspended', 'rejected'];
        const accountStatus =
          typeof u.account_status === 'string' && validStatuses.includes(u.account_status)
            ? u.account_status
            : isActive === 1
            ? 'verified'
            : 'suspended';

        const verifiedAt =
          u.verified_at || (accountStatus === 'verified' ? u.created_at || new Date().toISOString() : null);

        insertUserStmt.run(
          uid,
          u.username,
          String(u.email || `${u.username}@skoolsys.local`).trim().toLowerCase(),
          u.password_hash,
          u.full_name,
          mappedRole,
          accountStatus === 'verified' ? 1 : 0,
          accountStatus,
          u.verified_by_user_id ?? null,
          verifiedAt,
          u.rejected_by_user_id ?? null,
          u.rejected_at ?? null,
          u.rejection_reason ?? null,
          u.suspended_by_user_id ?? null,
          u.suspended_at ?? null,
          u.suspension_reason ?? null,
          u.must_change_password ? 1 : 0,
          u.last_login_at ?? null,
          u.token_version ?? 1,
          u.created_at ?? new Date().toISOString()
        );
      }

      db.exec('DROP TABLE users;');
      db.exec('ALTER TABLE users_v10 RENAME TO users;');
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci ON users(LOWER(email));
      CREATE INDEX IF NOT EXISTS idx_users_status_role ON users(account_status, role);
    `);

    // Step 2: Create 1:1 staff_profiles table
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        staff_id TEXT NOT NULL,
        phone_number TEXT,
        description TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_profiles_staff_id_ci ON staff_profiles(LOWER(staff_id));
      CREATE INDEX IF NOT EXISTS idx_staff_profiles_user_id ON staff_profiles(user_id);
    `);

    // Step 3: Create assignment_history audit table
    db.exec(`
      CREATE TABLE IF NOT EXISTS assignment_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action TEXT NOT NULL CHECK(action IN ('verified_role', 'role_changed', 'assigned_class', 'removed_class', 'assigned_section', 'removed_section')),
        target_type TEXT NOT NULL CHECK(target_type IN ('role', 'class', 'section')),
        target_id INTEGER,
        target_label TEXT NOT NULL,
        changed_by_user_id INTEGER NOT NULL REFERENCES users(id),
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_assignment_history_staff ON assignment_history(staff_user_id, created_at DESC);
    `);

    // Step 4: Backfill 1:1 staff_profiles for school staff only (exclude super_admin developer accounts)
    const usedStaffIds = new Set<string>();
    const existingProfiles = db
      .prepare('SELECT user_id, staff_id FROM staff_profiles')
      .all() as Array<{ user_id: number; staff_id: string }>;
    const profiledUserIds = new Set<number>();
    for (const ep of existingProfiles) {
      profiledUserIds.add(Number(ep.user_id));
      if (ep.staff_id) usedStaffIds.add(ep.staff_id.toLowerCase());
    }

    const schoolUsers = db
      .prepare("SELECT id, username, full_name, role FROM users WHERE role IN ('admin', 'section_head', 'teacher') ORDER BY id ASC")
      .all() as Array<{ id: number; username: string; full_name: string; role: string }>;

    const insertProfileStmt = db.prepare(`
      INSERT INTO staff_profiles (user_id, staff_id, phone_number, description)
      VALUES (?, ?, ?, ?)
    `);

    let profilesCreatedCount = 0;
    for (const su of schoolUsers) {
      if (profiledUserIds.has(Number(su.id))) continue;
      const staffId = deriveSafeStaffId(su.username, Number(su.id), usedStaffIds);
      insertProfileStmt.run(Number(su.id), staffId, null, null);
      profilesCreatedCount++;
    }

    // Step 5: Verify database integrity & foreign key constraints before committing
    const fkCheck = db.prepare('PRAGMA foreign_key_check;').all();
    if (fkCheck.length > 0) {
      throw new Error(`Migration 010 foreign key invariant violation: ${JSON.stringify(fkCheck)}`);
    }

    const integrityCheck = db.prepare('PRAGMA integrity_check;').get() as { integrity_check?: string };
    if (integrityCheck?.integrity_check !== 'ok') {
      throw new Error(`Migration 010 database integrity check failed: ${JSON.stringify(integrityCheck)}`);
    }

    db.exec(`PRAGMA user_version = ${TARGET_SCHEMA_VERSION};`);
    db.exec('COMMIT;');

    return {
      applied: true,
      version: TARGET_SCHEMA_VERSION,
      migratedUsersCount: existingUsers.length,
      profilesCreatedCount
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback error if transaction already aborted
    }
    throw err;
  } finally {
    try {
      db.exec(`PRAGMA foreign_keys = ${originalFkState ? 'ON' : 'OFF'};`);
    } catch {
      // Ignore cleanup error
    }
  }
}
