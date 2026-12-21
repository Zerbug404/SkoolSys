import React, { useState, useEffect, useCallback, useRef } from 'react';
import { WifiOff, Wifi, RefreshCw, AlertTriangle, AlertCircle, CheckCircle, Trash2, X, ArrowLeft } from 'lucide-react';
import {
  getPendingAttendanceQueue,
  syncPendingQueue,
  removePendingItem,
  OfflineAttendanceMutation,
  getDeviceQuarantineSummary,
  invalidateRosterAccess,
  removeQuarantinedItem,
  QuarantinedAttendanceItem,
  watchRosterAccess
} from '../api/offlineQueue';
import { getAuthToken, getCurrentUser, api, HttpError } from '../api/client';
import { buildStudentDiffList, ConflictStudentDiff, readAttendanceConflict, resolveAttendanceChoices } from '../utils/conflictDiffUtils';
import { ConfirmModal, showAppNotification } from '../ui/mantine';
import './offlineBanner.css';

export const OfflineBanner: React.FC<{
  currentUser: { id: number; accountId?: number; linkId?: number; role: string; username: string; email?: string };
}> = ({ currentUser }) => {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [pendingQueue, setPendingQueue] = useState<OfflineAttendanceMutation[]>([]);
  const [quarantinedItems, setQuarantinedItems] = useState<QuarantinedAttendanceItem[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncMsg, setLastSyncMsg] = useState<string | null>(null);
  const [showStaleModal, setShowStaleModal] = useState(false);
  const [reauthorizingId, setReauthorizingId] = useState<string | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    confirmColor?: string;
    onConfirm: () => Promise<void> | void;
  } | null>(null);

  // Active per-student discrepancy review state for aged/stale mutations
  const [activeStaleReview, setActiveStaleReview] = useState<{
    item: OfflineAttendanceMutation;
    freshSession: ReturnType<typeof readAttendanceConflict>;
    diffs: ConflictStudentDiff[];
    targetMode: 'draft' | 'submitted';
    saving: boolean;
    error: string | null;
  } | null>(null);

  const staleReviewRequest = useRef<{ classId: number } | null>(null);
  const isAdmin = currentUser?.role === 'admin' || currentUser?.role === 'super_admin';

  useEffect(() => watchRosterAccess(currentUser.id, (classId) => {
    if (staleReviewRequest.current?.classId === classId) staleReviewRequest.current = null;
    setActiveStaleReview(current => current?.item.classId === classId ? null : current);
  }, currentUser.accountId, currentUser.linkId), [currentUser.id, currentUser.accountId, currentUser.linkId]);

  const checkQueue = useCallback(async () => {
    if (!currentUser?.id) {
      setPendingQueue([]);
      setQuarantinedItems([]);
      return;
    }
    const queue = await getPendingAttendanceQueue(currentUser.id, currentUser.accountId, currentUser.linkId);
    setPendingQueue(queue);
    try {
      const qSummary = await getDeviceQuarantineSummary();
      setQuarantinedItems(qSummary.items || []);
    } catch {
      // Ignore IDB errors during early boot
    }
  }, [currentUser.id, currentUser.accountId, currentUser.linkId]);

  const handleAutoSync = useCallback(async () => {
    const token = getAuthToken();
    if (!token || !currentUser?.id) return;
    try {
      setIsSyncing(true);
      const res = await syncPendingQueue(token, currentUser.id);
      if (res.synced > 0) {
        setLastSyncMsg(`Synchronized ${res.synced} offline register(s)!`);
        setTimeout(() => setLastSyncMsg(null), 5000);
      }
      checkQueue();
    } catch {
      // Keep in queue for retry
    } finally {
      setIsSyncing(false);
    }
  }, [currentUser.id, checkQueue]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      handleAutoSync();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    const initialTimer = setTimeout(() => {
      void checkQueue();
    }, 0);

    const interval = setInterval(checkQueue, 4000);

    return () => {
      clearTimeout(initialTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      clearInterval(interval);
    };
  }, [checkQueue, handleAutoSync]);

  const handleManualSync = async () => {
    const token = getAuthToken();
    if (!token || !currentUser?.id) {
      showAppNotification.warning('Authentication Required', 'Please log in to synchronize offline attendance.');
      return;
    }
    try {
      setIsSyncing(true);
      const res = await syncPendingQueue(token, currentUser.id);
      let msg = `Sync complete: ${res.synced} applied`;
      if (res.conflicted > 0) msg += `, ${res.conflicted} conflicted (manual review required)`;
      if (res.rejected > 0) msg += `, ${res.rejected} rejected`;
      setLastSyncMsg(msg);
      setTimeout(() => setLastSyncMsg(null), 6000);
      checkQueue();
    } catch (err: any) {
      showAppNotification.error('Sync Failed', err.message);
    } finally {
      setIsSyncing(false);
    }
  };

  // Step 1: Start per-student discrepancy review comparing stale offline draft against live server
  const handleStartStaleReview = async (item: OfflineAttendanceMutation) => {
    if (
      item.userId !== currentUser?.id ||
      (currentUser?.accountId !== undefined && item.accountId !== currentUser.accountId) ||
      (currentUser?.linkId !== undefined && item.linkId !== currentUser.linkId)
    ) {
      return;
    }
    setStaleError(null);
    setReauthorizingId(item.clientMutationId);
    const request = { classId: item.classId };
    const token = getAuthToken();
    staleReviewRequest.current = request;
    try {
      // 1. Fetch fresh server session and roster
      const response = await api.getAttendanceSession(item.classId, item.date);
      if (request !== staleReviewRequest.current || token !== getAuthToken()) return;
      if (response.canManageAttendance === false) {
        invalidateRosterAccess(item.userId, item.classId, token);
        setStaleError('The current account cannot save this register. The draft remains on this device.');
        return;
      }
      const freshSession = readAttendanceConflict(response);

      // 2. Build student-by-student diff list.
      // Deliberate Safety: by default, any student with discrepancy defaults to chosen = 'server'
      // to strictly prevent blind overwriting of newer server decisions.
      const diffs = buildStudentDiffList(
        freshSession.students,
        item,
        freshSession.records,
        {}
      );

      // Rule ATT-014: If server is already submitted, target mode MUST be submitted.
      const isServerSubmitted = freshSession.session?.status === 'submitted';
      const isLocalSubmitted = item.mode === 'submitted';
      const targetMode: 'draft' | 'submitted' = (isServerSubmitted || isLocalSubmitted) ? 'submitted' : 'draft';

      setActiveStaleReview({
        item,
        freshSession,
        diffs,
        targetMode,
        saving: false,
        error: null
      });
    } catch (err: any) {
      if (err instanceof HttpError && err.status === 403) invalidateRosterAccess(item.userId, item.classId, token);
      setStaleError(`Failed to fetch live server session for review: ${err.message}`);
    } finally {
      setReauthorizingId(null);
    }
  };

  // Step 2: Toggle teacher's deliberate choice for a specific pupil
  const handleToggleStaleChoice = (studentId: number, chosen: 'local' | 'server') => {
    setActiveStaleReview((prev) => {
      if (!prev) return null;
      const updatedDiffs = prev.diffs.map((d) => (d.student_id === studentId ? { ...d, chosen } : d));
      return { ...prev, diffs: updatedDiffs };
    });
  };

  // Step 3: Apply deliberate reconciliation with atomic revision verification and new mutation ID
  const handleApplyStaleReconciliation = async () => {
    if (!activeStaleReview) return;
    const { item, freshSession, diffs, targetMode } = activeStaleReview;
    const token = getAuthToken();
    const active = getCurrentUser();
    if (
      !active ||
      item.userId !== active.id ||
      (active.accountId !== undefined && item.accountId !== active.accountId) ||
      (active.linkId !== undefined && item.linkId !== active.linkId)
    ) {
      return;
    }
    const resolvedRecords = resolveAttendanceChoices(diffs);

    // Rule ATT-015: Submitted register requires 100% complete roster marking
    const totalStudents = freshSession.students?.length || 0;
    if (targetMode === 'submitted' && resolvedRecords.length < totalStudents) {
      setActiveStaleReview((prev) =>
        prev
          ? {
              ...prev,
              error: `Finalized register requires complete attendance. ${totalStudents - resolvedRecords.length} pupil(s) remain unmarked. Please choose a status for every pupil before submitting.`
            }
          : null
      );
      return;
    }

    setActiveStaleReview((prev) => (prev ? { ...prev, saving: true, error: null } : null));

    try {
      // Generate a BRAND NEW RFC 4122 UUID v4 mutation ID
      const newMutationId = crypto.randomUUID();

      const res = await api.saveAttendanceSession({
        classId: item.classId,
        date: item.date,
        mode: targetMode,
        baseRevision: freshSession.serverRevision,
        clientMutationId: newMutationId,
        rosterFingerprint: freshSession.rosterFingerprint,
        notes: freshSession.session ? freshSession.session.notes ?? null : item.notes ?? null,
        records: resolvedRecords
      });

      // Atomic write succeeded on server -> remove stale draft from IndexedDB
      await removePendingItem(item.clientMutationId);
      setActiveStaleReview(null);
      setShowStaleModal(false);
      await checkQueue();
      setLastSyncMsg(`Reconciled attendance for ${item.date} successfully saved at Revision ${res.revision}!`);
      setTimeout(() => setLastSyncMsg(null), 6000);
    } catch (err: any) {
      if (err instanceof HttpError && err.status === 409) {
        // Concurrency conflict occurred while teacher was reviewing!
        // Immediately fetch the fresh server session and update diffs, invalidating choices for modified pupils.
        try {
          const reFresh = readAttendanceConflict(await api.getAttendanceSession(item.classId, item.date));
          const priorChoices = new Map<number, 'local' | 'server'>();
          diffs.forEach((d) => priorChoices.set(d.student_id, d.chosen));

          const reDiffs = buildStudentDiffList(
            reFresh.students,
            item,
            reFresh.records,
            {},
            priorChoices,
            freshSession.records
          );

          setActiveStaleReview((prev) =>
            prev
              ? {
                  ...prev,
                  saving: false,
                  freshSession: reFresh,
                  diffs: reDiffs,
                  targetMode: reFresh.session?.status === 'submitted' || item.mode === 'submitted' ? 'submitted' : 'draft',
                  error: `Collision recurred! Another user submitted an update while you were reviewing. Server advanced to Revision ${reFresh.serverRevision}. Comparison refreshed; please re-verify choices.`
                }
              : null
          );
        } catch (fetchErr: any) {
          if (fetchErr instanceof HttpError && fetchErr.status === 403) invalidateRosterAccess(item.userId, item.classId, token);
          setActiveStaleReview(null);
          setStaleError(`Collision occurred and failed to re-fetch server state: ${fetchErr.message}`);
        }
      } else {
        if (err instanceof HttpError && err.status === 403) {
          invalidateRosterAccess(item.userId, item.classId, token);
          setStaleError('The current account cannot save this register. The draft remains on this device.');
          return;
        }
        // Validation, authorization, or network error: DO NOT delete local draft. Preserve in IndexedDB!
        setActiveStaleReview((prev) =>
          prev
            ? {
                ...prev,
                saving: false,
                error: `Submission rejected (${err.message}). Stale draft is safely preserved on device.`
              }
            : null
        );
      }
    }
  };

  const handleDiscardStale = (clientMutationId: string) => {
    setConfirmState({
      title: 'Discard Aged Offline Register',
      message: 'Are you sure you want to discard this aged offline register? This cannot be undone.',
      confirmLabel: 'Discard',
      confirmColor: 'statusRed',
      onConfirm: async () => {
        await removePendingItem(clientMutationId);
        if (activeStaleReview?.item.clientMutationId === clientMutationId) {
          setActiveStaleReview(null);
        }
        await checkQueue();
      }
    });
  };

  const handleExportQuarantined = (item: QuarantinedAttendanceItem) => {
    if (!isAdmin) {
      showAppNotification.error('Access Denied', 'Only administrators are authorized to export unverified pupil attendance records.');
      return;
    }
    setConfirmState({
      title: 'Administrator Data Export Confirmation',
      message: `You are exporting unverified legacy attendance data (ID: ${item.id}). Exported records may contain pupil identification data and must comply with KCC Student Data Protection Policy. Proceed with export?`,
      confirmLabel: 'Export JSON',
      confirmColor: 'refinedBlue',
      onConfirm: () => {

        const exportPayload = {
          notice: 'KATTANKUDY CENTRAL COLLEGE NATIONAL SCHOOL — RESTRICTED AUDIT EXPORT',
          confidentiality: 'STRICTLY CONFIDENTIAL — CONTAINS UNVERIFIED LEGACY ATTENDANCE DATA',
          exportedBy: {
            id: currentUser?.id,
            accountId: currentUser?.accountId,
            email: currentUser?.email,
            username: currentUser?.username,
            role: currentUser?.role
          },
          exportedAt: new Date().toISOString(),
          quarantinedRecord: item
        };

        const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `quarantined-attendance-${item.id}-admin-export.json`;
        a.click();
        URL.revokeObjectURL(url);
      }
    });
  };

  const handleDiscardQuarantined = (id: string) => {
    if (!isAdmin) {
      showAppNotification.error('Access Denied', 'Only administrators are authorized to discard quarantined pupil records.');
      return;
    }
    setConfirmState({
      title: 'Administrator Data Disposal Confirmation',
      message: `Permanently discard quarantined record ID: ${id} from this browser? This action cannot be undone. No server audit entry is created.`,
      confirmLabel: 'Confirm Permanent Disposal',
      confirmColor: 'statusRed',
      onConfirm: async () => {
        await removeQuarantinedItem(id);
        await checkQueue();
      }
    });
  };

  if (!currentUser) return null;

  const pendingCount = pendingQueue.filter((i) => i.status === 'pending').length;
  const conflictedCount = pendingQueue.filter((i) => i.status === 'conflicted').length;
  const rejectedCount = pendingQueue.filter((i) => i.status === 'rejected').length;
  const staleItems = pendingQueue.filter(
    (i) => i.status === 'stale_review_required' || i.status === 'legacy_review_required'
  );
  // Restrict quarantined review count to administrators only; teachers only review their own mutations
  const staleCount = staleItems.length + (isAdmin ? quarantinedItems.length : 0);
  const reviewItems = pendingQueue.filter(item => item.status === 'conflicted' || staleItems.includes(item));

  if (isOnline && pendingQueue.length === 0 && quarantinedItems.length === 0 && !lastSyncMsg) {
    return null;
  }

  const isConflictState = conflictedCount > 0;
  const isRejectedState = rejectedCount > 0;
  const isStaleState = staleCount > 0;

  return (
    <>
      <div
        className={`offline-banner ${isOnline && pendingQueue.length === 0 ? 'synced' : ''}`}
        style={{
          background: isConflictState ? 'var(--late-bg)' : isRejectedState ? 'var(--absent-bg)' : isStaleState ? 'var(--primary-light)' : undefined,
          color: isConflictState ? 'var(--late)' : isRejectedState ? 'var(--absent)' : isStaleState ? 'var(--primary)' : undefined,
          borderBottom: isConflictState ? '1px solid var(--late-border)' : isRejectedState ? '1px solid var(--absent-border)' : isStaleState ? '1px solid var(--primary-border)' : undefined
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          {!isOnline ? (
            <WifiOff size={18} />
          ) : isConflictState ? (
            <AlertTriangle size={18} color="#d97706" />
          ) : isRejectedState ? (
            <AlertCircle size={18} color="#dc2626" />
          ) : isStaleState ? (
            <AlertTriangle size={18} color="#4f46e5" />
          ) : (
            <Wifi size={18} />
          )}

          <span>
            {!isOnline
              ? `Offline Mode Active — ${pendingQueue.length} attendance register(s) safely stored on device for ${currentUser.username}.`
              : isConflictState
              ? `⚠️ Concurrency Conflict: ${conflictedCount} register(s) modified on server. Review the queued registers before applying changes.`
              : isRejectedState
              ? `❌ Submission Rejected: ${rejectedCount} register(s) failed server authorization or academic-year validation.`
              : isStaleState
              ? (staleItems.length > 0
                  ? `⏳ Retention Expired: ${staleItems.length} register(s) older than 7 days require teacher re-verification before synchronization.`
                  : `🛡️ Device Quarantine: ${quarantinedItems.length} legacy record(s) on this device require administrator review.`)
              : lastSyncMsg || `Online — ${pendingCount} pending register(s) ready to sync.`}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {staleCount + conflictedCount > 0 && (
            <button
              onClick={() => setShowStaleModal(true)}
              className="btn btn-sm"
              style={{ background: '#4f46e5', color: '#ffffff', fontWeight: 600, border: 'none' }}
              title="Review aged offline registers"
            >
              {conflictedCount ? `Review Offline (${staleCount + conflictedCount})` : `Review Stale (${staleCount})`}
            </button>
          )}

          {pendingCount > 0 && isOnline && (
            <button
              onClick={handleManualSync}
              disabled={isSyncing}
              className="btn btn-sm"
              style={{ background: 'var(--bg-surface)', color: 'var(--text-main)', border: '1px solid var(--border-hover)' }}
            >
              <RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} />
              {isSyncing ? 'Syncing...' : `Sync Now (${pendingCount})`}
            </button>
          )}
        </div>
      </div>

      {/* Stale Offline Queue Review & Re-authorization Modal */}
      {showStaleModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            backgroundColor: 'rgba(0, 0, 0, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
            backdropFilter: 'blur(3px)'
          }}
        >
          <div
            className="card stale-review-modal"
            style={{
              maxWidth: '680px',
              width: '100%',
              maxHeight: '85vh',
              display: 'flex',
              flexDirection: 'column',
              padding: '1.75rem',
              boxShadow: '0 25px 50px -12px rgba(0,0,0,0.4)',
              border: '2px solid #6366f1',
              backgroundColor: 'var(--bg-card, #ffffff)'
            }}
          >
            {activeStaleReview ? (
              // -------------------------------------------------------------
              // SUB-VIEW: Per-Student Discrepancy & Deliberate Resolution
              // -------------------------------------------------------------
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <button
                      type="button"
                      onClick={() => setActiveStaleReview(null)}
                      className="btn btn-secondary btn-sm"
                      style={{ padding: '0.25rem 0.5rem' }}
                      title="Back to list"
                    >
                      <ArrowLeft size={14} style={{ marginRight: '0.25rem' }} /> Back
                    </button>
                    <h4 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: 'var(--primary)' }}>
                      Reconcile {activeStaleReview.item.className || `Class ${activeStaleReview.item.classId}`} — {activeStaleReview.item.date}
                    </h4>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveStaleReview(null);
                      setShowStaleModal(false);
                    }}
                    className="btn btn-icon"
                    style={{ padding: '0.25rem', border: 'none', background: 'transparent', cursor: 'pointer' }}
                  >
                    <X size={20} />
                  </button>
                </div>

                <div style={{ background: 'var(--late-bg)', color: 'var(--late)', border: '1px solid var(--late-border)', padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', fontSize: '0.8rem', marginBottom: '0.75rem', lineHeight: 1.4 }}>
                  <strong>Institutional Policy KCC-POL-004 Enforcement:</strong> Aged offline records cannot automatically overwrite live server data. Review discrepancies below. Deliberate per-pupil choices are required before saving against Server Revision {activeStaleReview.freshSession.serverRevision}.
                </div>

                {activeStaleReview.error && (
                  <div style={{ background: 'var(--absent-bg)', color: 'var(--absent)', border: '1px solid var(--absent-border)', padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', fontSize: '0.825rem', marginBottom: '0.75rem' }}>
                    ⚠️ {activeStaleReview.error}
                  </div>
                )}

                <div style={{ flex: 1, overflowY: 'auto', marginBottom: '0.75rem', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-sm)' }}>
                  <table style={{ width: '100%', fontSize: '0.8rem', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ background: 'var(--bg-subtle)', textAlign: 'left', borderBottom: '1px solid var(--border-color)' }}>
                        <th style={{ padding: '0.5rem 0.75rem' }}>Pupil</th>
                        <th style={{ padding: '0.5rem 0.75rem' }}>Stale Offline Entry</th>
                        <th style={{ padding: '0.5rem 0.75rem' }}>Live Server Record</th>
                        <th style={{ padding: '0.5rem 0.75rem', textAlign: 'center' }}>Deliberate Choice</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeStaleReview.diffs.map((d) => (
                        <tr
                          key={d.student_id}
                          style={{
                            borderBottom: '1px solid var(--border-color)',
                            background: d.serverChangedAgain ? 'var(--absent-bg)' : d.isDiff ? 'var(--late-bg)' : undefined
                          }}
                        >
                          <td style={{ padding: '0.5rem 0.75rem' }}>
                            <div style={{ fontWeight: 600 }}>{d.calling_name}</div>
                            <div style={{ fontSize: '0.725rem', color: 'var(--text-muted)' }}>{d.admission_no}</div>
                          </td>
                          <td style={{ padding: '0.5rem 0.75rem' }}>
                            <span className="badge" style={{ textTransform: 'capitalize', background: 'var(--primary-light)', color: 'var(--primary)' }}>
                              {d.localStatus || 'unmarked'}
                            </span>
                            {d.localRemarks && <div style={{ fontSize: '0.725rem', color: 'var(--text-muted)' }}>{d.localRemarks}</div>}
                          </td>
                          <td style={{ padding: '0.5rem 0.75rem' }}>
                            <span className="badge" style={{ textTransform: 'capitalize', background: 'var(--present-bg)', color: 'var(--present)' }}>
                              {d.serverStatus || 'unmarked'}
                            </span>
                            {d.serverRemarks && <div style={{ fontSize: '0.725rem', color: 'var(--text-muted)' }}>{d.serverRemarks}</div>}
                            {d.serverChangedAgain && (
                              <div style={{ fontSize: '0.7rem', color: '#dc2626', fontWeight: 600, marginTop: '0.2rem' }}>
                                ⚠️ Server Changed Again
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '0.5rem 0.75rem', textAlign: 'center' }}>
                            {d.isDiff ? (
                              <div style={{ display: 'inline-flex', gap: '0.25rem', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-sm)', padding: '0.15rem' }}>
                                <button
                                  type="button"
                                  onClick={() => handleToggleStaleChoice(d.student_id, 'server')}
                                  className="btn btn-sm"
                                  style={{
                                    padding: '0.2rem 0.45rem',
                                    fontSize: '0.725rem',
                                    background: d.chosen === 'server' ? '#166534' : 'transparent',
                                    color: d.chosen === 'server' ? '#ffffff' : 'inherit',
                                    border: 'none',
                                    fontWeight: d.chosen === 'server' ? 700 : 400
                                  }}
                                >
                                  Keep Server
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleToggleStaleChoice(d.student_id, 'local')}
                                  className="btn btn-sm"
                                  style={{
                                    padding: '0.2rem 0.45rem',
                                    fontSize: '0.725rem',
                                    background: d.chosen === 'local' ? '#4f46e5' : 'transparent',
                                    color: d.chosen === 'local' ? '#ffffff' : 'inherit',
                                    border: 'none',
                                    fontWeight: d.chosen === 'local' ? 700 : 400
                                  }}
                                >
                                  Keep Stale
                                </button>
                              </div>
                            ) : (
                              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>✓ Match</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ fontSize: '0.775rem', color: 'var(--text-muted)' }}>
                    Mode: <strong>{activeStaleReview.targetMode.toUpperCase()}</strong> | Reconciling at Rev {activeStaleReview.freshSession.serverRevision}
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button
                      type="button"
                      onClick={() => handleDiscardStale(activeStaleReview.item.clientMutationId)}
                      className="btn btn-secondary"
                      style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem', color: '#dc2626' }}
                    >
                      <Trash2 size={13} style={{ marginRight: '0.35rem' }} />
                      Discard Draft
                    </button>
                    <button
                      type="button"
                      onClick={handleApplyStaleReconciliation}
                      disabled={activeStaleReview.saving}
                      className="btn btn-primary"
                      style={{ padding: '0.35rem 0.85rem', fontSize: '0.8rem' }}
                    >
                      <CheckCircle size={13} style={{ marginRight: '0.35rem' }} />
                      {activeStaleReview.saving ? 'Saving...' : 'Confirm & Apply Reconciled Register'}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              // -------------------------------------------------------------
              // LIST VIEW: All Aged Offline Queue Items
              // -------------------------------------------------------------
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    <AlertTriangle size={24} color="#4f46e5" />
                    <h3 style={{ fontSize: '1.2rem', fontWeight: 800, margin: 0, color: 'var(--primary)' }}>
                      {conflictedCount ? 'Offline Attendance Conflict Review' : 'Aged Offline Attendance Review (7-Day Retention Expiry)'}
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowStaleModal(false)}
                    className="btn btn-icon"
                    style={{ padding: '0.25rem', border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-muted)' }}
                  >
                    <X size={20} />
                  </button>
                </div>

                <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '1rem', lineHeight: 1.4 }}>
                  In accordance with institutional policy <strong>KCC-POL-004</strong>, offline mutations older than 7 days require deliberate re-verification by the recording teacher before synchronization is allowed.
                </p>

                {staleError && (
                  <div style={{ background: 'var(--absent-bg)', color: 'var(--absent)', border: '1px solid var(--absent-border)', padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', fontSize: '0.825rem', marginBottom: '0.75rem' }}>
                    ⚠️ {staleError}
                  </div>
                )}

                <div style={{ flex: 1, overflowY: 'auto', marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {reviewItems.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--text-muted)' }}>
                      All aged items have been reconciled or removed.
                    </div>
                  ) : (
                    reviewItems.map((item) => (
                      <div
                        key={item.clientMutationId}
                        style={{
                          border: '1px solid var(--border-color)',
                          borderRadius: 'var(--radius-md)',
                          padding: '1rem',
                          background: 'var(--bg-subtle)'
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                          <div>
                            <strong>{item.className || `Class ID ${item.classId}`}</strong> — Date: <strong>{item.date}</strong>
                            <div style={{ fontSize: '0.775rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                              Recorded on: {new Date(item.originalTimestamp || item.timestamp).toLocaleString()} ({item.records?.length || 0} students, {item.mode} mode)
                            </div>
                          </div>
                          <span className="badge" style={{ background: 'var(--primary-light)', color: 'var(--primary)', fontSize: '0.725rem' }}>
                            Author: {currentUser.username}
                          </span>
                        </div>

                        <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '0.75rem' }}>
                          <button
                            type="button"
                            onClick={() => handleDiscardStale(item.clientMutationId)}
                            className="btn btn-secondary"
                            style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem', color: '#dc2626' }}
                          >
                            <Trash2 size={13} style={{ marginRight: '0.35rem' }} />
                            Discard
                          </button>

                          <button
                            type="button"
                            onClick={() => handleStartStaleReview(item)}
                            disabled={!isOnline || reauthorizingId === item.clientMutationId}
                            className="btn btn-primary"
                            style={{ padding: '0.35rem 0.85rem', fontSize: '0.8rem' }}
                          >
                            <CheckCircle size={13} style={{ marginRight: '0.35rem' }} />
                            {reauthorizingId === item.clientMutationId ? 'Loading Session...' : 'Review & Reconcile'}
                          </button>
                        </div>
                      </div>
                    ))
                  )}

                  {quarantinedItems.length > 0 && (
                    <div style={{ marginTop: '0.75rem', borderTop: '1px solid var(--border-color)', paddingTop: '0.75rem' }}>
                      {isAdmin ? (
                        <>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.35rem' }}>
                            <h5 style={{ margin: 0, color: '#b45309', display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.875rem', fontWeight: 700 }}>
                              <AlertTriangle size={15} />
                              Administrator Quarantine Recovery & Disposal ({quarantinedItems.length})
                            </h5>
                            <span className="badge" style={{ background: 'var(--late-bg)', color: 'var(--late)', fontSize: '0.7rem', fontWeight: 700 }}>
                              Admin Authorized
                            </span>
                          </div>
                          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.6rem', lineHeight: 1.35 }}>
                            Preserved from legacy storage ({quarantinedItems.filter((q) => q.source === 'localstorage_v1_fallback').length} from localStorage fallback). Only administrators can export or permanently delete these records. These browser actions create no server audit entry.
                          </p>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                            {quarantinedItems.map((q) => (
                              <div
                                key={q.id}
                                style={{
                                  background: 'var(--late-bg)',
                                  border: '1px solid var(--late-border)',
                                  borderRadius: 'var(--radius-sm)',
                                  padding: '0.6rem 0.75rem',
                                  fontSize: '0.775rem'
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                  <div>
                                    <strong>ID: {q.id}</strong> — Source:{' '}
                                    <em>{q.source === 'localstorage_v1_fallback' ? 'Legacy LocalStorage Fallback' : 'Legacy IndexedDB v1'}</em>
                                    <div style={{ color: 'var(--text-muted)', fontSize: '0.725rem', marginTop: '0.15rem' }}>{q.reason}</div>
                                  </div>
                                  <div style={{ display: 'flex', gap: '0.35rem' }}>
                                    <button
                                      type="button"
                                      onClick={() => handleExportQuarantined(q)}
                                      className="btn btn-secondary btn-sm"
                                      style={{ fontSize: '0.725rem', padding: '0.2rem 0.5rem' }}
                                      title="Export unverified JSON data"
                                    >
                                      Export JSON
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDiscardQuarantined(q.id)}
                                      className="btn btn-secondary btn-sm"
                                      style={{ fontSize: '0.725rem', padding: '0.2rem 0.5rem', color: '#dc2626' }}
                                      title="Permanently discard quarantined record from this browser"
                                    >
                                      Discard
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      ) : (
                        <div style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-sm)', padding: '0.75rem' }}>
                          <h5 style={{ margin: '0 0 0.25rem 0', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', fontWeight: 700 }}>
                            <AlertTriangle size={15} color="var(--text-muted)" />
                            Device Quarantine Notice ({quarantinedItems.length} legacy unassigned record{quarantinedItems.length > 1 ? 's' : ''})
                          </h5>
                          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: 0, lineHeight: 1.4 }}>
                            <strong>Pupil Data Protection Safeguard:</strong> This workstation holds {quarantinedItems.length} quarantined legacy record(s) from earlier application versions with unverified authorship. In accordance with KCC Student Data Protection Policy, class teachers may not inspect, export raw JSON, or delete unverified pupil records. Please contact a System Administrator to perform authorized recovery or data disposal.
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    onClick={() => setShowStaleModal(false)}
                    className="btn btn-secondary"
                    style={{ padding: '0.45rem 1rem' }}
                  >
                    Close
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <ConfirmModal
        opened={Boolean(confirmState)}
        onClose={() => setConfirmState(null)}
        onConfirm={async () => {
          if (!confirmState) return;
          await confirmState.onConfirm();
          setConfirmState(null);
        }}
        title={confirmState?.title || 'Confirm Action'}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        confirmColor={confirmState?.confirmColor || 'refinedBlue'}
        icon={<AlertTriangle size={18} color="#d97706" />}
        zIndex={10000}
      />
    </>
  );
};
