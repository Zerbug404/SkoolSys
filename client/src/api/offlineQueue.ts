// ============================================================================
// SkoolSys 2.0 — Offline Attendance Storage & Sync Engine (IndexedDB V2)
// Kattankudy Central College National School (Grades 6–13)
//
// Compliant with PR-004 Architecture v1.2:
// - IndexedDB Schema Version 2
// - Account-partitioned isolation: strictly scoped by schoolId, userId, academicYearId, classId
// - PII minimization: omits guardian NIC, guardian phone, home address, and emergency contact
// - Guaranteed transaction completion: all writes resolve on tx.oncomplete (never on req.onsuccess)
// - Legacy queue quarantine: unverified v1 items quarantined as 'legacy_review_required'
// - Non-destructive logout: cached rosters purged on logout, pending unsynced work safely retained
// - Side-by-side conflict handling: auto-sync paused on 409 conflict awaiting manual resolution
// ============================================================================

import { getAuthToken, getCurrentUser, invalidateAuthSession } from './client';

export const OFFLINE_DB_NAME = 'skoolsys_offline_db';
export const OFFLINE_DB_VERSION = 3;
export const SCHOOL_ID = 'kcc';

export interface MinimalStudent {
  student_id: number;
  admission_no: string;
  full_name: string;
  calling_name: string;
  gender: string;
  roll_number: number | null;
  is_currently_enrolled?: number;
  attendance_status?: 'present' | 'absent' | 'late' | 'excused' | null;
  attendance_remarks?: string | null;
  record_id?: number | null;
}

export interface CachedRoster {
  key: string; // Composite key: `${SCHOOL_ID}:${accountId}:${userId}:${linkId}:${academicYearId}:${classId}:${date}`
  schoolId: typeof SCHOOL_ID;
  accountId?: number;
  staffId?: number;
  linkId?: number;
  userId: number;
  academicYearId: number;
  classId: number;
  className?: string;
  date: string;
  serverRevision: number;
  rosterFingerprint: string;
  students: MinimalStudent[];
  session?: { id: number; status: 'draft' | 'submitted'; revision: number; notes?: string | null } | null;
  canManageAttendance?: boolean;
  cachedAt: string;
}

export interface OfflineAttendanceMutation {
  clientMutationId: string; // UUID v4
  schoolId: typeof SCHOOL_ID;
  accountId?: number;
  staffId?: number;
  linkId?: number;
  userId: number;
  academicYearId: number;
  classId: number;
  className?: string;
  date: string;
  mode: 'draft' | 'submitted';
  baseRevision: number;
  rosterFingerprint: string;
  records: Array<{
    student_id: number;
    status: 'present' | 'absent' | 'late' | 'excused';
    remarks?: string | null;
  }>;
  notes?: string | null;
  timestamp: string;
  originalTimestamp?: string;
  reauthorizedAt?: string;
  reauthorizedByUserId?: number;
  reauthorizedByAccountId?: number;
  status: 'pending' | 'syncing' | 'conflicted' | 'legacy_review_required' | 'stale_review_required' | 'rejected';
  conflictDetails?: {
    code: string;
    detail: string;
    serverRevision?: number;
    receivedAt: string;
  } | null;
}

export interface QuarantinedAttendanceItem {
  id: string;
  schoolId: string;
  source?: 'indexeddb_v1' | 'indexeddb_v2_unlinked' | 'localstorage_v1_fallback';
  originalData: any;
  quarantinedAt: string;
  reason: string;
  recovered?: boolean;
}

function resolveCurrentSessionScope(userId?: number): {
  accountId: number | undefined;
  staffId: number | undefined;
  linkId: number | undefined;
} {
  if (typeof localStorage === 'undefined') {
    return { accountId: undefined, staffId: userId, linkId: undefined };
  }
  const current = getCurrentUser();
  if (!current) {
    return { accountId: undefined, staffId: userId, linkId: undefined };
  }
  if (userId !== undefined && Number(current.id) !== Number(userId)) {
    return { accountId: undefined, staffId: userId, linkId: undefined };
  }
  const parsedAccountId = Number(current.accountId);
  const parsedLinkId = Number(current.linkId);
  return {
    accountId: Number.isFinite(parsedAccountId) && parsedAccountId > 0 ? parsedAccountId : undefined,
    staffId: Number(current.staffId ?? current.id),
    linkId: Number.isFinite(parsedLinkId) && parsedLinkId > 0 ? parsedLinkId : undefined
  };
}

function matchesScopedEntry(
  entry: { userId?: number; staffId?: number; accountId?: number; linkId?: number },
  userId: number,
  accountId?: number,
  linkId?: number
): boolean {
  const entryStaffId = entry.staffId ?? entry.userId;
  if (Number(entryStaffId) !== Number(userId)) return false;
  if (accountId !== undefined) {
    if (entry.accountId === undefined || Number(entry.accountId) !== Number(accountId)) return false;
  }
  if (linkId !== undefined) {
    if (entry.linkId === undefined || Number(entry.linkId) !== Number(linkId)) return false;
  }
  return true;
}

/**
 * Strips sensitive PII before saving to client browser storage.
 * Retains only minimal identification needed for daily roll-call.
 */
export function minimizeStudentForOffline(st: any): MinimalStudent {
  return {
    student_id: Number(st.student_id || st.id),
    admission_no: String(st.admission_no || ''),
    full_name: String(st.full_name || ''),
    calling_name: String(st.calling_name || st.full_name || ''),
    gender: String(st.gender || 'Other'),
    roll_number: st.roll_number !== undefined && st.roll_number !== null ? Number(st.roll_number) : null,
    is_currently_enrolled: st.is_currently_enrolled !== undefined ? Number(st.is_currently_enrolled) : 1,
    attendance_status: st.attendance_status || null,
    attendance_remarks: st.attendance_remarks || null,
    record_id: st.record_id ? Number(st.record_id) : null
  };
}

