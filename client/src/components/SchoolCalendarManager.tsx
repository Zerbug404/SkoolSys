import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Calendar,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Plus,
  Search,
  Edit2,
  Trash2,
  RotateCcw,
  Save,
  List,
  Grid,
  AlertTriangle,
  Upload,
  Download,
  CalendarRange,
  CheckCircle2,
  Layers
} from 'lucide-react';
import {
  Paper,
  Group,
  Stack,
  Text,
  Button,
  Badge,
  SegmentedControl,
  Select,
  TextInput,
  Textarea,
  Switch,
  Modal,
  Table,
  ActionIcon,
  Tooltip,
  LoadingOverlay,
  Alert
} from '@mantine/core';
import { useForm, isNotEmpty } from '@mantine/form';
import { api } from '../api/client';
import { useToast } from '../ui';
import { ConfirmModal, EmptyState } from '../ui/mantine';
import { getColomboCivilDate } from '../utils/dateUtils';
import './schoolCalendar.css';

export type CalendarDayType = 'holiday' | 'exam_day' | 'special_school_day' | 'other_override';

export interface AcademicPeriodRecord {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  is_current: number;
  terms?: Array<{
    id: number;
    term_number: number;
    name: string;
    start_date: string | null;
    end_date: string | null;
    is_current: number;
  }>;
  attendance_session_count?: number;
  min_attendance_date?: string | null;
  max_attendance_date?: string | null;
}

export interface CalendarOverrideRecord {
  id: number;
  calendar_date: string;
  academic_year_id: number | null;
  day_type: CalendarDayType;
  title: string;
  description: string | null;
  is_school_day: number;
  timetable_day_override: string | null;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
];

const SHORT_WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const FULL_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const TIMETABLE_DAY_OPTIONS = [
  { value: '', label: 'Default Schedule for Weekday' },
  { value: 'monday', label: 'Follow Monday Timetable' },
  { value: 'tuesday', label: 'Follow Tuesday Timetable' },
  { value: 'wednesday', label: 'Follow Wednesday Timetable' },
  { value: 'thursday', label: 'Follow Thursday Timetable' },
  { value: 'friday', label: 'Follow Friday Timetable' },
  { value: 'saturday', label: 'Follow Saturday Timetable' },
  { value: 'sunday', label: 'Follow Sunday Timetable' }
];

const DAY_TYPE_META: Record<
  CalendarDayType,
  { label: string; shortLabel: string; mantineColor: string; defaultOpen: boolean; defaultTimetable: string }
