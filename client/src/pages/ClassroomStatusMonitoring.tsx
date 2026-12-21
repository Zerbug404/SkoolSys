import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Activity,
  CheckCircle2,
  XCircle,
  HelpCircle,
  AlertTriangle,
  RotateCw,
  Coffee,
  Building2,
  Smartphone,
  Moon,
  RotateCcw,
  Clock,
  CalendarDays,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Download
} from 'lucide-react';
import {
  Paper,
  Badge,
  Button,
  Group,
  Text,
  Title,
  Alert,
  Tooltip,
  Modal,
  Select,
  SegmentedControl,
  Stack
} from '@mantine/core';
import { api } from '../api/client';
import { useToast } from '../ui/useToast';
import { LoadingState, EmptyState } from '../ui/mantine';
import {
  getColomboCivilDate,
  getColomboSecondsOfDay,
  formatCountdown,
  getNextPeriodCountdown
} from '../utils/dateUtils';
import './classroomStatusMonitoring.css';

interface Props {
  user: any;
  onNavigate?: (tab: string) => void;
}

const cleanTeacherName = (name?: string | null): string => {
  if (!name) return 'No Class Teacher';
  return name
    .replace(/^DEMO ONLY:\s*/i, '')
    .replace(/\s*\(Synthetic[^)]*\)/i, '')
    .trim();
};

const shiftCivilDate = (dateStr: string, deltaDays: number): string => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
};

