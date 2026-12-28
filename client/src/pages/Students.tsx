import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Users,
  Search,
  Plus,
  Upload,
  Download,
  X,
  Phone,
  Calendar,
  FileSpreadsheet,
  Maximize2,
  CheckCircle2,
  UserCheck,
  Building,
  RotateCcw,
  ShieldCheck,
  History,
  FileDown
} from 'lucide-react';
import {
  Modal,
  Badge,
  Paper,
  Text,
  Group,
  Stack,
  SimpleGrid,
  Box,
  ScrollArea,
  Button,
  SegmentedControl,
  Checkbox,
  Alert,
  Switch,
  Radio,
  Tabs
} from '@mantine/core';
import { api } from '../api/client';
import { StudentFullView } from './StudentFullView';
import { AddStudentView } from './AddStudentView';
import { EmptyState, LoadingState, showAppNotification } from '../ui/mantine';
import './students.css';

interface StudentsProps {
  user: any;
  onNavigate?: (tab: string) => void;
  registerNavGuard?: (guard: ((targetTab: string) => boolean) | null) => void;
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `imp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const Students: React.FC<StudentsProps> = ({ user, onNavigate, registerNavGuard }) => {
  const [students, setStudents] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [grades, setGrades] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [exportCapabilities, setExportCapabilities] = useState<{
    canExportFull: boolean;
    canExportBasicRoster: boolean;
    roleSummary: string;
  }>({ canExportFull: false, canExportBasicRoster: false, roleSummary: '' });

  // Full View State
  const [fullViewStudentId, setFullViewStudentId] = useState<number | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGrade, setSelectedGrade] = useState<string>('');
  const [selectedClass, setSelectedClass] = useState<string>('');
  const [selectedStatus, setSelectedStatus] = useState<string>('');
  const [filterUnassigned, setFilterUnassigned] = useState(false);
  const [filterMissingData, setFilterMissingData] = useState(false);

  // Registry Health Check State
  const [showIntegrityPanel, setShowIntegrityPanel] = useState(false);
  const [integrityLoading, setIntegrityLoading] = useState(false);
  const [integrityReport, setIntegrityReport] = useState<any | null>(null);

  // Views & Modals
  const [isAddingStudent, setIsAddingStudent] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportChoice, setExportChoice] = useState<'full_registry' | 'import_template' | 'basic_roster'>('full_registry');

  // CSV Import State
  const [importModalTab, setImportModalTab] = useState<string>('upload');
  const [importMode, setImportMode] = useState<'create' | 'update'>('create');
  const [errorPolicy, setErrorPolicy] = useState<'reject_all' | 'valid_only'>('reject_all');
  const [csvText, setCsvText] = useState('');
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<any | null>(null);
  const [showOnlyIssues, setShowOnlyIssues] = useState(false);
  const [confirmPotentialDuplicates, setConfirmPotentialDuplicates] = useState(false);
  const [confirmEnrollmentChanges, setConfirmEnrollmentChanges] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => newIdempotencyKey());
  const [importing, setImporting] = useState(false);
  const [importBatches, setImportBatches] = useState<any[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';

  const loadInitialData = useCallback(async () => {
    try {
      const [classRes, gradeRes, capRes] = await Promise.all([
        api.getClasses(),
        api.getGrades(),
        api.getStudentExportCapabilities().catch(() => ({
          canExportFull: isAdmin,
          canExportBasicRoster: isAdmin,
          roleSummary: user?.role || ''
        }))
      ]);
      setClasses(classRes.classes || []);
      setGrades(gradeRes.grades || []);
      setExportCapabilities(capRes);
      if (capRes.canExportFull) {
        setExportChoice('full_registry');
      } else if (capRes.canExportBasicRoster) {
        setExportChoice('basic_roster');
      }
    } catch (err) {
      console.error('Failed to load classes or grades:', err);
    }
  }, [isAdmin, user?.role]);

  const fetchStudents = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.getStudents({
        q: searchQuery,
        grade: selectedGrade ? Number(selectedGrade) : undefined,
        classId: selectedClass ? Number(selectedClass) : undefined,
        status: selectedStatus || undefined,
        unassigned: filterUnassigned || undefined,
        missingData: filterMissingData || undefined
      });
      setStudents(res.students || []);
    } catch (err) {
      console.error('Failed to fetch students:', err);
    } finally {
      setLoading(false);
    }
  }, [searchQuery, selectedGrade, selectedClass, selectedStatus, filterUnassigned, filterMissingData]);

  const loadIntegrityReport = useCallback(async () => {
    try {
      setIntegrityLoading(true);
      const report = await api.getStudentIntegrityCheck();
      setIntegrityReport(report);
    } catch (err: any) {
      showAppNotification.error('Registry Check Failed', err.message || 'Unable to run student registry check.');
    } finally {
      setIntegrityLoading(false);
    }
  }, []);

  const loadImportBatches = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setLoadingBatches(true);
      const res = await api.getStudentImportBatches(20);
      setImportBatches(res.batches || []);
    } catch (err) {
      console.error('Failed to load import batch history:', err);
    } finally {
      setLoadingBatches(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadInitialData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadInitialData]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchStudents();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchStudents]);

  const resetPreviewState = useCallback(() => {
    setImportPreview(null);
    setConfirmPotentialDuplicates(false);
    setConfirmEnrollmentChanges(false);
    setShowOnlyIssues(false);
    setIdempotencyKey(newIdempotencyKey());
  }, []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setCsvText(content);
      setSelectedFileName(file.name);
      resetPreviewState();
    } catch (err: any) {
      showAppNotification.error('File Read Error', err.message || 'Unable to read selected CSV file.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownloadTemplate = async () => {
    try {
      const { blob, filename } = await api.downloadStudentImportTemplate(importMode);
      triggerBlobDownload(blob, filename);
    } catch (err: any) {
      showAppNotification.error('Template Download Failed', err.message);
    }
  };

  const handleCsvPreview = async () => {
    if (!csvText.trim()) return;
    const source = csvText;
    const modeAtPreview = importMode;
    resetPreviewState();

    try {
      setImporting(true);
      const preview = await api.importCsv({
        csvText: source,
        execute: false,
        importMode: modeAtPreview,
        errorPolicy
      });
      setImportPreview({ ...preview, source, modeAtPreview });
    } catch (err: any) {
      showAppNotification.error('CSV Validation Failed', err.message);
    } finally {
      setImporting(false);
    }
  };

  const handleCsvCommit = async () => {
    if (!importPreview || importPreview.source !== csvText || importPreview.modeAtPreview !== importMode) return;
    if (!importPreview.validCount) return;

    try {
      setImporting(true);
      const res = await api.importCsv({
        csvText: importPreview.source,
        execute: true,
        importMode,
        errorPolicy,
        confirmPotentialDuplicates,
        confirmEnrollmentChanges,
        idempotencyKey
      });

      const actionLabel =
        importMode === 'update'
          ? `Updated ${res.updatedCount} student record(s)${res.skippedCount ? ` (${res.skippedCount} skipped)` : ''}.`
          : `Imported ${res.importedCount} student record(s)${res.skippedCount ? ` (${res.skippedCount} skipped)` : ''}.`;

      showAppNotification.success('Bulk Import Complete', actionLabel);
      setShowImportModal(false);
      setCsvText('');
      setSelectedFileName(null);
      resetPreviewState();
      void fetchStudents();
      if (showIntegrityPanel) void loadIntegrityReport();
    } catch (err: any) {
      showAppNotification.error('Import Failed', err.message);
    } finally {
      setImporting(false);
    }
  };

  const handleDownloadErrorCsv = () => {
    if (!importPreview?.errorCsv) return;
    const blob = new Blob([importPreview.errorCsv], { type: 'text/csv;charset=utf-8;' });
    triggerBlobDownload(blob, `skoolsys-import-errors-${importMode}-${new Date().toISOString().split('T')[0]}.csv`);
  };

  const handleServerExportCsv = async (choice: 'full_registry' | 'import_template' | 'basic_roster') => {
    try {
      setExporting(true);
      const scope = choice === 'basic_roster' ? 'basic_roster' : 'full';
      const format = choice === 'import_template' ? 'import_template' : 'registry';
      const { blob, filename } = await api.exportStudentsCsv({
        q: searchQuery.trim() || undefined,
        grade: selectedGrade ? Number(selectedGrade) : undefined,
        classId: selectedClass ? Number(selectedClass) : undefined,
        status: selectedStatus || undefined,
        scope,
        format
      });
      triggerBlobDownload(blob, filename);
      setShowExportModal(false);
      showAppNotification.success('Export Ready', `Downloaded ${filename}.`);
    } catch (err: any) {
      showAppNotification.error('Export Failed', err.message || 'Unable to export student CSV.');
    } finally {
      setExporting(false);
    }
  };

  const handleExportButtonClick = () => {
    if (exportCapabilities.canExportFull) {
      setExportChoice('full_registry');
      setShowExportModal(true);
    } else if (exportCapabilities.canExportBasicRoster) {
      setExportChoice('basic_roster');
      setShowExportModal(true);
    }
  };

  const handleResetFilters = () => {
    setSearchQuery('');
    setSelectedGrade('');
    setSelectedClass('');
    setSelectedStatus('');
    setFilterUnassigned(false);
    setFilterMissingData(false);
  };

  const sampleCreateTemplate = `index_no,full_name,name_with_initials,dob,gender,address,class_name,guardian_name,guardian_relation,guardian_occupation,phone_1,phone_2,email
00125,Mohamed Rinas Shihab,M.R. Shihab,2012-05-15,Male,No 45 Beach Rd Kattankudy,Grade 6-A,Mohamed Shihab,Father,Businessman,0771234567,0652245678,shihab@example.com
16088,Fathima Zahra Careem,F.Z. Careem,2012-08-20,Female,No 12 Station Rd Kattankudy,Grade 6-A,Abdul Careem,Father,Teacher,0777654321,,careem@example.com`;

  const sampleUpdateTemplate = `index_no,full_name,name_with_initials,dob,gender,address,class_name,guardian_name,guardian_relation,guardian_occupation,phone_1,phone_2,email,status
16001,,,,,No 88 New Beach Rd Kattankudy,,,,Senior Engineer,0771234567,,,Active`;

  // Summary Metrics
  const metrics = useMemo(() => {
    const total = students.length;
    const active = students.filter((s) => s.status === 'Active').length;
    const male = students.filter((s) => s.gender === 'Male').length;
    const female = students.filter((s) => s.gender === 'Female').length;
    const uniqueClasses = new Set(students.map((s) => s.class_name).filter(Boolean)).size;
    return { total, active, male, female, uniqueClasses };
  }, [students]);

  const hasActiveFilters = Boolean(
    searchQuery.trim() || selectedGrade || selectedClass || selectedStatus || filterUnassigned || filterMissingData
  );

  const canCheckRegistry =
    exportCapabilities.canExportFull ||
    exportCapabilities.canExportBasicRoster ||
    isAdmin;

  const canCommitImport = Boolean(
    importPreview &&
      importPreview.source === csvText &&
      importPreview.modeAtPreview === importMode &&
      importPreview.validCount > 0 &&
      (errorPolicy === 'valid_only' || importPreview.errorCount === 0) &&
      (!importPreview.requiresDuplicateReview || confirmPotentialDuplicates) &&
      (!importPreview.requiresEnrollmentConfirmation || confirmEnrollmentChanges)
  );

  const filteredPreviewRows = useMemo(() => {
    const rows = importPreview?.preview || [];
    if (!showOnlyIssues) return rows;
    return rows.filter((r: any) => (r.errors?.length || 0) > 0 || (r.warnings?.length || 0) > 0);
  }, [importPreview, showOnlyIssues]);

  // Render Full Page New Student Admission View
  if (isAddingStudent) {
    return (
      <AddStudentView
        classes={classes}
        onBack={() => setIsAddingStudent(false)}
        onSuccess={(newId) => {
          setIsAddingStudent(false);
          setFullViewStudentId(newId);
          void fetchStudents();
        }}
        onNavigate={onNavigate}
        registerNavGuard={registerNavGuard}
      />
    );
  }

  // Render Full View if a student is selected
  if (fullViewStudentId !== null) {
    return (
      <StudentFullView
        studentId={fullViewStudentId}
        onBack={() => setFullViewStudentId(null)}
        user={user}
        onStudentUpdated={fetchStudents}
        onNavigate={onNavigate}
        registerNavGuard={registerNavGuard}
      />
    );
  }

  return (
    <div className="students-page">
      {/* Header & Action Bar */}
      <div className="students-header">
        <div className="students-header-titles">
          <h2 className="students-title">Student Information Records</h2>
          <p className="students-subtitle">
            Permanent admission registry, class enrollment rosters, and verified guardian contact records.
          </p>
        </div>

        <div className="students-header-actions">
          {canCheckRegistry && (
            <button
              type="button"
              onClick={() => {
                const next = !showIntegrityPanel;
                setShowIntegrityPanel(next);
                if (next) void loadIntegrityReport();
              }}
              className="btn btn-secondary btn-sm"
              title="Run student registry completeness & duplicate checks"
            >
              <ShieldCheck size={14} />
              <span>Check Registry</span>
            </button>
          )}

          {(exportCapabilities.canExportFull || exportCapabilities.canExportBasicRoster) && (
            <button
              type="button"
              onClick={handleExportButtonClick}
              className="btn btn-secondary btn-sm"
              title="Export filtered student records as CSV"
            >
              <Download size={14} />
              <span>{exportCapabilities.canExportFull ? 'Export CSV' : 'Export Roster CSV'}</span>
            </button>
          )}

          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => {
                  setImportModalTab('upload');
                  setShowImportModal(true);
                  void loadImportBatches();
                }}
                className="btn btn-secondary btn-sm"
                title="Bulk import or update students via CSV"
              >
                <Upload size={14} />
                <span>Bulk CSV Import</span>
              </button>

              <button
                type="button"
                onClick={() => setIsAddingStudent(true)}
                className="btn btn-primary btn-sm"
                title="Register a new student admission"
              >
                <Plus size={14} />
                <span>Add New Student</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Registry Health & Integrity Check Panel */}
      {showIntegrityPanel && (
        <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)">
          <Group justify="space-between" align="center" mb="xs">
            <Group gap="xs">
              <ShieldCheck size={18} color="var(--primary, #2563eb)" />
              <Text fw={700} size="sm">
                Student Registry Integrity Check
              </Text>
              {integrityReport?.academicYear?.name && (
                <Badge size="xs" variant="light" color="blue">
                  Year {integrityReport.academicYear.name}
                </Badge>
              )}
            </Group>
            <Group gap="xs">
              <Button
                variant="subtle"
                size="xs"
                onClick={() => void loadIntegrityReport()}
                loading={integrityLoading}
              >
                Refresh
              </Button>
              <Button variant="subtle" color="gray" size="xs" onClick={() => setShowIntegrityPanel(false)}>
                Close
              </Button>
            </Group>
          </Group>

          {integrityLoading && !integrityReport ? (
            <LoadingState message="Inspecting student records..." minHeight={60} />
          ) : integrityReport ? (
            <Stack gap="sm">
              <Group gap="sm" wrap="wrap">
                <Badge variant="light" color="slate" size="md">
                  Active Students: {integrityReport.summary?.activeStudents ?? 0}
                </Badge>
                {integrityReport.scope === 'school' && (
                  <Button
                    size="xs"
                    variant={filterUnassigned ? 'filled' : 'light'}
                    color={integrityReport.summary?.unassignedCount > 0 ? 'orange' : 'green'}
                    onClick={() => {
                      setFilterUnassigned((prev) => !prev);
                      setFilterMissingData(false);
                    }}
                  >
                    Unassigned to Class: {integrityReport.summary?.unassignedCount ?? 0}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant={filterMissingData ? 'filled' : 'light'}
                  color={integrityReport.summary?.missingDataCount > 0 ? 'yellow' : 'green'}
                  onClick={() => {
                    setFilterMissingData((prev) => !prev);
                    setFilterUnassigned(false);
                  }}
                >
                  Missing Fields / Roll No: {integrityReport.summary?.missingDataCount ?? 0}
                </Button>
                {integrityReport.scope === 'school' && (
                  <Badge
                    variant="light"
                    color={integrityReport.summary?.duplicateIndexGroupsCount > 0 ? 'red' : 'green'}
                    size="md"
                  >
                    Duplicate Index Nos: {integrityReport.summary?.duplicateIndexGroupsCount ?? 0}
                  </Badge>
                )}
              </Group>
            </Stack>
          ) : null}
        </Paper>
      )}

      {/* Summary KPI Metric Cards */}
      <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing="sm">
        <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)">
          <Group justify="space-between" align="center">
            <Stack gap={2}>
              <Text size="xs" fw={700} c="dimmed" tt="uppercase" lts="0.04em">
                Total Enrolled
              </Text>
              <Text size="xl" fw={800} c="var(--text-main)" style={{ fontSize: '1.65rem', lineHeight: 1.1 }}>
                {metrics.total}
              </Text>
            </Stack>
            <Box
              style={{
                width: 44,
                height: 44,
                borderRadius: 8,
                background: 'var(--primary-light, #eff6ff)',
                color: 'var(--primary, #2563eb)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <Users size={22} />
            </Box>
          </Group>
        </Paper>

        <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)">
          <Group justify="space-between" align="center">
            <Stack gap={2}>
              <Text size="xs" fw={700} c="dimmed" tt="uppercase" lts="0.04em">
                Active Pupils
              </Text>
              <Text size="xl" fw={800} c="statusGreen.7" style={{ fontSize: '1.65rem', lineHeight: 1.1 }}>
                {metrics.active}
              </Text>
            </Stack>
            <Box
              style={{
                width: 44,
                height: 44,
                borderRadius: 8,
                background: 'var(--present-bg, #ecfdf5)',
                color: 'var(--present, #10b981)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <UserCheck size={22} />
            </Box>
          </Group>
        </Paper>

        <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)">
          <Group justify="space-between" align="center">
            <Stack gap={2}>
              <Text size="xs" fw={700} c="dimmed" tt="uppercase" lts="0.04em">
                Gender Breakdown
              </Text>
              <Text size="xl" fw={800} c="var(--text-main)" style={{ fontSize: '1.65rem', lineHeight: 1.1 }}>
                {metrics.male}M <Text component="span" size="sm" c="dimmed" fw={600}>/ {metrics.female}F</Text>
              </Text>
            </Stack>
            <Box
              style={{
                width: 44,
                height: 44,
                borderRadius: 8,
                background: 'var(--late-bg, #fffbeb)',
                color: 'var(--late, #d97706)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <Calendar size={22} />
            </Box>
          </Group>
        </Paper>

        <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)">
          <Group justify="space-between" align="center">
            <Stack gap={2}>
              <Text size="xs" fw={700} c="dimmed" tt="uppercase" lts="0.04em">
                Classes Represented
              </Text>
              <Text size="xl" fw={800} c="refinedBlue.7" style={{ fontSize: '1.65rem', lineHeight: 1.1 }}>
                {metrics.uniqueClasses} <Text component="span" size="xs" c="dimmed" fw={600}>Active</Text>
              </Text>
            </Stack>
            <Box
              style={{
                width: 44,
                height: 44,
                borderRadius: 8,
                background: 'var(--excused-bg, #f0fdf4)',
                color: 'var(--excused, #059669)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <Building size={22} />
            </Box>
          </Group>
        </Paper>
      </SimpleGrid>

      {/* Filter & Search Toolbar */}
      <Paper withBorder radius="md" p="md" bg="var(--bg-surface, #ffffff)" className="students-filter-card">
        <div className="students-filter-row">
          <div className="students-search-wrapper">
            <Search size={16} className="students-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="students-search-input"
              placeholder="Search by Admission No, Name, or Phone..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search students"
            />
            {searchQuery && (
              <button
                type="button"
                className="students-search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="Clear student search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="students-filter-select-group">
            <select
              className="form-select students-select"
              value={selectedGrade}
              onChange={(e) => {
                setSelectedGrade(e.target.value);
                setSelectedClass('');
              }}
              aria-label="Filter by Grade"
            >
              <option value="">All Grades</option>
              {grades.map((g) => (
                <option key={g} value={g}>Grade {g}</option>
              ))}
            </select>

            <select
              className="form-select students-select"
              value={selectedClass}
              onChange={(e) => setSelectedClass(e.target.value)}
              aria-label="Filter by Class"
            >
              <option value="">All Classes</option>
              {classes
                .filter((c) => !selectedGrade || c.grade === Number(selectedGrade))
                .map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
            </select>

            <select
              className="form-select students-select"
              value={selectedStatus}
              onChange={(e) => setSelectedStatus(e.target.value)}
              aria-label="Filter by Status"
            >
              <option value="">All Statuses</option>
              <option value="Active">Active</option>
              <option value="Transferred">Transferred</option>
              <option value="Graduated">Graduated</option>
              <option value="Suspended">Suspended</option>
            </select>
          </div>
        </div>

        {/* Active Filters Display */}
        {hasActiveFilters && (
          <div className="students-active-filters-bar">
            <span className="students-active-filters-label">Active Filters:</span>
            {searchQuery && (
              <span className="students-filter-tag">
                Query: &ldquo;{searchQuery}&rdquo;
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setSearchQuery('')}
                  aria-label="Remove search filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {selectedGrade && (
              <span className="students-filter-tag">
                Grade: {selectedGrade}
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setSelectedGrade('')}
                  aria-label="Remove grade filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {selectedClass && (
              <span className="students-filter-tag">
                Class: {classes.find((c) => c.id === Number(selectedClass))?.name || selectedClass}
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setSelectedClass('')}
                  aria-label="Remove class filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {selectedStatus && (
              <span className="students-filter-tag">
                Status: {selectedStatus}
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setSelectedStatus('')}
                  aria-label="Remove status filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {filterUnassigned && (
              <span className="students-filter-tag">
                Unassigned Only
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setFilterUnassigned(false)}
                  aria-label="Remove unassigned filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {filterMissingData && (
              <span className="students-filter-tag">
                Missing Fields / Roll No
                <button
                  type="button"
                  className="students-filter-tag-close"
                  onClick={() => setFilterMissingData(false)}
                  aria-label="Remove missing data filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}

            <button
              type="button"
              className="students-reset-filters-btn"
              onClick={handleResetFilters}
            >
              Reset Filters
            </button>
          </div>
        )}
      </Paper>

      {/* Student Records Table Card */}
      <Paper withBorder radius="md" bg="var(--bg-surface, #ffffff)" className="students-table-card card" style={{ padding: 0 }}>
        <ScrollArea>
          <table className="students-table data-table">
            <thead>
              <tr>
                <th style={{ width: '125px' }}>Admission No</th>
                <th style={{ width: '75px' }}>Roll No</th>
                <th>Student Full Name</th>
                <th style={{ width: '120px' }}>Class</th>
                <th style={{ width: '90px' }}>Gender</th>
                <th>Guardian Contact</th>
                <th style={{ width: '110px' }}>Status</th>
                <th style={{ textAlign: 'right', width: '150px' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={8} style={{ padding: '3.5rem 1rem' }}>
                    <LoadingState message="Loading student records..." minHeight={120} />
                  </td>
                </tr>
              ) : students.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: '2.5rem 1rem' }}>
                    <EmptyState
                      icon={<Users size={36} />}
                      title="No Student Records Found"
                      description={
                        hasActiveFilters
                          ? 'No student admissions match the active search criteria and filters.'
                          : 'No students have been enrolled in the registry yet.'
                      }
                      action={
                        hasActiveFilters ? (
                          <Button
                            variant="light"
                            color="refinedBlue"
                            size="xs"
                            leftSection={<RotateCcw size={14} />}
                            onClick={handleResetFilters}
                          >
                            Clear Active Filters
                          </Button>
                        ) : undefined
                      }
                      withBorder={false}
                    />
                  </td>
                </tr>
              ) : (
                students.map((st) => (
                  <tr key={st.id}>
                    <td>
                      <span
                        className="students-adm-badge"
                        onClick={() => setFullViewStudentId(st.id)}
                        title="Click to view comprehensive student dossier"
                      >
                        {st.admission_no}
                      </span>
                    </td>

                    <td>
                      <Text size="sm" fw={700} c={st.roll_number ? 'var(--text-main)' : 'dimmed'}>
                        {st.roll_number ? `#${st.roll_number}` : '—'}
                      </Text>
                    </td>

