import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  X,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  RotateCcw,
  Save,
  Send,
  AlertTriangle,
  Users,
  Edit3,
  List,
  Calendar,
  WifiOff,
  ArrowLeft,
  LayoutList,
  ClipboardCheck
} from 'lucide-react';
import {
  Alert,
  Title,
  Text,
  Badge,
  Button,
  ScrollArea,
  Stack,
  Box
} from '@mantine/core';
import { api, getAuthToken, HttpError } from '../api/client';
import { PREDEFINED_ABSENCE_REASONS } from '../constants/attendance';
import {
  cacheClassRoster,
  clearCachedRostersForUser,
  getCachedClassRoster,
  invalidateRosterAccess,
  listCachedAttendanceClasses,
  queueOfflineAttendance,
  OfflineAttendanceMutation,
  watchRosterAccess
} from '../api/offlineQueue';
import { getColomboCivilDate } from '../utils/dateUtils';
import { canUserManageClassAttendance, isUserAdmin } from '../utils/authUtils';
import { useToast } from '../ui/useToast';
import { LoadingState, EmptyState } from '../ui/mantine';
import './mobileSequentialAttendance.css';
import { UnsubmittedAttendanceModal } from '../components/UnsubmittedAttendanceModal';
import { CalendarOverrideBanner } from '../components/CalendarOverrideBanner';

interface Props {
  user: any;
  onNavigate?: (tab: string) => void;
  registerNavGuard?: (guard: ((targetTab: string) => boolean) | null) => void;
  initialClassId?: number;
  initialDate?: string;
  onSwitchToTableMode?: () => void;
  onBackToClasses?: () => void;
  onAttendanceSaved?: (classId: number, status: 'draft' | 'submitted', summary: any) => void;
}



