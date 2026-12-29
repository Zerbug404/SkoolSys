import React, { useState, useEffect, useMemo } from 'react';
import {
  Calendar,
  Phone,
  CheckCircle,
  AlertCircle,
  Printer,
  ChevronLeft,
  ChevronRight,
  UserCheck,
  CalendarCheck,
  X
} from 'lucide-react';
import {
  Paper,
  Badge,
  Button,
  Group,
  Text,
  Title,
  SimpleGrid,
  Progress,
  Tooltip,
  Box
} from '@mantine/core';
import { api } from '../api/client';
import { getColomboCivilDate } from '../utils/dateUtils';
import { LoadingState } from '../ui/mantine';
import { CalendarOverrideBanner } from '../components/CalendarOverrideBanner';
import './attendanceReports.css';

interface AttendanceReportsProps {
  user?: any;
}

export const AttendanceReports: React.FC<AttendanceReportsProps> = ({ user }) => {
  const [activeTab, setActiveTab] = useState<'daily' | 'monthly'>('daily');
  const [selectedDate, setSelectedDate] = useState<string>(getColomboCivilDate());

  // Daily Report State
  const [dailyData, setDailyData] = useState<any | null>(null);
  const [loadingDaily, setLoadingDaily] = useState(false);

  // Section & Grade Filter State
  const [sections, setSections] = useState<any[]>([]);
  const [selectedSection, setSelectedSection] = useState<string>('all');
  const [selectedGrade, setSelectedGrade] = useState<string>('all');
  const [homeroomOnly, setHomeroomOnly] = useState(false);

  const homeroomClassIdSet = useMemo(
    () => new Set<number>((user?.classTeacherClassIds || []).map(Number)),
    [user?.classTeacherClassIds]
  );

  // Monthly Report State
  const [academicYears, setAcademicYears] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [monthlyClassId, setMonthlyClassId] = useState<number | null>(null);
  const [monthlyYear, setMonthlyYear] = useState<number>(() => Number(getColomboCivilDate().slice(0, 4)));
  const [monthlyMonth, setMonthlyMonth] = useState<number>(() => Number(getColomboCivilDate().slice(5, 7)));
  const [monthlyData, setMonthlyData] = useState<any | null>(null);
  const [loadingMonthly, setLoadingMonthly] = useState(false);

  const [dailyCalendarOverride, setDailyCalendarOverride] = useState<any | null>(null);
  const [monthlyCalendarOverrides, setMonthlyCalendarOverrides] = useState<Record<string, any>>({});

  useEffect(() => {
    if (activeTab !== 'daily') return;
    let cancelled = false;
    api.getSchoolCalendarDate(selectedDate)
      .then((res) => {
        if (!cancelled) {
          setDailyCalendarOverride(res?.override || res?.context?.calendarOverride || null);
        }
      })
      .catch(() => {
        if (!cancelled) setDailyCalendarOverride(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedDate]);

  useEffect(() => {
    if (activeTab !== 'monthly') return;
    let cancelled = false;
    api.getSchoolCalendar({ year: monthlyYear, month: monthlyMonth })
      .then((res) => {
        if (cancelled) return;
        const map: Record<string, any> = {};
        (res?.overrides || []).forEach((ov: any) => {
          if (ov?.calendar_date) {
            map[ov.calendar_date] = ov;
          }
        });
        setMonthlyCalendarOverrides(map);
      })
      .catch(() => {
        if (!cancelled) setMonthlyCalendarOverrides({});
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, monthlyYear, monthlyMonth]);

  const monthlyYearOptions = useMemo(() => {
    const currentYear = Number(getColomboCivilDate().slice(0, 4));
    const yearsSet = new Set<number>([currentYear, currentYear - 1]);
    academicYears.forEach((y: any) => {
      const parsed = parseInt(String(y?.name || ''), 10);
      if (!Number.isNaN(parsed) && parsed >= 2000 && parsed <= 2100) {
        yearsSet.add(parsed);
      }
    });
    return Array.from(yearsSet).sort((a, b) => b - a);
  }, [academicYears]);

  const targetClassYearId = useMemo(() => {
    if (academicYears.length === 0) return undefined;
    const matchYear =
      activeTab === 'monthly'
        ? String(monthlyYear)
        : String(selectedDate).slice(0, 4);
    const matched = academicYears.find(
      (y: any) =>
        String(y.name) === matchYear ||
        (activeTab === 'daily' && y.start_date && y.end_date && selectedDate >= y.start_date && selectedDate <= y.end_date)
    );
    return matched?.id;
  }, [academicYears, activeTab, monthlyYear, selectedDate]);

  useEffect(() => {
    let cancelled = false;
    api.getAcademicYears()
      .then((res) => {
        if (!cancelled) {
          setAcademicYears(res?.years || []);
        }
      })
      .catch(() => {
        if (!cancelled) setAcademicYears([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.getClasses(undefined, targetClassYearId).catch(() => ({ classes: [] })),
      api.getSections().catch(() => ({ sections: [] }))
    ])
      .then(([classRes, secRes]) => {
        if (cancelled) return;
        const cls: any[] = classRes?.classes || [];
        setClasses(cls);
        const preferredHomeroom = cls.find((c) => homeroomClassIdSet.has(Number(c.id)));
        setMonthlyClassId((prev) =>
          prev && cls.some((c) => Number(c.id) === Number(prev))
            ? prev
            : preferredHomeroom?.id || (cls.length > 0 ? cls[0].id : null)
        );

        const baseSections: any[] = secRes?.sections || [];
        const knownSectionIds = new Set(baseSections.map((s) => Number(s.id)));
        const mergedSections = [...baseSections];

        cls.forEach((c) => {
          if (c.section_id && !knownSectionIds.has(Number(c.section_id))) {
            knownSectionIds.add(Number(c.section_id));
            mergedSections.push({
              id: c.section_id,
              name: c.section_name || `Section ${c.section_id}`
            });
          }
        });

        setSections(mergedSections);
      })
      .catch((err) => {
        console.error('Failed to load classes or sections:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [homeroomClassIdSet, targetClassYearId]);

  useEffect(() => {
    if (activeTab !== 'daily') return;
    let cancelled = false;
    const timer = setTimeout(() => setLoadingDaily(true), 0);
    api.getDailyAttendanceReport(selectedDate)
      .then((res) => {
        if (!cancelled) setDailyData(res);
      })
      .catch((err) => {
        console.error('Failed to load daily report:', err);
      })
      .finally(() => {
        clearTimeout(timer);
        if (!cancelled) setLoadingDaily(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeTab, selectedDate]);

  // Dynamic list of unique grades derived from classes
  const dailyClasses = dailyData?.classes;
  const availableGrades = useMemo(() => {
    const gradeSet = new Set<number>();
    const targetClasses =
      selectedSection === 'all'
        ? classes
        : classes.filter((c) => String(c.section_id) === String(selectedSection));

    targetClasses.forEach((c) => {
      if (c.grade !== undefined && c.grade !== null) {
        gradeSet.add(Number(c.grade));
      }
    });

    if (dailyClasses) {
      dailyClasses.forEach((c: any) => {
        const classInfo = classes.find((cl) => cl.id === c.class_id);
        const secId = c.section_id ?? classInfo?.section_id;
        if (selectedSection === 'all' || String(secId) === String(selectedSection)) {
          const g = c.grade ?? classInfo?.grade;
          if (g !== undefined && g !== null) {
            gradeSet.add(Number(g));
          }
        }
      });
    }

    return Array.from(gradeSet).sort((a, b) => a - b);
  }, [classes, dailyClasses, selectedSection]);

  const effectiveGrade =
    selectedGrade !== 'all' && availableGrades.length > 0 && !availableGrades.includes(Number(selectedGrade))
      ? 'all'
      : selectedGrade;

  // Filtered classes based on section, grade, and homeroom scope filters
  const filteredClasses = useMemo(() => {
    if (!dailyClasses) return [];
    return dailyClasses.filter((c: any) => {
      if (homeroomOnly && !homeroomClassIdSet.has(Number(c.class_id))) {
        return false;
      }
      const classInfo = classes.find((cl) => cl.id === c.class_id);
      const secId = c.section_id ?? classInfo?.section_id;
      const g = c.grade ?? classInfo?.grade;

      if (selectedSection !== 'all' && String(secId) !== String(selectedSection)) {
        return false;
      }
      if (effectiveGrade !== 'all' && String(g) !== String(effectiveGrade)) {
        return false;
      }
      return true;
    });
  }, [dailyClasses, classes, selectedSection, effectiveGrade, homeroomOnly, homeroomClassIdSet]);

  // Filtered absent students based on section, grade, and homeroom scope filters
  const dailyAbsentStudents = dailyData?.absentStudents;
  const filteredAbsentStudents = useMemo(() => {
    if (!dailyAbsentStudents) return [];
    return dailyAbsentStudents.filter((st: any) => {
      if (homeroomOnly && !homeroomClassIdSet.has(Number(st.class_id))) {
        return false;
      }
      const classInfo = classes.find((cl) => cl.name === st.class_name || cl.id === st.class_id);
      const secId = st.section_id ?? classInfo?.section_id;
      const g = st.grade ?? classInfo?.grade;

      if (selectedSection !== 'all' && String(secId) !== String(selectedSection)) {
        return false;
      }
      if (effectiveGrade !== 'all' && String(g) !== String(effectiveGrade)) {
        return false;
      }
      return true;
    });
  }, [dailyAbsentStudents, classes, selectedSection, effectiveGrade, homeroomOnly, homeroomClassIdSet]);

  // Monthly classes filtered by section and grade
  const monthlyFilteredClasses = useMemo(() => {
    return classes.filter((c) => {
      if (homeroomOnly && !homeroomClassIdSet.has(Number(c.id))) {
        return false;
      }
      if (selectedSection !== 'all' && String(c.section_id) !== String(selectedSection)) {
        return false;
      }
      if (effectiveGrade !== 'all' && String(c.grade) !== String(effectiveGrade)) {
        return false;
      }
      return true;
    });
  }, [classes, selectedSection, effectiveGrade, homeroomOnly, homeroomClassIdSet]);

  const effectiveMonthlyClassId = useMemo(() => {
    if (monthlyFilteredClasses.length === 0) return monthlyClassId;
    return monthlyFilteredClasses.some((c) => c.id === monthlyClassId)
      ? monthlyClassId
      : monthlyFilteredClasses[0].id;
  }, [monthlyFilteredClasses, monthlyClassId]);

  useEffect(() => {
    if (activeTab !== 'monthly' || !effectiveMonthlyClassId) return;
    let cancelled = false;
    const timer = setTimeout(() => setLoadingMonthly(true), 0);
    api.getMonthlyAttendanceReport(effectiveMonthlyClassId, monthlyYear, monthlyMonth)
      .then((res) => {
        if (!cancelled) setMonthlyData(res);
      })
      .catch((err) => {
        console.error('Failed to load monthly report:', err);
      })
      .finally(() => {
        clearTimeout(timer);
        if (!cancelled) setLoadingMonthly(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeTab, effectiveMonthlyClassId, monthlyYear, monthlyMonth]);

  const shiftDate = (days: number) => {
    const [y, m, d] = selectedDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    const target = dt.toISOString().slice(0, 10);
    const today = getColomboCivilDate();
    if (days > 0 && target > today) return;
    setSelectedDate(target);
  };

  const jumpToToday = () => {
    setSelectedDate(getColomboCivilDate());
  };

  const isToday = selectedDate === getColomboCivilDate();

  // Calculate daily totals based on filtered classes
  let totalPresent = 0;
  let totalAbsent = 0;
  let totalLate = 0;
  let submittedEnrolled = 0;
  let recordedSessions = 0;

  filteredClasses.forEach((c: any) => {
    if (c.session_status === 'submitted') {
      recordedSessions++;
      submittedEnrolled += Number(c.enrolled_count || 0);
      totalPresent += Number(c.present_count || 0);
      totalAbsent += Number(c.absent_count || 0);
      totalLate += Number(c.late_count || 0);
    }
  });

  const schoolPercentage =
    recordedSessions > 0 && submittedEnrolled > 0
      ? Math.round(((totalPresent + totalLate) / submittedEnrolled) * 100)
      : null;

  return (
    <div className="attendance-reports-page">
      {/* Top Header */}
      <Paper p="md" radius="lg" withBorder shadow="xs" className="reports-header-card">
        <Group justify="space-between" align="center" wrap="wrap" gap="md">
          <div className="reports-header-titles">
            <Title order={2} className="reports-title">
              Attendance Reports & Registry
            </Title>
            <Text size="sm" c="dimmed" className="reports-subtitle">
              Daily breakdown, absent student follow-up directory, and monthly attendance matrix.
            </Text>
          </div>

          <Group gap="sm" wrap="wrap" className="reports-actions">
            <div className="reports-view-toggle">
              <button
                type="button"
                onClick={() => setActiveTab('daily')}
                className={`reports-tab-btn ${activeTab === 'daily' ? 'active' : ''}`}
              >
                Daily Summary
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('monthly')}
                className={`reports-tab-btn ${activeTab === 'monthly' ? 'active' : ''}`}
              >
                Monthly Register
              </button>
            </div>

            <Button
              variant="default"
              size="sm"
              leftSection={<Printer size={15} />}
              onClick={() => window.print()}
              className="btn-no-print"
              title="Print report"
            >
              Print Report
            </Button>
          </Group>
        </Group>
      </Paper>

      {/* View Switcher & Toolbar Card */}
      <Paper p="md" radius="lg" withBorder shadow="xs" className="reports-toolbar-card">
        <div className="reports-toolbar-row">
          {activeTab === 'daily' ? (
            <>
              <div className="reports-daily-filters">
                <div className="reports-control-group">
                  <label className="reports-control-label">Report Date</label>
                  <div className="reports-date-picker-wrap">
                    <div className="reports-date-input-wrap">
                      <Calendar size={15} className="reports-date-icon" />
                      <input
                        type="date"
                        className="form-input reports-date-input"
                        value={selectedDate}
                        max={getColomboCivilDate()}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (!val || val > getColomboCivilDate()) return;
                          setSelectedDate(val);
                        }}
                      />
                    </div>
                    <div className="reports-date-stepper">
                      <button
                        type="button"
                        className="reports-step-btn"
                        onClick={() => shiftDate(-1)}
                        title="Previous Day"
                        aria-label="Previous Day"
                      >
                        <ChevronLeft size={15} />
                      </button>
                      <button
                        type="button"
                        className={`reports-today-btn ${isToday ? 'active' : ''}`}
                        onClick={jumpToToday}
                        title="Jump to Current Date"
                      >
                        Today
                      </button>
                      <button
                        type="button"
                        className="reports-step-btn"
                        disabled={selectedDate >= getColomboCivilDate()}
                        onClick={() => shiftDate(1)}
                        title={selectedDate >= getColomboCivilDate() ? 'Future dates cannot be selected' : 'Next Day'}
                        aria-label="Next Day"
                      >
                        <ChevronRight size={15} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="reports-control-group reports-control-group--section">
                  <label className="reports-control-label">Section</label>
                  <select
                    className="form-select reports-select"
                    value={selectedSection}
                    onChange={(e) => setSelectedSection(e.target.value)}
                    aria-label="Filter by Section"
                  >
                    <option value="all">All Sections</option>
                    {sections.map((sec) => (
                      <option key={sec.id} value={String(sec.id)}>
                        {sec.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="reports-control-group reports-control-group--grade">
                  <label className="reports-control-label">Grade</label>
                  <select
                    className="form-select reports-select"
                    value={effectiveGrade}
                    onChange={(e) => setSelectedGrade(e.target.value)}
                    aria-label="Filter by Grade"
                  >
                    <option value="all">All Grades</option>
                    {availableGrades.map((g) => (
                      <option key={g} value={String(g)}>
                        Grade {g}
                      </option>
                    ))}
                  </select>
                </div>

                {homeroomClassIdSet.size > 0 && classes.length > homeroomClassIdSet.size && (
                  <div className="reports-control-group" style={{ alignSelf: 'flex-end' }}>
                    <Button
                      size="xs"
                      variant={homeroomOnly ? 'filled' : 'light'}
                      color="indigo"
                      onClick={() => setHomeroomOnly((prev) => !prev)}
                      style={{ height: 36 }}
                    >
                      {homeroomOnly ? 'Showing My Homeroom' : 'My Homeroom Class'}
                    </Button>
                  </div>
                )}

                {(selectedSection !== 'all' || selectedGrade !== 'all' || homeroomOnly) && (
                  <div className="reports-control-group" style={{ alignSelf: 'flex-end' }}>
                    <button
                      type="button"
                      className="reports-clear-filter-btn"
                      onClick={() => {
                        setSelectedSection('all');
                        setSelectedGrade('all');
                        setHomeroomOnly(false);
                      }}
                      title="Reset filters"
                    >
                      <X size={13} />
                      <span>Clear Filters</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="reports-monthly-controls">
              <div className="reports-control-group reports-control-group--section">
                <label className="reports-control-label">Section</label>
                <select
                  className="form-select reports-select"
                  value={selectedSection}
                  onChange={(e) => setSelectedSection(e.target.value)}
                  aria-label="Filter by Section"
                >
                  <option value="all">All Sections</option>
                  {sections.map((sec) => (
                    <option key={sec.id} value={String(sec.id)}>
                      {sec.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="reports-control-group reports-control-group--grade">
                <label className="reports-control-label">Grade</label>
                <select
                  className="form-select reports-select"
                  value={effectiveGrade}
                  onChange={(e) => setSelectedGrade(e.target.value)}
                  aria-label="Filter by Grade"
                >
                  <option value="all">All Grades</option>
                  {availableGrades.map((g) => (
                    <option key={g} value={String(g)}>
                      Grade {g}
                    </option>
                  ))}
                </select>
              </div>

              {(selectedSection !== 'all' || selectedGrade !== 'all') && (
                <div className="reports-control-group reports-control-group--clear">
                  <button
                    type="button"
                    className="reports-clear-filter-btn"
                    onClick={() => {
                      setSelectedSection('all');
                      setSelectedGrade('all');
                    }}
                    title="Reset filters"
                  >
                    <X size={13} />
                    <span>Clear Filters</span>
                  </button>
                </div>
              )}

              <div className="reports-control-group reports-control-group--class">
                <label className="reports-control-label">Select Class</label>
                <select
                  className="form-select reports-select"
                  value={effectiveMonthlyClassId || ''}
                  onChange={(e) => setMonthlyClassId(Number(e.target.value))}
                >
                  {monthlyFilteredClasses.length === 0 ? (
                    <option value="" disabled>No classes in filter</option>
                  ) : (
                    monthlyFilteredClasses.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))
                  )}
                </select>
              </div>

              <div className="reports-control-group reports-control-group--month">
                <label className="reports-control-label">Month</label>
                <select
                  className="form-select reports-select"
                  value={monthlyMonth}
                  onChange={(e) => setMonthlyMonth(Number(e.target.value))}
                >
                  <option value={1}>January</option>
                  <option value={2}>February</option>
                  <option value={3}>March</option>
                  <option value={4}>April</option>
                  <option value={5}>May</option>
                  <option value={6}>June</option>
                  <option value={7}>July</option>
                  <option value={8}>August</option>
                  <option value={9}>September</option>
                  <option value={10}>October</option>
                  <option value={11}>November</option>
                  <option value={12}>December</option>
                </select>
              </div>

              <div className="reports-control-group reports-control-group--year">
                <label className="reports-control-label">Year</label>
                <select
                  className="form-select reports-select"
                  value={monthlyYear}
                  onChange={(e) => setMonthlyYear(Number(e.target.value))}
                >
                  {monthlyYearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>
      </Paper>

      {activeTab === 'daily' && (
        <>
          {dailyCalendarOverride && (
            <Box mb="md">
              <CalendarOverrideBanner override={dailyCalendarOverride} mode="report" />
            </Box>
          )}
          {loadingDaily ? (
            <LoadingState message="Compiling daily attendance report..." minHeight={200} />
          ) : (
            <>
              {/* Daily Summary Stats Grid */}
              <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md">
                {/* 1. Overall Attendance */}
                <Paper p="md" radius="lg" withBorder shadow="xs" className="stat-card reports-stat-card">
                  <div className="stat-card-header">
                    <span className="stat-card-label">Overall Attendance</span>
                    <div className="stat-card-icon-badge stat-card-icon--green">
                      <CheckCircle size={17} />
                    </div>
                  </div>
                  <div className="stat-card-body">
                    <div className="stat-card-value">
                      {schoolPercentage !== null ? `${schoolPercentage}%` : '—'}
                    </div>
                    <div className="stat-card-subtext">
                      {schoolPercentage !== null
                        ? `${totalPresent + totalLate} / ${submittedEnrolled} Pupils attended`
                        : 'No attendance recorded'}
                    </div>
                  </div>
                </Paper>

                {/* 2. Students Present */}
                <Paper p="md" radius="lg" withBorder shadow="xs" className="stat-card reports-stat-card">
                  <div className="stat-card-header">
                    <span className="stat-card-label">Students Present</span>
                    <div className="stat-card-icon-badge stat-card-icon--blue">
                      <UserCheck size={17} />
                    </div>
                  </div>
                  <div className="stat-card-body">
                    <div className="stat-card-value stat-card-value--blue">
                      {totalPresent}
                    </div>
                    <div className="stat-card-subtext">
                      Confirmed in classrooms
                    </div>
                  </div>
                </Paper>

                {/* 3. Students Absent */}
                <Paper p="md" radius="lg" withBorder shadow="xs" className="stat-card reports-stat-card">
                  <div className="stat-card-header">
                    <span className="stat-card-label">Students Absent</span>
                    <div className="stat-card-icon-badge stat-card-icon--red">
                      <AlertCircle size={17} />
                    </div>
                  </div>
                  <div className="stat-card-body">
                    <div className="stat-card-value stat-card-value--red">
                      {totalAbsent}
                    </div>
                    <div className="stat-card-subtext">
                      {totalAbsent > 0 ? 'Listed in action directory' : 'Zero reported absences'}
                    </div>
                  </div>
                </Paper>

                {/* 4. Submission Status */}
                <Paper p="md" radius="lg" withBorder shadow="xs" className="stat-card reports-stat-card">
                  <div className="stat-card-header">
                    <span className="stat-card-label">Submission Status</span>
                    <div className="stat-card-icon-badge stat-card-icon--emerald">
                      <CalendarCheck size={17} />
                    </div>
                  </div>
                  <div className="stat-card-body">
                    <div className="stat-card-value stat-card-value--emerald">
                      {recordedSessions}
                      <span className="stat-card-denom">/ {filteredClasses.length} Classes</span>
                    </div>
                    <div className="stat-card-subtext">
                      {filteredClasses.length > 0
                        ? `${recordedSessions} of ${filteredClasses.length} classes submitted (${Math.round((recordedSessions / filteredClasses.length) * 100)}%)`
                        : 'No classes in filter'}
                    </div>
                  </div>
                </Paper>
              </SimpleGrid>

              {/* Class Breakdown Table */}
              <Paper radius="lg" withBorder shadow="xs" className="reports-table-card">
                <div className="reports-card-header">
                  <div>
                    <h3 className="reports-card-title">Class-wise Attendance Breakdown</h3>
                    <p className="reports-card-subtext">Roll-call submission status and attendance percentage across classes</p>
                  </div>
                  {(selectedSection !== 'all' || selectedGrade !== 'all') && (
                    <Badge color="blue" variant="light" size="sm">
                      Filtered: {filteredClasses.length} Classes
                    </Badge>
                  )}
                </div>

                <div className="reports-desktop-table table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Grade & Class</th>
                        <th>Class Teacher</th>
                        <th>Submission Status</th>
                        <th>Enrolled</th>
                        <th>Present</th>
                        <th>Absent</th>
                        <th>Attendance %</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredClasses.length === 0 ? (
                        <tr>
                          <td colSpan={7} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                            No classes match the selected Section and Grade filters.
                          </td>
                        </tr>
                      ) : (
                        filteredClasses.map((c: any) => {
                          const enrolled = Number(c.enrolled_count || 0);
                          const present = Number(c.present_count || 0);
                          const absent = Number(c.absent_count || 0);
                          const pct = enrolled > 0 ? Math.round(((present + Number(c.late_count || 0)) / enrolled) * 100) : 0;
                          const isSubmitted = c.session_status === 'submitted';

                          return (
                            <tr key={c.class_id}>
                              <td>
                                <strong>{c.class_name}</strong>
                                {homeroomClassIdSet.has(Number(c.class_id)) && (
                                  <Badge color="indigo" variant="light" size="xs" ml={8}>
                                    Homeroom
                                  </Badge>
                                )}
                              </td>
                              <td style={{ color: 'var(--text-muted)' }}>
                                {c.class_teacher_name ? c.class_teacher_name.replace(/^DEMO ONLY:\s*/i, '').replace(/\s*\(Synthetic Teacher\)/i, '').trim() : 'Unassigned'}
                              </td>
                              <td>
                                <Text
                                  component="span"
                                  size="sm"
                                  fw={600}
                                  c={isSubmitted ? 'var(--present, #059669)' : 'var(--late, #d97706)'}
                                >
                                  {isSubmitted ? 'Submitted' : c.session_status === 'draft' ? 'Draft' : 'Pending'}
                                </Text>
                                {c.needs_review_count > 0 && (
                                  <Badge color="violet" variant="light" size="sm" ml={6}>
                                    {c.needs_review_count} needs review
                                  </Badge>
                                )}
                              </td>
                              <td>{enrolled}</td>
                              <td style={{ color: 'var(--present)', fontWeight: 600 }}>{present}</td>
                              <td style={{ color: 'var(--absent)', fontWeight: 600 }}>{absent}</td>
                              <td>
                                <Group gap="xs" align="center">
                                  <Progress
                                    value={pct}
                                    color={pct >= 80 ? 'green' : pct >= 50 ? 'yellow' : 'red'}
                                    size="sm"
                                    radius="xl"
                                    style={{ width: 80 }}
                                  />
                                  <Text size="sm" fw={700}>
                                    {isSubmitted && enrolled > 0 ? `${pct}%` : '—'}
                                  </Text>
                                </Group>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Breakdown Cards (< 768px) */}
                <div className="reports-mobile-card-list">
                  {filteredClasses.length === 0 ? (
                    <div className="reports-mobile-empty">
                      No classes match the selected Section and Grade filters.
                    </div>
                  ) : (
                    filteredClasses.map((c: any) => {
                      const enrolled = Number(c.enrolled_count || 0);
                      const present = Number(c.present_count || 0);
                      const absent = Number(c.absent_count || 0);
                      const pct = enrolled > 0 ? Math.round(((present + Number(c.late_count || 0)) / enrolled) * 100) : 0;
                      const isSubmitted = c.session_status === 'submitted';
                      const teacherName = c.class_teacher_name
                        ? c.class_teacher_name.replace(/^DEMO ONLY:\s*/i, '').replace(/\s*\(Synthetic Teacher\)/i, '').trim()
                        : 'Unassigned';

                      return (
                        <div key={`m-cls-${c.class_id}`} className="reports-mobile-card">
                          <div className="reports-mobile-card-top">
                            <div>
                              <div className="reports-mobile-card-title">
                                {c.class_name}
                                {homeroomClassIdSet.has(Number(c.class_id)) && (
                                  <Badge color="indigo" variant="light" size="xs" ml={6}>Homeroom</Badge>
                                )}
                              </div>
                              <div className="reports-mobile-card-sub">{teacherName}</div>
                            </div>
                            <Text
                              component="span"
                              size="xs"
                              fw={600}
                              c={isSubmitted ? 'var(--present, #059669)' : 'var(--late, #d97706)'}
                            >
                              {isSubmitted ? 'Submitted' : c.session_status === 'draft' ? 'Draft' : 'Pending'}
                            </Text>
                          </div>

                          <div className="reports-mobile-metrics-row">
                            <span>Enrolled: <strong>{enrolled}</strong></span>
                            <span style={{ color: 'var(--present)' }}>Present: <strong>{present}</strong></span>
                            <span style={{ color: 'var(--absent)' }}>Absent: <strong>{absent}</strong></span>
                          </div>

                          <div className="reports-mobile-progress-row">
                            <Progress
                              value={pct}
                              color={pct >= 80 ? 'green' : pct >= 50 ? 'yellow' : 'red'}
                              size="sm"
                              radius="xl"
                              style={{ flex: 1 }}
                            />
                            <Text size="xs" fw={700}>
                              {isSubmitted && enrolled > 0 ? `${pct}%` : '—'}
                            </Text>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </Paper>

              {/* Absent Students Contact Directory */}
              <Paper radius="lg" withBorder shadow="xs" className="reports-table-card">
                <div className="reports-card-header">
                  <div>
                    <h3 className="reports-card-title">Absent Students Action Directory</h3>
                    <p className="reports-card-subtext">
                      Guardian telephone numbers for immediate school administrative verification
                    </p>
                  </div>
                  <Text
                    component="span"
                    size="sm"
                    fw={700}
                    style={{ color: 'var(--absent, #dc2626)' }}
                  >
                    {filteredAbsentStudents.length} Absentees
                  </Text>
                </div>

                <div className="reports-desktop-table table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Admission No</th>
                        <th>Student Name</th>
                        <th>Class</th>
                        <th>Guardian Name</th>
                        <th>Guardian Phone (Call Action)</th>
                        <th>Remarks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredAbsentStudents.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                            No absent students recorded for this date{selectedSection !== 'all' || selectedGrade !== 'all' ? ' in selected filters' : ''}.
                          </td>
                        </tr>
                      ) : (
                        filteredAbsentStudents.map((st: any) => (
                          <tr key={st.id}>
                            <td><strong>{st.admission_no}</strong></td>
                            <td>{st.full_name}</td>
                            <td><Badge color="gray" variant="light" size="sm">{st.class_name}</Badge></td>
                            <td>{st.guardian_name || '—'}</td>
                            <td>
                              {st.guardian_phone ? (
                                <a
                                  href={`tel:${st.guardian_phone}`}
                                  className="reports-phone-btn"
                                  style={{ textDecoration: 'none' }}
                                >
                                  <Button
                                    variant="light"
                                    color="blue"
                                    size="xs"
                                    leftSection={<Phone size={12} />}
                                  >
                                    {st.guardian_phone}
                                  </Button>
                                </a>
                              ) : (
                                <Text size="xs" c="dimmed">Not provided</Text>
                              )}
                            </td>
                            <td style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                              {st.remarks || 'No reason specified'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Absentee Call Cards (< 768px) */}
                <div className="reports-mobile-card-list">
                  {filteredAbsentStudents.length === 0 ? (
                    <div className="reports-mobile-empty">
                      No absent students recorded for this date{selectedSection !== 'all' || selectedGrade !== 'all' ? ' in selected filters' : ''}.
                    </div>
                  ) : (
                    filteredAbsentStudents.map((st: any) => (
                      <div key={`m-abs-${st.id}`} className="reports-mobile-card reports-mobile-card--absent">
                        <div className="reports-mobile-card-top">
                          <div>
                            <div className="reports-mobile-card-title">{st.full_name}</div>
                            <div className="reports-mobile-card-sub">
                              Index #{st.admission_no} &bull; {st.guardian_name || 'Guardian N/A'}
                            </div>
                          </div>
                          <Badge color="gray" variant="light" size="sm">{st.class_name}</Badge>
                        </div>

                        <div className="reports-mobile-absent-remark">
                          Reason: {st.remarks || 'No reason specified'}
                        </div>

                        {st.guardian_phone ? (
                          <a
                            href={`tel:${st.guardian_phone}`}
                            className="reports-mobile-call-link"
                          >
                            <Button
                              variant="light"
                              color="blue"
                              fullWidth
                              size="sm"
                              style={{ minHeight: 44 }}
                              leftSection={<Phone size={15} />}
                            >
                              Call {st.guardian_phone}
                            </Button>
                          </a>
                        ) : (
                          <Text size="xs" c="dimmed">Guardian phone not provided</Text>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </Paper>
            </>
          )}
        </>
      )}

      {activeTab === 'monthly' && (
        <Paper radius="lg" withBorder shadow="xs" className="reports-table-card">
          <div className="reports-card-header">
            <div>
              <h3 className="reports-card-title">
                Monthly Attendance Register — {classes.find((c) => c.id === effectiveMonthlyClassId)?.name}
              </h3>
              <p className="reports-card-subtext">
                Legend: <strong>P</strong> (Present) • <strong>A</strong> (Absent) • <strong>L</strong> (Late) • <strong>E</strong> (Excused) • <strong>R</strong> (Needs review)
              </p>
              {Object.keys(monthlyCalendarOverrides).length > 0 && (
                <Group gap={6} mt={6} wrap="wrap">
                  {Object.values(monthlyCalendarOverrides).map((ov: any) => {
                    const color =
                      ov.day_type === 'holiday'
                        ? 'red'
                        : ov.day_type === 'exam_day'
                          ? 'indigo'
                          : ov.day_type === 'special_school_day'
                            ? 'teal'
                            : 'orange';
                    return (
                      <Badge key={ov.id || ov.calendar_date} color={color} variant="light" size="xs">
                        {ov.calendar_date.slice(5)}: {ov.title}
                      </Badge>
                    );
                  })}
                </Group>
              )}
            </div>
          </div>

          {loadingMonthly ? (
            <LoadingState message="Loading monthly register matrix..." minHeight={240} />
          ) : (
            <div className="table-responsive reports-monthly-scroll">
              <table className="data-table reports-monthly-table" style={{ fontSize: '0.8rem' }}>
                <thead>
                  <tr>
                    <th className="reports-sticky-col reports-sticky-roll" style={{ width: 50 }}>Roll</th>
                    <th className="reports-sticky-col reports-sticky-name">Student Name</th>
                    {monthlyData?.sessions?.map((sess: any) => {
                      const calOv = monthlyCalendarOverrides[sess.date];
                      const ovBg =
                        calOv?.day_type === 'holiday'
                          ? '#fee2e2'
                          : calOv?.day_type === 'exam_day'
                            ? '#e0e7ff'
                            : calOv?.day_type === 'special_school_day'
                              ? '#ccfbf1'
                              : calOv
                                ? '#ffedd5'
                                : undefined;
                      const ovDot =
                        calOv?.day_type === 'holiday'
                          ? '#dc2626'
                          : calOv?.day_type === 'exam_day'
                            ? '#4f46e5'
                            : calOv?.day_type === 'special_school_day'
                              ? '#0d9488'
                              : calOv
                                ? '#ea580c'
                                : undefined;
                      const headerCell = (
                        <th
                          key={sess.id}
                          style={{
                            textAlign: 'center',
                            padding: '0.5rem 0.35rem',
                            minWidth: 38,
                            backgroundColor: ovBg,
                            borderBottom: ovDot ? `2px solid ${ovDot}` : undefined
                          }}
                        >
                          <span>{sess.date.slice(8)}</span>
                          {ovDot && (
                            <span
                              style={{
                                display: 'inline-block',
                                width: 5,
                                height: 5,
                                borderRadius: '50%',
                                backgroundColor: ovDot,
                                marginLeft: 3,
                                verticalAlign: 'super'
                              }}
                              aria-hidden="true"
                            />
                          )}
                        </th>
                      );

                      return calOv ? (
                        <Tooltip key={sess.id} label={`${calOv.title} (${calOv.is_school_day ? 'School Open' : 'School Closed'})`}>
                          {headerCell}
                        </Tooltip>
                      ) : (
                        headerCell
                      );
                    })}
                    <th style={{ textAlign: 'center' }}>% Present or late</th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyData?.students?.map((st: any) => {
                    const studentRecords = monthlyData.attendanceGrid[st.id] || {};
                    const marks = Object.values(studentRecords).filter(status => status !== 'needs_review');
                    const attended = marks.filter(status => status === 'present' || status === 'late').length;

                    return (
                      <tr key={st.id}>
                        <td className="reports-sticky-col reports-sticky-roll"><strong>#{st.roll_number || '-'}</strong></td>
                        <td className="reports-sticky-col reports-sticky-name">
                          <div style={{ fontWeight: 600 }}>{st.full_name}</div>
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{st.admission_no}</div>
                        </td>
                        {monthlyData.sessions?.map((sess: any) => {
                          const status = studentRecords[sess.date];
                          const markConfig =
                            status === 'present'
                              ? { letter: 'P', color: 'var(--present, #059669)' }
                              : status === 'absent'
                                ? { letter: 'A', color: 'var(--absent, #dc2626)' }
                                : status === 'late'
                                  ? { letter: 'L', color: 'var(--late, #d97706)' }
                                  : status === 'excused'
                                    ? { letter: 'E', color: 'var(--primary, #2563eb)' }
                                    : status === 'needs_review'
                                      ? { letter: 'R', color: '#7c3aed' }
                                      : { letter: '-', color: 'var(--text-muted, #94a3b8)' };

                          return (
                            <td key={sess.id} style={{ textAlign: 'center', padding: '0.4rem 0.2rem' }}>
                              <Text
                                component="span"
                                size="xs"
                                fw={700}
                                style={{ color: markConfig.color, display: 'inline-block', minWidth: 20 }}
                              >
                                {markConfig.letter}
                              </Text>
                            </td>
                          );
                        })}
                        <td style={{ textAlign: 'center', fontWeight: 700 }}>
                          {marks.length > 0 ? `${Math.round((attended / marks.length) * 100)}%` : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Paper>
      )}
    </div>
  );
};