                    <td>
                      <div className="students-identity-info">
                        <div
                          className="students-name-link"
                          onClick={() => setFullViewStudentId(st.id)}
                          title="Click to view comprehensive full record"
                        >
                          {st.full_name}
                        </div>
                        <div className="students-sub-info">
                          Initials: <strong>{st.name_with_initials || '—'}</strong> • DOB: {st.dob}
                        </div>
                      </div>
                    </td>

                    <td>
                      <Text size="sm" fw={600} c={st.class_name ? 'var(--text-main)' : 'dimmed'}>
                        {st.class_name || 'Unassigned'}
                      </Text>
                    </td>

                    <td>
                      <Text size="sm" c="dimmed">
                        {st.gender}
                      </Text>
                    </td>

                    <td>
                      <div className="students-guardian-cell">
                        <span className="students-guardian-name">{st.guardian_name}</span>
                        <a
                          href={`tel:${st.guardian_phone}`}
                          className="students-guardian-phone"
                          title="Tap to call guardian"
                        >
                          <Phone size={12} />
                          <span>{st.guardian_phone}</span>
                          <span style={{ color: 'var(--text-muted)' }}>({st.guardian_relation})</span>
                        </a>
                      </div>
                    </td>

                    <td>
                      <span className={`badge ${st.status === 'Active' ? 'badge-present' : 'badge-absent'}`}>
                        {st.status}
                      </span>
                    </td>

                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        onClick={() => setFullViewStudentId(st.id)}
                        className="btn btn-primary btn-sm"
                        style={{ padding: '0.4rem 0.75rem', fontWeight: 600 }}
                        title="Open comprehensive student dossier"
                      >
                        <Maximize2 size={13} />
                        <span>Full View</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </ScrollArea>
      </Paper>

