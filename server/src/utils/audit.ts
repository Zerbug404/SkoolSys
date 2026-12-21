import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { db } from '../db/database.js';

export interface AuditRequestAttribution {
  accountId?: number | null;
  staffId?: number | null;
  linkId?: number | null;
}

export interface AuditAttribution {
  actingAccountId?: number | null;
  actingStaffId?: number | null;
  targetAccountId?: number | null;
  targetStaffId?: number | null;
  requestId?: number | null;
  linkId?: number | null;
  prevState?: string | null;
  newState?: string | null;
  reason?: string | null;
}

export const auditContextStorage = new AsyncLocalStorage<AuditRequestAttribution>();

const auditExtendedSchemaCache = new WeakMap<DatabaseSync, boolean>();

function supportsExtendedAuditColumns(targetDb: DatabaseSync): boolean {
  if (auditExtendedSchemaCache.get(targetDb) === true) return true;
  try {
    const cols = targetDb.prepare("PRAGMA table_info('audit_logs')").all() as Array<{ name: string }>;
    const supported = cols.some((c) => c.name === 'acting_account_id') && cols.some((c) => c.name === 'acting_staff_id');
    if (supported) {
      auditExtendedSchemaCache.set(targetDb, true);
    }
    return supported;
  } catch {
    return false;
  }
}

export function clearAuditSchemaCache(targetDb: DatabaseSync): void {
  auditExtendedSchemaCache.delete(targetDb);
}

function insertAuditRow(
  targetDb: DatabaseSync,
  userId: number | null,
  username: string | null,
  action: string,
  entityType: string,
  entityId: string | number | bigint | null,
  details: any,
  ipAddress: string,
  attribution?: AuditAttribution
) {
  const store = auditContextStorage.getStore();
  const resolvedActingAccountId = attribution?.actingAccountId ?? store?.accountId ?? null;
  const resolvedActingStaffId = attribution?.actingStaffId ?? store?.staffId ?? userId ?? null;
  const resolvedLinkId = attribution?.linkId ?? store?.linkId ?? null;

  const serializedDetails = typeof details === 'string' ? details : JSON.stringify(details);
  const serializedEntityId = entityId !== null && entityId !== undefined ? String(entityId) : null;

  if (supportsExtendedAuditColumns(targetDb)) {
    const stmt = targetDb.prepare(`
      INSERT INTO audit_logs (
        user_id, username, action, entity_type, entity_id, details, ip_address,
        acting_account_id, acting_staff_id, target_account_id, target_staff_id,
        request_id, link_id, prev_state, new_state, reason
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      userId,
      username || 'anonymous',
      action,
      entityType,
      serializedEntityId,
      serializedDetails,
      ipAddress,
      resolvedActingAccountId,
      resolvedActingStaffId,
      attribution?.targetAccountId ?? null,
      attribution?.targetStaffId ?? null,
      attribution?.requestId ?? null,
      resolvedLinkId,
      attribution?.prevState ?? null,
      attribution?.newState ?? null,
      attribution?.reason ?? null
    );
    return;
  }

  const stmt = targetDb.prepare(`
    INSERT INTO audit_logs (user_id, username, action, entity_type, entity_id, details, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    userId,
    username || 'anonymous',
    action,
    entityType,
    serializedEntityId,
    serializedDetails,
    ipAddress
  );
}

export function logAudit(
  userId: number | null,
  username: string | null,
  action: string,
  entityType: string,
  entityId: string | number | bigint | null,
  details: any,
  ipAddress: string = '127.0.0.1',
  attribution?: AuditAttribution
) {
  try {
    insertAuditRow(db, userId, username, action, entityType, entityId, details, ipAddress, attribution);
  } catch (err) {
    console.error('Failed to write audit log:', err);
  }
}

/**
 * Executes audit logging inside an active transaction.
 * Fails closed: if inserting audit fails, throws so the entire transaction rolls back.
 */
export function logAuditTx(
  txDb: DatabaseSync,
  userId: number | null,
  username: string | null,
  action: string,
  entityType: string,
  entityId: string | number | bigint | null,
  details: any,
  ipAddress: string = '127.0.0.1',
  attribution?: AuditAttribution
) {
  insertAuditRow(txDb, userId, username, action, entityType, entityId, details, ipAddress, attribution);
}
