import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Users,
  UserPlus,
  Upload,
  Search,
  Edit2,
  Shield,
  Layers,
  School,
  RefreshCw,
  UserCheck,
  Eye,
  Phone,
  BookOpen,
  History,
  ArrowLeft
} from 'lucide-react';
import {
  Modal,
  TextInput,
  Textarea,
  Select,
  MultiSelect,
  Paper,
  Button,
  Stack,
  Group,
  Text,
  ActionIcon,
  Tooltip,
  Divider,
  SimpleGrid,
  Badge
} from '@mantine/core';
import { useForm, isNotEmpty } from '@mantine/form';
import { api } from '../api/client';
import { isUserAdmin, isUserSuperAdmin, getRoleDisplayLabel, cleanStaffDisplayName } from '../utils/authUtils';
import { useToast } from '../ui/useToast';
import './teachers.css';

interface StaffProps {
  user: any;
  onNavigate?: (tab: string) => void;
}

const STAFF_ACTIVITY_LABELS: Record<string, string> = {
  USER_LOGIN: 'Signed In',
  USER_LOGOUT: 'Signed Out',
  USER_PROFILE_UPDATE: 'Profile Updated',
  USER_EMAIL_CHANGE: 'Email Changed',
  PASSWORD_CHANGE: 'Password Changed',
  REGISTRATION_VERIFIED: 'Account Verified',
  ADMIN_PASSWORD_RESET: 'Temporary Password Issued',
  ATTENDANCE_SUBMIT: 'Attendance Submitted',
  ATTENDANCE_DRAFT: 'Attendance Draft Saved',
  CLASSROOM_STATUS_RECORD: 'Classroom Status Recorded',
  CLASSROOM_STATUS_UPDATE: 'Classroom Status Updated',
  CLASSROOM_STATUS_CSV_EXPORT: 'Classroom Status CSV Exported'
};