> = {
  holiday: {
    label: 'Holiday',
    shortLabel: 'Holiday',
    mantineColor: 'red',
    defaultOpen: false,
    defaultTimetable: ''
  },
  exam_day: {
    label: 'Exam Day',
    shortLabel: 'Exam',
    mantineColor: 'violet',
    defaultOpen: true,
    defaultTimetable: ''
  },
  special_school_day: {
    label: 'Special Saturday / School Day',
    shortLabel: 'Special School',
    mantineColor: 'teal',
    defaultOpen: true,
    defaultTimetable: 'monday'
  },
  other_override: {
    label: 'Other Special Day',
    shortLabel: 'Other',
    mantineColor: 'amber',
    defaultOpen: true,
    defaultTimetable: ''
  }
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function buildIsoDate(year: number, monthIndex0: number, day: number): string {
  return `${year}-${pad2(monthIndex0 + 1)}-${pad2(day)}`;
}

function getMondayFirstOffset(year: number, monthIndex0: number): number {
  const jsDay = new Date(Date.UTC(year, monthIndex0, 1)).getUTCDay(); // 0=Sun..6=Sat
  return (jsDay + 6) % 7; // 0=Mon..6=Sun
}

function getDaysInMonth(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

function isWeekendIsoDate(dateStr: string): boolean {
  const [y, m, d] = dateStr.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 || day === 6;
}

function formatReadableDate(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

function formatShortCivilDate(dateStr: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

function countInclusiveDays(startStr: string, endStr: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startStr) || !/^\d{4}-\d{2}-\d{2}$/.test(endStr) || endStr < startStr) {
    return 0;
  }
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  return Math.round((endMs - startMs) / 86_400_000) + 1;
}

export const SchoolCalendarManager: React.FC = () => {
  const toast = useToast();
  const todayStr = getColomboCivilDate();
  const initialYear = Number(todayStr.slice(0, 4));
  const initialMonth = Number(todayStr.slice(5, 7)) || 1;

  const [selectedYear, setSelectedYear] = useState<number>(initialYear);
  const [selectedMonth, setSelectedMonth] = useState<number>(initialMonth); // 1..12
  const [viewMode, setViewMode] = useState<'yearly' | 'monthly' | 'list'>('yearly');

  const [overrides, setOverrides] = useState<CalendarOverrideRecord[]>([]);
  const [academicYears, setAcademicYears] = useState<AcademicPeriodRecord[]>([]);
  const [counts, setCounts] = useState({
    total: 0,
    holiday: 0,
    exam_day: 0,
    special_school_day: 0,
    other_override: 0
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [isEditingCalendar, setIsEditingCalendar] = useState<boolean>(false);

  // Academic Period Modal state
  const [periodModalOpen, setPeriodModalOpen] = useState<boolean>(false);
  const [savingPeriod, setSavingPeriod] = useState<boolean>(false);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [periodAttendanceWarning, setPeriodAttendanceWarning] = useState<{
    count: number;
    minDate: string | null;
    maxDate: string | null;
  } | null>(null);
  const [confirmOutOfBounds, setConfirmOutOfBounds] = useState<boolean>(false);
  const [adjustTermsToFit, setAdjustTermsToFit] = useState<boolean>(true);
  const [activatingYearId, setActivatingYearId] = useState<number | null>(null);
  const [termsModalOpen, setTermsModalOpen] = useState<boolean>(false);
  const [savingTerms, setSavingTerms] = useState<boolean>(false);
  const [termsError, setTermsError] = useState<string | null>(null);
  const [activeTermNumber, setActiveTermNumber] = useState<number>(1);
  const [termDrafts, setTermDrafts] = useState<
    Array<{ term_number: number; name: string; start_date: string; end_date: string }>
  >([]);

  // List view filters
  const [listSearch, setListSearch] = useState<string>('');
  const [listDayType, setListDayType] = useState<string>('all');
  const [listMonth, setListMonth] = useState<string>('all');
  const [listStatus, setListStatus] = useState<string>('all');

  // Add / Edit Modal state
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [editingRecord, setEditingRecord] = useState<CalendarOverrideRecord | null>(null);
  const [isRangeMode, setIsRangeMode] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<CalendarOverrideRecord | null>(null);
  const [deleting, setDeleting] = useState<boolean>(false);

  // Bulk CSV Import Modal state
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [csvText, setCsvText] = useState<string>('');
  const [csvFileName, setCsvFileName] = useState<string>('');
  const [overwriteExisting, setOverwriteExisting] = useState<boolean>(true);
  const [importPreview, setImportPreview] = useState<any | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [previewingImport, setPreviewingImport] = useState<boolean>(false);
  const [committingImport, setCommittingImport] = useState<boolean>(false);

  const overrideForm = useForm({
    mode: 'controlled',
    initialValues: {
      start_date: todayStr,
      end_date: todayStr,
      day_type: 'holiday' as CalendarDayType,
      title: '',
      description: '',
      is_school_day: false,
      timetable_day_override: ''
    },
    validate: {
      start_date: isNotEmpty('Date is required'),
      end_date: (val, values) =>
        isRangeMode && val && val < values.start_date ? 'End date cannot precede start date' : null,
      title: (val) => (!val || val.trim().length < 2 ? 'Title must be at least 2 characters' : null)
    }
  });

  const periodForm = useForm({
    mode: 'controlled',
    initialValues: {
      name: String(initialYear),
      start_date: `${initialYear}-01-01`,
      end_date: `${initialYear}-12-31`
    },
    validate: {
      name: (val) => (!val || !val.trim() ? 'Academic year name is required' : null),
      start_date: isNotEmpty('Starting date is required'),
      end_date: (val, values) =>
        !val
          ? 'End date is required'
          : val < values.start_date
            ? 'End date cannot precede starting date'
            : null
    }
  });

  const loadCalendar = useCallback(async () => {
    try {
      setLoading(true);
      const [res, periodRes] = await Promise.all([
        api.getSchoolCalendar({ year: selectedYear }),
        api.getAcademicPeriods().catch(() => ({ years: [] }))
      ]);
      setOverrides(res?.overrides || []);
      if (res?.counts) {
        setCounts(res.counts);
      }
      setAcademicYears(periodRes?.years || []);
    } catch (err: any) {
      toast.showError(err.message || 'Failed to load yearly school calendar.');
    } finally {
      setLoading(false);
    }
  }, [selectedYear, toast]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCalendar();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadCalendar]);

  const overrideByDate = useMemo(() => {
    const map = new Map<string, CalendarOverrideRecord>();
    for (const item of overrides) {
      map.set(item.calendar_date, item);
    }
    return map;
  }, [overrides]);

  const matchedAcademicYear = useMemo<AcademicPeriodRecord | null>(() => {
    if (academicYears.length === 0) return null;
    const yearStr = String(selectedYear);
    const yearStart = `${yearStr}-01-01`;
    const yearEnd = `${yearStr}-12-31`;

    const exactNameMatch = academicYears.find((y) => y.name.trim() === yearStr);
    if (exactNameMatch) return exactNameMatch;

    const overlapping = academicYears.filter(
      (y) => y.start_date <= yearEnd && y.end_date >= yearStart
    );
    if (overlapping.length > 0) {
      return overlapping.find((y) => Number(y.is_current) === 1) || overlapping[0];
    }
    return null;
  }, [academicYears, selectedYear]);

  const outOfBoundsTermsPreview = useMemo(() => {
    if (!matchedAcademicYear?.terms?.length) return [];
    const { start_date, end_date } = periodForm.values;
    if (!start_date || !end_date || end_date < start_date) return [];
    return matchedAcademicYear.terms.filter(
      (t) =>
        (t.start_date && (t.start_date < start_date || t.start_date > end_date)) ||
        (t.end_date && (t.end_date < start_date || t.end_date > end_date))
    );
  }, [matchedAcademicYear, periodForm.values]);

  const openPeriodModal = () => {
    setPeriodError(null);
    setPeriodAttendanceWarning(null);
    setConfirmOutOfBounds(false);
    setAdjustTermsToFit(true);
    if (matchedAcademicYear) {
      periodForm.setValues({
        name: matchedAcademicYear.name,
        start_date: matchedAcademicYear.start_date,
        end_date: matchedAcademicYear.end_date
      });
    } else {
      periodForm.setValues({
        name: String(selectedYear),
        start_date: `${selectedYear}-01-01`,
        end_date: `${selectedYear}-12-31`
      });
    }
    periodForm.clearErrors();
    setPeriodModalOpen(true);
  };

  const handleSavePeriod = periodForm.onSubmit(async (values) => {
    try {
      setSavingPeriod(true);
      setPeriodError(null);
      const res = await api.saveAcademicPeriod({
        id: matchedAcademicYear?.id ?? null,
        name: values.name.trim(),
        start_date: values.start_date,
        end_date: values.end_date,
        confirmOutOfBoundsAttendance: confirmOutOfBounds,
        adjustTermsToFit: outOfBoundsTermsPreview.length > 0 ? adjustTermsToFit : false
      });

      if (res?.years) {
        setAcademicYears(res.years);
      }
      window.dispatchEvent(new Event('skoolsys:academic-year-updated'));
      setPeriodModalOpen(false);
      toast.showSuccess(res?.message || 'Academic period updated.');
      await loadCalendar();
    } catch (err: any) {
      if (err?.code === 'ATTENDANCE_OUTSIDE_PROPOSED_PERIOD') {
        const details = err?.problemDetails?.details || {};
        setPeriodAttendanceWarning({
          count: Number(details.count || 0),
          minDate: details.minDate || null,
          maxDate: details.maxDate || null
        });
        setPeriodError(null);
      } else {
      setPeriodError(err?.message || 'Failed to update academic period.');
      }
    } finally {
      setSavingPeriod(false);
    }
  });

  const handleActivateMatchedYear = async () => {
    if (!matchedAcademicYear) return;
    try {
      setActivatingYearId(matchedAcademicYear.id);
      const res = await api.activateAcademicPeriod(matchedAcademicYear.id);
      if (res?.years) {
        setAcademicYears(res.years);
      }
      window.dispatchEvent(new Event('skoolsys:academic-year-updated'));
      toast.showSuccess(res?.message || `Academic Year ${matchedAcademicYear.name} activated.`);
      await loadCalendar();
    } catch (err: any) {
      toast.showError(err?.message || 'Failed to activate academic year.');
    } finally {
      setActivatingYearId(null);
    }
  };

  const openTermsModal = () => {
    if (!matchedAcademicYear) return;
    const existingByNum = new Map<number, { name: string; start_date: string | null; end_date: string | null; is_current: number }>();
    (matchedAcademicYear.terms || []).forEach((t) => {
      existingByNum.set(Number(t.term_number), t);
    });
    const drafts = [1, 2, 3].map((num) => {
      const existing = existingByNum.get(num);
      return {
        term_number: num,
        name: existing?.name || `Term ${num}`,
        start_date: existing?.start_date || '',
        end_date: existing?.end_date || ''
      };
    });
    const currentTerm = (matchedAcademicYear.terms || []).find((t) => Number(t.is_current) === 1);
    setTermDrafts(drafts);
    setActiveTermNumber(currentTerm ? Number(currentTerm.term_number) : 1);
    setTermsError(null);
    setTermsModalOpen(true);
  };

  const handleSaveTerms = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matchedAcademicYear) return;
    try {
      setSavingTerms(true);
      setTermsError(null);
      const payloadTerms = termDrafts.map((t) => ({
        term_number: t.term_number,
        name: t.name.trim() || `Term ${t.term_number}`,
        start_date: t.start_date.trim() || null,
        end_date: t.end_date.trim() || null,
        is_current: t.term_number === activeTermNumber
      }));
      const res = await api.saveAcademicTerms(matchedAcademicYear.id, payloadTerms);
      if (res?.years) {
        setAcademicYears(res.years);
      }
      window.dispatchEvent(new Event('skoolsys:academic-year-updated'));
      setTermsModalOpen(false);
      toast.showSuccess(res?.message || `Terms for ${matchedAcademicYear.name} saved.`);
      await loadCalendar();
    } catch (err: any) {
      setTermsError(err?.message || 'Failed to save academic terms.');
    } finally {
      setSavingTerms(false);
    }
  };

  const filteredList = useMemo(() => {
    return overrides.filter((item) => {
      if (listDayType !== 'all' && item.day_type !== listDayType) return false;
      if (listMonth !== 'all') {
        const itemMonth = Number(item.calendar_date.slice(5, 7));
        if (itemMonth !== Number(listMonth)) return false;
      }
      if (listStatus === 'open' && item.is_school_day !== 1) return false;
      if (listStatus === 'closed' && item.is_school_day !== 0) return false;
      if (listSearch.trim()) {
        const q = listSearch.trim().toLowerCase();
        const hay = `${item.title} ${item.description || ''} ${item.calendar_date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [overrides, listDayType, listMonth, listStatus, listSearch]);

  const openModalForDate = (dateStr: string) => {
    const existing = overrideByDate.get(dateStr);
    if (!isEditingCalendar && !existing) {
      toast.showInfo('Click "Edit" in the header to add or modify calendar overrides.');
      return;
    }
    if (existing) {
      setEditingRecord(existing);
      setIsRangeMode(false);
      overrideForm.setValues({
        start_date: existing.calendar_date,
        end_date: existing.calendar_date,
        day_type: existing.day_type,
        title: existing.title,
        description: existing.description || '',
        is_school_day: existing.is_school_day === 1,
        timetable_day_override: existing.timetable_day_override || ''
      });
    } else {
      const isWeekend = isWeekendIsoDate(dateStr);
      const defaultType: CalendarDayType = isWeekend ? 'special_school_day' : 'holiday';
      const meta = DAY_TYPE_META[defaultType];
      setEditingRecord(null);
      setIsRangeMode(false);
      overrideForm.setValues({
        start_date: dateStr,
        end_date: dateStr,
        day_type: defaultType,
        title: '',
        description: '',
        is_school_day: meta.defaultOpen,
        timetable_day_override: meta.defaultTimetable
      });
    }
    overrideForm.clearErrors();
    setModalOpen(true);
  };

  const openAddModal = () => {
    setIsEditingCalendar(true);
    const defaultDate = `${selectedYear}-${pad2(selectedMonth)}-01`;
    openModalForDate(selectedYear === initialYear && selectedMonth === initialMonth ? todayStr : defaultDate);
  };

  const handleSaveCalendarChanges = async () => {
    await loadCalendar();
    setIsEditingCalendar(false);
    toast.showSuccess('Yearly School Calendar changes saved.');
  };

  const handleDayTypeChange = (nextType: string | null) => {
    if (!nextType) return;
    const typed = nextType as CalendarDayType;
    const meta = DAY_TYPE_META[typed];
    overrideForm.setFieldValue('day_type', typed);
    overrideForm.setFieldValue('is_school_day', meta.defaultOpen);
    overrideForm.setFieldValue('timetable_day_override', meta.defaultTimetable);
  };

  const handleSaveOverride = overrideForm.onSubmit(async (values) => {
    try {
      setSaving(true);
      if (editingRecord) {
        const res = await api.updateSchoolCalendarOverride(editingRecord.id, {
          calendar_date: values.start_date,
          day_type: values.day_type,
          title: values.title.trim(),
          description: values.description.trim() || null,
          is_school_day: values.is_school_day ? 1 : 0,
          timetable_day_override: values.is_school_day && values.timetable_day_override ? values.timetable_day_override : null
        });
        toast.showSuccess(res.message || 'Calendar override updated.');
      } else {
        const res = await api.saveSchoolCalendarOverride({
          start_date: values.start_date,
          end_date: isRangeMode ? values.end_date || values.start_date : values.start_date,
          day_type: values.day_type,
          title: values.title.trim(),
          description: values.description.trim() || null,
          is_school_day: values.is_school_day ? 1 : 0,
          timetable_day_override: values.is_school_day && values.timetable_day_override ? values.timetable_day_override : null
        });
        toast.showSuccess(res.message || 'Calendar override saved.');
      }
      setModalOpen(false);
      await loadCalendar();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to save calendar override.');
    } finally {
      setSaving(false);
    }
  });

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      setDeleting(true);
      const res = await api.deleteSchoolCalendarOverride(deleteTarget.id);
      toast.showSuccess(res.message || 'Override removed.');
      setDeleteTarget(null);
      setModalOpen(false);
      await loadCalendar();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to delete override.');
    } finally {
      setDeleting(false);
    }
  };

  const runCsvPreview = async (rawCsv: string, overwriteFlag: boolean) => {
    if (!rawCsv.trim()) {
      setImportPreview(null);
      setImportError(null);
      return;
    }
    try {
      setPreviewingImport(true);
      setImportError(null);
      const preview = await api.importSchoolCalendarCsv({
        csvData: rawCsv,
        mode: 'preview',
        overwriteExisting: overwriteFlag
      });
      setImportPreview(preview);
    } catch (err: any) {
      setImportPreview(null);
      setImportError(err.message || 'Failed to parse calendar CSV preview.');
    } finally {
      setPreviewingImport(false);
    }
  };

  const openImportModal = () => {
    setCsvText('');
    setCsvFileName('');
    setOverwriteExisting(true);
    setImportPreview(null);
    setImportError(null);
    setImportModalOpen(true);
  };

  const handleCsvFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCsvFileName(file.name);
    const reader = new FileReader();
    reader.onload = (evt) => {
      const text = String(evt.target?.result || '');
      setCsvText(text);
      void runCsvPreview(text, overwriteExisting);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleDownloadCsvTemplate = () => {
    const templateContent = [
      'start_date,end_date,day_type,title,description,is_school_day,timetable_day_override',
      `${selectedYear}-01-15,,holiday,Thai Pongal Holiday,Public & School Holiday,0,`,
      `${selectedYear}-08-10,${selectedYear}-08-14,exam_day,Term 2 Examinations,Morning exam sessions,1,`,
      `${selectedYear}-09-12,,special_school_day,Saturday Makeup Classes,Follows Monday bell schedule,1,monday`,
      `${selectedYear}-10-02,,other_override,Annual Sports Meet,Special event schedule,1,`
    ].join('\n');
    const blob = new Blob([`${templateContent}\n`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kcc_calendar_overrides_${selectedYear}_template.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleCommitCsvImport = async () => {
    if (!csvText.trim()) return;
    try {
      setCommittingImport(true);
      setImportError(null);
      const res = await api.importSchoolCalendarCsv({
        csvData: csvText,
        mode: 'commit',
        overwriteExisting
      });
      toast.showSuccess(res.message || `Imported ${res.savedCount || 0} calendar date(s).`);
      setImportModalOpen(false);
      await loadCalendar();
    } catch (err: any) {
      const msg = err.message || 'Failed to import calendar overrides.';
      setImportError(msg);
      toast.showError(msg);
    } finally {
      setCommittingImport(false);
    }
  };

  const handleShiftMonth = (delta: number) => {
    let nextMonth = selectedMonth + delta;
    let nextYear = selectedYear;
    if (nextMonth < 1) {
      nextMonth = 12;
      nextYear--;
    } else if (nextMonth > 12) {
      nextMonth = 1;
      nextYear++;
    }
    setSelectedMonth(nextMonth);
    setSelectedYear(nextYear);
  };

  const getCellPresentation = (dateStr: string) => {
    const override = overrideByDate.get(dateStr);
    const isWeekend = isWeekendIsoDate(dateStr);
    const isToday = dateStr === todayStr;
    const isOutsidePeriod = Boolean(
      matchedAcademicYear &&
        (dateStr < matchedAcademicYear.start_date || dateStr > matchedAcademicYear.end_date)
    );
    const isPeriodStart = Boolean(matchedAcademicYear && dateStr === matchedAcademicYear.start_date);
    const isPeriodEnd = Boolean(matchedAcademicYear && dateStr === matchedAcademicYear.end_date);

    const periodHint = isPeriodStart
      ? ' • Academic Period Starts'
      : isPeriodEnd
        ? ' • Academic Period Ends'
        : isOutsidePeriod
          ? ' • Outside Academic Period'
          : '';

    const extraClasses = `${isToday ? ' kcc-day--today' : ''}${isOutsidePeriod ? ' kcc-day--outside-period' : ''}${isPeriodStart || isPeriodEnd ? ' kcc-day--period-edge' : ''}`;

    if (override) {
      const meta = DAY_TYPE_META[override.day_type];
      return {
        override,
        isOutsidePeriod,
        cssClass: `kcc-day--${override.day_type}${extraClasses}`,
        tooltip: `${formatReadableDate(dateStr)} — ${override.title} (${meta.label}, ${
          override.is_school_day ? 'School Open' : 'School Closed'
        })${periodHint}`
      };
    }

    return {
      override: null,
      isOutsidePeriod,
      cssClass: `${isWeekend ? 'kcc-day--weekend' : 'kcc-day--regular'}${extraClasses}`,
      tooltip: `${formatReadableDate(dateStr)} — ${
        isWeekend ? 'Regular Weekend (Closed)' : 'Regular School Day'
      }${periodHint}`
    };
  };

  const monthGridCells = useMemo(() => {
    const monthIdx = selectedMonth - 1;
    const offset = getMondayFirstOffset(selectedYear, monthIdx);
    const daysInMonth = getDaysInMonth(selectedYear, monthIdx);
    const totalCells = Math.ceil((offset + daysInMonth) / 7) * 7;

    const cells: Array<{ day: number | null; dateStr: string | null }> = [];
    for (let i = 0; i < totalCells; i++) {
      const dayNum = i - offset + 1;
      if (dayNum < 1 || dayNum > daysInMonth) {
        cells.push({ day: null, dateStr: null });
      } else {
        cells.push({ day: dayNum, dateStr: buildIsoDate(selectedYear, monthIdx, dayNum) });
      }
    }
    return cells;
  }, [selectedYear, selectedMonth]);

  return (
    <Paper p="xl" radius="md" withBorder style={{ position: 'relative' }}>
      <LoadingOverlay visible={loading} />

      <Stack gap="lg">
        {/* Top Controls Header */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '1rem',
            paddingBottom: '1rem',
            borderBottom: '1px solid var(--border-color, #e2e8f0)'
          }}
        >
          <div>
            <Text fw={700} size="md">
              Yearly School Calendar & Format Overrides
            </Text>
            <Text size="xs" c="dimmed" mt={2}>
              Configure holidays, exam days, special Saturday school days, and other exceptions that override the regular weekly format.
            </Text>
          </div>

          <Group gap="sm" wrap="wrap">
            {/* Year Selector */}
            <Group gap={4}>
              <ActionIcon
                variant="default"
                size="md"
                aria-label="Previous year"
                onClick={() => setSelectedYear((y) => y - 1)}
              >
                <ChevronLeft size={16} />
              </ActionIcon>
              <Select
                aria-label="Select calendar year"
                value={String(selectedYear)}
                onChange={(v) => v && setSelectedYear(Number(v))}
                data={Array.from(
                  new Set([
                    initialYear - 2,
                    initialYear - 1,
                    initialYear,
                    initialYear + 1,
                    initialYear + 2,
                    initialYear + 3,
                    selectedYear,
                    ...academicYears
                      .map((y) => parseInt(String(y.name), 10))
                      .filter((n) => !Number.isNaN(n))
                  ])
                )
                  .sort((a, b) => a - b)
                  .map((y) => ({
                    value: String(y),
                    label: `${y}`
                  }))}
                w={96}
                size="xs"
                allowDeselect={false}
              />
              <ActionIcon
                variant="default"
                size="md"
                aria-label="Next year"
                onClick={() => setSelectedYear((y) => y + 1)}
              >
                <ChevronRight size={16} />
              </ActionIcon>
            </Group>

            {/* View Switcher */}
            <SegmentedControl
              size="xs"
              value={viewMode}
              onChange={(val) => setViewMode(val as 'yearly' | 'monthly' | 'list')}
              data={[
                {
                  value: 'yearly',
                  label: (
                    <Group gap={5} wrap="nowrap">
                      <Grid size={13} />
                      <span>Yearly</span>
                    </Group>
                  )
                },
                {
                  value: 'monthly',
                  label: (
                    <Group gap={5} wrap="nowrap">
                      <Calendar size={13} />
                      <span>Monthly</span>
                    </Group>
                  )
                },
                {
                  value: 'list',
                  label: (
                    <Group gap={5} wrap="nowrap">
                      <List size={13} />
                      <span>List ({counts.total})</span>
                    </Group>
                  )
                }
              ]}
            />

            <Button
              size="xs"
              variant="default"
              leftSection={<RotateCcw size={14} />}
              onClick={() => void loadCalendar()}
              disabled={loading}
            >
              Reload
            </Button>

            {!isEditingCalendar ? (
              <Button
                size="xs"
                color="blue"
                leftSection={<Edit2 size={14} />}
                onClick={() => setIsEditingCalendar(true)}
                disabled={loading}
              >
                Edit
              </Button>
            ) : (
              <>
                <Button size="xs" variant="default" leftSection={<Upload size={14} />} onClick={openImportModal}>
                  Bulk CSV
                </Button>
                <Button size="xs" variant="light" color="blue" leftSection={<Plus size={14} />} onClick={openAddModal}>
                  Add Override
                </Button>
                <Button
                  size="xs"
                  color="blue"
                  leftSection={<Save size={14} />}
                  onClick={() => void handleSaveCalendarChanges()}
                  disabled={loading}
                >
                  Save
                </Button>
              </>
            )}
          </Group>
        </div>

        {/* Academic Period Configuration Strip */}
        <div className="kcc-cal-period-strip" aria-label="Academic period settings">
          <div className="kcc-cal-period-info">
            <div className="kcc-cal-period-title-row">
              <CalendarRange size={16} className="kcc-cal-period-icon" />
              <Text fw={700} size="sm">
                Academic Period
              </Text>
              {matchedAcademicYear ? (
                <>
                  <Text span size="xs" fw={700} tt="uppercase" c="blue" style={{ letterSpacing: '0.04em' }}>
                    Year {matchedAcademicYear.name}
                  </Text>
                  {Number(matchedAcademicYear.is_current) === 1 && (
                    <Text span size="xs" fw={700} tt="uppercase" c="teal" style={{ letterSpacing: '0.04em' }}>
                      Current
                    </Text>
                  )}
                </>
              ) : (
                <Text span size="xs" fw={700} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.04em' }}>
                  Not Configured ({selectedYear})
                </Text>
              )}
            </div>

            {matchedAcademicYear ? (
              <Text size="xs" c="dimmed" className="kcc-cal-period-dates">
                <strong>{formatShortCivilDate(matchedAcademicYear.start_date)}</strong>
                {' → '}
                <strong>{formatShortCivilDate(matchedAcademicYear.end_date)}</strong>
                {' '}
                ({countInclusiveDays(matchedAcademicYear.start_date, matchedAcademicYear.end_date)} days)
                {matchedAcademicYear.attendance_session_count ? (
                  <> &bull; {matchedAcademicYear.attendance_session_count} attendance session(s) recorded</>
                ) : null}
              </Text>
            ) : (
              <Text size="xs" c="dimmed">
                No starting and ending dates are configured for {selectedYear} yet. Set an academic period to define register date bounds.
              </Text>
            )}
          </div>

          <Group gap="xs" wrap="wrap" className="kcc-cal-period-btn">
            {matchedAcademicYear && Number(matchedAcademicYear.is_current) !== 1 && (
              <Button
                type="button"
                size="xs"
                variant="light"
                color="teal"
                leftSection={<CheckCircle2 size={14} />}
                loading={activatingYearId === matchedAcademicYear.id}
                onClick={() => void handleActivateMatchedYear()}
                disabled={loading}
              >
                Set Active Year
              </Button>
            )}
            {matchedAcademicYear && (
              <Button
                type="button"
                size="xs"
                variant="default"
                leftSection={<Layers size={14} />}
                onClick={openTermsModal}
                disabled={loading}
              >
                Manage Terms
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="light"
              color="blue"
              leftSection={<CalendarRange size={14} />}
              onClick={openPeriodModal}
              disabled={loading}
            >
              {matchedAcademicYear ? 'Edit Period' : 'Set Period'}
            </Button>
          </Group>
        </div>

        {/* Color Legend & Yearly Counts */}
        <div className="kcc-cal-legend" aria-label="Calendar day color legend">
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--regular" />
            <span>Regular School Day</span>
          </span>
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--weekend" />
            <span>Weekend</span>
          </span>
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--holiday" />
            <span>Holiday ({counts.holiday})</span>
          </span>
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--exam_day" />
            <span>Exam Day ({counts.exam_day})</span>
          </span>
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--special_school_day" />
            <span>Special Saturday / School Day ({counts.special_school_day})</span>
          </span>
          <span className="kcc-cal-legend-item">
            <span className="kcc-cal-dot kcc-cal-dot--other_override" />
            <span>Other Special Day ({counts.other_override})</span>
          </span>
          {matchedAcademicYear && (
            <span className="kcc-cal-legend-item">
              <span className="kcc-cal-dot kcc-cal-dot--outside-period" />
              <span>Outside Academic Period</span>
            </span>
          )}
        </div>

        {/* ================================================================ */}
        {/* VIEW 1: YEARLY 12-MONTH OVERVIEW                                 */}
        {/* ================================================================ */}
        {viewMode === 'yearly' && (
          <div className="kcc-cal-year-grid">
            {MONTH_NAMES.map((monthName, monthIdx) => {
              const offset = getMondayFirstOffset(selectedYear, monthIdx);
              const daysInMonth = getDaysInMonth(selectedYear, monthIdx);
              const monthOverridesCount = overrides.filter(
                (o) => Number(o.calendar_date.slice(5, 7)) === monthIdx + 1
              ).length;

              return (
                <div key={monthName} className="kcc-cal-mini-month">
                  <div className="kcc-cal-mini-header">
                    <button
                      type="button"
                      className="kcc-cal-mini-title-btn"
                      onClick={() => {
                        setSelectedMonth(monthIdx + 1);
                        setViewMode('monthly');
                      }}
                      title={`Open ${monthName} ${selectedYear} monthly view`}
                    >
                      {monthName}
                    </button>
                    {monthOverridesCount > 0 && (
                      <Badge size="xs" variant="light" color="blue">
                        {monthOverridesCount}
                      </Badge>
                    )}
                  </div>

                  <div className="kcc-cal-mini-weekdays">
                    {SHORT_WEEKDAYS.map((wd, idx) => (
                      <div key={idx} className="kcc-cal-mini-weekday">
                        {wd}
                      </div>
                    ))}
                  </div>

                  <div className="kcc-cal-mini-days">
                    {Array.from({ length: offset }).map((_, emptyIdx) => (
                      <div key={`e-${emptyIdx}`} className="kcc-cal-mini-cell kcc-cal-mini-cell--empty" />
                    ))}
                    {Array.from({ length: daysInMonth }).map((_, dIdx) => {
                      const dayNum = dIdx + 1;
                      const dateStr = buildIsoDate(selectedYear, monthIdx, dayNum);
                      const pres = getCellPresentation(dateStr);
                      return (
                        <Tooltip key={dateStr} label={pres.tooltip} withArrow openDelay={200}>
                          <button
                            type="button"
                            className={`kcc-cal-mini-cell ${pres.cssClass}`}
                            onClick={() => openModalForDate(dateStr)}
                            aria-label={pres.tooltip}
                          >
                            {dayNum}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* ================================================================ */}
        {/* VIEW 2: MONTHLY CALENDAR VIEW                                    */}
        {/* ================================================================ */}
        {viewMode === 'monthly' && (
          <Stack gap="md">
            <Group justify="space-between" align="center" wrap="wrap">
              <Group gap="xs">
                <ActionIcon variant="default" onClick={() => handleShiftMonth(-1)} aria-label="Previous month">
                  <ChevronLeft size={16} />
                </ActionIcon>
                <Text fw={700} size="lg" miw={170} ta="center">
                  {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
                </Text>
                <ActionIcon variant="default" onClick={() => handleShiftMonth(1)} aria-label="Next month">
                  <ChevronRight size={16} />
                </ActionIcon>
              </Group>

              <Group gap="xs">
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => {
                    setSelectedYear(initialYear);
                    setSelectedMonth(initialMonth);
                  }}
                >
                  Today
                </Button>
                <Button size="xs" variant="light" onClick={() => setViewMode('yearly')}>
                  Back to {selectedYear} Overview
                </Button>
              </Group>
            </Group>

            <div className="kcc-cal-month-grid">
              {FULL_WEEKDAYS.map((wd) => (
                <div key={wd} className="kcc-cal-month-weekday">
                  {wd}
                </div>
              ))}

              {monthGridCells.map((cell, idx) => {
                if (!cell.dateStr || cell.day === null) {
                  return (
                    <div
                      key={`blank-${idx}`}
                      className="kcc-cal-month-cell kcc-cal-month-cell--outside kcc-day--weekend"
                    />
                  );
                }
                const pres = getCellPresentation(cell.dateStr);
                const ov = pres.override;
                const isWeekend = isWeekendIsoDate(cell.dateStr);

                return (
                  <button
                    key={cell.dateStr}
                    type="button"
                    className={`kcc-cal-month-cell ${pres.cssClass}`}
                    onClick={() => openModalForDate(cell.dateStr!)}
                  >
                    <div className="kcc-cal-month-cell-top">
                      <span className="kcc-cal-month-daynum">{cell.day}</span>
                      {ov ? (
                        <Badge size="xs" variant="filled" color={DAY_TYPE_META[ov.day_type].mantineColor}>
                          {DAY_TYPE_META[ov.day_type].shortLabel}
                        </Badge>
                      ) : (
                        <Text size="10px" c="dimmed" fw={600}>
                          {isWeekend ? 'Weekend' : 'Regular'}
                        </Text>
                      )}
                    </div>

                    {ov ? (
                      <div>
                        <div className="kcc-cal-month-title">{ov.title}</div>
                        <div className="kcc-cal-month-meta">
                          {ov.is_school_day ? 'Open' : 'Closed'}
                          {ov.is_school_day && ov.timetable_day_override
                            ? ` • ${ov.timetable_day_override.slice(0, 3).toUpperCase()} Sched`
                            : ''}
                        </div>
                      </div>
                    ) : (
                      <div className="kcc-cal-month-meta" style={{ opacity: 0.55 }}>
                        {isEditingCalendar ? 'Click to override' : isWeekend ? 'Standard weekend' : 'Regular schedule'}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </Stack>
        )}

        {/* ================================================================ */}
        {/* VIEW 3: FILTERABLE LIST VIEW                                     */}
        {/* ================================================================ */}
        {viewMode === 'list' && (
          <Stack gap="md">
            <Group gap="sm" wrap="wrap" align="flex-end">
              <TextInput
                placeholder="Search title, notes, or YYYY-MM-DD..."
                leftSection={<Search size={14} />}
                value={listSearch}
                onChange={(e) => setListSearch(e.currentTarget.value)}
                style={{ flex: '1 1 220px' }}
                size="xs"
              />
              <Select
                label="Category"
                size="xs"
                value={listDayType}
                onChange={(v) => setListDayType(v || 'all')}
                data={[
                  { value: 'all', label: 'All Categories' },
                  { value: 'holiday', label: 'Holiday' },
                  { value: 'exam_day', label: 'Exam Day' },
                  { value: 'special_school_day', label: 'Special Saturday / School Day' },
                  { value: 'other_override', label: 'Other Special Day' }
                ]}
                w={210}
                allowDeselect={false}
              />
              <Select
                label="Month"
                size="xs"
                value={listMonth}
                onChange={(v) => setListMonth(v || 'all')}
                data={[
                  { value: 'all', label: 'All Months' },
                  ...MONTH_NAMES.map((name, idx) => ({
                    value: String(idx + 1),
                    label: name
                  }))
                ]}
                w={150}
                allowDeselect={false}
              />
              <Select
                label="School Status"
                size="xs"
                value={listStatus}
                onChange={(v) => setListStatus(v || 'all')}
                data={[
                  { value: 'all', label: 'All Statuses' },
                  { value: 'open', label: 'School Open' },
                  { value: 'closed', label: 'School Closed' }
                ]}
                w={140}
                allowDeselect={false}
              />
              {(listSearch || listDayType !== 'all' || listMonth !== 'all' || listStatus !== 'all') && (
                <Button
                  size="xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<RotateCcw size={13} />}
                  onClick={() => {
                    setListSearch('');
                    setListDayType('all');
                    setListMonth('all');
                    setListStatus('all');
                  }}
                >
                  Clear
                </Button>
              )}
            </Group>

            {filteredList.length === 0 ? (
              <EmptyState
                icon={<CalendarDays size={36} />}
                title={`No calendar overrides for ${selectedYear}`}
                description={
                  overrides.length === 0
                    ? 'All days currently follow the regular Monday–Friday school schedule. Click "Add Override" to add holidays, exam days, or special Saturday classes.'
                    : 'No calendar entries match your active filters.'
                }
                action={
                  isEditingCalendar ? (
                    <Button
                      leftSection={<Plus size={16} />}
                      size="sm"
                      onClick={() => openAddModal()}
                    >
                      Add Calendar Override
                    </Button>
                  ) : (
                    <Button
                      leftSection={<Edit2 size={15} />}
                      size="sm"
                      onClick={() => setIsEditingCalendar(true)}
                    >
                      Edit Calendar
                    </Button>
                  )
                }
              />
            ) : (
              <Table.ScrollContainer minWidth={680}>
                <Table highlightOnHover verticalSpacing="sm" horizontalSpacing="md" withTableBorder>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Date</Table.Th>
                      <Table.Th>Category</Table.Th>
                      <Table.Th>Title & Details</Table.Th>
                      <Table.Th>Effective Format</Table.Th>
                      <Table.Th style={{ textAlign: 'right' }}>Actions</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {filteredList.map((item) => {
                      const meta = DAY_TYPE_META[item.day_type];
                      return (
                        <Table.Tr key={item.id}>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Text fw={700} size="sm">
                              {item.calendar_date}
                            </Text>
                            <Text size="xs" c="dimmed">
                              {formatReadableDate(item.calendar_date)}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Badge color={meta.mantineColor} variant="light">
                              {meta.label}
                            </Badge>
                          </Table.Td>
                          <Table.Td>
                            <Text fw={600} size="sm">
                              {item.title}
                            </Text>
                            {item.description && (
                              <Text size="xs" c="dimmed" lineClamp={2}>
                                {item.description}
                              </Text>
                            )}
                          </Table.Td>
                          <Table.Td>
                            <Group gap={6}>
                              <Badge
                                size="xs"
                                variant="dot"
                                color={item.is_school_day ? 'teal' : 'red'}
                              >
                                {item.is_school_day ? 'School Open' : 'School Closed'}
                              </Badge>
                              {item.is_school_day === 1 && item.timetable_day_override && (
                                <Badge size="xs" variant="outline" color="gray">
                                  Follows {item.timetable_day_override}
                                </Badge>
                              )}
                            </Group>
                          </Table.Td>
                          <Table.Td>
                            <Group gap={6} justify="flex-end">
                              <Tooltip label={isEditingCalendar ? 'Edit override' : 'Click Edit above to modify'}>
                                <ActionIcon
                                  variant="light"
                                  color="blue"
                                  disabled={!isEditingCalendar}
                                  onClick={() => openModalForDate(item.calendar_date)}
                                  aria-label={`Edit ${item.title}`}
                                >
                                  <Edit2 size={14} />
                                </ActionIcon>
                              </Tooltip>
                              <Tooltip label={isEditingCalendar ? 'Remove override (revert to regular format)' : 'Click Edit above to modify'}>
                                <ActionIcon
                                  variant="light"
                                  color="red"
                                  disabled={!isEditingCalendar}
                                  onClick={() => setDeleteTarget(item)}
                                  aria-label={`Delete ${item.title}`}
                                >
                                  <Trash2 size={14} />
                                </ActionIcon>
                              </Tooltip>
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            )}
          </Stack>
        )}
      </Stack>

      {/* ================================================================ */}
      {/* SET / EDIT ACADEMIC PERIOD MODAL                                 */}
      {/* ================================================================ */}
      <Modal
        opened={periodModalOpen}
        onClose={() => !savingPeriod && setPeriodModalOpen(false)}
        title={
          <Group gap="xs">
            <CalendarRange size={18} color="#2563eb" />
            <Text fw={700} size="md">
              {matchedAcademicYear
                ? `Edit Academic Period — Year ${matchedAcademicYear.name}`
                : `Set Academic Period — Year ${selectedYear}`}
            </Text>
          </Group>
        }
        size="md"
        centered
      >
        <form onSubmit={handleSavePeriod}>
          <Stack gap="sm">
            <Text size="xs" c="dimmed">
              Define the official opening and closing dates for this academic year. Daily attendance submissions enforce these bounds.
            </Text>

            <TextInput
              label="Academic Year Name"
              required
              disabled={Boolean(matchedAcademicYear)}
              description={
                matchedAcademicYear
                  ? 'Linked to the active academic year record for classes and enrollments.'
                  : 'Creates a calendar period record for this year without switching the current active enrollment year.'
              }
              {...periodForm.getInputProps('name')}
            />

            <Group grow align="flex-start">
              <TextInput
                label="Starting Date"
                type="date"
                required
                {...periodForm.getInputProps('start_date')}
                onChange={(e) => {
                  periodForm.setFieldValue('start_date', e.currentTarget.value);
                  setPeriodAttendanceWarning(null);
                  setConfirmOutOfBounds(false);
                }}
              />
              <TextInput
                label="End Date"
                type="date"
                required
                min={periodForm.values.start_date}
                {...periodForm.getInputProps('end_date')}
                onChange={(e) => {
                  periodForm.setFieldValue('end_date', e.currentTarget.value);
                  setPeriodAttendanceWarning(null);
                  setConfirmOutOfBounds(false);
                }}
              />
            </Group>

            {periodForm.values.start_date &&
              periodForm.values.end_date &&
              periodForm.values.end_date >= periodForm.values.start_date && (
                <Paper withBorder p="xs" radius="md" style={{ background: 'var(--bg-subtle)' }}>
                  <Text size="xs" fw={600}>
                    Selected Span:{' '}
                    {formatShortCivilDate(periodForm.values.start_date)} →{' '}
                    {formatShortCivilDate(periodForm.values.end_date)} (
                    {countInclusiveDays(periodForm.values.start_date, periodForm.values.end_date)} days)
                  </Text>
                </Paper>
              )}

            {outOfBoundsTermsPreview.length > 0 && (
              <Alert color="amber" variant="light" icon={<AlertTriangle size={16} />} radius="md">
                <Stack gap={6}>
                  <Text size="xs" fw={600}>
                    {outOfBoundsTermsPreview.length} Term(s) extend outside this proposed range:{' '}
                    {outOfBoundsTermsPreview.map((t) => t.name).join(', ')}.
                  </Text>
                  <Switch
                    size="xs"
                    label="Automatically adjust those Term boundary dates to fit within the new Academic Period"
                    checked={adjustTermsToFit}
                    onChange={(e) => setAdjustTermsToFit(e.currentTarget.checked)}
                  />
                </Stack>
              </Alert>
            )}

            {periodAttendanceWarning && (
              <Alert color="orange" variant="light" icon={<AlertTriangle size={16} />} radius="md">
                <Stack gap={6}>
                  <Text size="xs" fw={600}>
                    {periodAttendanceWarning.count} existing attendance session(s) (
                    {periodAttendanceWarning.minDate} to {periodAttendanceWarning.maxDate}) fall outside{' '}
                    {periodForm.values.start_date} – {periodForm.values.end_date}. Existing history will be preserved, but further edits on out-of-range dates will be blocked.
                  </Text>
                  <Switch
                    size="xs"
                    color="orange"
                    label="I understand — save this Academic Period anyway"
                    checked={confirmOutOfBounds}
                    onChange={(e) => setConfirmOutOfBounds(e.currentTarget.checked)}
                  />
                </Stack>
              </Alert>
            )}

            {periodError && (
              <Alert color="red" variant="light" icon={<AlertTriangle size={16} />} radius="md">
                <Text size="xs" fw={600}>
                  {periodError}
                </Text>
              </Alert>
            )}

            <Group justify="flex-end" gap="xs" mt="sm">
              <Button
                type="button"
                variant="default"
                onClick={() => setPeriodModalOpen(false)}
                disabled={savingPeriod}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                color="blue"
                leftSection={<Save size={14} />}
                loading={savingPeriod}
                disabled={Boolean(periodAttendanceWarning && !confirmOutOfBounds)}
              >
                Save Academic Period
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* Manage Terms (1-3) Modal */}
      <Modal
        opened={termsModalOpen}
        onClose={() => !savingTerms && setTermsModalOpen(false)}
        title={
          <Group gap="xs">
            <Layers size={18} color="#2563eb" />
            <Text fw={700} size="md">
              Manage Terms — Year {matchedAcademicYear?.name || selectedYear}
            </Text>
          </Group>
        }
        size="lg"
        radius="md"
        centered
      >
        <form onSubmit={handleSaveTerms}>
          <Stack gap="sm">
            {matchedAcademicYear && (
              <Text size="xs" c="dimmed">
                Term boundary dates are optional, or must fall within {formatShortCivilDate(matchedAcademicYear.start_date)} → {formatShortCivilDate(matchedAcademicYear.end_date)}. Select which term is currently active.
              </Text>
            )}

            {termDrafts.map((term, idx) => (
              <Paper key={term.term_number} withBorder p="sm" radius="md">
                <Stack gap="xs">
                  <Group justify="space-between" align="center" wrap="wrap">
                    <Text fw={700} size="xs" tt="uppercase" c="dimmed">
                      Term {term.term_number}
                    </Text>
                    <Switch
                      size="xs"
                      label="Active Term"
                      checked={activeTermNumber === term.term_number}
                      onChange={() => setActiveTermNumber(term.term_number)}
                    />
                  </Group>
                  <Group grow align="flex-end" wrap="wrap">
                    <TextInput
                      label="Term Name"
                      size="xs"
                      value={term.name}
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        setTermDrafts((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, name: val } : item))
                        );
                      }}
                    />
                    <TextInput
                      label="Start Date"
                      type="date"
                      size="xs"
                      min={matchedAcademicYear?.start_date}
                      max={matchedAcademicYear?.end_date}
                      value={term.start_date}
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        setTermDrafts((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, start_date: val } : item))
                        );
                      }}
                    />
                    <TextInput
                      label="End Date"
                      type="date"
                      size="xs"
                      min={term.start_date || matchedAcademicYear?.start_date}
                      max={matchedAcademicYear?.end_date}
                      value={term.end_date}
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        setTermDrafts((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, end_date: val } : item))
                        );
                      }}
                    />
                  </Group>
                </Stack>
              </Paper>
            ))}

            {termsError && (
              <Alert color="red" variant="light" icon={<AlertTriangle size={16} />} radius="md">
                <Text size="xs" fw={600}>
                  {termsError}
                </Text>
              </Alert>
            )}

            <Group justify="flex-end" gap="xs" mt="xs">
              <Button
                type="button"
                variant="default"
                onClick={() => setTermsModalOpen(false)}
                disabled={savingTerms}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                color="blue"
                leftSection={<Save size={14} />}
                loading={savingTerms}
              >
                Save Terms
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* ================================================================ */}
      {/* ADD / EDIT CALENDAR OVERRIDE MODAL                               */}
      {/* ================================================================ */}
      <Modal
        opened={modalOpen}
        onClose={() => setModalOpen(false)}
        title={
          <Group gap="xs">
            <CalendarDays size={18} color="#2563eb" />
            <Text fw={700} size="md">
              {editingRecord ? `Edit Override — ${editingRecord.calendar_date}` : 'Add School Calendar Override'}
            </Text>
          </Group>
        }
        size="md"
        centered
      >
        <form onSubmit={handleSaveOverride}>
          <Stack gap="sm">
            {!editingRecord && (
              <Switch
                label="Apply to a multi-day date range (e.g., Term Vacation or Exam Week)"
                checked={isRangeMode}
                onChange={(e) => setIsRangeMode(e.currentTarget.checked)}
                size="xs"
              />
            )}

            <Group grow>
              <TextInput
                label={isRangeMode ? 'Start Date' : 'Date'}
                type="date"
                required
                disabled={Boolean(editingRecord)}
                {...overrideForm.getInputProps('start_date')}
              />
              {isRangeMode && !editingRecord && (
                <TextInput
                  label="End Date"
                  type="date"
                  required
                  min={overrideForm.values.start_date}
                  {...overrideForm.getInputProps('end_date')}
                />
              )}
            </Group>

            <Select
              label="Day Category"
              required
              disabled={!isEditingCalendar}
              value={overrideForm.values.day_type}
              onChange={handleDayTypeChange}
              data={[
                { value: 'holiday', label: 'Holiday (School Closed)' },
                { value: 'exam_day', label: 'Exam Day' },
                { value: 'special_school_day', label: 'Special Saturday / Weekend School Day' },
                { value: 'other_override', label: 'Other Special Day Override' }
              ]}
              allowDeselect={false}
            />

            <TextInput
              label="Event / Override Title"
              required
              disabled={!isEditingCalendar}
              placeholder="e.g., Thai Pongal Holiday, Term 2 Exam, Saturday Makeup Classes"
              {...overrideForm.getInputProps('title')}
            />

            <Textarea
              label="Description / Notes (Optional)"
              rows={2}
              disabled={!isEditingCalendar}
              placeholder="Any schedule notes, exam grade scope, or administrative remarks..."
              {...overrideForm.getInputProps('description')}
            />

            <Paper withBorder p="sm" radius="md" bg="var(--bg-subtle, #f8fafc)">
              <Stack gap="xs">
                <Switch
                  label="School Open on this date (Active classes, attendance & classroom monitoring)"
                  disabled={!isEditingCalendar}
                  checked={overrideForm.values.is_school_day}
                  onChange={(e) => overrideForm.setFieldValue('is_school_day', e.currentTarget.checked)}
                />

                {overrideForm.values.is_school_day && (
                  <Select
                    label="Bell Timetable Format to Follow"
                    description="Useful when a Special Saturday follows Monday's or Friday's period timings"
                    disabled={!isEditingCalendar}
                    data={TIMETABLE_DAY_OPTIONS}
                    value={overrideForm.values.timetable_day_override}
                    onChange={(val) => overrideForm.setFieldValue('timetable_day_override', val || '')}
                    allowDeselect={false}
                  />
                )}

                {!overrideForm.values.is_school_day && (
                  <Alert color="red" variant="light" p="xs">
                    <Text size="xs">
                      School will be marked as closed for live period tracking on this date.
                    </Text>
                  </Alert>
                )}

                {overrideForm.values.is_school_day && overrideForm.values.day_type === 'exam_day' && (
                  <Alert color="indigo" variant="light" p="xs">
                    <Text size="xs">
                      During Exam Days, student attendance roll-call stays open while classroom teaching status walkthroughs are automatically paused.
                    </Text>
                  </Alert>
                )}
              </Stack>
            </Paper>

            <Group justify="space-between" mt="sm">
              {isEditingCalendar && editingRecord ? (
                <Button
                  type="button"
                  variant="light"
                  color="red"
                  leftSection={<Trash2 size={14} />}
                  onClick={() => setDeleteTarget(editingRecord)}
                >
                  Revert to Regular
                </Button>
              ) : (
                <div />
              )}

              <Group gap="xs">
                <Button type="button" variant="default" onClick={() => setModalOpen(false)}>
                  {isEditingCalendar ? 'Cancel' : 'Close'}
                </Button>
                {isEditingCalendar ? (
                  <Button type="submit" color="blue" loading={saving}>
                    {editingRecord ? 'Update Override' : isRangeMode ? 'Save Date Range' : 'Save Override'}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    color="blue"
                    leftSection={<Edit2 size={14} />}
                    onClick={() => setIsEditingCalendar(true)}
                  >
                    Enable Editing
                  </Button>
                )}
              </Group>
            </Group>
          </Stack>
        </form>
      </Modal>

      <ConfirmModal
        opened={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
        title="Revert Date to Regular Format"
        message={
          deleteTarget
            ? `Remove "${deleteTarget.title}" on ${deleteTarget.calendar_date}? That date will return to the standard Monday–Friday / Weekend schedule.`
            : ''
        }
        confirmLabel="Remove Override"
        confirmColor="statusRed"
        loading={deleting}
        icon={<AlertTriangle size={18} color="#d97706" />}
      />

      {/* ================================================================ */}
      {/* BULK CSV IMPORT MODAL                                            */}
      {/* ================================================================ */}
      <Modal
        opened={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        title={
          <Group gap="xs">
            <Upload size={18} color="#2563eb" />
            <Text fw={700} size="md">
              Bulk CSV Import — Calendar Overrides
            </Text>
          </Group>
        }
        size="xl"
        centered
      >
        <Stack gap="md">
          <Paper withBorder p="sm" radius="md" bg="var(--bg-subtle, #f8fafc)">
            <Group justify="space-between" align="center" wrap="wrap" gap="sm">
              <div>
                <Text size="sm" fw={600}>
                  Download Sample CSV Template
                </Text>
                <Text size="xs" c="dimmed">
                  Columns: <code>start_date</code> (YYYY-MM-DD), <code>end_date</code> (optional range), <code>day_type</code>, <code>title</code>, <code>description</code>, <code>is_school_day</code> (1/0), <code>timetable_day_override</code>
                </Text>
              </div>
              <Button
                type="button"
                variant="default"
                size="xs"
                leftSection={<Download size={14} />}
                onClick={handleDownloadCsvTemplate}
              >
                Download Template
              </Button>
            </Group>
          </Paper>

          <Paper
            withBorder
            p="md"
            radius="md"
            style={{ borderStyle: 'dashed', textAlign: 'center', background: 'var(--bg-surface, #fff)' }}
          >
            <input
              id="calendarCsvUpload"
              type="file"
              accept=".csv,text/csv"
              onChange={handleCsvFileUpload}
              style={{ display: 'none' }}
            />
            <label
              htmlFor="calendarCsvUpload"
              style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}
            >
              <Upload size={24} color="#2563eb" />
              <Text size="sm" fw={600}>
                {csvFileName ? `Selected: ${csvFileName}` : 'Click to choose a CSV file'}
              </Text>
              <Text size="xs" c="dimmed">
                Supports holidays, exam_day ranges, special_school_day Saturdays, and other_override dates (max 500 rows / 366 dates).
              </Text>
            </label>
          </Paper>

          <Textarea
            label="CSV Content (upload a file above or paste rows directly)"
            placeholder={`start_date,end_date,day_type,title,description,is_school_day,timetable_day_override\n${selectedYear}-05-01,,holiday,May Day Holiday,Public holiday,0,`}
            minRows={4}
            maxRows={6}
            value={csvText}
            onChange={(e) => {
              setCsvText(e.currentTarget.value);
              setImportPreview(null);
            }}
            styles={{ input: { fontFamily: 'monospace', fontSize: '0.78rem' } }}
          />

          <Group justify="space-between" align="center" wrap="wrap" gap="sm">
            <Switch
              label="Replace existing overrides on matching calendar dates"
              size="xs"
              checked={overwriteExisting}
              onChange={(e) => {
                const next = e.currentTarget.checked;
                setOverwriteExisting(next);
                if (csvText.trim()) {
                  void runCsvPreview(csvText, next);
                }
              }}
            />
            <Button
              type="button"
              size="xs"
              variant="light"
              loading={previewingImport}
              disabled={!csvText.trim()}
              onClick={() => runCsvPreview(csvText, overwriteExisting)}
            >
              Validate &amp; Preview CSV
            </Button>
          </Group>

          {importError && (
            <Alert color="red" icon={<AlertTriangle size={16} />} radius="md">
              <Text size="xs" fw={600}>
                {importError}
              </Text>
            </Alert>
          )}

          {importPreview && (
            <Stack gap="xs">
              <Group gap="xs" wrap="wrap">
                <Badge variant="light" color="gray" size="sm">
                  Total Rows: {importPreview.totalRows}
                </Badge>
                <Badge variant="light" color="blue" size="sm">
                  Expanded Dates: {importPreview.totalExpandedDates}
                </Badge>
                <Badge variant="light" color="teal" size="sm">
                  New: {importPreview.validCount}
                </Badge>
                {importPreview.overwriteCount > 0 && (
                  <Badge variant="light" color="orange" size="sm">
                    Replace Existing: {importPreview.overwriteCount}
                  </Badge>
                )}
                {importPreview.duplicateCount > 0 && (
                  <Badge variant="light" color="yellow" size="sm">
                    Skipped Duplicate: {importPreview.duplicateCount}
                  </Badge>
                )}
                {importPreview.invalidCount > 0 && (
                  <Badge variant="light" color="red" size="sm">
                    Invalid: {importPreview.invalidCount}
                  </Badge>
                )}
              </Group>

              <div style={{ maxHeight: 240, overflowY: 'auto', border: '1px solid var(--border-color, #e2e8f0)', borderRadius: 8 }}>
                <Table striped highlightOnHover verticalSpacing="xs" style={{ fontSize: '0.8rem' }}>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>#</Table.Th>
                      <Table.Th>Date / Range</Table.Th>
                      <Table.Th>Category</Table.Th>
                      <Table.Th>Title</Table.Th>
                      <Table.Th>Format</Table.Th>
                      <Table.Th>Status</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {(importPreview.preview || []).map((r: any) => {
                      const meta = DAY_TYPE_META[r.day_type as CalendarDayType];
                      const statusColor =
                        r.status === 'valid'
                          ? 'teal'
                          : r.status === 'overwrite'
                            ? 'orange'
                            : r.status === 'duplicate'
                              ? 'yellow'
                              : 'red';
                      return (
                        <Table.Tr key={r.rowNumber}>
                          <Table.Td>{r.rowNumber}</Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Text size="xs" fw={600}>
                              {r.start_date || '—'}
                              {r.end_date && r.end_date !== r.start_date ? ` → ${r.end_date} (${r.dayCount}d)` : ''}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Badge size="xs" variant="light" color={meta ? meta.mantineColor : 'gray'}>
                              {meta ? meta.shortLabel : r.day_type}
                            </Badge>
                          </Table.Td>
                          <Table.Td>
                            <Text size="xs" fw={600}>
                              {r.title || '—'}
                            </Text>
                            {r.error && (
                              <Text size="xs" c={r.status === 'invalid' ? 'red' : 'dimmed'}>
                                {r.error}
                              </Text>
                            )}
                          </Table.Td>
                          <Table.Td>
                            <Text size="xs" c="dimmed">
                              {r.is_school_day ? 'Open' : 'Closed'}
                              {r.is_school_day && r.timetable_day_override ? ` (${r.timetable_day_override})` : ''}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Badge size="xs" variant="filled" color={statusColor}>
                              {r.status}
                            </Badge>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </div>
            </Stack>
          )}

          <Group justify="flex-end" gap="xs" mt="xs">
            <Button type="button" variant="default" onClick={() => setImportModalOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              color="blue"
              loading={committingImport}
              disabled={!importPreview || importPreview.eligibleCount === 0 || previewingImport}
              onClick={handleCommitCsvImport}
            >
              Import {importPreview?.eligibleCount || 0} Override(s)
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Paper>
  );
};

export default SchoolCalendarManager;
