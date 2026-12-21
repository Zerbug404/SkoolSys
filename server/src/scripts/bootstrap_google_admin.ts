import dotenv from 'dotenv';
dotenv.config();

import { parseArgs } from 'node:util';
import { db, initDatabase, closeDatabase, switchDatabase } from '../db/database.js';
import { logAuditTx } from '../utils/audit.js';

/**
 * Operator-only CLI to link the first verified Google administrator account
 * to an existing active Admin/Super Admin staff record via a pending access request.
 *
 * Usage:
 *   npx tsx src/scripts/bootstrap_google_admin.ts --request-id 1 --staff-id 2 --confirm-identity
 *
 * Security rules:
 * - Never auto-promotes or guesses by email.
 * - Requires an existing active `admin` or `super_admin` staff record and a pending request.
 * - Blocks once an active Google admin link already exists unless `--allow-additional` is passed.
 * - Can be permanently disabled by setting GOOGLE_ADMIN_BOOTSTRAP_DISABLED=true.
 */
function main() {
  if (process.env.GOOGLE_ADMIN_BOOTSTRAP_DISABLED === 'true') {
    console.error('❌ Admin bootstrap is disabled (GOOGLE_ADMIN_BOOTSTRAP_DISABLED=true).');
    process.exit(1);
  }

  const { values } = parseArgs({
    options: {
      'request-id': { type: 'string' },
      'staff-id': { type: 'string' },
      'db-path': { type: 'string' },
      'confirm-identity': { type: 'boolean', default: false },
      'allow-additional': { type: 'boolean', default: false },
      reason: { type: 'string', default: 'Initial operator-verified Google administrator bootstrap' }
    }
  });

  if (values['db-path']) {
    process.env.DB_PATH = String(values['db-path']).trim();
  }

  const requestId = Number(values['request-id']);
  const staffId = Number(values['staff-id']);
  const confirmIdentity = Boolean(values['confirm-identity']);
  const allowAdditional = Boolean(values['allow-additional']);
  const reason = String(values.reason || 'Initial operator-verified Google administrator bootstrap').trim();

  if (!Number.isInteger(requestId) || requestId <= 0 || !Number.isInteger(staffId) || staffId <= 0) {
    console.error('Usage: tsx src/scripts/bootstrap_google_admin.ts --request-id <id> --staff-id <id> --confirm-identity [--reason "..."]');
    process.exit(1);
  }

  if (!confirmIdentity) {
    console.error('❌ Refusing bootstrap: pass --confirm-identity after verifying the Google account out-of-band.');
    process.exit(1);
  }

  if (values['db-path']) {
    switchDatabase(String(values['db-path']).trim());
  }
  initDatabase();

  try {
    db.exec('BEGIN IMMEDIATE;');

    if (!allowAdditional) {
      const existingGoogleAdmin = db
        .prepare(
          `SELECT sal.id, s.full_name, ua.email_snapshot
           FROM staff_account_links sal
           JOIN staff s ON s.id = sal.staff_id
           JOIN user_accounts ua ON ua.id = sal.account_id
           WHERE sal.ended_at IS NULL
             AND ua.provider = 'google'
             AND ua.status = 'active'
             AND s.role IN ('admin', 'super_admin')
             AND s.is_active = 1
           LIMIT 1`
        )
        .get() as any;

      if (existingGoogleAdmin) {
        throw new Error(
          `An active Google admin link already exists (${existingGoogleAdmin.email_snapshot} -> ${existingGoogleAdmin.full_name}). ` +
            'Use User Management in the web app, or pass --allow-additional only for audited break-glass recovery.'
        );
      }
    }

    const request = db.prepare('SELECT * FROM access_requests WHERE id = ?').get(requestId) as any;
    if (!request) {
      throw new Error(`Access request ID ${requestId} not found.`);
    }
    if (request.status !== 'pending') {
      throw new Error(`Access request ${requestId} is "${request.status}", expected "pending".`);
    }

    const account = db.prepare('SELECT * FROM user_accounts WHERE id = ?').get(request.account_id) as any;
    if (!account || account.provider !== 'google') {
      throw new Error(`Account ${request.account_id} is not a Google account.`);
    }
    if (account.status === 'disabled' || account.status === 'revoked') {
      throw new Error(`Account ${account.id} has status "${account.status}" and cannot be bootstrapped directly.`);
    }

    const existingOpenLink = db
      .prepare('SELECT id FROM staff_account_links WHERE account_id = ? AND ended_at IS NULL')
      .get(account.id);
    if (existingOpenLink) {
      throw new Error(`Account ${account.id} already has an open staff link.`);
    }

    const staff = db.prepare('SELECT * FROM staff WHERE id = ?').get(staffId) as any;
    if (!staff || staff.is_active !== 1 || Number(staff.is_quarantined || 0) === 1) {
      throw new Error(`Staff ID ${staffId} does not exist or is not active.`);
    }
    if (!['admin', 'super_admin'].includes(staff.role)) {
      throw new Error(`Staff ID ${staffId} has role "${staff.role}". Admin bootstrap only links admin or super_admin staff.`);
    }

    const linkRes = db
      .prepare(
        `INSERT INTO staff_account_links (account_id, staff_id, linked_by_account_id, linked_by_staff_id)
         VALUES (?, ?, NULL, NULL)`
      )
      .run(account.id, staff.id);
    const linkId = Number(linkRes.lastInsertRowid);

    db.prepare(
      `UPDATE user_accounts
       SET status = 'active', updated_at = datetime('now')
       WHERE id = ?`
    ).run(account.id);

    const updReq = db
      .prepare(
        `UPDATE access_requests
         SET status = 'approved',
             reviewed_at = datetime('now'),
             selected_staff_id = ?,
             decision_mode = 'add',
             internal_notes = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(staff.id, `CLI Bootstrap: ${reason}`, requestId);

    if (updReq.changes !== 1) {
      throw new Error('Concurrent modification prevented updating access request.');
    }

    logAuditTx(
      db,
      staff.id,
      'operator-cli',
      'ADMIN_BOOTSTRAP_LINK',
      'staff_account_links',
      linkId,
      {
        requestId,
        accountId: account.id,
        googleEmail: account.email_snapshot,
        staffId: staff.id,
        staffName: staff.full_name,
        role: staff.role
      },
      '127.0.0.1',
      {
        targetAccountId: account.id,
        targetStaffId: staff.id,
        requestId,
        linkId,
        prevState: account.status,
        newState: 'active',
        reason
      }
    );

    db.exec('COMMIT;');
    console.log('✅ Admin Google account bootstrapped successfully:');
    console.log(`   Request ID : ${requestId}`);
    console.log(`   Google     : ${account.email_snapshot} (Account #${account.id})`);
    console.log(`   Staff      : ${staff.full_name} (Staff #${staff.id}, role: ${staff.role})`);
    console.log(`   Link ID    : ${linkId}`);
    console.log('⚠️  Reminder: Disable bootstrap after setup by setting GOOGLE_ADMIN_BOOTSTRAP_DISABLED=true.');
  } catch (err: any) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    console.error('❌ Admin bootstrap failed:', err.message || err);
    process.exitCode = 1;
  } finally {
    closeDatabase();
  }
}

if (process.argv[1]?.endsWith('bootstrap_google_admin.ts') || process.argv[1]?.endsWith('bootstrap_google_admin.js')) {
  main();
}
