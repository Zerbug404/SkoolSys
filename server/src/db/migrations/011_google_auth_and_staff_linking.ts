import { DatabaseSync } from 'node:sqlite';

export const TARGET_SCHEMA_VERSION = 11;

export interface Migration011Result {
  applied: boolean;
  version: number;
  migratedStaffCount?: number;
  backfilledAccountsCount?: number;
  quarantinedRegistrationsCount?: number;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { cnt: number } | undefined;
  return Number(row?.cnt || 0) > 0;
}

function columnExists(db: DatabaseSync, tableName: string, columnName: string): boolean {
  const cols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === columnName);
}

function addColumnIfMissing(db: DatabaseSync, tableName: string, columnName: string, definition: string): void {
  if (tableExists(db, tableName) && !columnExists(db, tableName, columnName)) {
    db.exec(`ALTER TABLE "${tableName}" ADD COLUMN ${columnName} ${definition};`);
  }
}

/**
 * Migration 011: Separate Staff Roster from Login Accounts & Google Sign-In
 *
 * 1. Renames/rebuilds `users` -> `staff` preserving all existing `id` values so all
 *    historical references (`class_teacher_id`, `section_head_assignments.user_id`,
 *    `teacher_id`, `substitute_teacher_id`, `taken_by_user_id`, `recorded_by_user_id`,
 *    `audit_logs.user_id`, etc.) continue identifying school staff intact.
 * 2. Removes required login fields (`username`, `password_hash`, unique login `email`)
 *    from `staff` so staff can exist and be assigned without credentials.
 * 3. Creates `user_accounts`, `staff_account_links`, `access_requests`,
 *    `legacy_credentials`, `google_auth_challenges`, and `quarantined_legacy_registrations`.
 * 4. Backfills transition `legacy` accounts only for legitimate verified/suspended logins.
 *    Quarantines unverified/rejected registrations without creating login accounts or links.
 * 5. Adds nullable account/staff/request/link attribution columns to `audit_logs`,
 *    `attendance_sessions`, `attendance_sync_receipts`, and `classroom_period_statuses`
 *    while preserving all historical records verbatim.
 */