export const ClassroomStatusMonitoring: React.FC<Props> = ({ user, onNavigate }) => {
  const { showToast: addToast } = useToast();
  const [todayCivilDate] = useState<string>(() => getColomboCivilDate());
  const [selectedDate, setSelectedDate] = useState<string>(() => getColomboCivilDate());
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedPeriod, setSelectedPeriod] = useState<number | null>(null);
  const [isLiveConnected, setIsLiveConnected] = useState(true);
  const [lastSyncTime, setLastSyncTime] = useState<string>('');
  const [nowColomboSec, setNowColomboSec] = useState<number>(() => getColomboSecondsOfDay());

  // CSV Export Modal state
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportScope, setExportScope] = useState<'single' | 'range'>('single');
  const [exportStartDate, setExportStartDate] = useState<string>(() => shiftCivilDate(getColomboCivilDate(), -6));
  const [exportEndDate, setExportEndDate] = useState<string>(() => getColomboCivilDate());
  const [exportPeriod, setExportPeriod] = useState<string>('all');
  const [exportSectionId, setExportSectionId] = useState<string>('all');
  const [exporting, setExporting] = useState(false);

  const pollIntervalRef = useRef<any>(null);
  const isPastDate = selectedDate < todayCivilDate;

  const fetchOverview = useCallback(async (isSilent = false) => {
    if (!isSilent) setRefreshing(true);
    try {
      const res = await api.getClassroomStatusOverview(
        isPastDate ? selectedDate : undefined,
        selectedPeriod !== null ? selectedPeriod : undefined
      );
      setData(res);
      setIsLiveConnected(true);
      const now = new Date();
      setLastSyncTime(now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch (err: any) {
      setIsLiveConnected(false);
      if (!isSilent) {
        addToast({
          title: 'Connection Notice',
          message: err.message || 'Unable to fetch classroom status overview.',
          type: 'error'
        });
      }
    } finally {
      setLoading(false);
      if (!isSilent) setRefreshing(false);
    }
  }, [isPastDate, selectedDate, selectedPeriod, addToast]);

  // Initial load and period/date change fetch
  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchOverview(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchOverview]);

  // Automatic Polling (every 5 seconds while viewing today, pauses when tab hidden or browsing past dates)
  useEffect(() => {
    if (isPastDate) {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      return;
    }

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      } else {
        fetchOverview(true);
        pollIntervalRef.current = setInterval(() => fetchOverview(true), 5000);
      }
    };

    pollIntervalRef.current = setInterval(() => {
      if (!document.hidden) {
        fetchOverview(true);
      }
    }, 5000);

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [fetchOverview, isPastDate]);

  // 1-second live clock tick for next-period countdown
  useEffect(() => {
    const timer = setInterval(() => {
      setNowColomboSec(getColomboSecondsOfDay());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const context = data?.context;
  const summary = data?.summary || { total: 0, teaching: 0, notTeaching: 0, otherActivity: 0, pending: 0 };
  const unassignedClasses = data?.unassignedClasses || [];

  // Organize sections into a cohesive Bento Grid layout:
  // A/L Stream sections (Arts, Commerce, Science, Technology) first,
  // followed by Secondary Sections (Secondary 1, 2, 3)
  const sortedSections = useMemo(() => {
    const rawSections = data?.sections || [];
    return [...rawSections].sort((a: any, b: any) => {
      const aIsSec = /secondary/i.test(a.name) || (a.gradeRange && a.gradeRange.includes('6'));
      const bIsSec = /secondary/i.test(b.name) || (b.gradeRange && b.gradeRange.includes('6'));
      if (aIsSec && !bIsSec) return 1;
      if (!aIsSec && bIsSec) return -1;
      return a.name.localeCompare(b.name);
    });
  }, [data?.sections]);

  const sections = sortedSections;
  const canExportCsv =
    user?.role === 'super_admin' ||
    user?.role === 'admin' ||
    user?.role === 'section_head' ||
    sections.length > 0;

  const getBentoSpanClass = (classCount: number, sectionName: string) => {
    if (classCount >= 10 || /secondary/i.test(sectionName)) {
      return 'csm-bento-span-4';
    }
    return 'csm-bento-span-6';
  };

  const isSchoolEnded =
    context?.state === 'after_school' ||
    context?.state === 'weekend' ||
    context?.state === 'holiday' ||
    context?.state === 'exam_day';
  const livePeriodNumber = isPastDate
    ? null
    : (context?.livePeriodNumber ?? context?.autoSelectedPeriod ?? (context?.isBreak ? null : context?.periodNumber) ?? null);
  const isReviewingNonLivePeriod = selectedPeriod !== null && (livePeriodNumber === null || selectedPeriod !== livePeriodNumber);
  const isViewingLive = !isPastDate && !isReviewingNonLivePeriod;
  const isNonOperationalView = isSchoolEnded && (isViewingLive || (isPastDate && selectedPeriod === null));
  const activeSelectedPeriod = selectedPeriod ?? (isPastDate && !isSchoolEnded ? context?.periodNumber ?? null : null);

  const handleSelectDate = (nextDate: string) => {
    if (!nextDate) return;
    const clamped = nextDate > todayCivilDate ? todayCivilDate : nextDate;
    setSelectedDate(clamped);
    if (clamped >= todayCivilDate) {
      setSelectedPeriod(null);
    }
  };

  const handleOpenExportModal = () => {
    setExportScope('single');
    setExportEndDate(selectedDate);
    setExportStartDate(shiftCivilDate(selectedDate, -6));
    setExportPeriod(activeSelectedPeriod !== null ? String(activeSelectedPeriod) : 'all');
    setExportSectionId('all');
    setExportModalOpen(true);
  };

  const handleDownloadCsv = async () => {
    if (exportScope === 'range') {
      if (!exportStartDate || !exportEndDate) {
        addToast({ title: 'Validation Error', message: 'Please select both start and end dates.', type: 'error' });
        return;
      }
      if (exportStartDate > exportEndDate) {
        addToast({ title: 'Validation Error', message: 'Start date must be on or before end date.', type: 'error' });
        return;
      }
      const diffDays = Math.round(
        (Date.parse(`${exportEndDate}T12:00:00Z`) - Date.parse(`${exportStartDate}T12:00:00Z`)) / 86400000
      );
      if (diffDays > 30) {
        addToast({ title: 'Validation Error', message: 'Bulk CSV export range cannot exceed 31 days.', type: 'error' });
        return;
      }
    }

    setExporting(true);
    try {
      const { blob, filename } = await api.exportClassroomStatusCsv({
        ...(exportScope === 'range'
          ? { startDate: exportStartDate, endDate: exportEndDate }
          : { date: selectedDate }),
        period: exportPeriod === 'all' ? 'all' : Number(exportPeriod),
        sectionId: exportSectionId === 'all' ? 'all' : Number(exportSectionId)
      });

      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);

      addToast({
        title: 'Export Complete',
        message: `Downloaded ${filename}`,
        type: 'success'
      });
      setExportModalOpen(false);
    } catch (err: any) {
      addToast({
        title: 'Export Failed',
        message: err.message || 'Unable to export classroom status CSV.',
        type: 'error'
      });
    } finally {
      setExporting(false);
    }
  };

  // Enforce: only Teaching Periods are selectable for status monitoring
  const teachingPeriods = useMemo(() => {
    const list = context?.availablePeriods || [];
    const filtered = list.filter((p: any) => p.isTeaching && p.periodNumber !== null && p.periodNumber !== undefined);
    if (filtered.length > 0) return filtered;
    return [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
      periodNumber: n,
      name: `Period ${n}`,
      startTime: '',
      endTime: '',
      isTeaching: true,
      periodType: 'teaching'
    }));
  }, [context?.availablePeriods]);

  const nextPeriodCountdown = useMemo(
    () => getNextPeriodCountdown(context, nowColomboSec),
    [context, nowColomboSec]
  );



  return (
    <div className="csm-container">
      {/* 1. Header & Live Indicator */}
      <Paper p="sm" radius="lg" withBorder shadow="xs" className="csm-header-card">
        <Group justify="space-between" align="center" wrap="wrap" gap="md">
          <div className="csm-title-area">
            <Group gap="xs" align="center">
              <Activity className="csm-title-icon" size={24} aria-hidden="true" />
              <Title order={2} className="csm-title">
                Classroom Status Monitoring
              </Title>
            </Group>
          </div>

          <Group gap="sm" wrap="wrap" className="csm-actions" align="center">
            <div className="csm-date-nav" role="group" aria-label="Classroom Status Date Navigation">
              <div className="csm-date-input-wrap">
                <Calendar size={15} className="csm-date-input-icon" aria-hidden="true" />
                <input
                  type="date"
                  className="csm-date-input"
                  value={selectedDate}
                  max={todayCivilDate}
                  onChange={(e) => handleSelectDate(e.target.value)}
                  aria-label="Select monitoring date"
                />
              </div>
              <button
                type="button"
                className="csm-date-step-btn"
                onClick={() => handleSelectDate(shiftCivilDate(selectedDate, -1))}
                aria-label="Previous day"
                title="Previous day"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                className={`csm-date-step-btn today ${!isPastDate ? 'active' : ''}`}
                onClick={() => handleSelectDate(todayCivilDate)}
              >
                Today
              </button>
              <button
                type="button"
                className="csm-date-step-btn"
                onClick={() => handleSelectDate(shiftCivilDate(selectedDate, 1))}
                disabled={!isPastDate}
                aria-label="Next day"
                title="Next day"
              >
                <ChevronRight size={16} />
              </button>
            </div>

            {isPastDate ? (
              <div className="csm-live-indicator past" title={`Viewing historical records for ${selectedDate}`}>
                <Calendar size={14} aria-hidden="true" />
                <span>Past Record</span>
              </div>
            ) : (
              <div
                className={`csm-live-indicator ${isLiveConnected ? '' : 'error'}`}
                title={lastSyncTime ? `Last synced: ${lastSyncTime}` : undefined}
              >
                <span className="csm-pulse-dot" aria-hidden="true" />
                <span>
                  {isLiveConnected
                    ? `Live (5s)${lastSyncTime ? ` · ${lastSyncTime}` : ''}`
                    : 'Connecting...'}
                </span>
              </div>
            )}

            <Button
              variant="default"
              size="sm"
              onClick={() => fetchOverview(false)}
              disabled={refreshing}
              leftSection={<RotateCw className={refreshing ? 'animate-spin' : ''} size={15} />}
            >
              Refresh
            </Button>

            {canExportCsv && (
              <Button
                variant="default"
                size="sm"
                onClick={handleOpenExportModal}
                leftSection={<Download size={15} />}
              >
                Export CSV
              </Button>
            )}

            {/* Quick link for Section Heads to Mobile Mode */}
            {onNavigate && (
              <Button
                color="blue"
                size="sm"
                onClick={() => onNavigate('mobile-classroom-status')}
                leftSection={<Smartphone size={15} />}
              >
                Mobile Walkthrough
              </Button>
            )}
          </Group>
        </Group>
      </Paper>

      {/* 2. Status Banners (Unconfigured / Break) */}
      {context && !context.configured && (
        <Alert
          icon={<AlertTriangle size={20} />}
          title="Timetable Configuration Pending"
          color="yellow"
          radius="md"
        >
          <Group justify="space-between" align="center" wrap="wrap" gap="sm">
            <Text size="sm">
              The official 9-period timetable has not been configured yet. Classroom statuses will default to unconfirmed until period times are set in School Settings.
            </Text>
            {(user?.role === 'admin' || user?.role === 'super_admin') && onNavigate && (
              <Button size="xs" color="yellow" variant="filled" onClick={() => onNavigate('settings')}>
                Go to School Settings
              </Button>
            )}
          </Group>
        </Alert>
      )}

      {context?.calendarOverride && (
        <Alert
          icon={<CalendarDays size={20} />}
          title={
            context.calendarOverride.dayType === 'holiday'
              ? `Holiday: ${context.calendarOverride.title}`
              : context.calendarOverride.dayType === 'exam_day'
                ? `Exam Day: ${context.calendarOverride.title}`
                : context.calendarOverride.dayType === 'special_school_day'
                  ? `Special School Day: ${context.calendarOverride.title}`
                  : `Calendar Override: ${context.calendarOverride.title}`
          }
          color={
            context.calendarOverride.dayType === 'holiday'
              ? 'red'
              : context.calendarOverride.dayType === 'exam_day'
                ? 'indigo'
                : context.calendarOverride.dayType === 'special_school_day'
                  ? 'teal'
                  : 'orange'
          }
          radius="md"
        >
          <Text size="sm">
            {context.calendarOverride.dayType === 'exam_day'
              ? `Student attendance remains active today, while classroom teaching status monitoring is paused during exams.${context.calendarOverride.timetableDayOverride ? ` Bell reference: ${context.calendarOverride.timetableDayOverride.charAt(0).toUpperCase() + context.calendarOverride.timetableDayOverride.slice(1)} schedule.` : ''}`
              : context.calendarOverride.isSchoolDay
                ? `School is open today under a calendar override.${context.calendarOverride.timetableDayOverride ? ` Following the ${context.calendarOverride.timetableDayOverride.charAt(0).toUpperCase() + context.calendarOverride.timetableDayOverride.slice(1)} bell timetable.` : ''}`
                : 'School is marked closed today in the Yearly School Calendar.'}
            {context.calendarOverride.description ? ` ${context.calendarOverride.description}` : ''}
          </Text>
        </Alert>
      )}

      {context && context.configured && context.isBreak && (
        <Alert
          icon={<Coffee size={20} />}
          title={context.periodName || 'School Break'}
          color="teal"
          radius="md"
        >
          <Text size="sm">
            {context.message}
            {context.startTime && context.endTime && ` (${context.startTime} - ${context.endTime})`}. No teaching periods are active during the interval.
          </Text>
        </Alert>
      )}

      {/* 3. Period Selector Ribbon */}
      <Paper p="xs" radius="md" withBorder shadow="xs" className="csm-period-ribbon-card">
        <div className="csm-period-ribbon-wrapper">
          <div className="csm-period-bar-container">
            {/* Real-time Live Mode Toggle Button */}
            <button
              type="button"
              className={`csm-live-btn ${isViewingLive ? 'active' : ''} ${
                isSchoolEnded
                  ? 'ended'
                  : context?.isBreak
                  ? 'break'
                  : context?.state === 'before_school'
                  ? 'before'
                  : 'live'
              }`}
              onClick={() => {
                setSelectedDate(todayCivilDate);
                setSelectedPeriod(null);
              }}
              aria-current={isViewingLive ? 'page' : undefined}
              title={!isViewingLive ? 'Click to return to live today view' : 'Viewing real-time status'}
            >
              {isViewingLive ? (
                <>
                  {isSchoolEnded ? (
                    <>
                      {context?.state === 'exam_day' || context?.state === 'holiday' ? (
                        <CalendarDays size={14} aria-hidden="true" />
                      ) : (
                        <Moon size={14} aria-hidden="true" />
                      )}
                      <span>
                        Live &middot;{' '}
                        {context?.state === 'holiday'
                          ? context?.calendarOverride?.title || 'Holiday'
                          : context?.state === 'exam_day'
                            ? 'Exam Day (Paused)'
                            : context?.state === 'weekend'
                              ? 'Weekend'
                              : 'School Ended'}
                      </span>
                    </>
                  ) : context?.isBreak ? (
                    <>
                      <Coffee size={14} aria-hidden="true" />
                      <span>Live &middot; {context?.periodName || 'Interval'}</span>
                    </>
                  ) : context?.state === 'before_school' ? (
                    <>
                      <Clock size={14} aria-hidden="true" />
                      <span>Live &middot; Before School</span>
                    </>
                  ) : (
                    <>
                      <span className="csm-pulse-dot" aria-hidden="true" />
                      <span>Live &middot; {context?.periodName || `Period ${livePeriodNumber || 1}`}</span>
                    </>
                  )}
                </>
              ) : (
                <>
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{isPastDate ? 'Return to Today' : 'Return to Live'}</span>
                </>
              )}
            </button>

            <div className="csm-ribbon-divider" aria-hidden="true" />

            <nav className="csm-period-bar" aria-label="School Period Selection">
              {teachingPeriods.map((pInfo: any) => {
                const pNum = pInfo.periodNumber;
                const isCurrentLive = !isPastDate && livePeriodNumber === pNum && !isSchoolEnded && !context?.isBreak;
                const isSelected = activeSelectedPeriod === pNum;
                const label = pInfo.name && /^Period\s+\d+$/i.test(pInfo.name)
                  ? pInfo.name
                  : `Period ${pNum}`;

                return (
                  <button
                    key={pNum}
                    type="button"
                    className={`csm-period-btn ${isCurrentLive ? 'is-live-period' : ''} ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      if (!isPastDate && pNum === livePeriodNumber) {
                        setSelectedPeriod(null);
                      } else if (isPastDate) {
                        setSelectedPeriod(pNum);
                      } else {
                        setSelectedPeriod(selectedPeriod === pNum ? null : pNum);
                      }
                    }}
                    aria-current={isSelected ? 'page' : undefined}
                    title={
                      isCurrentLive
                        ? `${label} (Current Live Period)`
                        : isSelected && !isPastDate
                        ? 'Click again to return to live view'
                        : `Inspect ${label} records`
                    }
                  >
                    <span className="csm-pbtn-name">{label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          {!isPastDate && nextPeriodCountdown && (
            <div
              className={`csm-next-countdown ${nextPeriodCountdown.isUrgent ? 'urgent' : ''}`}
              title={`Time remaining until ${nextPeriodCountdown.label.replace(/^Next:\s*/, '')}`}
              aria-live="off"
            >
              <Clock size={14} aria-hidden="true" />
              <span className="csm-countdown-label">{nextPeriodCountdown.label}</span>
              <span className="csm-countdown-timer">
                {formatCountdown(nextPeriodCountdown.remainingSeconds)}
              </span>
            </div>
          )}
        </div>
      </Paper>

      {/* 4. KPI Stat Summary Cards */}
      <section className="csm-summary-grid" aria-label="School Status Overview Summary">
        <div className="csm-kpi-card csm-kpi-green">
          <div className="csm-kpi-icon" aria-hidden="true">
            <CheckCircle2 size={24} />
          </div>
          <div className="csm-kpi-info">
            <h3>Teaching</h3>
            <div className="csm-kpi-value">
              {summary.teaching}
              <span className="csm-kpi-pct">
                ({summary.total > 0 ? Math.round((summary.teaching / summary.total) * 100) : 0}%)
              </span>
            </div>
          </div>
        </div>

        <div className="csm-kpi-card csm-kpi-red">
          <div className="csm-kpi-icon" aria-hidden="true">
            <XCircle size={24} />
          </div>
          <div className="csm-kpi-info">
            <h3>Not Teaching</h3>
            <div className="csm-kpi-value">
              {summary.notTeaching}
              <span className="csm-kpi-pct">
                ({summary.total > 0 ? Math.round((summary.notTeaching / summary.total) * 100) : 0}%)
              </span>
            </div>
          </div>
        </div>

        <div className="csm-kpi-card csm-kpi-yellow">
          <div className="csm-kpi-icon" aria-hidden="true">
            <AlertTriangle size={24} />
          </div>
          <div className="csm-kpi-info">
            <h3>Other Activity</h3>
            <div className="csm-kpi-value">
              {summary.otherActivity}
              <span className="csm-kpi-pct">
                ({summary.total > 0 ? Math.round((summary.otherActivity / summary.total) * 100) : 0}%)
              </span>
            </div>
          </div>
        </div>

        {isNonOperationalView ? (
          <div className="csm-kpi-card csm-kpi-grey">
            <div className="csm-kpi-icon" aria-hidden="true">
              <Moon size={24} />
            </div>
            <div className="csm-kpi-info">
              <h3>School Ended</h3>
              <div className="csm-kpi-value">
                {summary.schoolEnded ?? summary.pending ?? summary.total}
                <span className="csm-kpi-pct">
                  ({summary.total > 0 ? Math.round(((summary.schoolEnded ?? summary.pending ?? summary.total) / summary.total) * 100) : 0}%)
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="csm-kpi-card csm-kpi-white">
            <div className="csm-kpi-icon" aria-hidden="true">
              <HelpCircle size={24} />
            </div>
            <div className="csm-kpi-info">
              <h3>Pending</h3>
              <div className="csm-kpi-value">
                {summary.pending}
                <span className="csm-kpi-pct">
                  ({summary.total > 0 ? Math.round((summary.pending / summary.total) * 100) : 0}%)
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* 5. Status Legend */}
      <Paper p="xs" radius="md" withBorder shadow="xs">
        <div className="csm-legend" aria-label="Status Color Code Legend">
          <strong className="csm-legend-title">Legend:</strong>
          <Tooltip label="Assigned teaching taking place in classroom" withArrow position="top">
            <div className="csm-legend-item">
              <span className="csm-legend-chip csm-chip-green" aria-hidden="true" />
              <span>Teaching</span>
            </div>
          </Tooltip>
          <Tooltip label="Confirmed teacher absent or not teaching" withArrow position="top">
            <div className="csm-legend-item">
              <span className="csm-legend-chip csm-chip-red" aria-hidden="true" />
              <span>Not Teaching</span>
            </div>
          </Tooltip>
          <Tooltip label="Substitute teacher, assembly, or school event" withArrow position="top">
            <div className="csm-legend-item">
              <span className="csm-legend-chip csm-chip-yellow" aria-hidden="true" />
              <span>Other Activity</span>
            </div>
          </Tooltip>
          <Tooltip label="Classes dismissed for the day / after school hours" withArrow position="top">
            <div className="csm-legend-item">
              <span className="csm-legend-chip csm-chip-grey" aria-hidden="true" />
              <span>School Ended</span>
            </div>
          </Tooltip>
          <Tooltip label="Awaiting walkthrough status confirmation" withArrow position="top">
            <div className="csm-legend-item">
              <span className="csm-legend-chip csm-chip-white" aria-hidden="true" />
              <span>Pending</span>
            </div>
          </Tooltip>
        </div>
      </Paper>

      {/* 6. Sections and Classrooms Grid */}
      <main className="csm-sections-container">
        {loading ? (
          <LoadingState message="Loading classroom status data..." minHeight={240} />
        ) : sections.length === 0 ? (
          <EmptyState
            icon={<Building2 size={36} />}
            title="No Sections Available"
            description="School sections must be configured by the Principal in School Administration."
          />
        ) : (
          sortedSections.map((section: any) => {
            const sectionTotal = section.classes.length;
            const sectionTeaching = section.classes.filter((c: any) => c.status === 'teaching').length;
            const spanClass = getBentoSpanClass(sectionTotal, section.name);

            const recordedEntries = section.classes.filter((c: any) => c.recordedBy && c.recordedAt);
            const latestRecord = recordedEntries.reduce((latest: any, curr: any) => {
              if (!latest) return curr;
              return new Date(curr.recordedAt).getTime() > new Date(latest.recordedAt).getTime() ? curr : latest;
            }, null as any);
            const recorderNames = Array.from(
              new Set(recordedEntries.map((c: any) => cleanTeacherName(c.recordedBy)))
            );

            return (
              <Paper
                key={section.id}
                radius="lg"
                withBorder
                shadow="xs"
                className={`csm-section-card ${spanClass}`}
                aria-labelledby={`sec-title-${section.id}`}
              >
                <div className="csm-section-header">
                  <div className="csm-section-title-group">
                    <h2 id={`sec-title-${section.id}`}>
                      {section.name}
                      {section.gradeRange && <span className="csm-sec-badge">Grades {section.gradeRange}</span>}
                    </h2>
                  </div>
                  <div className="csm-section-stats">
                    {isNonOperationalView ? (
                      <Badge color={context?.state === 'exam_day' ? 'indigo' : 'gray'} variant="light" size="sm">
                        {context?.state === 'exam_day'
                          ? 'Exam Day · Status Tracking Paused'
                          : context?.state === 'holiday'
                            ? 'Holiday · No Teaching Periods'
                            : context?.state === 'weekend'
                              ? 'Weekend · No Classes'
                              : `School Ended · ${sectionTotal} Classrooms Dismissed`}
                      </Badge>
                    ) : (
                      <Badge color="blue" variant="light" size="sm">
                        {sectionTeaching} of {sectionTotal} Classrooms Teaching
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="csm-classroom-grid">
                  {section.classes.map((cls: any) => {
                    const effectiveStatus =
                      isNonOperationalView || cls.status === 'school_ended'
                        ? 'school_ended'
                        : cls.status;

                    return (
                      <article
                        key={cls.id}
                        className={`csm-class-box ${effectiveStatus}`}
                        aria-label={`${cls.name}, status: ${effectiveStatus.replace('_', ' ')}`}
                        title={`${cls.name} — ${effectiveStatus.replace('_', ' ')}`}
                      >
                        <div className="csm-box-top">
                          <div className="csm-box-classname">{cls.name}</div>
                        </div>

                        {cls.activityNote && (
                          <div className="csm-box-middle">
                            <div className="csm-box-note" title={cls.activityNote}>
                              {cls.activityNote}
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>

                {latestRecord && (
                  <div className="csm-section-footer">
                    <span>
                      By {recorderNames.join(', ')} &middot;{' '}
                      {new Date(latestRecord.recordedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                    </span>
                  </div>
                )}
              </Paper>
            );
          })
        )}

        {/* 7. Unassigned Classes Alert Container (Principal Only) */}
        {(user?.role === 'admin' || user?.role === 'super_admin') && unassignedClasses.length > 0 && (
          <Paper radius="lg" withBorder shadow="xs" className="csm-section-card csm-bento-span-12 csm-unassigned-section" aria-labelledby="unassigned-title">
            <div className="csm-section-header csm-unassigned-header">
              <div className="csm-section-title-group">
                <h2 id="unassigned-title">
                  <AlertTriangle size={18} aria-hidden="true" />
                  Unassigned Classrooms ({unassignedClasses.length})
                </h2>
              </div>
              <div className="csm-section-stats">
                These classes lack a section assignment and must be linked in School Administration.
              </div>
            </div>

            <div className="csm-classroom-grid">
              {unassignedClasses.map((cls: any) => {
                const effectiveStatus =
                  isNonOperationalView || cls.status === 'school_ended'
                    ? 'school_ended'
                    : cls.status;

                return (
                  <article
                    key={cls.id}
                    className={`csm-class-box ${effectiveStatus}`}
                    aria-label={`${cls.name}, status: ${effectiveStatus.replace('_', ' ')}`}
                    title={`${cls.name} — ${effectiveStatus.replace('_', ' ')}`}
                  >
                    <div className="csm-box-top">
                      <div className="csm-box-classname">{cls.name}</div>
                    </div>
                    <div className="csm-box-footer">
                      <span className="text-amber-800 font-medium">Missing Section Assignment</span>
                    </div>
                  </article>
                );
              })}
            </div>
          </Paper>
        )}
      </main>

      <Modal
        opened={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        title="Export Classroom Status (CSV)"
        size="md"
        radius="md"
      >
        <Stack gap="md">
          <div>
            <Text size="xs" fw={600} c="dimmed" mb={6}>
              Export Scope
            </Text>
            <SegmentedControl
              fullWidth
              value={exportScope}
              onChange={(val) => setExportScope(val as 'single' | 'range')}
              data={[
                { label: `Selected Day (${selectedDate})`, value: 'single' },
                { label: 'Bulk Date Range (Max 31 Days)', value: 'range' }
              ]}
            />
          </div>

          {exportScope === 'range' && (
            <Stack gap="xs">
              <Group gap="sm" wrap="wrap" grow>
                <label className="csm-modal-date-field">
                  <span className="csm-modal-date-label">Start Date</span>
                  <input
                    type="date"
                    className="csm-modal-date-input"
                    value={exportStartDate}
                    max={todayCivilDate}
                    onChange={(e) => setExportStartDate(e.target.value)}
                  />
                </label>
                <label className="csm-modal-date-field">
                  <span className="csm-modal-date-label">End Date</span>
                  <input
                    type="date"
                    className="csm-modal-date-input"
                    value={exportEndDate}
                    max={todayCivilDate}
                    onChange={(e) => setExportEndDate(e.target.value)}
                  />
                </label>
              </Group>
              <Group gap="xs">
                <Button
                  size="xs"
                  variant="light"
                  onClick={() => {
                    setExportEndDate(todayCivilDate);
                    setExportStartDate(shiftCivilDate(todayCivilDate, -6));
                  }}
                >
                  Last 7 Days
                </Button>
                <Button
                  size="xs"
                  variant="light"
                  onClick={() => {
                    setExportEndDate(todayCivilDate);
                    setExportStartDate(shiftCivilDate(todayCivilDate, -13));
                  }}
                >
                  Last 14 Days
                </Button>
                <Button
                  size="xs"
                  variant="light"
                  onClick={() => {
                    setExportEndDate(todayCivilDate);
                    setExportStartDate(shiftCivilDate(todayCivilDate, -29));
                  }}
                >
                  Last 30 Days
                </Button>
              </Group>
            </Stack>
          )}

          <Select
            label="Period Filter"
            value={exportPeriod}
            onChange={(val) => setExportPeriod(val || 'all')}
            data={[
              { value: 'all', label: 'All Periods (Periods 1–9)' },
              ...teachingPeriods.map((p: any) => ({
                value: String(p.periodNumber),
                label: p.name || `Period ${p.periodNumber}`
              }))
            ]}
          />

          <Select
            label="Section Filter"
            value={exportSectionId}
            onChange={(val) => setExportSectionId(val || 'all')}
            data={[
              { value: 'all', label: 'All Accessible Sections' },
              ...sections.map((s: any) => ({
                value: String(s.id),
                label: s.name
              }))
            ]}
          />

          <Group justify="flex-end" mt="xs">
            <Button variant="default" onClick={() => setExportModalOpen(false)} disabled={exporting}>
              Cancel
            </Button>
            <Button
              color="blue"
              onClick={handleDownloadCsv}
              loading={exporting}
              leftSection={<Download size={15} />}
            >
              Download CSV
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
  );
};