export const MobileSequentialAttendance: React.FC<Props> = ({
  user,
  onNavigate,
  registerNavGuard,
  initialClassId,
  initialDate,
  onSwitchToTableMode,
  onBackToClasses,
  onAttendanceSaved
}) => {
  const { showSuccess, showError, showWarning } = useToast();

  // 1. Class & Date Selection
  const [classes, setClasses] = useState<any[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<number | null>(initialClassId || null);
  const [selectedDate, setSelectedDate] = useState<string>(initialDate || getColomboCivilDate());

  // 2. Roster & Session State
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [students, setStudents] = useState<any[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);

  // Unsubmitted Attendance Interception Modal State
  const [initialAttendanceSnapshot, setInitialAttendanceSnapshot] = useState<string>('');
  const isBypassingGuardRef = React.useRef<boolean>(false);
  const [leaveModalOpen, setLeaveModalOpen] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);

  // Attendance Map: studentId -> { status: string; remarks: string }
  const [attendanceMap, setAttendanceMap] = useState<Record<number, { status: string; remarks: string }>>({});
  const [existingSession, setExistingSession] = useState<any | null>(null);
  const [serverRevision, setServerRevision] = useState<number>(0);
  const [rosterFingerprint, setRosterFingerprint] = useState<string>('');
  const [loadedContext, setLoadedContext] = useState('');
  const rosterRequest = React.useRef(0);
  const [serverCanManage, setServerCanManage] = useState<boolean>();
  const cancelRosterRequest = useCallback(() => { rosterRequest.current++; }, []);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [calendarOverride, setCalendarOverride] = useState<any | null>(null);

  // 3. View Mode: 'card' (sequential roll-call) | 'summary' (review & submit)
  const [viewMode, setViewMode] = useState<'card' | 'summary'>('card');

  // 4. Jump Drawer / Roster List State
  const [jumpDrawerOpen, setJumpDrawerOpen] = useState(false);

  // 5. Absence Reason Modal State (strictly ONE reason selectable)
  const [absenceModalOpen, setAbsenceModalOpen] = useState(false);
  const [activeStudentForAbsence, setActiveStudentForAbsence] = useState<any | null>(null);
  const [selectedReason, setSelectedReason] = useState<string | null>(null);
  const [customReason, setCustomReason] = useState<string>('');

  // Online / Offline Listeners
  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const loadClasses = useCallback(async () => {
    try {
      const res = await api.getClasses().catch(async error => {
        if (!(error instanceof TypeError)) throw error;
        return { classes: await listCachedAttendanceClasses(user.id) };
      });
      let available = res.classes || [];

      // If teacher, prioritize assigned classes
      if (user.role === 'teacher' && user.assignedClassIds?.length > 0) {
        const filtered = available.filter((c: any) => user.assignedClassIds.includes(c.id));
        if (filtered.length > 0) available = filtered;
      }

      setClasses(available);

      // If teacher has only 1 class or no class currently selected
      if (available.length > 0) {
        setSelectedClassId((prev) => available.some((entry: any) => entry.id === prev) ? prev : available[0].id);
      }
    } catch (err) {
      console.error('Failed to load classes:', err);
    }
  }, [user.id, user.role, user.assignedClassIds]);

  const selectedAcademicYearId = classes.find(entry => entry.id === selectedClassId)?.academic_year_id;
  const rosterContext = `${user.id}:${selectedAcademicYearId}:${selectedClassId}:${selectedDate}`;
  const rosterReady = loadedContext === rosterContext && Boolean(rosterFingerprint);

  const loadAttendanceSession = useCallback(async (classId: number, dateStr: string, yearId: number, requireOnline = false) => {
    const request = ++rosterRequest.current;
    const token = getAuthToken();
    const isCurrent = () => request === rosterRequest.current && token === getAuthToken();
    setLoading(true);
    setLoadedContext('');
    setStudents([]);
    setAttendanceMap({});
    setExistingSession(null);
    setServerCanManage(undefined);
    setServerRevision(0);
    setRosterFingerprint('');
    setInitialAttendanceSnapshot('');
    setCurrentIndex(0);
    setViewMode('card');
    setAbsenceModalOpen(false);
    setJumpDrawerOpen(false);
    const showRoster = (roster: any[], revision: number, fingerprint: string, session: any) => {
      const map = Object.fromEntries(roster.filter(student => student.attendance_status).map(student => [
        student.student_id, { status: student.attendance_status, remarks: student.attendance_remarks || '' }
      ]));
      setStudents(roster);
      setAttendanceMap(map);
      setInitialAttendanceSnapshot(JSON.stringify(map));
      setExistingSession(session);
      setServerRevision(revision);
      setRosterFingerprint(fingerprint);
      setLoadedContext(`${user.id}:${yearId}:${classId}:${dateStr}`);
    };
    try {
      if (requireOnline || navigator.onLine) {
        try {
          const res = await api.getAttendanceSession(classId, dateStr);
          if (!isCurrent()) return;
          if (!Array.isArray(res.students)) throw new Error('The server returned an unreadable roster.');
          showRoster(res.students, res.serverRevision, res.rosterFingerprint, res.session);
          setServerCanManage(res.canManageAttendance);
          void cacheClassRoster(user.id, yearId, classId, dateStr, res.serverRevision, res.rosterFingerprint,
            res.students, res.className || res.session?.class_name, res.session, res.canManageAttendance).catch(console.warn);
          return;
        } catch (err) {
          if (requireOnline || !(err instanceof TypeError)) throw err;
        }
      }
      if (!isCurrent()) return;
      const cached = await getCachedClassRoster(user.id, yearId, classId, dateStr);
      if (!isCurrent()) return;
      if (cached) {
        showRoster(cached.students, cached.serverRevision, cached.rosterFingerprint, cached.session ?? null);
        setServerCanManage(cached.canManageAttendance);
        showWarning('Offline Mode: Loaded cached class roster.');
      } else {
        showError('Offline: No cached class roster available for this date.');
      }
    } catch (err: any) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        if (err.status === 403 && !requireOnline && isCurrent()) invalidateRosterAccess(user.id, classId, token);
        else if (isCurrent()) await clearCachedRostersForUser(user.id, classId);
      }
      if (isCurrent()) showError(err.message || 'Failed to load class attendance.');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [user.id, showError, showWarning]);

  useEffect(() => watchRosterAccess(user.id, (classId) => {
    if (classId === selectedClassId && selectedAcademicYearId) {
      void loadAttendanceSession(classId, selectedDate, selectedAcademicYearId, true);
    }
  }), [user.id, selectedClassId, selectedDate, selectedAcademicYearId, loadAttendanceSession]);

  // Load Classes
  useEffect(() => {
    const timer = setTimeout(() => {
      void loadClasses();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadClasses]);

  // Load Session whenever class or date changes
  useEffect(() => {
    if (selectedClassId && selectedDate && selectedAcademicYearId) {
      const timer = setTimeout(() => {
        void loadAttendanceSession(selectedClassId, selectedDate, selectedAcademicYearId);
      }, 0);
      return () => {
        clearTimeout(timer);
        cancelRosterRequest();
      };
    }
  }, [selectedClassId, selectedDate, selectedAcademicYearId, loadAttendanceSession, cancelRosterRequest]);

  useEffect(() => {
    let cancelled = false;
    api.getSchoolCalendarDate(selectedDate)
      .then((res) => {
        if (!cancelled) {
          setCalendarOverride(res?.override || res?.context?.calendarOverride || null);
        }
      })
      .catch(() => {
        if (!cancelled) setCalendarOverride(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDate]);

  // Current Student & Metrics
  const currentStudent = (rosterReady && students[currentIndex]) || null;
  const currentRecord = currentStudent ? attendanceMap[currentStudent.student_id] : null;

  const counts = useMemo(() => {
    let present = 0;
    let absent = 0;
    let late = 0;
    let unrecorded = 0;

    students.forEach((st) => {
      if (st.is_currently_enrolled === 0) return;
      const rec = attendanceMap[st.student_id];
      if (!rec || !rec.status) unrecorded++;
      else if (rec.status === 'present') present++;
      else if (rec.status === 'absent') absent++;
      else if (rec.status === 'late') late++;
    });

    const total = students.filter(st => st.is_currently_enrolled !== 0).length;
    const recorded = total - unrecorded;
    const rate = total > 0 ? Math.round(((present + late) / total) * 100) : 0;

    return { total, present, absent, unrecorded, recorded, rate };
  }, [students, attendanceMap]);

  const isDirty = useMemo(() => {
    if (!initialAttendanceSnapshot) return false;
    return JSON.stringify(attendanceMap) !== initialAttendanceSnapshot;
  }, [attendanceMap, initialAttendanceSnapshot]);

  const selectedClass = useMemo(
    () => classes.find((c) => Number(c.id) === Number(selectedClassId)) || null,
    [classes, selectedClassId]
  );

  const isPastDateLockedForTeacher = useMemo(
    () => selectedDate < getColomboCivilDate() && !isUserAdmin(user),
    [selectedDate, user]
  );

  const canManageSelectedClass = useMemo(
    () => (serverCanManage ?? canUserManageClassAttendance(user, selectedClassId, selectedDate)) && !isPastDateLockedForTeacher,
    [user, selectedClassId, selectedDate, serverCanManage, isPastDateLockedForTeacher]
  );

  const isUnsubmitted = useMemo(() => {
    return rosterReady && canManageSelectedClass && isDirty;
  }, [rosterReady, canManageSelectedClass, isDirty]);

  // Attempt Leave interceptor
  const handleAttemptLeave = (action: () => void) => {
    if (isUnsubmitted) {
      setPendingLeaveAction(() => action);
      setLeaveModalOpen(true);
    } else {
      action();
    }
  };

  // Global Navigation Guard for tab changes
  useEffect(() => {
    if (!registerNavGuard) return;
    registerNavGuard((targetTab: string) => {
      if (isBypassingGuardRef.current) return true;
      if (isUnsubmitted) {
        setPendingLeaveAction(() => () => {
          isBypassingGuardRef.current = true;
          onNavigate?.(targetTab);
        });
        setLeaveModalOpen(true);
        return false;
      }
      return true;
    });
    return () => registerNavGuard(null);
  }, [registerNavGuard, isUnsubmitted, onNavigate]);

  // Window unload / refresh guard
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isUnsubmitted) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isUnsubmitted]);

  // Modal leave actions
  const handleSubmitAndLeave = async () => {
    const success = await handleSaveAttendance('submitted');
    if (success) {
      setLeaveModalOpen(false);
      if (pendingLeaveAction) {
        const act = pendingLeaveAction;
        setPendingLeaveAction(null);
        act();
      } else {
        onBackToClasses?.();
      }
    }
  };

  const handleSaveDraftAndLeave = async () => {
    const success = await handleSaveAttendance('draft');
    if (success) {
      setLeaveModalOpen(false);
      if (pendingLeaveAction) {
        const act = pendingLeaveAction;
        setPendingLeaveAction(null);
        act();
      }
    }
  };

  const handleDiscardAndLeave = () => {
    setLeaveModalOpen(false);
    if (pendingLeaveAction) {
      const act = pendingLeaveAction;
      setPendingLeaveAction(null);
      act();
    }
  };

  const handleStayOnRegister = () => {
    setLeaveModalOpen(false);
    setPendingLeaveAction(null);
  };

  const handleSwitchToTable = async () => {
    if (saving) return;
    if (isDirty) {
      if (existingSession?.status === 'submitted') {
        showWarning('Submit your corrections before switching to Table view.');
        return;
      }
      if (!await handleSaveAttendance('draft')) return;
    }
    onSwitchToTableMode?.();
  };

  // Actions: PRESENT & ABSENT with instant auto-advance
  const handleMarkPresent = useCallback(() => {
    if (!currentStudent || !canManageSelectedClass) return;

    setAttendanceMap((prev) => ({
      ...prev,
      [currentStudent.student_id]: {
        status: 'present',
        remarks: ''
      }
    }));

    // Auto-advance
    if (currentIndex < students.length - 1) {
      setCurrentIndex((prev) => prev + 1);
    } else {
      setViewMode('summary');
    }
  }, [currentStudent, canManageSelectedClass, currentIndex, students.length]);

  // Open Absence Reason Modal (Pre-populate with student's current reason if any)
  const handleOpenAbsentModal = useCallback((student: any) => {
    if (!canManageSelectedClass) return;
    setActiveStudentForAbsence(student);

    const rec = attendanceMap[student.student_id];
    if (rec && rec.remarks) {
      const matched = PREDEFINED_ABSENCE_REASONS.find((r) =>
        rec.remarks.startsWith(r.label)
      );
      if (matched) {
        setSelectedReason(matched.label);
        const remainder = rec.remarks.replace(matched.label, '').replace(/^ - /, '').trim();
        setCustomReason(remainder);
      } else {
        setSelectedReason(null);
        setCustomReason(rec.remarks);
      }
    } else {
      setSelectedReason(null);
      setCustomReason('');
    }

    setAbsenceModalOpen(true);
  }, [attendanceMap, canManageSelectedClass]);

  // Strictly single-selection toggle: clicking reason selects ONLY that reason; clicking it again deselects
  const handleToggleReason = (reasonLabel: string) => {
    setSelectedReason((prev) => (prev === reasonLabel ? null : reasonLabel));
  };

  const handleConfirmAbsent = () => {
    if (!activeStudentForAbsence) return;

    let remarks = selectedReason || '';
    if (customReason.trim()) {
      remarks = remarks ? `${remarks} - ${customReason.trim()}` : customReason.trim();
    }

    setAttendanceMap((prev) => ({
      ...prev,
      [activeStudentForAbsence.student_id]: {
        status: 'absent',
        remarks
      }
    }));

    const isCurrent = currentStudent && activeStudentForAbsence.student_id === currentStudent.student_id;
    setAbsenceModalOpen(false);
    setActiveStudentForAbsence(null);
    setSelectedReason(null);
    setCustomReason('');

    // Advance if marking the current student on card roll-call
    if (viewMode === 'card' && isCurrent) {
      if (currentIndex < students.length - 1) {
        setCurrentIndex((prev) => prev + 1);
      } else {
        setViewMode('summary');
      }
    }
  };

  const handleSkipReason = () => {
    if (!activeStudentForAbsence) return;

    setAttendanceMap((prev) => ({
      ...prev,
      [activeStudentForAbsence.student_id]: {
        status: 'absent',
        remarks: ''
      }
    }));

    const isCurrent = currentStudent && activeStudentForAbsence.student_id === currentStudent.student_id;
    setAbsenceModalOpen(false);
    setActiveStudentForAbsence(null);
    setSelectedReason(null);
    setCustomReason('');

    // Advance if marking the current student on card roll-call
    if (viewMode === 'card' && isCurrent) {
      if (currentIndex < students.length - 1) {
        setCurrentIndex((prev) => prev + 1);
      } else {
        setViewMode('summary');
      }
    }
  };

  const handleMarkAbsent = useCallback(() => {
    if (!currentStudent || !canManageSelectedClass) return;
    handleOpenAbsentModal(currentStudent);
  }, [currentStudent, canManageSelectedClass, handleOpenAbsentModal]);

  const handleClearCurrentStatus = () => {
    if (!currentStudent || !canManageSelectedClass) return;
    setAttendanceMap((prev) => {
      const next = { ...prev };
      delete next[currentStudent.student_id];
      return next;
    });
  };

  // Save / Submit Handler - returns Promise<boolean>
  const handleSaveAttendance = async (mode: 'draft' | 'submitted'): Promise<boolean> => {
    if (!selectedClassId || !selectedAcademicYearId || !rosterReady || loading || !students.length) return false;
    if (isPastDateLockedForTeacher) {
      showError(`Teachers cannot record or modify attendance for past dates (${selectedDate}). Only today (${getColomboCivilDate()}) is editable.`);
      return false;
    }
    if (!canManageSelectedClass) {
      showError('Read-only oversight: only the assigned class teacher or an administrator can modify this register.');
      return false;
    }

    if (mode === 'submitted' && counts.unrecorded > 0) {
      showError(`Cannot finalize register. ${counts.unrecorded} student(s) remain unrecorded.`);
      return false;
    }

    const activeRecords = students
      .filter((st) => st.is_currently_enrolled !== 0 && attendanceMap[st.student_id]?.status)
      .map((st) => ({
        student_id: st.student_id,
        status: attendanceMap[st.student_id].status as any,
        remarks: attendanceMap[st.student_id].remarks || null
      }));

    const clientMutationId = crypto.randomUUID();
    const targetClass = classes.find((c) => c.id === selectedClassId);

    const mutationPayload: OfflineAttendanceMutation = {
      clientMutationId,
      schoolId: 'kcc',
      accountId: user.accountId,
      staffId: user.staffId ?? user.id,
      linkId: user.linkId,
      userId: user.id,
      academicYearId: selectedAcademicYearId,
      classId: selectedClassId,
      className: targetClass?.name,
      date: selectedDate,
      mode,
      baseRevision: serverRevision,
      rosterFingerprint,
      records: activeRecords,
      notes: existingSession?.notes || null,
      timestamp: new Date().toISOString(),
      status: 'pending'
    };

    const token = getAuthToken();
    const request = rosterRequest.current;
    setSaving(true);
    try {
      if (navigator.onLine) {
        const apiPayload = {
          classId: selectedClassId,
          date: selectedDate,
          mode,
          baseRevision: serverRevision,
          clientMutationId,
          rosterFingerprint,
          notes: existingSession?.notes || null,
          records: activeRecords
        };

        const res = await api.saveAttendanceSession(apiPayload);
        if (request !== rosterRequest.current || token !== getAuthToken()) return false;
        setServerRevision(res.revision);
        setExistingSession({
          id: res.sessionId,
          date: selectedDate,
          status: mode,
          revision: res.revision,
          notes: mutationPayload.notes
        });

        showSuccess(
          mode === 'submitted'
            ? `Final attendance register submitted (Revision ${res.revision}).`
            : `Draft saved successfully (Revision ${res.revision}).`
        );

        onAttendanceSaved?.(selectedClassId, mode, {
          class_id: selectedClassId,
          session_status: mode,
          present_count: counts.present,
          enrolled_count: students.length,
          absent_count: counts.absent
        });
      } else {
        await queueOfflineAttendance(mutationPayload);
        showWarning(
          mode === 'submitted'
            ? 'Offline: Final register queued on device for auto-sync.'
            : 'Offline: Draft queued on device.'
        );
      }
      setInitialAttendanceSnapshot(JSON.stringify(attendanceMap));
      return true;
    } catch (err: any) {
      console.error('Save attendance error:', err);
      if (err instanceof HttpError) {
        if (err.status === 403) invalidateRosterAccess(user.id, selectedClassId, token);
        if (err.status === 409) {
          showError('Conflict: The attendance register was updated by another user. Please refresh.');
        } else {
          showError(`Submission Error (${err.status}): ${err.message}`);
        }
      } else {
        await queueOfflineAttendance(mutationPayload);
        showWarning('Network failure: Saved to offline browser queue.');
        setInitialAttendanceSnapshot(JSON.stringify(attendanceMap));
        return true;
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const progressPercent = students.length > 0 ? (counts.recorded / students.length) * 100 : 0;

  const formatDisplayDate = (isoDate: string) => {
    if (!isoDate) return '';
    const parts = isoDate.split('-');
    if (parts.length !== 3) return isoDate;
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[parseInt(parts[1], 10) - 1] || parts[1];
    return `${parseInt(parts[2], 10)} ${month} ${parts[0]}`;
  };

  // Keyboard Navigation for fast roll-call
  useEffect(() => {
    if (viewMode !== 'card' || jumpDrawerOpen || absenceModalOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) {
        return;
      }

      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        handleMarkPresent();
      } else if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        handleMarkAbsent();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCurrentIndex((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (currentIndex < students.length - 1) {
          setCurrentIndex((prev) => prev + 1);
        } else {
          setViewMode('summary');
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [viewMode, jumpDrawerOpen, absenceModalOpen, handleMarkPresent, handleMarkAbsent, students.length, currentIndex]);

  return (
    <div className="msa-container" role="region" aria-label="Mobile Sequential Attendance">
      {/* 1. Compact Mobile Header */}
      <header className="msa-mobile-header">
        {/* Navigation & Tools Bar */}
        <div className="msa-header-top-row">
          {onBackToClasses && (
            <button
              type="button"
              className="msa-back-btn"
              onClick={() => handleAttemptLeave(() => onBackToClasses())}
              title="Return to classes"
            >
              <ArrowLeft size={15} />
              <span>Classes</span>
            </button>
          )}

          <div className="msa-header-tools">
            {onSwitchToTableMode && (
              <button
                type="button"
                className="msa-tool-btn"
                onClick={handleSwitchToTable}
                title="Switch to Table Register"
              >
                <LayoutList size={14} />
                <span>Table</span>
              </button>
            )}
          </div>
        </div>

        {/* Identity & Status Row */}
        <div className="msa-header-identity-row">
          <div className="msa-class-title-block">
            <div className="msa-class-dropdown-wrap">
              <span className="msa-class-current-text">
                {selectedClass?.name || 'Select Class'}
              </span>
              <ChevronDown size={15} className="msa-class-chevron" />
              <select
                id="msa-class-select"
                aria-label="Select Class"
                className="msa-class-native-select"
                value={selectedClassId || ''}
                onChange={(e) => {
                  const nextId = Number(e.target.value);
                  if (nextId === selectedClassId) return;
                  handleAttemptLeave(() => setSelectedClassId(nextId));
                }}
              >
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="msa-header-status-block">
            {isOffline && (
              <span className="msa-status-badge msa-badge--offline">
                <WifiOff size={11} /> Offline
              </span>
            )}
            <span
              className={`msa-status-badge ${
                existingSession?.status === 'submitted'
                  ? 'msa-badge--completed'
                  : existingSession?.status === 'draft'
                  ? 'msa-badge--draft'
                  : counts.recorded > 0
                  ? 'msa-badge--progress'
                  : 'msa-badge--not-recorded'
              }`}
            >
              {existingSession?.status === 'submitted'
                ? `FINALIZED (REV ${serverRevision})`
                : existingSession?.status === 'draft'
                ? `DRAFT (REV ${serverRevision})`
                : counts.recorded > 0
                ? 'IN PROGRESS'
                : 'NOT RECORDED'}
            </span>
          </div>
        </div>

        {/* Date & Summary Row */}
        <div className="msa-header-date-row">
          <label className="msa-date-pill-wrapper" title="Tap to change attendance date">
            <Calendar size={13} className="msa-calendar-icon" />
            <span className="msa-formatted-date">{formatDisplayDate(selectedDate)}</span>
            <input
              type="date"
              className="msa-mobile-date-input"
              value={selectedDate}
              onChange={(e) => {
                const nextDate = e.target.value;
                if (!nextDate || nextDate === selectedDate) return;
                if (nextDate > getColomboCivilDate()) return;
                handleAttemptLeave(() => setSelectedDate(nextDate));
              }}
              max={getColomboCivilDate()}
              aria-label="Attendance Date"
            />
          </label>

          {students.length > 0 && (
            <button
              type="button"
              className={`msa-tool-btn msa-tool-btn--summary ${viewMode === 'summary' ? 'active' : ''}`}
              onClick={() => setViewMode((prev) => (prev === 'summary' ? 'card' : 'summary'))}
              aria-label={viewMode === 'summary' ? 'Switch to Cards View' : 'View Attendance Summary'}
              aria-pressed={viewMode === 'summary'}
              title={viewMode === 'summary' ? 'Switch to Cards View' : 'View Attendance Summary'}
            >
              <ClipboardCheck size={14} />
              <span>{viewMode === 'summary' ? 'Cards' : 'Summary'}</span>
            </button>
          )}
        </div>
      </header>

      {calendarOverride && (
        <Box px="md" pt="xs">
          <CalendarOverrideBanner override={calendarOverride} mode="attendance" compact />
        </Box>
      )}

      {isPastDateLockedForTeacher && (
        <Box px="md" pt="xs">
          <Alert icon={<AlertTriangle size={15} />} color="orange" variant="light" data-testid="mobile-past-attendance-locked">
            Past-date attendance ({selectedDate}) is locked for teachers. Only today ({getColomboCivilDate()}) can be marked.
          </Alert>
        </Box>
      )}

      {/* 2. Main Content: Sequential Card Mode vs Summary Review Mode */}
      {loading ? (
        <LoadingState message={`Loading class roster for ${selectedClass?.name || 'class'}...`} minHeight={240} />
      ) : students.length === 0 ? (
        <EmptyState
          icon={<Users size={36} />}
          title="No Enrolled Students Found"
          description="There are no active pupils enrolled in this class for the selected academic year."
        />
      ) : viewMode === 'card' ? (
        /* Sequential Card Mode */
        <main className="msa-card-stage">
          {/* Progress Section */}
          <div className="msa-progress-section">
            <div className="msa-progress-meta">
              <span className="msa-progress-step">
                STUDENT {String(currentIndex + 1).padStart(2, '0')} OF {String(students.length).padStart(2, '0')}
              </span>
              <span className="msa-progress-marked">
                {counts.recorded} MARKED
              </span>
            </div>
            <div className="msa-progress-track">
              <div
                className="msa-progress-fill"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>

          {/* Student Identity Card */}
          {currentStudent && (
            <div className="msa-student-card" key={currentStudent.student_id}>
              {/* Identity Hierarchy */}
              <div className="msa-identity-block">
                <h1 className="msa-student-calling-name">
                  {currentStudent.calling_name || currentStudent.full_name}
                </h1>
                <p className="msa-student-full-name">
                  {currentStudent.full_name}
                </p>

                <div className="msa-student-identifiers">
                  <span className="msa-roll-number">
                    Roll No. {String(currentStudent.roll_number || (currentIndex + 1)).padStart(2, '0')}
                  </span>
                  <span className="msa-id-divider">&bull;</span>
                  <span className="msa-admission-number">
                    Index {currentStudent.admission_no}
                  </span>
                </div>
              </div>

              {/* Status feedback badge if marked */}
              {currentRecord?.status && (
                <div className="msa-current-status-banner">
                  <div className="msa-status-banner-header">
                    <span className={`msa-marked-pill msa-marked-pill--${currentRecord.status}`}>
                      {currentRecord.status === 'present' ? '✓ MARKED PRESENT' : `MARKED ${currentRecord.status.toUpperCase()}`}
                    </span>
                    <div className="msa-status-action-btns">
                      {canManageSelectedClass && currentRecord.status === 'absent' && (
                        <button
                          type="button"
                          className="msa-mini-action-btn msa-mini-action-btn--reason"
                          onClick={() => handleOpenAbsentModal(currentStudent)}
                          title="Edit absence reason"
                        >
                          <Edit3 size={12} />
                          <span>Reason</span>
                        </button>
                      )}
                      {canManageSelectedClass && (
                        <button
                          type="button"
                          className="msa-mini-action-btn msa-mini-action-btn--clear"
                          onClick={handleClearCurrentStatus}
                          title="Clear attendance mark"
                        >
                          <RotateCcw size={12} />
                          <span>Clear</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {currentRecord.status === 'absent' && (
                    <div
                      className="msa-status-reason-row"
                      onClick={() => handleOpenAbsentModal(currentStudent)}
                      title="Tap to change absence reason"
                      role="button"
                      tabIndex={0}
                    >
                      <span className="msa-reason-label">Reason:</span>
                      <span
                        className={`msa-reason-value ${
                          !currentRecord.remarks ? 'msa-reason-value--empty' : ''
                        }`}
                      >
                        {currentRecord.remarks || 'No reason specified (tap to add)'}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {canManageSelectedClass && currentStudent.is_currently_enrolled !== 0 ? (
                <>
                  <div className="msa-action-buttons-stack">
                    <button
                      type="button"
                      className={`msa-action-btn msa-action-btn--present ${
                        currentRecord?.status === 'present' ? 'active' : ''
                      }`}
                      onClick={handleMarkPresent}
                      aria-label={`Mark ${currentStudent.calling_name || 'student'} Present`}
                    >
                      <div className="msa-action-icon-circle">
                        <Check size={26} strokeWidth={3} />
                      </div>
                      <div className="msa-action-content">
                        <span className="msa-action-title">PRESENT</span>
                        <span className="msa-action-subtitle">Tap to mark present</span>
                      </div>
                    </button>

                    <button
                      type="button"
                      className={`msa-action-btn msa-action-btn--absent ${
                        currentRecord?.status === 'absent' ? 'active' : ''
                      }`}
                      onClick={handleMarkAbsent}
                      aria-label={`Mark ${currentStudent.calling_name || 'student'} Absent`}
                    >
                      <div className="msa-action-icon-circle">
                        <X size={26} strokeWidth={3} />
                      </div>
                      <div className="msa-action-content">
                        <span className="msa-action-title">ABSENT</span>
                        <span className="msa-action-subtitle">Tap to mark absent</span>
                      </div>
                    </button>
                  </div>
                  <div className="msa-secondary-actions">
                    {(['late', 'excused'] as const).map(status => (
                      <Button
                        key={status}
                        variant={currentRecord?.status === status ? 'filled' : 'default'}
                        className="msa-secondary-btn"
                        aria-pressed={currentRecord?.status === status}
                        onClick={() => {
                          setAttendanceMap(previous => ({
                            ...previous,
                            [currentStudent.student_id]: { status, remarks: previous[currentStudent.student_id]?.remarks || '' }
                          }));
                          if (currentIndex < students.length - 1) setCurrentIndex(currentIndex + 1);
                        }}
                      >
                        {status === 'late' ? 'Late' : 'Excused'}
                      </Button>
                    ))}
                  </div>
                </>
              ) : (
                <Box mt="sm" p="sm" style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-color)', borderRadius: '8px', textAlign: 'center' }}>
                  <Text size="xs" fw={600} c="dimmed">
                    Read-Only Oversight View — Use arrows below to review pupils
                  </Text>
                </Box>
              )}
            </div>
          )}

          {/* Bottom Navigation */}
          <div className="msa-bottom-controls">
            <div className="msa-stepper-row">
              <button
                type="button"
                className="msa-step-btn msa-step-btn--prev"
                disabled={currentIndex === 0}
                onClick={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
                aria-label="Previous Student"
              >
                <ChevronLeft size={18} />
                <span>Previous</span>
              </button>

              <button
                type="button"
                className="msa-step-btn msa-step-btn--roster"
                onClick={() => setJumpDrawerOpen(true)}
                aria-label="View Student Roster"
              >
                <List size={16} />
                <span>Roster</span>
              </button>

              <button
                type="button"
                className="msa-step-btn msa-step-btn--next"
                disabled={currentIndex >= students.length - 1}
                onClick={() => setCurrentIndex((prev) => Math.min(students.length - 1, prev + 1))}
                aria-label="Next Student"
              >
                <span>Next</span>
                <ChevronRight size={18} />
              </button>
            </div>
          </div>
        </main>
      ) : (
        /* Summary Review Mode */
        <main className="msa-summary-stage">
          <div className="msa-summary-card">
            <div className="msa-summary-header">
              <div className="msa-summary-header-top">
                <button
                  type="button"
                  className="msa-back-btn"
                  onClick={() => setViewMode('card')}
                  title="Return to card roll-call"
                >
                  <ArrowLeft size={14} />
                  <span>Roll-Call Cards</span>
                </button>
                <span className="msa-summary-mode-badge">
                  Summary Review
                </span>
              </div>
              <div className="msa-summary-title-block">
                <h2 className="msa-summary-title">Attendance Register Summary</h2>
                <p className="msa-summary-subtitle">
                  {selectedClass?.name} &bull; {formatDisplayDate(selectedDate)}
                </p>
              </div>
            </div>

            {/* Key Metric Counters (2x2 Dedicated Mobile Grid) */}
            <div className="msa-summary-metrics-grid">
              <div className="msa-summary-metric-card msa-metric-card--present">
                <span className="msa-metric-label">Present</span>
                <span className="msa-metric-value">{counts.present}</span>
              </div>

              <div className="msa-summary-metric-card msa-metric-card--absent">
                <span className="msa-metric-label">Absent</span>
                <span className="msa-metric-value">{counts.absent}</span>
              </div>

              <div className="msa-summary-metric-card msa-metric-card--unrecorded">
                <span className="msa-metric-label">Unrecorded</span>
                <span className="msa-metric-value">{counts.unrecorded}</span>
              </div>

              <div className="msa-summary-metric-card msa-metric-card--rate">
                <span className="msa-metric-label">Attendance Rate</span>
                <span className="msa-metric-value">{counts.rate}%</span>
              </div>
            </div>

            {/* Absence Breakdown List */}
            <Box mt="lg">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <h3 className="msa-summary-section-title">Absent Students ({counts.absent})</h3>
                <Badge color="red" variant="light" size="sm">
                  {counts.absent} Absent
                </Badge>
              </div>

              {counts.absent === 0 ? (
                <Box p="sm" style={{ background: 'var(--present-bg)', border: '1px solid var(--present-border)', borderRadius: '8px' }}>
                  <Text size="sm" c="var(--present)" fw={600}>
                    {counts.recorded === 0 ? 'No attendance recorded yet.' : 'No absences recorded.'}
                  </Text>
                </Box>
              ) : (
                <ScrollArea.Autosize mah={260}>
                  <Stack gap="xs">
                    {students
                      .filter((st) => attendanceMap[st.student_id]?.status === 'absent')
                      .map((st) => {
                        const rec = attendanceMap[st.student_id];
                        return (
                          <div
                            key={st.student_id}
                            className="msa-absent-item"
                            onClick={() => handleOpenAbsentModal(st)}
                            title="Click to edit absence reason"
                            role="button"
                            tabIndex={0}
                          >
                            <div className="msa-absent-student-info">
                              <span className="msa-absent-name">
                                {st.calling_name || st.full_name}
                              </span>
                              <span className="msa-absent-admission">
                                Index {st.admission_no}
                              </span>
                            </div>
                            <div className="msa-absent-reason-pill">
                              <span>{rec?.remarks ? rec.remarks : 'No reason given'}</span>
                              <Edit3 size={12} />
                            </div>
                          </div>
                        );
                      })}
                  </Stack>
                </ScrollArea.Autosize>
              )}
            </Box>

            {/* Unrecorded Alert */}
            {counts.unrecorded > 0 && (
              <Box mt="md" style={{ display: 'flex', gap: '10px', background: 'var(--late-bg)', border: '1px solid var(--late-border)', borderRadius: '8px', padding: '10px' }} role="alert">
                <AlertTriangle size={18} color="var(--late)" style={{ flexShrink: 0, marginTop: '2px' }} />
                <div>
                  <strong style={{ fontSize: '0.84rem', color: 'var(--late)' }}>{counts.unrecorded} Student(s) Unrecorded</strong>
                  <p style={{ margin: '2px 0 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    All students must have attendance marked before final register submission.
                  </p>
                </div>
              </Box>
            )}

            {/* Final Submission Bar */}
            {canManageSelectedClass ? (
              <div className="msa-final-actions-bar">
                <Button
                  variant="default"
                  size="md"
                  leftSection={<Save size={16} />}
                  onClick={() => handleSaveAttendance('draft')}
                  loading={saving}
                  disabled={!rosterReady || loading || existingSession?.status === 'submitted'}
                  className="msa-summary-action-btn"
                >
                  Save Draft
                </Button>

                <Button
                  color="blue"
                  size="md"
                  leftSection={<Send size={16} />}
                  onClick={async () => {
                    const success = await handleSaveAttendance('submitted');
                    if (success) {
                      onBackToClasses?.();
                    }
                  }}
                  loading={saving}
                  disabled={!rosterReady || loading || saving || counts.unrecorded > 0}
                  className="msa-summary-action-btn"
                >
                  Submit Register
                </Button>
              </div>
            ) : (
              <Box mt="md" p="sm" style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-color)', borderRadius: '8px', textAlign: 'center' }}>
                <Text size="xs" fw={600} c="dimmed">
                  Read-Only Oversight View — Only the assigned class teacher or an administrator can save or submit this register.
                </Text>
              </Box>
            )}
          </div>
        </main>
      )}

      {/* 3. Absence Reason Modal (Strictly ONE reason selectable) */}
      {absenceModalOpen && activeStudentForAbsence && rosterReady && createPortal(
        <div className="msa-modal-backdrop" onClick={() => setAbsenceModalOpen(false)}>
          <div
            className="msa-modal-sheet msa-modal-sheet--mobile"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="msa-modal-title"
          >
            <div className="msa-modal-header">
              <div>
                <h3 id="msa-modal-title" className="msa-modal-title">
                  Record Absence Reason
                </h3>
                <p className="msa-modal-subtitle">
                  {activeStudentForAbsence.calling_name || activeStudentForAbsence.full_name} (Index #{activeStudentForAbsence.admission_no})
                </p>
              </div>
              <button
                type="button"
                className="msa-modal-close"
                onClick={() => setAbsenceModalOpen(false)}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            <div className="msa-modal-scroll">
            {/* Predefined Reason Chips: Strictly ONE reason selectable */}
            <div className="msa-reasons-grid" role="radiogroup" aria-label="Absence reason selection">
              {PREDEFINED_ABSENCE_REASONS.map((r) => {
                const isSelected = selectedReason === r.label;
                return (
                  <button
                    key={r.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`msa-reason-chip ${isSelected ? 'selected' : ''}`}
                    onClick={() => handleToggleReason(r.label)}
                  >
                    <span className="msa-reason-icon">{r.icon}</span>
                    <span>{r.label}</span>
                    {isSelected && <Check size={16} className="msa-chip-check" />}
                  </button>
                );
              })}
            </div>

            {/* Custom Reason Input */}
            <div className="msa-custom-reason-block">
              <label htmlFor="msa-custom-reason" className="msa-input-label">
                Custom / Additional Note (Optional):
              </label>
              <input
                id="msa-custom-reason"
                type="text"
                className="msa-custom-input"
                placeholder="e.g. Hospital admission, fever, religious holiday"
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
              />
            </div>
            </div>

            {/* Modal Actions */}
            <div className="msa-modal-actions">
              <Button
                variant="default"
                size="md"
                onClick={handleSkipReason}
              >
                Skip Reason
              </Button>

              <Button
                color="red"
                size="md"
                onClick={handleConfirmAbsent}
              >
                Confirm Absent
              </Button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 4. Quick Jump Roster Drawer */}
      {jumpDrawerOpen && rosterReady && createPortal(
        <div className="msa-modal-backdrop" onClick={() => setJumpDrawerOpen(false)}>
          <aside
            className="msa-drawer"
            onClick={(e) => e.stopPropagation()}
            aria-label="Quick Roster Jump Drawer"
          >
            <div className="msa-drawer-header">
              <Title order={4} c="var(--text-main)">Class Roster ({students.length})</Title>
              <button
                type="button"
                className="msa-modal-close"
                onClick={() => setJumpDrawerOpen(false)}
                aria-label="Close Drawer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="msa-drawer-list">
              {students.map((st, idx) => {
                const rec = attendanceMap[st.student_id];
                const isSelected = idx === currentIndex;
                return (
                  <button
                    key={st.student_id}
                    type="button"
                    className={`msa-drawer-item ${isSelected ? 'current' : ''}`}
                    onClick={() => {
                      setCurrentIndex(idx);
                      setViewMode('card');
                      setJumpDrawerOpen(false);
                    }}
                  >
                    <span className="msa-drawer-roll">#{st.roll_number || (idx + 1)}</span>
                    <span className="msa-drawer-name">{st.calling_name || st.full_name}</span>
                    <span className={`msa-drawer-status-pill ${rec?.status || 'unmarked'}`}>
                      {rec?.status ? rec.status.toUpperCase() : '—'}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
        </div>,
        document.body
      )}

      {/* Unsubmitted Attendance Exit Interception Modal */}
      <UnsubmittedAttendanceModal
        opened={leaveModalOpen}
        classTitle={selectedClass ? `${selectedClass.name} · Grade ${selectedClass.grade}` : 'Selected Class'}
        dateStr={selectedDate}
        counts={counts}
        saving={saving}
        onClose={handleStayOnRegister}
        onSubmitAndLeave={handleSubmitAndLeave}
        onSaveDraftAndLeave={handleSaveDraftAndLeave}
        onDiscardAndLeave={handleDiscardAndLeave}
      />
    </div>
  );
};