      {/* Server-Audited CSV Export Modal */}
      <Modal
        opened={showExportModal}
        onClose={() => setShowExportModal(false)}
        title={
          <Group gap="xs">
            <Download size={18} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">Export Student Records (CSV)</Text>
          </Group>
        }
        size="md"
        radius="md"
        centered
      >
        <Stack gap="md">
          <Text size="sm" c="dimmed">
            Exports reflect your active search & filters ({students.length} matching student(s)). All CSV downloads are formula-sanitized and audit-logged.
          </Text>

          <Radio.Group
            value={exportChoice}
            onChange={(val) => setExportChoice(val as any)}
            label="Select Export Format"
          >
            <Stack gap="xs" mt="xs">
              {exportCapabilities.canExportFull && (
                <>
                  <Radio
                    value="full_registry"
                    label="Full Student Registry (All Personal & Guardian Details)"
                    description="Includes admission no, roll no, DOB, address, guardian contacts, and status."
                  />
                  <Radio
                    value="import_template"
                    label="Bulk Update / Re-Import Compatible CSV"
                    description="Uses canonical import headers (`index_no`, `class_name`, `phone_1`, etc.) for bulk editing and re-upload."
                  />
                </>
              )}
              <Radio
                value="basic_roster"
                label="Basic Class / Section Roster (Privacy-Safe)"
                description="Excludes DOB, home address, and guardian contact details. Contains Roll No, Index No, Name, Gender, Class, and Status."
              />
            </Stack>
          </Radio.Group>