/**
 * Opens or upgrades the IndexedDB to Version 3.
 * Enforces strict account/staff/link partitioning, quarantines unverified v1/v2 entries,
 * and recovers any legacy localStorage fallback items.
 */
export function openOfflineDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not supported in this browser environment.'));
      return;
    }

    const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);

    request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
      const db = (event.target as IDBOpenDBRequest).result;
      const oldVersion = event.oldVersion;

      if (oldVersion < 3) {
        // 1. Cached Rosters Store: recreate to enforce account + staff + link + year + class + date keys
        if (db.objectStoreNames.contains('cached_rosters')) {
          db.deleteObjectStore('cached_rosters');
        }
        const rosterStore = db.createObjectStore('cached_rosters', { keyPath: 'key' });
        rosterStore.createIndex('by_user', 'userId', { unique: false });
        rosterStore.createIndex('by_account', 'accountId', { unique: false });
        rosterStore.createIndex('by_class', 'classId', { unique: false });

        // 2. Quarantined Store for unverified legacy queue entries
        if (!db.objectStoreNames.contains('quarantined_attendance')) {
          db.createObjectStore('quarantined_attendance', { keyPath: 'id' });
        }

        // 3. Pending Attendance Mutations Store
        const tx = (event.target as IDBOpenDBRequest).transaction as IDBTransaction;
        const qStore = tx.objectStore('quarantined_attendance');
        if (db.objectStoreNames.contains('pending_attendance')) {
          const oldStore = tx.objectStore('pending_attendance');
          if (oldVersion >= 2 && oldStore.keyPath === 'clientMutationId') {
            if (!oldStore.indexNames.contains('by_account')) {
              oldStore.createIndex('by_account', 'accountId', { unique: false });
            }
            const getAllReq = oldStore.getAll();
            getAllReq.onsuccess = () => {
              const items = getAllReq.result || [];
              for (const item of items) {
                const hasValidAccount = Number.isFinite(Number(item.accountId)) && Number(item.accountId) > 0;
                const hasValidLink = Number.isFinite(Number(item.linkId)) && Number(item.linkId) > 0;
                if (!hasValidAccount || !hasValidLink) {
                  qStore.put({
                    id: item.clientMutationId || item.id || `legacy-v2-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                    schoolId: SCHOOL_ID,
                    source: 'indexeddb_v2_unlinked',
                    originalData: item,
                    quarantinedAt: new Date().toISOString(),
                    reason: 'Legacy V2 IndexedDB entry lacking verifiable accountId or linkId attribution.'
                  });
                  oldStore.delete(item.clientMutationId);
                } else if (item.staffId === undefined) {
                  item.staffId = item.userId;
                  oldStore.put(item);
                }
              }
            };
          } else {
            const getAllReq = oldStore.getAll();
            getAllReq.onsuccess = () => {
              const items = getAllReq.result || [];
              for (const item of items) {
                qStore.put({
                  id: item.id || item.clientMutationId || `legacy-idb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  schoolId: SCHOOL_ID,
                  source: 'indexeddb_v1',
                  originalData: item,
                  quarantinedAt: new Date().toISOString(),
                  reason: 'Legacy V1 IndexedDB entry lacking required revision, mode, or roster fingerprint.'
                });
              }
              db.deleteObjectStore('pending_attendance');
              const pendingStore = db.createObjectStore('pending_attendance', { keyPath: 'clientMutationId' });
              pendingStore.createIndex('by_user', 'userId', { unique: false });
              pendingStore.createIndex('by_account', 'accountId', { unique: false });
              pendingStore.createIndex('by_status', 'status', { unique: false });
              pendingStore.createIndex('by_user_class_date', ['userId', 'classId', 'date'], { unique: false });
            };
          }
        } else {
          const pendingStore = db.createObjectStore('pending_attendance', { keyPath: 'clientMutationId' });
          pendingStore.createIndex('by_user', 'userId', { unique: false });
          pendingStore.createIndex('by_account', 'accountId', { unique: false });
          pendingStore.createIndex('by_status', 'status', { unique: false });
          pendingStore.createIndex('by_user_class_date', ['userId', 'classId', 'date'], { unique: false });
        }
      }
    };

    request.onsuccess = async (event: any) => {
      const db = event.target.result as IDBDatabase;
      try {
        await migrateLegacyLocalStorageQueue(db);
      } catch (err) {
        console.warn('Failed to migrate legacy localStorage queue:', err);
      }
      resolve(db);
    };
    request.onerror = (event: any) => reject(event.target.error);
  });
}

/**
 * Safely migrates legacy V1 localStorage fallback items to IndexedDB quarantine
 * and purges legacy unencrypted roster caches that contained guardian PII.
 * Never deletes uncommitted pending data from localStorage until durable commit is verified.
 */