function formatStaffDateTime(ts?: string | null, fallback = '—'): string {
  if (!ts) return fallback;
  const raw = String(ts).trim();
  if (!raw) return fallback;
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = new Date(isoCandidate);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleString('en-US', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function formatActivitySummary(evt: any): string {
  const d = evt?.details;
  if (!d) return 'System event';
  if (typeof d === 'string') return d;
  if (d.message) return String(d.message);
  if (d.newEmail) return `Updated email to ${d.newEmail}`;
  if (d.className && d.periodNumber) {
    return `${d.className} · Period ${d.periodNumber} (${d.newStatus || d.status || ''})`.trim();
  }
  if (d.className && d.date) return `${d.className} (${d.date})`;
  if (d.full_name) return `Profile (${d.full_name})`;
  if (d.rangeStart && d.rangeEnd) return `${d.rangeStart} to ${d.rangeEnd} (${d.rowCount ?? 0} rows)`;
  return 'Account activity';
}

export const Teachers: React.FC<StaffProps> = ({ user, onNavigate }) => {
  const { showSuccess, showError } = useToast();
  const isAdmin = isUserAdmin(user);
  const isSuperAdmin = isUserSuperAdmin(user);

  // Data states
  const [staffList, setStaffList] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [sections, setSections] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filter & Search states
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [sectionFilter, setSectionFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  // Modal & full-page view states
  const [showAddModal, setShowAddModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [viewingStaffId, setViewingStaffId] = useState<number | null>(null);
  const [viewingDetail, setViewingDetail] = useState<any | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [selectedStaff, setSelectedStaff] = useState<any | null>(null);

  // Assignment states for Add/Edit
  const [addClassIds, setAddClassIds] = useState<string[]>([]);
  const [addSectionIds, setAddSectionIds] = useState<string[]>([]);
  const [editClassIds, setEditClassIds] = useState<string[]>([]);
  const [editSectionIds, setEditSectionIds] = useState<string[]>([]);

  // Form states powered by @mantine/form (Staff roster only — no credentials)
  const addStaffForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      full_name: '',
      staff_id: '',
      email: '',
      phone_number: '',
      description: '',
      role: 'teacher'
    },
    validate: {
      full_name: isNotEmpty('Full name is required'),
      staff_id: isNotEmpty('Staff ID is required'),
      email: (val) => (val.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim()) ? 'Valid email address is required' : null)
    }
  });

  const editStaffForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      full_name: '',
      staff_id: '',
      email: '',
      phone_number: '',
      description: '',
      role: 'teacher',
      account_status: 'verified'
    },
    validate: {
      full_name: isNotEmpty('Full name is required'),
      staff_id: isNotEmpty('Staff ID is required'),
      email: (val) => (val.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim()) ? 'Valid email address is required' : null)
    }
  });

  // CSV Import State
  const [csvFileContent, setCsvFileContent] = useState<string>('');
  const [fileName, setFileName] = useState<string>('');
  const [importPreview, setImportPreview] = useState<any | null>(null);
  const [importing, setImporting] = useState(false);

  // Load Directory & Structure Data
  const loadStaffData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const [staffRes, classesRes, sectionsRes] = await Promise.all([
        isAdmin ? api.getStaff() : api.getSectionStaff(),
        api.getClasses().catch(() => ({ classes: [] })),
        api.getSections().catch(() => ({ sections: [] }))
      ]);
      setStaffList(staffRes.staff || staffRes.teachers || []);
      setClasses(classesRes.classes || []);
      setSections(sectionsRes.sections || []);
    } catch (err: any) {
      console.error('Failed to load staff directory:', err);
      setError(err.message || 'Unable to load staff directory.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadStaffData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadStaffData]);

  // Governance helper
  const canEditTargetStaff = (staff: any): boolean => {
    if (!staff || !isAdmin) return false;
    if (staff.role === 'admin' && !isSuperAdmin && Number(staff.id) !== Number(user?.id)) {
      return false;
    }
    return true;
  };

  // Filtered List
  const filteredStaff = useMemo(() => {
    return staffList.filter((s) => {
      if (roleFilter !== 'all' && s.role !== roleFilter) {
        return false;
      }

      if (statusFilter === 'verified' && (s.account_status !== 'verified' || !s.is_active)) {
        return false;
      }
      if (statusFilter === 'suspended' && s.account_status !== 'suspended' && s.is_active) {
        return false;
      }

      if (sectionFilter !== 'all') {
        const sId = Number(sectionFilter);
        const headsSection = (s.assigned_sections || []).some((sec: any) => Number(sec.id) === sId);
        const teachesSectionClass = (s.assigned_classes || []).some((cls: any) => Number(cls.section_id) === sId);
        if (!headsSection && !teachesSectionClass) return false;
      }

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesName = (s.full_name || '').toLowerCase().includes(q);
        const matchesStaffId = (s.staff_id || s.username || '').toLowerCase().includes(q);
        const matchesEmail = (s.email || '').toLowerCase().includes(q);
        const matchesPhone = (s.phone_number || '').toLowerCase().includes(q);
        return matchesName || matchesStaffId || matchesEmail || matchesPhone;
      }

      return true;
    });
  }, [staffList, roleFilter, sectionFilter, statusFilter, searchQuery]);

  // KPI Metrics (Verified Active Staff, Administration, Sectional Heads, Teachers)
  const metrics = useMemo(() => {
    const active = staffList.filter((s) => s.account_status === 'verified' && s.is_active).length;
    const adminCount = staffList.filter((s) => s.role === 'admin').length;
    const sectionHeadCount = staffList.filter((s) => s.role === 'section_head').length;
    const teachingCount = staffList.filter((s) => s.role === 'teacher').length;
    return { active, adminCount, sectionHeadCount, teachingCount };
  }, [staffList]);

  // Handle Add Staff Member (creates staff roster record only — no login account)
  const handleAddStaff = addStaffForm.onSubmit(async (values) => {
    try {
      const payload: any = {
        full_name: values.full_name.trim(),
        staff_id: values.staff_id.trim().toUpperCase(),
        contact_email: values.email.trim().toLowerCase() || undefined,
        phone_number: values.phone_number.trim() || undefined,
        description: values.description.trim() || undefined,
        role: values.role,
        classIds: values.role === 'teacher' ? addClassIds.map(Number) : undefined,
        sectionIds: values.role === 'section_head' ? addSectionIds.map(Number) : undefined
      };
      await api.createStaff(payload);
      setShowAddModal(false);
      addStaffForm.reset();
      setAddClassIds([]);
      setAddSectionIds([]);
      await loadStaffData();
      showSuccess(`Staff member "${payload.full_name}" added to roster. Link Google logins in User Management.`);
    } catch (err: any) {
      showError(err.message || 'Failed to create staff record.');
    }
  });

  const viewedStaff = useMemo(() => {
    if (viewingStaffId === null) return null;
    const base = staffList.find((s) => Number(s.id) === Number(viewingStaffId)) || selectedStaff;
    if (!base) return null;
    if (viewingDetail && Number(viewingDetail.id) === Number(base.id)) {
      return { ...base, ...viewingDetail };
    }
    return base;
  }, [viewingStaffId, staffList, selectedStaff, viewingDetail]);

  const fetchStaffDetail = useCallback(async (staffId: number) => {
    setLoadingDetail(true);
    try {
      const res = isAdmin
        ? await api.getStaffMember(staffId)
        : await api.getSectionStaffMember(staffId);
      if (res?.staff) {
        setViewingDetail(res.staff);
      }
    } catch {
      // Keep fallback summary fields from directory list
    } finally {
      setLoadingDetail(false);
    }
  }, [isAdmin]);

  // Open Full-Page Staff Profile
  const openViewPage = (staff: any) => {
    setSelectedStaff(staff);
    setViewingDetail(null);
    setViewingStaffId(Number(staff.id));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    void fetchStaffDetail(Number(staff.id));
  };

  // Open Edit Modal
  const openEditModal = (staff: any) => {
    setSelectedStaff(staff);
    editStaffForm.setValues({
      full_name: staff.full_name || '',
      staff_id: staff.staff_id || (staff.username || '').toUpperCase(),
      email: staff.email || '',
      phone_number: staff.phone_number || '',
      description: staff.description || '',
      role: staff.role || 'teacher',
      account_status: staff.account_status || (staff.is_active ? 'verified' : 'suspended')
    });
    setEditClassIds((staff.assigned_classes || []).map((c: any) => String(c.id)));
    setEditSectionIds((staff.assigned_sections || []).map((s: any) => String(s.id)));
    setShowEditModal(true);
  };

  // Handle Edit Staff Member + Dynamic Assignments
  const handleEditStaff = editStaffForm.onSubmit(async (values) => {
    if (!selectedStaff) return;
    try {
      const payload: any = {
        full_name: values.full_name.trim(),
        staff_id: values.staff_id.trim().toUpperCase(),
        contact_email: values.email.trim().toLowerCase() || null,
        phone_number: values.phone_number.trim() || null,
        description: values.description.trim() || null,
        role: values.role,
        account_status: values.account_status
      };

      // Sync classIds & sectionIds according to role while preserving existing subject allocations
      if (values.role === 'teacher') {
        payload.classIds = editClassIds.map(Number);
        if ((selectedStaff.assigned_sections || []).length > 0) {
          payload.sectionIds = [];
        }
      } else if (values.role === 'section_head') {
        payload.sectionIds = editSectionIds.map(Number);
        payload.classIds = editClassIds.map(Number);
      }

      await api.updateStaff(selectedStaff.id, payload);
      showSuccess(`Staff profile and assignments for "${payload.full_name}" updated.`);
      const updatedId = Number(selectedStaff.id);
      setShowEditModal(false);
      setSelectedStaff(null);
      await loadStaffData();
      if (viewingStaffId !== null && Number(viewingStaffId) === updatedId) {
        await fetchStaffDetail(updatedId);
      }
    } catch (err: any) {
      showError(err.message || 'Failed to update staff record.');
    }
  });

  const openUserManagementForStaff = (staffId: number) => {
    sessionStorage.setItem('skoolsys_user_mgmt_staff_id', String(staffId));
    onNavigate?.('user-management');
  };

  // Handle CSV File Selection
  const handleCsvFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      const text = evt.target?.result as string;
      setCsvFileContent(text);
      try {
        const preview = await api.importStaffCsv({ csvData: text, mode: 'preview' });
        setImportPreview(preview);
      } catch (err: any) {
        showError(err.message || 'Failed to parse CSV preview.');
      }
    };
    reader.readAsText(file);
  };

  const handleCommitImport = async () => {
    if (!csvFileContent) return;
    try {
      setImporting(true);
      const res = await api.importStaffCsv({ csvData: csvFileContent, mode: 'commit' });
      showSuccess(res.message || `Imported ${res.importedCount} staff member(s) for verification.`);
      setShowImportModal(false);
      setCsvFileContent('');
      setFileName('');
      setImportPreview(null);
      loadStaffData();
    } catch (err: any) {
      showError(err.message || 'Failed to import CSV staff.');
    } finally {
      setImporting(false);
    }
  };

  const watchedAddRole = addStaffForm.useWatchValue('role');
  const watchedEditRole = editStaffForm.useWatchValue('role');

  if (error) {
    return (
      <div className="teachers-page">
        <div className="teachers-error-card">
          <p>{error}</p>
          <button onClick={loadStaffData} className="btn btn-primary btn-sm">
            Retry Loading Directory
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="teachers-page">
      {viewedStaff ? (
        <Stack gap="lg">
          <header className="teachers-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
              <Button
                variant="default"
                size="sm"
                leftSection={<ArrowLeft size={15} />}
                onClick={() => {
                  setViewingStaffId(null);
                  setViewingDetail(null);
                  setSelectedStaff(null);
                }}
              >
                Back to Staff Directory
              </Button>
              <div>
                <h1 className="teachers-title" style={{ fontSize: '1.35rem' }}>
                  Staff Profile &amp; Access Record
                </h1>
                <p style={{ margin: '0.15rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Staff identity, login status, access scope, and recent system activity.
                </p>
              </div>
            </div>

            {canEditTargetStaff(viewedStaff) && (
              <Group gap="xs" wrap="wrap">
                {onNavigate && (
                  <Button
                    variant="default"
                    size="sm"
                    leftSection={<UserCheck size={15} />}
                    onClick={() => openUserManagementForStaff(viewedStaff.id)}
                  >
                    Manage Linked Logins ({viewedStaff.linked_accounts_count || 0})
                  </Button>
                )}
                <Button
                  color="blue"
                  size="sm"
                  leftSection={<Edit2 size={15} />}
                  onClick={() => openEditModal(viewedStaff)}
                >
                  Edit Profile &amp; Access
                </Button>
              </Group>
            )}
          </header>

          {/* Unified Staff Record & Assigned Access Card */}
          <Paper withBorder p="xl" radius="lg" shadow="xs">
            <Group justify="space-between" align="center" wrap="wrap" gap="md">
              <div className="teacher-profile-cell">
                <div className="teacher-avatar" style={{ width: 46, height: 46, fontSize: '1rem' }}>
                  {cleanStaffDisplayName(viewedStaff.full_name)
                    .split(/\s+/)
                    .filter(Boolean)
                    .slice(0, 2)
                    .map((p: string) => p[0]?.toUpperCase())
                    .join('') || 'S'}
                </div>
                <div className="teacher-name-box">
                  <Text fw={700} size="lg" style={{ lineHeight: 1.25 }}>
                    {cleanStaffDisplayName(viewedStaff.full_name)}
                  </Text>
                  <Text size="sm" c="dimmed" mt={2}>
                    {viewedStaff.email}
                  </Text>
                </div>
              </div>

              <Group gap="xs">
                {viewedStaff.role === 'admin' || viewedStaff.role === 'super_admin' ? (
                  <span className="role-badge admin">
                    <Shield size={12} aria-hidden="true" />
                    {getRoleDisplayLabel(viewedStaff.role)}
                  </span>
                ) : viewedStaff.role === 'section_head' ? (
                  <span className="role-badge section_head">
                    <Layers size={12} aria-hidden="true" />
                    Sectional Head
                  </span>
                ) : (
                  <span className="role-badge class_teacher">
                    <School size={12} aria-hidden="true" />
                    Teacher
                  </span>
                )}
                <span
                  className={`status-badge ${
                    viewedStaff.account_status === 'verified' && viewedStaff.is_active ? 'active' : 'inactive'
                  }`}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background:
                        viewedStaff.account_status === 'verified' && viewedStaff.is_active ? '#10b981' : '#ef4444'
                    }}
                  />
                  {viewedStaff.account_status === 'verified' && viewedStaff.is_active ? 'Verified' : 'Suspended'}
                </span>
              </Group>
            </Group>

            <Divider my="lg" />

            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Full Name
                </Text>
                <Text size="sm" fw={600}>
                  {cleanStaffDisplayName(viewedStaff.full_name)}
                </Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Staff ID
                </Text>
                <code style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  background: 'var(--bg-subtle, #f1f5f9)',
                  border: '1px solid var(--border-color)',
                  padding: '0.18rem 0.5rem',
                  borderRadius: 5
                }}>
                  {viewedStaff.staff_id || (viewedStaff.username || '').toUpperCase()}
                </code>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Login Email Address
                </Text>
                <Text size="sm">{viewedStaff.email}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Phone Number
                </Text>
                <Text size="sm">{viewedStaff.phone_number || '—'}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  System Role
                </Text>
                <Text size="sm" fw={500}>
                  {getRoleDisplayLabel(viewedStaff.role)}
                </Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={6}>
                  Assign Classes &amp; Sections
                </Text>
                <div className="teachers-access-cell" style={{ maxWidth: '100%' }}>
                  {(viewedStaff.assigned_sections || []).length > 0 && (
                    <div className="teachers-access-row">
                      <span className="teachers-access-group-icon" title="Assigned Sections">
                        <Layers size={12} aria-hidden="true" />
                      </span>
                      {viewedStaff.assigned_sections.map((sec: any) => (
                        <span key={sec.id} className="access-chip section">
                          {sec.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {(viewedStaff.assigned_classes || []).length > 0 && (
                    <div className="teachers-access-row">
                      <span className="teachers-access-group-icon" title="Assigned Classes">
                        <School size={12} aria-hidden="true" />
                      </span>
                      {viewedStaff.assigned_classes.map((cls: any) => (
                        <span key={cls.id} className="access-chip class">
                          {cls.name}
                          {cls.is_primary_class_teacher ? ' (Primary)' : ''}
                        </span>
                      ))}
                    </div>
                  )}
                  {(viewedStaff.assigned_subjects || []).length > 0 && (
                    <div className="teachers-access-row">
                      <span className="teachers-access-group-icon" title="Subject Allocations">
                        <BookOpen size={12} aria-hidden="true" />
                      </span>
                      {viewedStaff.assigned_subjects.map((sub: any) => (
                        <span key={sub.assignment_id} className="access-chip subject">
                          {sub.class_name}: {sub.subject_name}
                        </span>
                      ))}
                    </div>
                  )}
                  {(viewedStaff.assigned_sections || []).length === 0 &&
                    (viewedStaff.assigned_classes || []).length === 0 &&
                    (viewedStaff.assigned_subjects || []).length === 0 && (
                      <Text size="sm" c="dimmed">
                        {viewedStaff.role === 'admin' || viewedStaff.role === 'super_admin'
                          ? 'School-wide Access'
                          : 'No classes or sections assigned'}
                      </Text>
                    )}
                </div>
              </div>
            </SimpleGrid>

            <Divider my="lg" />

            <div>
              <Text size="xs" c="dimmed" fw={600} mb={4}>
                Description / Responsibilities
              </Text>
              <Text size="sm" c={viewedStaff.description ? undefined : 'dimmed'}>
                {viewedStaff.description || '—'}
              </Text>
            </div>
          </Paper>

          {/* Linked Login Accounts Card */}
          <Paper withBorder p="xl" radius="lg" shadow="xs">
            <Group justify="space-between" align="center" mb="md">
              <Text size="sm" fw={700}>
                Linked Login Accounts ({viewedStaff.linked_accounts_count || 0})
              </Text>
              {isAdmin && onNavigate && (
                <Button
                  size="xs"
                  variant="light"
                  onClick={() => openUserManagementForStaff(viewedStaff.id)}
                >
                  Manage in User Management
                </Button>
              )}
            </Group>
            {(viewedStaff.linked_accounts || []).length > 0 ? (
              <Stack gap="xs" mb="md">
                {viewedStaff.linked_accounts.map((acc: any) => (
                  <Group key={acc.link_id} justify="space-between">
                    <Group gap="xs">
                      <Badge size="xs" variant="outline">{acc.provider === 'google' ? 'Google' : 'Legacy'}</Badge>
                      <Text size="sm">{acc.email_snapshot || acc.display_name || `Account #${acc.account_id}`}</Text>
                    </Group>
                    <Text size="xs" c="dimmed">
                      Last sign-in: {formatStaffDateTime(acc.last_login_at, 'Never')}
                    </Text>
                  </Group>
                ))}
              </Stack>
            ) : (
              <Text size="sm" c="dimmed" mb="md">
                No Google login accounts are linked yet. Link one from User Management after the staff member signs in.
              </Text>
            )}
            <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="lg">
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Contact Email
                </Text>
                <Text size="sm">{viewedStaff.email || '—'}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Last Login
                </Text>
                <Text size="sm" fw={500}>
                  {formatStaffDateTime(viewedStaff.last_login_at, 'Never signed in')}
                </Text>
              </div>
              <div>
                <Text size="xs" c="dimmed" fw={600} mb={4}>
                  Staff Record Created
                </Text>
                <Text size="sm">
                  {formatStaffDateTime(viewedStaff.created_at, '—')}
                </Text>
              </div>
            </SimpleGrid>
          </Paper>

          {/* Past Activity Log Card */}
          <Paper withBorder p="xl" radius="lg" shadow="xs">
            <Group justify="space-between" align="center" mb="md">
              <Group gap={6}>
                <History size={16} />
                <Text size="sm" fw={700}>Past Activity</Text>
              </Group>
              <Text size="xs" c="dimmed">
                {loadingDetail
                  ? 'Loading recent activity...'
                  : `${(viewedStaff.recent_activity || []).length} recent event(s)`}
              </Text>
            </Group>

            {(viewedStaff.recent_activity || []).length > 0 ? (
              <div className="teachers-table-responsive">
                <table className="teachers-table">
                  <thead>
                    <tr>
                      <th>Date &amp; Time</th>
                      <th>Activity</th>
                      <th>Summary</th>
                      <th style={{ textAlign: 'right' }}>IP Address</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewedStaff.recent_activity.map((evt: any) => (
                      <tr key={evt.id}>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <Text size="xs" c="dimmed">
                            {formatStaffDateTime(evt.timestamp)}
                          </Text>
                        </td>
                        <td>
                          <Text size="xs" fw={600}>
                            {STAFF_ACTIVITY_LABELS[evt.action] || evt.action.replace(/_/g, ' ')}
                          </Text>
                        </td>
                        <td>
                          <Text size="xs">{formatActivitySummary(evt)}</Text>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <Text size="xs" c="dimmed">{evt.ip_address || '—'}</Text>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Text size="sm" c="dimmed">
                {loadingDetail ? 'Loading activity logs...' : 'No recorded system or login activity yet.'}
              </Text>
            )}
          </Paper>

          {(viewedStaff.assignment_history || []).length > 0 && (
            <Paper withBorder p="xl" radius="lg" shadow="xs">
              <Group gap={6} mb="md">
                <History size={16} />
                <Text size="sm" fw={700}>Assignment History</Text>
              </Group>
              <div className="teachers-table-responsive">
                <table className="teachers-table">
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Target</th>
                      <th>Changed By</th>
                      <th style={{ textAlign: 'right' }}>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewedStaff.assignment_history.map((h: any) => (
                      <tr key={h.id}>
                        <td>
                          <Text size="xs" fw={600}>{h.action.replace('_', ' ')}</Text>
                        </td>
                        <td>
                          <Text size="xs">{h.target_label}</Text>
                        </td>
                        <td>
                          <Text size="xs" c="dimmed">{h.changed_by_name || 'System'}</Text>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <Text size="xs" c="dimmed">
                            {h.created_at ? new Date(h.created_at).toLocaleDateString() : '—'}
                          </Text>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Paper>
          )}
        </Stack>
      ) : (
        <>
          {/* Header */}
          <header className="teachers-header">
        <div>
          <h1 className="teachers-title">
            {isAdmin ? 'Central Staff Directory' : 'Section Staff Directory'}
          </h1>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            {isAdmin
              ? 'Single source of truth for verified school staff profiles, roles, and class or section assignments.'
              : 'Verified staff and teachers assigned to classes within your managed section(s).'}
          </p>
        </div>

        {isAdmin && (
          <div className="teachers-header-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setShowImportModal(true)}
            >
              <Upload size={16} />
              Import Staff CSV
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setAddClassIds([]);
                setAddSectionIds([]);
                setShowAddModal(true);
              }}
            >
              <UserPlus size={16} />
              Add Verified Staff
            </button>
          </div>
        )}
      </header>

      {/* KPI Cards Bar */}
      <div className="teachers-kpi-grid">
        <div className="teachers-kpi-card">
          <div className="teachers-kpi-icon blue">
            <UserCheck size={22} />
          </div>
          <div className="teachers-kpi-info">
            <span className="teachers-kpi-value">{metrics.active}</span>
            <span className="teachers-kpi-label">Active Staff</span>
          </div>
        </div>

        {isAdmin && (
          <div className="teachers-kpi-card">
            <div className="teachers-kpi-icon purple">
              <Shield size={22} />
            </div>
            <div className="teachers-kpi-info">
              <span className="teachers-kpi-value">{metrics.adminCount}</span>
              <span className="teachers-kpi-label">Administration</span>
            </div>
          </div>
        )}

        <div className="teachers-kpi-card">
          <div className="teachers-kpi-icon green">
            <Layers size={22} />
          </div>
          <div className="teachers-kpi-info">
            <span className="teachers-kpi-value">{metrics.sectionHeadCount}</span>
            <span className="teachers-kpi-label">Sectional Heads</span>
          </div>
        </div>

        <div className="teachers-kpi-card">
          <div className="teachers-kpi-icon amber">
            <School size={22} />
          </div>
          <div className="teachers-kpi-info">
            <span className="teachers-kpi-value">{metrics.teachingCount}</span>
            <span className="teachers-kpi-label">Teachers</span>
          </div>
        </div>
      </div>

      {/* Controls Bar: Search, Role Pills, Section & Status Filters */}
      <div className="teachers-controls" style={{ flexWrap: 'wrap', gap: '0.75rem' }}>
        <div className="teachers-search-wrapper" style={{ flex: '1 1 260px' }}>
          <Search size={16} className="teachers-search-icon" />
          <input
            type="text"
            className="teachers-search-input"
            placeholder="Search by full name, Staff ID, email, or phone..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <Select
          className="teachers-filter-select"
          size="sm"
          value={sectionFilter}
          onChange={(val) => setSectionFilter(val || 'all')}
          data={[
            { value: 'all', label: 'All Sections' },
            ...sections.map((s) => ({ value: String(s.id), label: s.name }))
          ]}
          aria-label="Filter by assigned section"
        />

        <Select
          className="teachers-filter-select"
          size="sm"
          value={statusFilter}
          onChange={(val) => setStatusFilter(val || 'all')}
          data={[
            { value: 'all', label: 'All Statuses' },
            { value: 'verified', label: 'Verified Active' },
            { value: 'suspended', label: 'Suspended' }
          ]}
          aria-label="Filter by account status"
        />

        <div className="teachers-filter-tabs">
          <button
            type="button"
            className={`teachers-filter-pill ${roleFilter === 'all' ? 'active' : ''}`}
            onClick={() => setRoleFilter('all')}
          >
            All Staff
          </button>
          {isAdmin && (
            <button
              type="button"
              className={`teachers-filter-pill ${roleFilter === 'admin' ? 'active' : ''}`}
              onClick={() => setRoleFilter('admin')}
            >
              Administration
            </button>
          )}
          <button
            type="button"
            className={`teachers-filter-pill ${roleFilter === 'section_head' ? 'active' : ''}`}
            onClick={() => setRoleFilter('section_head')}
          >
            Sectional Heads
          </button>
          <button
            type="button"
            className={`teachers-filter-pill ${roleFilter === 'teacher' ? 'active' : ''}`}
            onClick={() => setRoleFilter('teacher')}
          >
            Teachers
          </button>
        </div>
      </div>

      {/* Directory Table */}
      <div className="teachers-table-card">
        {loading ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: 'var(--text-muted)' }}>
            <RefreshCw size={24} className="spin" style={{ marginBottom: '0.5rem' }} />
            <p>Loading verified staff records...</p>
          </div>
        ) : filteredStaff.length === 0 ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: 'var(--text-muted)' }}>
            <Users size={36} style={{ marginBottom: '0.75rem', opacity: 0.5 }} />
            <p style={{ fontWeight: 600 }}>No verified staff members match your filters.</p>
            <p style={{ fontSize: '0.8125rem' }}>
              Newly registered staff appear here automatically after verification in User Role Management.
            </p>
          </div>
        ) : (
          <>
          <div className="teachers-desktop-table table-responsive">
            <table className="teachers-table">
              <thead>
                <tr>
                  <th>Staff Member</th>
                  <th>Staff ID & Contact</th>
                  <th>Role</th>
                  <th>Assigned Access</th>
                  <th>Linked Accounts</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredStaff.map((staff) => {
                  const isSuspended = staff.account_status === 'suspended' || !staff.is_active;
                  const canManage = canEditTargetStaff(staff);
                  const displayName = cleanStaffDisplayName(staff.full_name);
                  const assignedSections = staff.assigned_sections || [];
                  const assignedClasses = staff.assigned_classes || [];
                  const assignedSubjects = staff.assigned_subjects || [];
                  const visibleSections = assignedSections.slice(0, 2);
                  const hiddenSections = assignedSections.slice(2);
                  const visibleClasses = assignedClasses.slice(0, 4);
                  const hiddenClasses = assignedClasses.slice(4);

                  return (
                    <tr key={staff.id}>
                      <td>
                        <div className="teacher-profile-cell">
                          <div className="teacher-name-box">
                            <span className="teacher-full-name">{displayName}</span>
                            <span className="teacher-username-tag">{staff.email}</span>
                            {staff.description && (
                              <Text size="xs" c="dimmed" lineClamp={1} style={{ maxWidth: 280 }}>
                                {staff.description}
                              </Text>
                            )}
                          </div>
                        </div>
                      </td>

                      <td>
                        <Stack gap={2}>
                          <div>
                            <code>{staff.staff_id || (staff.username || '').toUpperCase()}</code>
                          </div>
                          {staff.phone_number && (
                            <Text size="xs" c="dimmed" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                              <Phone size={11} /> {staff.phone_number}
                            </Text>
                          )}
                        </Stack>
                      </td>

                      <td>
                        {staff.role === 'admin' ? (
                          <span className="role-badge admin">
                            <Shield size={12} aria-hidden="true" />
                            Admin
                          </span>
                        ) : staff.role === 'section_head' ? (
                          <span className="role-badge section_head">
                            <Layers size={12} aria-hidden="true" />
                            Sectional Head
                          </span>
                        ) : (
                          <span className="role-badge class_teacher">
                            <School size={12} aria-hidden="true" />
                            Teacher
                          </span>
                        )}
                      </td>

                      <td>
                        <div className="teachers-access-cell">
                          {assignedSections.length > 0 && (
                            <div className="teachers-access-row">
                              <span className="teachers-access-group-icon" title="Assigned Sections">
                                <Layers size={12} aria-hidden="true" />
                              </span>
                              {visibleSections.map((sec: any) => (
                                <span key={`sec-${sec.id}`} className="access-chip section">
                                  {sec.name}
                                </span>
                              ))}
                              {hiddenSections.length > 0 && (
                                <Tooltip
                                  label={hiddenSections.map((s: any) => s.name).join(', ')}
                                  multiline
                                  maw={260}
                                >
                                  <span className="access-chip section-more">
                                    +{hiddenSections.length} more
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                          )}

                          {(assignedClasses.length > 0 || assignedSubjects.length > 0) && (
                            <div className="teachers-access-row">
                              <span className="teachers-access-group-icon" title="Assigned Classes & Subjects">
                                <School size={12} aria-hidden="true" />
                              </span>
                              {visibleClasses.map((cls: any) => (
                                <span key={`cls-${cls.id}`} className="access-chip class">
                                  {cls.name}
                                </span>
                              ))}
                              {hiddenClasses.length > 0 && (
                                <Tooltip
                                  label={hiddenClasses.map((c: any) => c.name).join(', ')}
                                  multiline
                                  maw={240}
                                >
                                  <span className="access-chip class-more">
                                    +{hiddenClasses.length} more
                                  </span>
                                </Tooltip>
                              )}
                              {assignedSubjects.length > 0 && (
                                <Tooltip
                                  label={assignedSubjects
                                    .map((sub: any) => `${sub.class_name}: ${sub.subject_name}`)
                                    .join(' • ')}
                                  multiline
                                  maw={280}
                                >
                                  <span className="access-chip subject">
                                    <BookOpen size={11} aria-hidden="true" />
                                    {assignedSubjects.length} Subject{assignedSubjects.length === 1 ? '' : 's'}
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                          )}

                          {assignedSections.length === 0 &&
                            assignedClasses.length === 0 &&
                            assignedSubjects.length === 0 &&
                            (staff.role === 'admin' || staff.role === 'super_admin' ? (
                              <span className="access-chip school-wide">
                                <Shield size={11} aria-hidden="true" />
                                School-wide Access
                              </span>
                            ) : (
                              <Text size="xs" c="dimmed" fs="italic">
                                No access assigned
                              </Text>
                            ))}
                        </div>
                      </td>

                      <td>
                        <Group gap={6} wrap="nowrap">
                          <Badge
                            size="sm"
                            variant="light"
                            color={(staff.linked_accounts_count || 0) > 0 ? 'blue' : 'gray'}
                          >
                            {staff.linked_accounts_count || 0} linked
                          </Badge>
                          {isAdmin && onNavigate && (
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              onClick={() => openUserManagementForStaff(staff.id)}
                            >
                              Manage
                            </Button>
                          )}
                        </Group>
                      </td>

                      <td>
                        <span className={`status-badge ${!isSuspended ? 'active' : 'inactive'}`}>
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              background: !isSuspended ? '#10b981' : '#ef4444'
                            }}
                          />
                          {!isSuspended ? 'Active' : 'Suspended'}
                        </span>
                      </td>

                      <td style={{ textAlign: 'right' }}>
                        <Group gap={6} justify="flex-end" wrap="nowrap">
                          <Tooltip label="View Full Profile & Assignment History">
                            <ActionIcon variant="subtle" color="gray" onClick={() => openViewPage(staff)}>
                              <Eye size={16} />
                            </ActionIcon>
                          </Tooltip>
                          {isAdmin && (
                            <Tooltip label={canManage ? 'Edit Staff Info & Assignments' : 'Super Admin required to modify another Admin'}>
                              <ActionIcon
                                variant="subtle"
                                color="blue"
                                disabled={!canManage}
                                onClick={() => openEditModal(staff)}
                              >
                                <Edit2 size={15} />
                              </ActionIcon>
                            </Tooltip>
                          )}
                        </Group>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card View (< 768px) */}
          <div className="teachers-mobile-cards">
            {filteredStaff.map((staff) => {
              const isSuspended = staff.account_status === 'suspended' || !staff.is_active;
              const canManage = canEditTargetStaff(staff);
              const displayName = cleanStaffDisplayName(staff.full_name);
              const assignedSections = staff.assigned_sections || [];
              const assignedClasses = staff.assigned_classes || [];
              const assignedSubjects = staff.assigned_subjects || [];

              return (
                <article key={`m-staff-${staff.id}`} className="teachers-mobile-card">
                  <div className="teachers-mobile-card-top">
                    <div className="teacher-name-box">
                      <span className="teacher-full-name">{displayName}</span>
                      <span className="teacher-username-tag">
                        <code>{staff.staff_id || (staff.username || '').toUpperCase()}</code>
                        {staff.email ? ` · ${staff.email}` : ''}
                      </span>
                    </div>
                    <span className={`status-badge ${!isSuspended ? 'active' : 'inactive'}`}>
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: !isSuspended ? '#10b981' : '#ef4444'
                        }}
                      />
                      {!isSuspended ? 'Active' : 'Suspended'}
                    </span>
                  </div>

                  <div className="teachers-mobile-badges-row">
                    {staff.role === 'admin' ? (
                      <span className="role-badge admin">
                        <Shield size={12} aria-hidden="true" />
                        Admin
                      </span>
                    ) : staff.role === 'section_head' ? (
                      <span className="role-badge section_head">
                        <Layers size={12} aria-hidden="true" />
                        Sectional Head
                      </span>
                    ) : (
                      <span className="role-badge class_teacher">
                        <School size={12} aria-hidden="true" />
                        Teacher
                      </span>
                    )}

                    <Badge
                      size="sm"
                      variant="light"
                      color={(staff.linked_accounts_count || 0) > 0 ? 'blue' : 'gray'}
                    >
                      {staff.linked_accounts_count || 0} linked
                    </Badge>
                  </div>

                  {(assignedSections.length > 0 || assignedClasses.length > 0 || assignedSubjects.length > 0) && (
                    <div className="teachers-access-cell">
                      {assignedSections.length > 0 && (
                        <div className="teachers-access-row">
                          {assignedSections.map((sec: any) => (
                            <span key={`m-sec-${sec.id}`} className="access-chip section">
                              {sec.name}
                            </span>
                          ))}
                        </div>
                      )}
                      {assignedClasses.length > 0 && (
                        <div className="teachers-access-row">
                          {assignedClasses.map((cls: any) => (
                            <span key={`m-cls-${cls.id}`} className="access-chip class">
                              {cls.name}
                            </span>
                          ))}
                        </div>
                      )}
                      {assignedSubjects.length > 0 && (
                        <span className="access-chip subject" style={{ width: 'fit-content' }}>
                          <BookOpen size={11} aria-hidden="true" />
                          {assignedSubjects.length} Subject{assignedSubjects.length === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  )}

                  <div className="teachers-mobile-card-footer">
                    {staff.phone_number ? (
                      <a href={`tel:${staff.phone_number}`} className="teachers-mobile-phone-btn">
                        <Phone size={14} />
                        <span>{staff.phone_number}</span>
                      </a>
                    ) : (
                      <span className="teacher-username-tag">No phone on file</span>
                    )}

                    <div className="teachers-mobile-actions">
                      <Button
                        variant="default"
                        size="xs"
                        style={{ minHeight: 38 }}
                        leftSection={<Eye size={14} />}
                        onClick={() => openViewPage(staff)}
                      >
                        Profile
                      </Button>
                      {isAdmin && (
                        <Button
                          variant="light"
                          color="blue"
                          size="xs"
                          style={{ minHeight: 38 }}
                          disabled={!canManage}
                          leftSection={<Edit2 size={14} />}
                          onClick={() => openEditModal(staff)}
                        >
                          Edit
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
      </div>
        </>
      )}

      {/* MODAL 2: ADD VERIFIED STAFF MEMBER */}
      <Modal
        opened={showAddModal}
        onClose={() => setShowAddModal(false)}
        title={
          <Group gap="xs">
            <UserPlus size={18} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">Add Verified Staff Member</Text>
          </Group>
        }
        size="lg"
        radius="md"
        centered
      >
        <form onSubmit={handleAddStaff}>
          <Stack gap="sm">
            <Group grow>
              <TextInput
                label="Full Name"
                required
                placeholder="e.g. M. I. Mohamed Rifas"
                key={addStaffForm.key('full_name')}
                {...addStaffForm.getInputProps('full_name')}
              />
              <TextInput
                label="Staff ID"
                required
                placeholder="e.g. STF-104"
                key={addStaffForm.key('staff_id')}
                {...addStaffForm.getInputProps('staff_id')}
              />
            </Group>

            <Group grow>
              <TextInput
                label="School Contact Email (Optional)"
                type="email"
                placeholder="e.g. rifas@kcc.lk (independent of Google login)"
                key={addStaffForm.key('email')}
                {...addStaffForm.getInputProps('email')}
              />
              <TextInput
                label="Phone Number"
                placeholder="+94 77 000 0000"
                key={addStaffForm.key('phone_number')}
                {...addStaffForm.getInputProps('phone_number')}
              />
            </Group>

            <Select
              label="System Role"
              required
              data={[
                { value: 'teacher', label: 'Teacher' },
                { value: 'section_head', label: 'Sectional Head' },
                ...(isSuperAdmin ? [{ value: 'admin', label: 'Admin (Principal)' }] : [])
              ]}
              key={addStaffForm.key('role')}
              {...addStaffForm.getInputProps('role')}
            />

            {watchedAddRole === 'teacher' && (
              <MultiSelect
                label="Assign Classes"
                placeholder="Select classes..."
                searchable
                value={addClassIds}
                onChange={setAddClassIds}
                data={classes.map((c) => ({
                  value: String(c.id),
                  label: `${c.name} (Grade ${c.grade})`
                }))}
              />
            )}

            {watchedAddRole === 'section_head' && (
              <MultiSelect
                label="Assign School Sections"
                placeholder="Select school sections..."
                searchable
                value={addSectionIds}
                onChange={setAddSectionIds}
                data={sections.map((s) => ({
                  value: String(s.id),
                  label: s.name
                }))}
              />
            )}

            <Textarea
              label="Description / Responsibilities"
              placeholder="Role responsibilities or teaching notes..."
              minRows={2}
              key={addStaffForm.key('description')}
              {...addStaffForm.getInputProps('description')}
            />

            <Group justify="flex-end" gap="sm" mt="md">
              <Button variant="default" onClick={() => setShowAddModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={addStaffForm.submitting}>
                Save Staff Member
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* MODAL 3: EDIT STAFF RECORD & DYNAMIC ACCESS */}
      <Modal
        opened={showEditModal && !!selectedStaff}
        onClose={() => setShowEditModal(false)}
        title={
          <Group gap="xs">
            <Edit2 size={18} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">Edit Staff Information & Assignments</Text>
          </Group>
        }
        size="lg"
        radius="md"
        centered
      >
        <form onSubmit={handleEditStaff}>
          <Stack gap="sm">
            <Group grow>
              <TextInput
                label="Full Name"
                required
                key={editStaffForm.key('full_name')}
                {...editStaffForm.getInputProps('full_name')}
              />
              <TextInput
                label="Staff ID"
                required
                key={editStaffForm.key('staff_id')}
                {...editStaffForm.getInputProps('staff_id')}
              />
            </Group>

            <Group grow>
              <TextInput
                label="School Contact Email (Optional)"
                type="email"
                key={editStaffForm.key('email')}
                {...editStaffForm.getInputProps('email')}
              />
              <TextInput
                label="Phone Number"
                key={editStaffForm.key('phone_number')}
                {...editStaffForm.getInputProps('phone_number')}
              />
            </Group>

            <Group grow>
              <Select
                label="System Role"
                required
                disabled={selectedStaff?.id === user?.id || (selectedStaff?.role === 'admin' && !isSuperAdmin)}
                data={[
                  { value: 'teacher', label: 'Teacher' },
                  { value: 'section_head', label: 'Sectional Head' },
                  ...(isSuperAdmin || selectedStaff?.role === 'admin'
                    ? [{ value: 'admin', label: 'Admin (Principal)' }]
                    : [])
                ]}
                key={editStaffForm.key('role')}
                {...editStaffForm.getInputProps('role')}
              />

              <Select
                label="Account Status"
                required
                disabled={selectedStaff?.id === user?.id || (selectedStaff?.role === 'admin' && !isSuperAdmin)}
                data={[
                  { value: 'verified', label: 'Verified (Active)' },
                  { value: 'suspended', label: 'Suspended (Blocked)' }
                ]}
                key={editStaffForm.key('account_status')}
                {...editStaffForm.getInputProps('account_status')}
              />
            </Group>

            {watchedEditRole === 'teacher' && (
              <MultiSelect
                label="Assigned Classes (One or multiple)"
                description="Changes automatically sync with the Class Directory"
                placeholder="Select classes..."
                searchable
                value={editClassIds}
                onChange={setEditClassIds}
                data={classes.map((c) => ({
                  value: String(c.id),
                  label: `${c.name} — Grade ${c.grade}${c.section_name ? ` (${c.section_name})` : ''}`
                }))}
              />
            )}

            {watchedEditRole === 'section_head' && (
              <>
                <MultiSelect
                  label="Assigned School Sections (One or multiple)"
                  description="Sectional Head monitoring access"
                  placeholder="Select sections..."
                  searchable
                  value={editSectionIds}
                  onChange={setEditSectionIds}
                  data={sections.map((s) => ({
                    value: String(s.id),
                    label: s.name
                  }))}
                />
                <MultiSelect
                  label="Additional Homeroom Classes (Optional)"
                  description="Preserve homeroom responsibilities if this Sectional Head also teaches classes"
                  placeholder="Optional homeroom classes..."
                  searchable
                  value={editClassIds}
                  onChange={setEditClassIds}
                  data={classes.map((c) => ({
                    value: String(c.id),
                    label: `${c.name} — Grade ${c.grade}`
                  }))}
                />
              </>
            )}

            <Textarea
              label="Description / Responsibilities"
              minRows={2}
              key={editStaffForm.key('description')}
              {...editStaffForm.getInputProps('description')}
            />

            <Group justify="flex-end" gap="sm" mt="md">
              <Button variant="default" onClick={() => setShowEditModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={editStaffForm.submitting}>
                Save Changes
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* MODAL 5: BULK CSV IMPORT */}
      {showImportModal && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ maxWidth: 640 }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Upload size={18} color="var(--primary)" />
                <h2 className="modal-title">Bulk Staff Import & Onboarding</h2>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => setShowImportModal(false)}
              >
                &times;
              </button>
            </div>

            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  Upload a CSV file containing staff metadata. Imported staff join the roster without login accounts until linked in User Management.
                </p>
                <a
                  href="/api/admin/staff/template"
                  download="kcc_staff_template.csv"
                  className="btn btn-secondary btn-sm"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  Download CSV Template
                </a>
              </div>

              <div
                style={{
                  border: '2px dashed var(--border-color)',
                  borderRadius: 8,
                  padding: '2rem 1rem',
                  textAlign: 'center',
                  background: 'var(--bg-card)'
                }}
              >
                <input
                  type="file"
                  id="staffCsvUpload"
                  accept=".csv"
                  style={{ display: 'none' }}
                  onChange={handleCsvFile}
                />
                <label
                  htmlFor="staffCsvUpload"
                  style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}
                >
                  <Upload size={28} color="var(--primary)" />
                  <span style={{ fontSize: '0.875rem', fontWeight: 600 }}>
                    {fileName ? fileName : 'Choose CSV file to upload'}
                  </span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    Columns: full_name, staff_id, email, phone_number, role, description
                  </span>
                </label>
              </div>

              {importPreview && (
                <div style={{ marginTop: '0.5rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                    <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>Validation Preview</span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      Total: {importPreview.totalRows} &bull; Valid: {importPreview.validCount} &bull; Duplicates: {importPreview.duplicateCount} &bull; Invalid: {importPreview.invalidCount}
                    </span>
                  </div>

                  <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border-color)', borderRadius: 6 }}>
                    <table className="teachers-table" style={{ fontSize: '0.8rem' }}>
                      <thead>
                        <tr>
                          <th>Row</th>
                          <th>Full Name</th>
                          <th>Staff ID</th>
                          <th>Email</th>
                          <th>Role</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {importPreview.preview?.map((row: any, idx: number) => (
                          <tr key={idx}>
                            <td>{row.rowNumber}</td>
                            <td>{row.full_name}</td>
                            <td><code>{row.staff_id}</code></td>
                            <td>{row.email}</td>
                            <td>{row.role}</td>
                            <td>
                              {row.status === 'valid' ? (
                                <span style={{ color: '#059669', fontWeight: 600 }}>Valid</span>
                              ) : (
                                <span style={{ color: '#dc2626', fontWeight: 600 }} title={row.error}>
                                  {row.error || row.status}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowImportModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!importPreview || importPreview.validCount === 0 || importing}
                onClick={handleCommitImport}
              >
                {importing ? 'Importing...' : `Import ${importPreview?.validCount || 0} Staff`}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export const StaffDirectory = Teachers;