export function runMigration011(db: DatabaseSync): Migration011Result {
  const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version: number };
  const currentVersion = Number(versionRow?.user_version || 0);

  const hasUsersTable = tableExists(db, 'users');
  const hasStaffTable = tableExists(db, 'staff');
  const hasUserAccounts = tableExists(db, 'user_accounts');
  const hasAccessRequests = tableExists(db, 'access_requests');
  const hasStaffAccountLinks = tableExists(db, 'staff_account_links');
  const hasLegacyCredentials = tableExists(db, 'legacy_credentials');
  const hasChallenges = tableExists(db, 'google_auth_challenges');
  const hasQuarantine = tableExists(db, 'quarantined_legacy_registrations');

  if (
    currentVersion >= TARGET_SCHEMA_VERSION &&
    !hasUsersTable &&
    hasStaffTable &&
    hasUserAccounts &&
    hasAccessRequests &&
    hasStaffAccountLinks &&
    hasLegacyCredentials &&
    hasChallenges &&
    hasQuarantine
  ) {
    return { applied: false, version: currentVersion };
  }

  const fkStateRow = db.prepare('PRAGMA foreign_keys;').get() as { foreign_keys?: number } | undefined;
  const originalFkState = fkStateRow?.foreign_keys ?? 1;
  db.exec('PRAGMA foreign_keys = OFF;');

  db.exec('BEGIN IMMEDIATE;');
  try {
    let migratedStaffCount = 0;
    let backfilledAccountsCount = 0;
    let quarantinedRegistrationsCount = 0;

    // Preserve old users data before rebuilding into staff + transition stores
    let oldUsers: Array<Record<string, any>> = [];
    const oldProfilesByUserId = new Map<number, Record<string, any>>();

    if (hasUsersTable) {
      oldUsers = db.prepare('SELECT * FROM users ORDER BY id ASC').all() as Array<Record<string, any>>;

      if (tableExists(db, 'staff_profiles')) {
        const profiles = db.prepare('SELECT * FROM staff_profiles').all() as Array<Record<string, any>>;
        for (const p of profiles) {
          oldProfilesByUserId.set(Number(p.user_id), p);
        }
      }

      if (!hasStaffTable) {
        // Native SQLite rename rewrites all child table FKs (users -> staff) automatically
        db.exec('ALTER TABLE users RENAME TO staff;');
      }
    }

    // Rebuild `staff` into clean credential-free table (preserving all IDs)
    const needsStaffRebuild =
      !tableExists(db, 'staff') ||
      columnExists(db, 'staff', 'password_hash') ||
      !columnExists(db, 'staff', 'is_quarantined');

    if (needsStaffRebuild) {
      const sourceRows = tableExists(db, 'staff')
        ? (oldUsers.length > 0
            ? oldUsers
            : (db.prepare('SELECT * FROM staff ORDER BY id ASC').all() as Array<Record<string, any>>))
        : [];

      db.exec('DROP TABLE IF EXISTS staff_v11;');
      db.exec(`
        CREATE TABLE staff_v11 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('super_admin', 'admin', 'section_head', 'teacher')),
          is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
          contact_email TEXT,
          is_quarantined INTEGER NOT NULL DEFAULT 0 CHECK(is_quarantined IN (0, 1)),
          suspended_by_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
          suspended_at TEXT,
          suspension_reason TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
      `);

      const insertStaffStmt = db.prepare(`
        INSERT INTO staff_v11 (
          id, full_name, role, is_active, contact_email, is_quarantined,
          suspended_by_staff_id, suspended_at, suspension_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const u of sourceRows) {
        const status = String(u.account_status || (Number(u.is_active ?? 1) === 1 ? 'verified' : 'suspended'));
        const isPendingOrRejected = status === 'pending_verification' || status === 'rejected';
        const isVerifiedAndActive = status === 'verified' && Number(u.is_active ?? 1) === 1;
        const contactEmail =
          typeof u.contact_email === 'string'
            ? u.contact_email.trim().toLowerCase() || null
            : typeof u.email === 'string' && u.email.trim()
            ? u.email.trim().toLowerCase()
            : null;

        insertStaffStmt.run(
          Number(u.id),
          String(u.full_name || 'Unknown Staff'),
          String(u.role || 'teacher'),
          isVerifiedAndActive ? 1 : 0,
          contactEmail,
          isPendingOrRejected ? 1 : Number(u.is_quarantined || 0),
          u.suspended_by_staff_id ?? u.suspended_by_user_id ?? null,
          u.suspended_at ?? null,
          u.suspension_reason ?? null,
          u.created_at ?? new Date().toISOString(),
          u.updated_at ?? u.created_at ?? new Date().toISOString()
        );
        migratedStaffCount++;
      }

      if (tableExists(db, 'staff')) {
        db.exec('DROP TABLE staff;');
      }
      db.exec('ALTER TABLE staff_v11 RENAME TO staff;');
    }

    if (hasUsersTable && tableExists(db, 'users')) {
      db.exec('DROP TABLE users;');
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_staff_role_active ON staff(role, is_active, is_quarantined);
    `);

    // Create V11 account & linking tables
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL CHECK(provider IN ('google', 'legacy')),
        provider_subject TEXT NOT NULL,
        email_snapshot TEXT,
        email_verified INTEGER NOT NULL DEFAULT 0 CHECK(email_verified IN (0, 1)),
        display_name TEXT,
        status TEXT NOT NULL DEFAULT 'unlinked' CHECK(status IN ('unlinked', 'pending_approval', 'active', 'rejected', 'revoked', 'disabled')),
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_login_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(provider, provider_subject)
      );
      CREATE INDEX IF NOT EXISTS idx_user_accounts_status ON user_accounts(status);
      CREATE INDEX IF NOT EXISTS idx_user_accounts_email ON user_accounts(LOWER(email_snapshot));

      CREATE TABLE IF NOT EXISTS staff_account_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
        staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
        linked_at TEXT NOT NULL DEFAULT (datetime('now')),
        linked_by_account_id INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL,
        linked_by_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
        ended_at TEXT,
        ended_by_account_id INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL,
        ended_by_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
        end_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_account_links_one_active
        ON staff_account_links(account_id) WHERE ended_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_staff_account_links_staff
        ON staff_account_links(staff_id);
      CREATE INDEX IF NOT EXISTS idx_staff_account_links_active_staff
        ON staff_account_links(staff_id) WHERE ended_at IS NULL;

      CREATE TABLE IF NOT EXISTS access_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
        submitted_full_name TEXT NOT NULL,
        submitted_staff_ref TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled')),
        submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
        reviewed_at TEXT,
        reviewed_by_account_id INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL,
        reviewed_by_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
        selected_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
        decision_mode TEXT CHECK(decision_mode IN ('add', 'replace') OR decision_mode IS NULL),
        replaced_link_id INTEGER REFERENCES staff_account_links(id) ON DELETE SET NULL,
        reason TEXT,
        internal_notes TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_access_requests_one_pending
        ON access_requests(account_id) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_access_requests_status
        ON access_requests(status, submitted_at DESC);

      CREATE TABLE IF NOT EXISTS legacy_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL UNIQUE REFERENCES user_accounts(id) ON DELETE CASCADE,
        staff_id INTEGER NOT NULL UNIQUE REFERENCES staff(id) ON DELETE CASCADE,
        username TEXT UNIQUE NOT NULL,
        email TEXT,
        password_hash TEXT NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
        password_changed_at TEXT,
        email_updated_at TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 1 CHECK(is_enabled IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        disabled_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_legacy_credentials_email_ci
        ON legacy_credentials(LOWER(email)) WHERE email IS NOT NULL;

      CREATE TABLE IF NOT EXISTS google_auth_challenges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nonce_hash TEXT UNIQUE NOT NULL,
        browser_binding_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_google_auth_challenges_expires
        ON google_auth_challenges(expires_at);

      CREATE TABLE IF NOT EXISTS quarantined_legacy_registrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_id INTEGER NOT NULL UNIQUE REFERENCES staff(id) ON DELETE CASCADE,
        username TEXT,
        email TEXT,
        full_name TEXT NOT NULL,
        staff_code TEXT,
        phone_number TEXT,
        description TEXT,
        legacy_status TEXT NOT NULL,
        rejection_reason TEXT,
        quarantined_at TEXT NOT NULL DEFAULT (datetime('now')),
        reconciled_at TEXT,
        reconciled_by_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
        resolution_notes TEXT
      );
    `);

    // Backfill transition legacy accounts & quarantine unverified registrations
    if (oldUsers.length > 0) {
      const insertAccountStmt = db.prepare(`
        INSERT OR IGNORE INTO user_accounts (
          provider, provider_subject, email_snapshot, email_verified, display_name,
          status, token_version, created_at, last_login_at, updated_at
        ) VALUES ('legacy', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `);
      const findLegacyAccountStmt = db.prepare(
        "SELECT id FROM user_accounts WHERE provider = 'legacy' AND provider_subject = ?"
      );
      const insertLegacyCredStmt = db.prepare(`
        INSERT OR IGNORE INTO legacy_credentials (
          account_id, staff_id, username, email, password_hash,
          must_change_password, password_changed_at, email_updated_at, is_enabled, created_at, disabled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertLinkStmt = db.prepare(`
        INSERT INTO staff_account_links (
          account_id, staff_id, linked_at, linked_by_staff_id, ended_at, end_reason
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      const insertQuarantineStmt = db.prepare(`
        INSERT OR IGNORE INTO quarantined_legacy_registrations (
          staff_id, username, email, full_name, staff_code, phone_number, description,
          legacy_status, rejection_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const u of oldUsers) {
        const uid = Number(u.id);
        const status = String(u.account_status || (Number(u.is_active ?? 1) === 1 ? 'verified' : 'suspended'));

        if (status === 'pending_verification' || status === 'rejected') {
          const prof = oldProfilesByUserId.get(uid);
          insertQuarantineStmt.run(
            uid,
            u.username ? String(u.username) : null,
            u.email ? String(u.email).trim().toLowerCase() : null,
            String(u.full_name || 'Unverified Applicant'),
            prof?.staff_id ?? null,
            prof?.phone_number ?? null,
            prof?.description ?? null,
            status,
            u.rejection_reason ?? null
          );
          quarantinedRegistrationsCount++;
          continue;
        }

        // Only backfill legitimate verified or suspended logins that already have username + password_hash
        if (!u.username || !u.password_hash) {
          continue;
        }

        const isVerifiedAndActive = status === 'verified' && Number(u.is_active ?? 1) === 1;
        const providerSubject = `legacy:${uid}`;
        const emailClean = u.email ? String(u.email).trim().toLowerCase() : null;

        insertAccountStmt.run(
          providerSubject,
          emailClean,
          emailClean ? 1 : 0,
          String(u.full_name || u.username),
          isVerifiedAndActive ? 'active' : 'disabled',
          Number(u.token_version || 1),
          u.created_at ?? new Date().toISOString(),
          u.last_login_at ?? null
        );

        const accRow = findLegacyAccountStmt.get(providerSubject) as { id: number } | undefined;
        if (!accRow) continue;

        insertLegacyCredStmt.run(
          accRow.id,
          uid,
          String(u.username),
          emailClean,
          String(u.password_hash),
          u.must_change_password ? 1 : 0,
          u.password_changed_at ?? null,
          u.email_updated_at ?? null,
          isVerifiedAndActive ? 1 : 0,
          u.created_at ?? new Date().toISOString(),
          isVerifiedAndActive ? null : (u.suspended_at ?? new Date().toISOString())
        );

        const hasExistingLink = db
          .prepare('SELECT id FROM staff_account_links WHERE account_id = ?')
          .get(accRow.id);

        if (!hasExistingLink) {
          insertLinkStmt.run(
            accRow.id,
            uid,
            u.verified_at ?? u.created_at ?? new Date().toISOString(),
            u.verified_by_user_id ?? null,
            isVerifiedAndActive ? null : (u.suspended_at ?? new Date().toISOString()),
            isVerifiedAndActive ? null : (u.suspension_reason ?? 'Migrated suspended legacy account')
          );
        }

        backfilledAccountsCount++;
      }
    }

    // Additive attribution columns for new audit & action tracking (preserves historical rows untouched)
    addColumnIfMissing(db, 'audit_logs', 'acting_account_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'audit_logs', 'acting_staff_id', 'INTEGER REFERENCES staff(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'audit_logs', 'target_account_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'audit_logs', 'target_staff_id', 'INTEGER REFERENCES staff(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'audit_logs', 'request_id', 'INTEGER');
    addColumnIfMissing(db, 'audit_logs', 'link_id', 'INTEGER');
    addColumnIfMissing(db, 'audit_logs', 'prev_state', 'TEXT');
    addColumnIfMissing(db, 'audit_logs', 'new_state', 'TEXT');
    addColumnIfMissing(db, 'audit_logs', 'reason', 'TEXT');

    addColumnIfMissing(db, 'attendance_sessions', 'taken_by_account_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'attendance_sync_receipts', 'actor_account_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL');
    addColumnIfMissing(db, 'classroom_period_statuses', 'recorded_by_account_id', 'INTEGER REFERENCES user_accounts(id) ON DELETE SET NULL');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_acting_account ON audit_logs(acting_account_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_target_staff ON audit_logs(target_staff_id, timestamp DESC);
    `);

    const fkCheck = db.prepare('PRAGMA foreign_key_check;').all();
    if (fkCheck.length > 0) {
      throw new Error(`Migration 011 foreign key invariant violation: ${JSON.stringify(fkCheck)}`);
    }

    const integrityCheck = db.prepare('PRAGMA integrity_check;').get() as { integrity_check?: string };
    if (integrityCheck?.integrity_check !== 'ok') {
      throw new Error(`Migration 011 database integrity check failed: ${JSON.stringify(integrityCheck)}`);
    }

    db.exec(`PRAGMA user_version = ${TARGET_SCHEMA_VERSION};`);
    db.exec('COMMIT;');

    return {
      applied: true,
      version: TARGET_SCHEMA_VERSION,
      migratedStaffCount,
      backfilledAccountsCount,
      quarantinedRegistrationsCount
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