          <Group justify="flex-end" gap="sm" mt="xs">
            <Button variant="default" onClick={() => setShowExportModal(false)} disabled={exporting}>
              Cancel
            </Button>
            <Button
              color="refinedBlue"
              loading={exporting}
              leftSection={<Download size={14} />}
              onClick={() => void handleServerExportCsv(exportChoice)}
            >
              Download CSV
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* CSV Bulk Import Modal */}
      <Modal
        opened={showImportModal}
        onClose={() => setShowImportModal(false)}
        title={
          <Group gap="xs">
            <FileSpreadsheet size={20} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">Bulk Student CSV Import & Update</Text>
          </Group>
        }
        size="xl"
        radius="md"
        centered
      >
        <Tabs value={importModalTab} onChange={(val) => setImportModalTab(val || 'upload')}>
          <Tabs.List mb="md">
            <Tabs.Tab value="upload" leftSection={<Upload size={14} />}>
              Import / Update CSV
            </Tabs.Tab>
            <Tabs.Tab
              value="history"
              leftSection={<History size={14} />}
              onClick={() => void loadImportBatches()}
            >
              Batch History ({importBatches.length})
            </Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="upload">
            <Stack gap="md">
              <Group justify="space-between" align="center" wrap="wrap" gap="sm">
                <Box>
                  <Text size="xs" fw={700} c="dimmed" tt="uppercase" mb={4}>
                    Import Mode
                  </Text>
                  <SegmentedControl
                    value={importMode}
                    onChange={(val) => {
                      const nextMode = val === 'update' ? 'update' : 'create';
                      setImportMode(nextMode);
                      resetPreviewState();
                    }}
                    disabled={importing}
                    data={[
                      { label: 'Create New Students', value: 'create' },
                      { label: 'Update Existing Students', value: 'update' }
                    ]}
                  />
                </Box>

                <Group gap="xs">
                  <Button
                    variant="light"
                    color="slate"
                    size="xs"
                    leftSection={<FileDown size={14} />}
                    onClick={() => void handleDownloadTemplate()}
                    disabled={importing}
                  >
                    Download {importMode === 'update' ? 'Update' : 'Create'} Template
                  </Button>
                  <Button
                    variant="light"
                    color="slate"
                    size="xs"
                    onClick={() => {
                      setCsvText(importMode === 'update' ? sampleUpdateTemplate : sampleCreateTemplate);
                      setSelectedFileName(null);
                      resetPreviewState();
                    }}
                    disabled={importing}
                  >
                    Load Sample
                  </Button>
                </Group>
              </Group>

              <Alert
                color="blue"
                variant="light"
                title={importMode === 'create' ? 'Create New Students Mode' : 'Update Existing Students Mode'}
              >
                <Text size="xs">
                  {importMode === 'create'
                    ? 'Rejects any existing 5-digit Index Number (and Name + Index No duplicates). Leading zeros (e.g. 00125) are preserved. Duplicate dates of birth are allowed.'
                    : 'Matches existing students by Index Number and rejects unknown numbers. Leave optional columns blank to preserve existing values. Permanent identifiers cannot be modified.'}
                </Text>
              </Alert>

              {/* File Upload + Paste Area */}
              <Group justify="space-between" align="center" wrap="wrap" gap="sm">
                <Group gap="xs">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    style={{ display: 'none' }}
                    onChange={(e) => void handleFileSelect(e)}
                    data-testid="csv-file-input"
                  />
                  <Button
                    variant="outline"
                    size="xs"
                    leftSection={<Upload size={14} />}
                    onClick={() => fileInputRef.current?.click()}
                    disabled={importing}
                  >
                    Choose .CSV File
                  </Button>
                  {selectedFileName && (
                    <Badge variant="light" color="blue" size="sm">
                      {selectedFileName}
                    </Badge>
                  )}
                </Group>

                <Button
                  variant="light"
                  color="refinedBlue"
                  size="xs"
                  onClick={() => void handleCsvPreview()}
                  loading={importing}
                  disabled={importing || !csvText.trim()}
                >
                  Validate & Preview CSV
                </Button>
              </Group>

              <textarea
                className="form-textarea"
                rows={5}
                value={csvText}
                onChange={(e) => {
                  setCsvText(e.target.value);
                  setSelectedFileName(null);
                  resetPreviewState();
                }}
                disabled={importing}
                placeholder="Paste CSV rows here..."
                style={{ fontFamily: 'monospace', fontSize: '0.8rem', width: '100%', borderRadius: 8 }}
              />

              {/* Preview Results Table */}
              {importPreview && (
                <Paper withBorder p="sm" radius="md">
                  <Stack gap="sm">
                    <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                      <Group gap="xs" wrap="wrap">
                        <Text size="sm" fw={650}>CSV Validation Summary</Text>
                        <Badge
                          color={importPreview.errorCount ? 'red' : 'green'}
                          variant="light"
                          size="sm"
                        >
                          {importPreview.validCount} valid · {importPreview.errorCount} with errors
                        </Badge>
                        {importPreview.warningCount > 0 && (
                          <Badge color="yellow" variant="light" size="sm">
                            {importPreview.warningCount} warning(s)
                          </Badge>
                        )}
                        {importPreview.enrollmentChangeCount > 0 && (
                          <Badge color="orange" variant="light" size="sm">
                            {importPreview.enrollmentChangeCount} class/status change(s)
                          </Badge>
                        )}
                      </Group>

                      <Group gap="sm">
                        <Switch
                          size="xs"
                          label="Issues only"
                          checked={showOnlyIssues}
                          onChange={(e) => setShowOnlyIssues(e.currentTarget.checked)}
                        />
                        {importPreview.errorCsv && (
                          <Button
                            size="xs"
                            variant="light"
                            color="red"
                            leftSection={<FileDown size={13} />}
                            onClick={handleDownloadErrorCsv}
                          >
                            Download Error Report (.csv)
                          </Button>
                        )}
                      </Group>
                    </Group>

                    <ScrollArea mah={220}>
                      <table className="data-table" style={{ fontSize: '0.78rem' }}>
                        <thead>
                          <tr>
                            <th>Row</th>
                            <th>Index No</th>
                            <th>Student Name</th>
                            <th>Class</th>
                            {importMode === 'update' && <th>Field Changes</th>}
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredPreviewRows.map((p: any) => (
                            <tr key={p.index}>
                              <td>{p.index}</td>
                              <td><code>{p.data?.admission_no || '—'}</code></td>
                              <td>{p.data?.full_name || '—'}</td>
                              <td>{p.data?.class_name || '—'}</td>
                              {importMode === 'update' && (
                                <td>
                                  {p.changes?.length > 0 ? (
                                    <Stack gap={2}>
                                      {p.changes.map((c: any, idx: number) => (
                                        <Text key={idx} size="xs">
                                          <strong>{c.label}:</strong> {c.oldValue || '∅'} → {c.newValue || '∅'}
                                        </Text>
                                      ))}
                                    </Stack>
                                  ) : (
                                    <Text size="xs" c="dimmed">No changes</Text>
                                  )}
                                </td>
                              )}
                              <td>
                                {p.errors?.length > 0 ? (
                                  <span style={{ color: 'var(--absent)' }}>{p.errors.join('; ')}</span>
                                ) : p.warnings?.length > 0 ? (
                                  <span style={{ color: 'var(--late)' }}>{p.warnings.join('; ')}</span>
                                ) : (
                                  <span style={{ color: 'var(--present)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                    <CheckCircle2 size={12} /> Valid
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollArea>

                    {/* Error Handling Policy Selector */}
                    {importPreview.errorCount > 0 && (
                      <Paper withBorder p="xs" radius="sm" bg="var(--bg-subtle, #f8fafc)">
                        <Radio.Group
                          label="Error Policy (Default: Reject All)"
                          value={errorPolicy}
                          onChange={(val) => setErrorPolicy(val === 'valid_only' ? 'valid_only' : 'reject_all')}
                          size="xs"
                        >
                          <Group gap="md" mt={4}>
                            <Radio value="reject_all" label="Reject entire batch when errors exist (Default)" />
                            <Radio
                              value="valid_only"
                              label={`Import ${importPreview.validCount} valid row(s) only & skip ${importPreview.errorCount} failed`}
                              disabled={importPreview.validCount === 0}
                            />
                          </Group>
                        </Radio.Group>
                      </Paper>
                    )}

                    {/* Potential Duplicate Review Confirmation */}
                    {importPreview.requiresDuplicateReview && (
                      <Checkbox
                        data-testid="confirm-duplicates-checkbox"
                        size="xs"
                        color="yellow"
                        checked={confirmPotentialDuplicates}
                        onChange={(e) => setConfirmPotentialDuplicates(e.currentTarget.checked)}
                        label={`I have reviewed the ${importPreview.warningCount} Name + Date of Birth potential duplicate warning(s) and confirm they are distinct pupils.`}
                      />
                    )}

                    {/* Enrollment / Class Change Confirmation */}
                    {importPreview.requiresEnrollmentConfirmation && (
                      <Checkbox
                        data-testid="confirm-enrollment-checkbox"
                        size="xs"
                        color="orange"
                        checked={confirmEnrollmentChanges}
                        onChange={(e) => setConfirmEnrollmentChanges(e.currentTarget.checked)}
                        label={`I confirm ${importPreview.enrollmentChangeCount} class placement or enrollment status change(s) (roll numbers will recalculate automatically).`}
                      />
                    )}
                  </Stack>
                </Paper>
              )}

              <Group justify="flex-end" gap="sm" mt="xs">
                <Button variant="default" onClick={() => setShowImportModal(false)} disabled={importing}>
                  Cancel
                </Button>
                <Button
                  color="refinedBlue"
                  onClick={() => void handleCsvCommit()}
                  loading={importing}
                  disabled={importing || !canCommitImport}
                >
                  {importMode === 'update' ? 'Commit Student Updates' : 'Commit & Import Valid Students'}
                </Button>
              </Group>
            </Stack>
          </Tabs.Panel>

          <Tabs.Panel value="history">
            <Stack gap="sm">
              <Group justify="space-between" align="center">
                <Text size="sm" c="dimmed">
                  Recent committed bulk import and update batches.
                </Text>
                <Button variant="subtle" size="xs" onClick={() => void loadImportBatches()} loading={loadingBatches}>
                  Refresh
                </Button>
              </Group>

              {loadingBatches ? (
                <LoadingState message="Loading import batch history..." minHeight={100} />
              ) : importBatches.length === 0 ? (
                <EmptyState
                  icon={<History size={28} />}
                  title="No Import Batches Recorded"
                  description="Committed bulk student imports and updates will appear here."
                  withBorder={false}
                />
              ) : (
                <ScrollArea mah={320}>
                  <table className="data-table" style={{ fontSize: '0.8rem' }}>
                    <thead>
                      <tr>
                        <th>Batch</th>
                        <th>Timestamp</th>
                        <th>Actor</th>
                        <th>Mode</th>
                        <th>Policy</th>
                        <th>Results</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importBatches.map((b: any) => (
                        <tr key={b.id}>
                          <td><strong>#{b.id}</strong></td>
                          <td>{b.created_at}</td>
                          <td>{b.actor_username || 'admin'}</td>
                          <td>
                            <Badge size="xs" variant="light" color={b.import_mode === 'update' ? 'orange' : 'blue'}>
                              {b.import_mode}
                            </Badge>
                          </td>
                          <td><code>{b.error_policy}</code></td>
                          <td>
                            {b.import_mode === 'update'
                              ? `${b.updated_count} updated`
                              : `${b.imported_count} created`}
                            {b.skipped_count > 0 ? ` · ${b.skipped_count} skipped` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollArea>
              )}
            </Stack>
          </Tabs.Panel>
        </Tabs>
      </Modal>
    </div>
  );
};