export async function migrateLegacyLocalStorageQueue(db?: IDBDatabase): Promise<{
  quarantinedCount: number;
  purgedRostersCount: number;
}> {
  if (typeof localStorage === 'undefined') {
    return { quarantinedCount: 0, purgedRostersCount: 0 };
  }

  const database = db || (await openOfflineDB());
  let quarantinedCount = 0;
  let purgedRostersCount = 0;

  // 1. Process legacy localStorage pending queue
  const rawQueue = localStorage.getItem('skoolsys_pending_queue');
  if (rawQueue) {
    try {
      const items = JSON.parse(rawQueue);
      const queueArray = Array.isArray(items) ? items : [items];

      if (queueArray.length > 0 && database.objectStoreNames.contains('quarantined_attendance')) {
        await new Promise<void>((resolve, reject) => {
          const tx = database.transaction('quarantined_attendance', 'readwrite');
          const store = tx.objectStore('quarantined_attendance');

          for (const item of queueArray) {
            const legacyId =
              item.clientMutationId ||
              item.id ||
              `legacy-ls-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

            const qItem: QuarantinedAttendanceItem = {
              id: legacyId,
              schoolId: SCHOOL_ID,
              source: 'localstorage_v1_fallback',
              quarantinedAt: new Date().toISOString(),
              reason: 'Legacy localStorage fallback queue item lacking V2 concurrency & provenance metadata',
              originalData: item
            };
            store.put(qItem);
            quarantinedCount++;
          }

          tx.oncomplete = () => {
            // ONLY after transaction successfully commits to IndexedDB, remove from localStorage
            localStorage.removeItem('skoolsys_pending_queue');
            resolve();
          };
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(new Error('LocalStorage quarantine transaction aborted'));
        });
      } else {
        localStorage.removeItem('skoolsys_pending_queue');
      }
    } catch (parseErr) {
      console.warn('Failed to parse legacy localStorage pending queue:', parseErr);
    }
  }

  // 2. Safely purge legacy unencrypted roster caches that contain guardian PII
  const keysToRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('skoolsys_roster_')) {
      keysToRemove.push(key);
    }
  }

  for (const k of keysToRemove) {
    localStorage.removeItem(k);
    purgedRostersCount++;
  }

  return { quarantinedCount, purgedRostersCount };
}

/**
 * Builds a canonical partitioned cache key incorporating the specific attendance date.
 * KCC-POL-004 & PR-004: Prevents cross-date cache pollution or stale fingerprint inheritance.
 */
export function buildRosterCacheKey(
  userId: number,
  academicYearId: number,
  classId: number,
  date: string,
  accountId?: number,
  linkId?: number
): string {
  const scope = resolveCurrentSessionScope(userId);
  const resolvedAccountId = accountId ?? scope.accountId ?? 0;
  const resolvedLinkId = linkId ?? scope.linkId ?? 0;
  return `${SCHOOL_ID}:${resolvedAccountId}:${userId}:${resolvedLinkId}:${academicYearId}:${classId}:${date}`;
}

/**
 * Caches a class roster for offline roll-call.
 * Enforces PII minimization, account/link partitioning, and resolves ONLY after transaction commit.
 */
export async function cacheClassRoster(
  userId: number,
  academicYearId: number,
  classId: number,
  date: string,
  serverRevision: number,
  rosterFingerprint: string,
  rawStudents: any[],
  className?: string,
  session?: CachedRoster['session'],
  canManageAttendance?: boolean
): Promise<void> {
  const token = getAuthToken();
  const db = await openOfflineDB();
  const current = getCurrentUser();
  if (token !== getAuthToken() || !current || Number(userId) !== Number(current.id)) return;
  const scope = resolveCurrentSessionScope(userId);
  if (scope.accountId === undefined || scope.linkId === undefined) return;
  const minimized = rawStudents.map(minimizeStudentForOffline);
  const key = buildRosterCacheKey(userId, academicYearId, classId, date, scope.accountId, scope.linkId);

  const entry: CachedRoster = {
    key,
    schoolId: SCHOOL_ID,
    accountId: scope.accountId,
    staffId: scope.staffId ?? userId,
    linkId: scope.linkId,
    userId,
    academicYearId,
    classId,
    className,
    date,
    serverRevision,
    rosterFingerprint,
    students: minimized,
    session: session ? { id: session.id, status: session.status, revision: session.revision, notes: session.notes } : null,
    canManageAttendance,
    cachedAt: new Date().toISOString()
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_rosters', 'readwrite');
    const store = tx.objectStore('cached_rosters');
    store.put(entry);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(new Error('Transaction aborted'));
  });
}

/**
 * Retrieves the cached class roster for a given account, staff user, link, academic year, class, and date.
 * Never leaks rosters across accounts, links, staff members, or dates.
 */
export async function getCachedClassRoster(
  userId: number,
  academicYearId: number,
  classId: number,
  date: string,
  accountId?: number,
  linkId?: number
): Promise<CachedRoster | null> {
  try {
    const db = await openOfflineDB();
    const scope = resolveCurrentSessionScope(userId);
    const resolvedAccountId = accountId ?? scope.accountId;
    const resolvedLinkId = linkId ?? scope.linkId;
    const key = buildRosterCacheKey(userId, academicYearId, classId, date, resolvedAccountId, resolvedLinkId);

    return new Promise((resolve, reject) => {
      const tx = db.transaction('cached_rosters', 'readonly');
      const store = tx.objectStore('cached_rosters');
      const req = store.get(key);

      req.onsuccess = () => {
        const item = req.result as CachedRoster | undefined;
        if (item && item.date === date && matchesScopedEntry(item, userId, resolvedAccountId, resolvedLinkId)) {
          resolve(item);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('Failed to retrieve cached roster:', err);
    return null;
  }
}

export async function listCachedAttendanceClasses(
  userId: number,
  accountId?: number,
  linkId?: number
) {
  const db = await openOfflineDB();
  const scope = resolveCurrentSessionScope(userId);
  const resolvedAccountId = accountId ?? scope.accountId;
  const resolvedLinkId = linkId ?? scope.linkId;
  const rosters = await new Promise<CachedRoster[]>((resolve, reject) => {
    const request = db.transaction('cached_rosters').objectStore('cached_rosters').index('by_user').getAll(userId);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const classes = new Map<number, { id: number; academic_year_id: number; name: string; section_id: number; student_count: number }>();
  for (const roster of rosters) {
    if (roster.schoolId !== SCHOOL_ID) continue;
    if (!matchesScopedEntry(roster, userId, resolvedAccountId, resolvedLinkId)) continue;
    classes.set(roster.classId, {
      id: roster.classId,
      academic_year_id: roster.academicYearId,
      name: roster.className || `Class ${roster.classId}`,
      section_id: -1,
      student_count: roster.students.length
    });
  }
  return Array.from(classes.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/**
 * Enqueues an offline attendance mutation.
 * Resolves ONLY after tx.oncomplete fires to guarantee durability against quota/abort failures.
 */
export async function queueOfflineAttendance(
  mutation: OfflineAttendanceMutation
): Promise<OfflineAttendanceMutation> {
  const scope = resolveCurrentSessionScope(mutation.userId);
  const current = typeof localStorage !== 'undefined' ? getCurrentUser() : null;
  if (current && Number(current.id) !== Number(mutation.userId)) {
    throw new Error('UNAUTHORIZED_QUEUE_OWNERSHIP: Cannot queue offline attendance under another staff member.');
  }
  const resolvedAccountId = mutation.accountId ?? scope.accountId;
  const resolvedLinkId = mutation.linkId ?? scope.linkId;
  if (!Number.isFinite(Number(resolvedAccountId)) || !Number.isFinite(Number(resolvedLinkId))) {
    throw new Error('UNLINKED_OFFLINE_QUEUE: Active accountId and linkId are required to store offline attendance.');
  }

  const scopedMutation: OfflineAttendanceMutation = {
    ...mutation,
    staffId: mutation.staffId ?? scope.staffId ?? mutation.userId,
    accountId: Number(resolvedAccountId),
    linkId: Number(resolvedLinkId),
    originalTimestamp: mutation.originalTimestamp || mutation.timestamp
  };

  const db = await openOfflineDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readwrite');
    const store = tx.objectStore('pending_attendance');
    store.put(scopedMutation);

    tx.oncomplete = () => resolve(scopedMutation);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(new Error('Storage transaction aborted'));
  });
}

/**
 * Retrieves all pending attendance mutations strictly partitioned for the active account + staff + link.
 * Items belonging to other Google accounts or other users on this shared device are completely hidden.
 */
export async function getPendingAttendanceQueue(
  userId: number,
  accountId?: number,
  linkId?: number
): Promise<OfflineAttendanceMutation[]> {
  try {
    await recoverInterruptedSyncingItems();
    const db = await openOfflineDB();
    const scope = resolveCurrentSessionScope(userId);
    const resolvedAccountId = accountId ?? scope.accountId;
    const resolvedLinkId = linkId ?? scope.linkId;

    return new Promise((resolve, reject) => {
      const tx = db.transaction('pending_attendance', 'readonly');
      const store = tx.objectStore('pending_attendance');
      const index = store.index('by_user');
      const req = index.getAll(userId);

      req.onsuccess = () => {
        const items: OfflineAttendanceMutation[] = (req.result || []).filter((item: OfflineAttendanceMutation) =>
          matchesScopedEntry(item, userId, resolvedAccountId, resolvedLinkId)
        );
        // Sort by timestamp ascending
        items.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.error('Failed to get pending attendance queue:', err);
    return [];
  }
}

export interface UnsyncedWorkSummary {
  total: number;
  pending: number;
  conflicted: number;
  rejected: number;
  syncing: number;
  staleReviewRequired: number;
  quarantined: number;
  hasUnsyncedWork: boolean;
}

/**
 * Returns a comprehensive, itemized accounting of all unsaved and uncommitted work
 * stored in local IndexedDB (pending, conflicted, rejected, syncing, aged review, and quarantined).
 */
export async function getUnsyncedWorkSummary(
  userId?: number,
  accountId?: number,
  linkId?: number
): Promise<UnsyncedWorkSummary> {
  const db = await openOfflineDB();
  const scope = resolveCurrentSessionScope(userId);
  const resolvedAccountId = accountId ?? scope.accountId;
  const resolvedLinkId = linkId ?? scope.linkId;

  const pendingItems = await new Promise<OfflineAttendanceMutation[]>((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readonly');
    const store = tx.objectStore('pending_attendance');
    const req = store.getAll();
    req.onsuccess = () => {
      const all = (req.result || []) as OfflineAttendanceMutation[];
      if (userId !== undefined) {
        resolve(all.filter((item) => matchesScopedEntry(item, userId, resolvedAccountId, resolvedLinkId)));
      } else {
        resolve(all);
      }
    };
    req.onerror = () => reject(req.error);
  });

  const quarantinedItems = await new Promise<any[]>((resolve, reject) => {
    if (!db.objectStoreNames.contains('quarantined_attendance')) {
      resolve([]);
      return;
    }
    const tx = db.transaction('quarantined_attendance', 'readonly');
    const store = tx.objectStore('quarantined_attendance');
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  const pending = pendingItems.filter((i) => i.status === 'pending').length;
  const conflicted = pendingItems.filter((i) => i.status === 'conflicted').length;
  const rejected = pendingItems.filter((i) => i.status === 'rejected').length;
  const syncing = pendingItems.filter((i) => i.status === 'syncing').length;
  const staleReviewRequired = pendingItems.filter(
    (i) => i.status === 'stale_review_required' || i.status === 'legacy_review_required'
  ).length;

  // Individual user unsynced total strictly measures mutations authored by this teacher.
  // Device-level legacy quarantined items with untrusted ownership are not counted towards user total.
  const userTotal = pending + conflicted + rejected + syncing + staleReviewRequired;
  const deviceQuarantined = quarantinedItems.length;

  return {
    total: userTotal,
    pending,
    conflicted,
    rejected,
    syncing,
    staleReviewRequired,
    quarantined: deviceQuarantined, // Device-level quarantine metric
    hasUnsyncedWork: userTotal > 0
  };
}

/**
 * Retrieves device-level quarantined attendance items resulting from legacy V1 migration.
 * These records lack verifiable user ownership and must be inspected via administrative recovery.
 */
export async function getDeviceQuarantineSummary(): Promise<{
  quarantinedCount: number;
  items: QuarantinedAttendanceItem[];
}> {
  const db = await openOfflineDB();
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains('quarantined_attendance')) {
      resolve({ quarantinedCount: 0, items: [] });
      return;
    }
    const tx = db.transaction('quarantined_attendance', 'readonly');
    const store = tx.objectStore('quarantined_attendance');
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []) as QuarantinedAttendanceItem[];
      resolve({ quarantinedCount: items.length, items });
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Removes an item from the quarantined store after administrative verification or discard.
 */
export async function removeQuarantinedItem(id: string): Promise<void> {
  const db = await openOfflineDB();
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains('quarantined_attendance')) {
      resolve();
      return;
    }
    const tx = db.transaction('quarantined_attendance', 'readwrite');
    const store = tx.objectStore('quarantined_attendance');
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(new Error('Transaction aborted'));
  });
}

/**
 * Counts total unsynced items across all categories for a user. Used to warn on logout.
 */
export async function getUnsyncedCountForUser(userId: number): Promise<number> {
  const summary = await getUnsyncedWorkSummary(userId);
  return summary.total;
}

/**
 * Removes a mutation from the pending queue after successful sync or discard.
 * Waits for tx.oncomplete.
 */
export async function removePendingItem(clientMutationId: string): Promise<void> {
  const db = await openOfflineDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readwrite');
    const store = tx.objectStore('pending_attendance');
    store.delete(clientMutationId);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(new Error('Delete transaction aborted'));
  });
}

/**
 * Updates the status or conflict details of a mutation in the pending queue.
 */
export async function updatePendingItemStatus(
  clientMutationId: string,
  status: OfflineAttendanceMutation['status'],
  conflictDetails?: OfflineAttendanceMutation['conflictDetails']
): Promise<void> {
  const db = await openOfflineDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readwrite');
    const store = tx.objectStore('pending_attendance');
    const getReq = store.get(clientMutationId);

    getReq.onsuccess = () => {
      const item = getReq.result as OfflineAttendanceMutation | undefined;
      if (!item) {
        resolve();
        return;
      }
      item.status = status;
      if (conflictDetails !== undefined) {
        item.conflictDetails = conflictDetails;
      }
      store.put(item);
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(new Error('Update transaction aborted'));
  });
}

/**
 * Purges cached rosters for the specified user/account upon logout or account switch.
 * Note: Unsynced pending mutations are PRESERVED safely in IDB under their account/link partition.
 */
export async function clearCachedRostersForUser(
  userId: number,
  classId?: number,
  accountId?: number,
  linkId?: number
): Promise<void> {
  try {
    const db = await openOfflineDB();
    const tx = db.transaction('cached_rosters', 'readwrite');
    const store = tx.objectStore('cached_rosters');
    const index = store.index('by_user');
    const req = index.getAll(userId);

    req.onsuccess = () => {
      const items: CachedRoster[] = req.result || [];
      for (const item of items) {
        const classMatches = classId === undefined || item.classId === classId;
        const accountMatches = accountId === undefined || item.accountId === accountId;
        const linkMatches = linkId === undefined || item.linkId === linkId;
        if (classMatches && accountMatches && linkMatches) store.delete(item.key);
      }
    };

    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Failed to clear cached rosters on logout:', err);
  }
}

const ROSTER_INVALIDATION = 'skoolsys_roster_access';
type RosterAccessChange = {
  userId: number;
  accountId?: number;
  linkId?: number;
  classId: number;
  nonce: string;
};

export function watchRosterAccess(
  userId: number,
  onChange: (classId: number) => void,
  accountId?: number,
  linkId?: number
): () => void {
  const handleChange = (change: RosterAccessChange) => {
    if (change.userId !== userId) return;
    if (accountId !== undefined && change.accountId !== undefined && change.accountId !== accountId) return;
    if (linkId !== undefined && change.linkId !== undefined && change.linkId !== linkId) return;
    onChange(change.classId);
  };
  const handleEvent = (event: Event) => handleChange((event as CustomEvent<RosterAccessChange>).detail);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === ROSTER_INVALIDATION && event.newValue) handleChange(JSON.parse(event.newValue));
  };
  window.addEventListener(ROSTER_INVALIDATION, handleEvent);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(ROSTER_INVALIDATION, handleEvent);
    window.removeEventListener('storage', handleStorage);
  };
}

export function invalidateRosterAccess(userId: number, classId: number, token: string | null) {
  const current = getCurrentUser();
  if (!token || getAuthToken() !== token || current?.id !== userId) return;
  void clearCachedRostersForUser(userId, classId, current?.accountId, current?.linkId);
  const change: RosterAccessChange = {
    userId,
    accountId: current?.accountId,
    linkId: current?.linkId,
    classId,
    nonce: crypto.randomUUID()
  };
  localStorage.setItem(ROSTER_INVALIDATION, JSON.stringify(change));
  window.dispatchEvent(new CustomEvent(ROSTER_INVALIDATION, { detail: change }));
}

/**
 * Recovers any mutations stuck in 'syncing' status (e.g. following browser close,
 * crash, or interrupted network) and resets them back to 'pending'.
 */
export async function recoverInterruptedSyncingItems(): Promise<number> {
  try {
    const db = await openOfflineDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pending_attendance', 'readwrite');
      const store = tx.objectStore('pending_attendance');
      const req = store.getAll();

      req.onsuccess = () => {
        const items: OfflineAttendanceMutation[] = req.result || [];
        let count = 0;
        for (const item of items) {
          if (item.status === 'syncing') {
            item.status = 'pending';
            store.put(item);
            count++;
          }
        }
        tx.oncomplete = () => resolve(count);
      };
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Failed to recover interrupted syncing items:', err);
    return 0;
  }
}

// Module-level concurrency guard to prevent simultaneous sync executions
let isSyncInProgress = false;

/**
 * Synchronizes pending attendance mutations to the backend.
 * Strict rules:
 * - Mutex guard ensures no double sync for the same account/session
 * - Automatically recovers interrupted 'syncing' items before evaluating queue
 * - Only syncs items belonging to the active logged-in userId
 * - Differentiates 401, 403, 409, 422, 429, 5xx and network transport errors
 * - 401 pauses sync and signals re-authentication without infinite retry loops
 * - 403 and 422 mark items as rejected and never retry automatically
 * - Conflicted items (409) require deliberate student-level resolution
 */
export async function syncPendingQueue(
  token: string,
  userId: number
): Promise<{
  synced: number;
  conflicted: number;
  rejected: number;
  results: any[];
  authRequired?: boolean;
  rateLimited?: boolean;
  inProgress?: boolean;
  staleReviewCount?: number;
}> {
  const current = getCurrentUser();
  if (getAuthToken() !== token || !current || Number(current.id) !== Number(userId)) {
    return { synced: 0, conflicted: 0, rejected: 0, results: [], authRequired: true };
  }
  const currentAccountId = Number(current.accountId);
  const currentLinkId = Number(current.linkId);
  if (!Number.isFinite(currentAccountId) || !Number.isFinite(currentLinkId) || currentAccountId <= 0 || currentLinkId <= 0) {
    return { synced: 0, conflicted: 0, rejected: 0, results: [], authRequired: true };
  }
  if (isSyncInProgress) {
    console.warn('Sync is already in progress. Skipping duplicate concurrent sync trigger.');
    return { synced: 0, conflicted: 0, rejected: 0, results: [], inProgress: true };
  }

  isSyncInProgress = true;
  try {
    // 1. Recover any prior in-flight items left in 'syncing' state
    await recoverInterruptedSyncingItems();

    const queue = await getPendingAttendanceQueue(userId, currentAccountId, currentLinkId);

    // KCC-POL-004: Validate 7-day retention age on pending mutations
    // Any record older than 7 days (MAX_OFFLINE_RETENTION_MS) MUST NOT be auto-synced.
    // It is preserved in storage, flagged as 'stale_review_required', and mandates manual teacher review.
    const eligible: OfflineAttendanceMutation[] = [];
    const expired: OfflineAttendanceMutation[] = [];

    for (const item of queue) {
      if (Number(item.accountId) !== currentAccountId || Number(item.linkId) !== currentLinkId) {
        continue;
      }
      if (item.status === 'pending') {
        if (isMutationExpired(item)) {
          expired.push(item);
          await updatePendingItemStatus(item.clientMutationId, 'stale_review_required', {
            code: 'OFFLINE_RETENTION_EXPIRED',
            detail: `Offline attendance mutation recorded on ${item.timestamp} exceeds 7-day maximum retention. Manual teacher re-verification required before synchronization.`,
            receivedAt: new Date().toISOString()
          });
        } else {
          eligible.push(item);
        }
      }
    }

    if (expired.length > 0) {
      window.dispatchEvent(
        new CustomEvent('offline-stale-item-detected', {
          detail: { count: expired.length, expiredItems: expired }
        })
      );
    }

    if (eligible.length === 0) {
      return { synced: 0, conflicted: 0, rejected: 0, results: [], staleReviewCount: expired.length };
    }

    // 2. Mark in-flight as syncing
    for (const item of eligible) {
      await updatePendingItemStatus(item.clientMutationId, 'syncing');
    }

    const latestUser = getCurrentUser();
    if (
      getAuthToken() !== token ||
      !latestUser ||
      Number(latestUser.id) !== Number(userId) ||
      Number(latestUser.accountId) !== currentAccountId ||
      Number(latestUser.linkId) !== currentLinkId
    ) {
      for (const item of eligible) await updatePendingItemStatus(item.clientMutationId, 'pending');
      return { synced: 0, conflicted: 0, rejected: 0, results: [], authRequired: true };
    }

    let response: Response;
    try {
      const payloadQueue = eligible.map((item) => ({
        classId: item.classId,
        date: item.date,
        mode: item.mode,
        baseRevision: item.baseRevision,
        clientMutationId: item.clientMutationId,
        rosterFingerprint: item.rosterFingerprint,
        notes: item.notes || null,
        records: item.records
      }));

      response = await fetch('/api/attendance/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ queue: payloadQueue })
      });
    } catch (networkErr: any) {
      // True network transport failure: revert items back to pending for future retry
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'pending');
      }
      throw new Error(`Network transport error during sync: ${networkErr.message}`);
    }

    // 3. Differentiate HTTP error statuses
    if (response.status === 401) {
      // Session expired / invalid token: Revert to pending, pause sync, signal auth renewal
      invalidateAuthSession(token);
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'pending');
      }
      return {
        synced: 0,
        conflicted: 0,
        rejected: 0,
        results: [],
        authRequired: true
      };
    }

    if (response.status === 403) {
      // Scoped permission denied
      for (const classId of new Set(eligible.map(item => item.classId))) invalidateRosterAccess(userId, classId, token);
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'rejected', {
          code: 'FORBIDDEN_SYNC_AUTHORITY',
          detail: 'Unauthorized: User is not authorized to submit attendance for one or more classes.',
          receivedAt: new Date().toISOString()
        });
      }
      return { synced: 0, conflicted: 0, rejected: eligible.length, results: [] };
    }

    if (response.status === 400 || response.status === 422) {
      // Batch-level validation rejection
      const errData = await response.json().catch(() => ({}));
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'rejected', {
          code: errData.code || 'BATCH_VALIDATION_REJECTED',
          detail: errData.detail || errData.error || 'Batch submission rejected by server validation.',
          receivedAt: new Date().toISOString()
        });
      }
      return { synced: 0, conflicted: 0, rejected: eligible.length, results: [] };
    }

    if (response.status === 429) {
      // Rate limited: revert to pending
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'pending');
      }
      return { synced: 0, conflicted: 0, rejected: 0, results: [], rateLimited: true };
    }

    if (response.status >= 500) {
      // Server error: revert to pending
      for (const item of eligible) {
        await updatePendingItemStatus(item.clientMutationId, 'pending');
      }
      throw new Error(`Server returned HTTP ${response.status} during batch sync.`);
    }

    // 4. Process processed batch response (200 OK)
    const data = await response.json();
    const results = data.results || [];
    const eligibleById = new Map(eligible.map(item => [item.clientMutationId, item]));
    let synced = 0;
    let conflicted = 0;
    let rejected = 0;

    for (const res of results) {
      const mutationId = res.clientMutationId;
      if (res.status === 'applied' || res.status === 'replayed') {
        synced++;
        await removePendingItem(mutationId);
      } else if (res.status === 'conflicted') {
        conflicted++;
        await updatePendingItemStatus(mutationId, 'conflicted', {
          code: res.code || 'ATTENDANCE_CONCURRENCY_CONFLICT',
          detail: res.error || 'Server register was updated by another teacher.',
          serverRevision: res.serverRevision,
          receivedAt: new Date().toISOString()
        });
      } else if (res.status === 'rejected') {
        if (res.code === 'ACCOUNT_DEACTIVATED' || res.code === 'LINK_REVOKED') invalidateAuthSession(token);
        const item = eligibleById.get(mutationId);
        if (item && res.code === 'UNASSIGNED_CLASS_TEACHER') invalidateRosterAccess(userId, item.classId, token);
        rejected++;
        await updatePendingItemStatus(mutationId, 'rejected', {
          code: res.code || 'VALIDATION_REJECTED',
          detail: res.error || 'Submission was rejected by the server.',
          receivedAt: new Date().toISOString()
        });
      } else {
        await updatePendingItemStatus(mutationId, 'pending');
      }
    }

    return { synced, conflicted, rejected, results };
  } finally {
    isSyncInProgress = false;
  }
}

/**
 * Discards local draft in conflict and accepts server state.
 */
export async function resolveConflictKeepServer(clientMutationId: string): Promise<void> {
  await removePendingItem(clientMutationId);
}

/**
 * Re-applies local changes on top of updated server revision and fresh fingerprint.
 */
export async function resolveConflictReapply(
  clientMutationId: string,
  newBaseRevision: number,
  newRosterFingerprint: string
): Promise<void> {
  const db = await openOfflineDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readwrite');
    const store = tx.objectStore('pending_attendance');
    const getReq = store.get(clientMutationId);

    getReq.onsuccess = () => {
      const item = getReq.result as OfflineAttendanceMutation | undefined;
      if (!item) {
        resolve();
        return;
      }
      item.baseRevision = newBaseRevision;
      item.rosterFingerprint = newRosterFingerprint;
      item.status = 'pending';
      item.conflictDetails = null;
      store.put(item);
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Maximum offline queue retention period (7 days) matching JWT token lifetime.
 * Reconciled under KCC-POL-004: records older than 7 days require re-authentication.
 */
export const MAX_OFFLINE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function isMutationExpired(mutation: OfflineAttendanceMutation, nowMs: number = Date.now()): boolean {
  // Fail closed on missing, non-string, or empty timestamp
  if (!mutation?.timestamp || typeof mutation.timestamp !== 'string') {
    return true;
  }

  const mutationTime = new Date(mutation.timestamp).getTime();
  // Fail closed on corrupted / non-parseable timestamp
  if (isNaN(mutationTime)) {
    return true;
  }

  // Fail closed on implausible future dates (skew tolerance: 5 minutes)
  if (mutationTime > nowMs + 5 * 60 * 1000) {
    return true;
  }

  // If the item was formally reauthorized by the authenticated teacher,
  // evaluate whether the reauthorization itself is within the 7-day retention window
  if (mutation.reauthorizedAt) {
    if (typeof mutation.reauthorizedAt !== 'string') return true;
    const reauthTime = new Date(mutation.reauthorizedAt).getTime();
    if (isNaN(reauthTime) || reauthTime > nowMs + 5 * 60 * 1000) return true;
    return (nowMs - reauthTime) > MAX_OFFLINE_RETENTION_MS;
  }

  return (nowMs - mutationTime) > MAX_OFFLINE_RETENTION_MS;
}

/**
 * Re-authorizes an expired or review-required offline item after authenticated teacher review.
 * 
 * Safety & Security Rules:
 * - Strictly verifies that currentUserId matches item.userId (blocks unauthorized re-authorization).
 * - Preserves the original creation timestamp in an immutable `originalTimestamp` field.
 * - Records `reauthorizedAt` (ISO timestamp) and `reauthorizedByUserId` for auditability.
 * - Reconciles fresh serverBaseRevision and freshRosterFingerprint from the server session.
 * - Resets item status to 'pending' to permit controlled synchronization.
 */
export async function reauthorizeStaleItem(
  clientMutationId: string,
  currentUserId: number,
  freshServerRevision?: number,
  freshRosterFingerprint?: string,
  currentAccountId?: number,
  currentLinkId?: number
): Promise<void> {
  const scope = resolveCurrentSessionScope(currentUserId);
  const resolvedAccountId = currentAccountId ?? scope.accountId;
  const resolvedLinkId = currentLinkId ?? scope.linkId;
  const db = await openOfflineDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending_attendance', 'readwrite');
    const store = tx.objectStore('pending_attendance');
    const getReq = store.get(clientMutationId);

    getReq.onsuccess = () => {
      const item = getReq.result as OfflineAttendanceMutation | undefined;
      if (!item) {
        reject(new Error(`Queue item not found for mutation ID: ${clientMutationId}`));
        return;
      }

      // Security check: Staff member, Google account, and link must match the author of the offline mutation
      const itemStaffId = item.staffId ?? item.userId;
      if (
        Number(itemStaffId) !== Number(currentUserId) ||
        (resolvedAccountId !== undefined && Number(item.accountId) !== Number(resolvedAccountId)) ||
        (resolvedLinkId !== undefined && Number(item.linkId) !== Number(resolvedLinkId))
      ) {
        reject(
          new Error(
            `UNAUTHORIZED_QUEUE_OWNERSHIP: Current account/link is not authorized to re-authorize offline records owned by another account.`
          )
        );
        return;
      }

      // Preserve original creation time immutably
      item.originalTimestamp = item.originalTimestamp || item.timestamp;
      item.reauthorizedAt = new Date().toISOString();
      item.reauthorizedByUserId = currentUserId;
      if (resolvedAccountId !== undefined) {
        item.reauthorizedByAccountId = resolvedAccountId;
      }

      if (freshServerRevision !== undefined) {
        item.baseRevision = freshServerRevision;
      }
      if (freshRosterFingerprint !== undefined) {
        item.rosterFingerprint = freshRosterFingerprint;
      }

      item.status = 'pending';
      item.conflictDetails = null;

      store.put(item);
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Exports a local pending/conflicted mutation as formatted JSON text for backup.
 * Enforces Student Data Privacy Controls:
 * - Omits guardian phone, NIC, home address, and personal identifiers
 * - Restricts data to minimal student IDs, attendance statuses, and teacher remarks
 * - Prepends confidential school data banner and export metadata
 */
export function exportMutationJson(mutation: OfflineAttendanceMutation): string {
  // Strip any unexpected sensitive properties and retain only authorized roll-call data
  const sanitizedRecords = (mutation.records || []).map((r) => ({
    student_id: Number(r.student_id),
    status: r.status,
    remarks: r.remarks ? String(r.remarks).slice(0, 255) : null
  }));

  return JSON.stringify(
    {
      confidentialityNotice:
        'CONFIDENTIAL ATTENDANCE RECORD — KATTANKUDY CENTRAL COLLEGE NATIONAL SCHOOL. ' +
        'Authorized administrative recovery only. PII minimized: Contains no guardian NIC, phone, or home address.',
      exportedAt: new Date().toISOString(),
      institution: 'Kattankudy Central College National School',
      academicYearId: mutation.academicYearId,
      classId: mutation.classId,
      className: mutation.className || null,
      date: mutation.date,
      mode: mutation.mode,
      baseRevision: mutation.baseRevision,
      clientMutationId: mutation.clientMutationId,
      recordsCount: sanitizedRecords.length,
      records: sanitizedRecords
    },
    null,
    2
  );
}

// Narrow Hardening (PR-004 Acceptance Hardening):
// Strictly guard window.__skoolsys_offline test interface so that it is NEVER exposed in production release bundles.
// It is only attached when running in development mode (import.meta.env.DEV) AND when an explicit opt-in test flag
// window.__SKOOLSYS_TEST_MODE__ is present. In release bundles, Vite treeshakes and eliminates this entirely.
if (typeof window !== 'undefined') {
  if (import.meta.env.DEV && ((window as any).__SKOOLSYS_TEST_MODE__ === true || (window as any).__ENABLE_OFFLINE_TEST_HOOKS__ === true)) {
    (window as any).__skoolsys_offline = {
      OFFLINE_DB_VERSION,
      openOfflineDB,
      migrateLegacyLocalStorageQueue,
      buildRosterCacheKey,
      cacheClassRoster,
      getCachedClassRoster,
      getPendingAttendanceQueue,
      getUnsyncedWorkSummary,
      getDeviceQuarantineSummary,
      queueOfflineAttendance,
      clearCachedRostersForUser
    };
  }
}

