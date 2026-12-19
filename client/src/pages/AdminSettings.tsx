import React, { useState, useEffect, useCallback } from 'react';
import {
  UserPlus,
  Users,
  Database,
  Download,
  Upload,
  RotateCcw,
  Trash2,
  KeyRound,
  CheckCircle2,
  AlertTriangle,
  Plus,
  X,
  XCircle,
  Eye,
  Clock,
  Copy,
  Check,
  Layers,
  Edit3,
  UserCheck,
  School,
  ChevronRight,
  ChevronDown,
  Save
} from 'lucide-react';
import {
  Modal,
  TextInput,
  PasswordInput,
  Select,
  MultiSelect,
  SegmentedControl,
  Textarea,
  Button,
  Badge,
  Alert,
  Paper,
  Table,
  Tooltip,
  ActionIcon,
  Stack,
  Group,
  Text
} from '@mantine/core';
import { useForm, isNotEmpty, isEmail } from '@mantine/form';
import { useToast } from '../ui';
import { ConfirmModal } from '../ui/mantine';
import { api, getCurrentUser } from '../api/client';
import { isUserSuperAdmin, getRoleDisplayLabel, cleanStaffDisplayName } from '../utils/authUtils';
import { ClassManagement } from './ClassManagement';

interface AdminSettingsProps {
  initialTab?: 'sections' | 'classes' | 'users' | 'backup';
  user?: any;
  onNavigate?: (tab: string) => void;
}

export const AdminSettings: React.FC<AdminSettingsProps> = ({ initialTab = 'users', user: propUser, onNavigate }) => {
  const toast = useToast();
  const actorUser = propUser || getCurrentUser();
  const isActorSuperAdmin = isUserSuperAdmin(actorUser);
  const [activeTab, setActiveTab] = useState<'sections' | 'classes' | 'users' | 'backup'>(() => {
    if (sessionStorage.getItem('skoolsys_admin_focus_registrations') === '1') {
      return 'users';
    }
    return initialTab;
  });

  // Sections State (Phase 1)
  const [sections, setSections] = useState<any[]>([]);
  const [showSectionModal, setShowSectionModal] = useState(false);
  const [editingSection, setEditingSection] = useState<any | null>(null);
  const [expandedSectionIds, setExpandedSectionIds] = useState<Set<number>>(() => new Set());
  const [editingSections, setEditingSections] = useState<Record<number, boolean>>({});

  const toggleSectionCollapse = (sectionId: number) => {
    setExpandedSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  };

  const expandAllSections = () => {
    setExpandedSectionIds(new Set(sections.map((s) => s.id)));
  };

  const collapseAllSections = () => {
    setExpandedSectionIds(new Set());
  };

  // Section Form powered by @mantine/form
  const sectionForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      name: '',
      description: '',
    },
    validate: {
      name: isNotEmpty('Section name is required'),
    },
    transformValues: (values) => ({
      name: values.name.trim(),
      description: values.description.trim(),
    }),
  });

  // Assign Classes Modal State
  const [showAssignClassesModal, setShowAssignClassesModal] = useState(false);
  const [targetSectionForClasses, setTargetSectionForClasses] = useState<any | null>(null);
  const [selectedClassIdsForSection, setSelectedClassIdsForSection] = useState<number[]>([]);

  // Assign Section Head Modal State
  const [showAssignHeadModal, setShowAssignHeadModal] = useState(false);
  const [targetSectionForHead, setTargetSectionForHead] = useState<any | null>(null);
  const [selectedHeadUserId, setSelectedHeadUserId] = useState<string>('');

  // Registrations & Users State (User Role Management)
  const [users, setUsers] = useState<any[]>([]);
  const [registrations, setRegistrations] = useState<any[]>([]);
  const [regStatusFilter, setRegStatusFilter] = useState<'pending_verification' | 'rejected' | 'all'>('pending_verification');
  const [showAddUserModal, setShowAddUserModal] = useState(false);

  useEffect(() => {
    const focusRegs = sessionStorage.getItem('skoolsys_admin_focus_registrations') === '1';
    if (focusRegs) {
      sessionStorage.removeItem('skoolsys_admin_focus_registrations');
    }
    const targetTab = focusRegs ? 'users' : initialTab;
    if (!targetTab) return;
    const timer = setTimeout(() => {
      setActiveTab(targetTab);
      if (focusRegs) {
        setRegStatusFilter('pending_verification');
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [initialTab]);

  // Registration View / Verify / Reject Modals
  const [viewingReg, setViewingReg] = useState<any | null>(null);
  const [verifyingReg, setVerifyingReg] = useState<any | null>(null);
  const [verifyRole, setVerifyRole] = useState<'teacher' | 'section_head'>('teacher');
  const [verifyClassIds, setVerifyClassIds] = useState<string[]>([]);
  const [verifySectionIds, setVerifySectionIds] = useState<string[]>([]);
  const [verifyNotes, setVerifyNotes] = useState('');
  const [verifySubmitting, setVerifySubmitting] = useState(false);

  const [rejectingReg, setRejectingReg] = useState<any | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectSubmitting, setRejectSubmitting] = useState(false);

  // Edit User Role & Status Modal
  const [editingAccount, setEditingAccount] = useState<any | null>(null);
  const [editAccountRole, setEditAccountRole] = useState<string>('teacher');
  const [editAccountSubmitting, setEditAccountSubmitting] = useState(false);

  // One-Time Generated Temporary Password Modal
  const [tempPasswordModal, setTempPasswordModal] = useState<{
    fullName: string;
    email: string;
    temporaryPassword: string;
  } | null>(null);
  const [copiedTempPass, setCopiedTempPass] = useState(false);

  // User Form powered by @mantine/form
  const createUserForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      staff_id: '',
      email: '',
      password: '',
      full_name: '',
      phone_number: '',
      description: '',
      role: 'teacher',
    },
    validate: {
      full_name: isNotEmpty('Full name is required'),
      email: isEmail('Valid email address is required'),
      password: (val) => (!val || val.length >= 8 ? null : 'Password must be at least 8 characters if specified'),
    },
    transformValues: (values) => ({
      staff_id: values.staff_id.trim().toUpperCase(),
      email: values.email.trim().toLowerCase(),
      password: values.password || undefined,
      full_name: values.full_name.trim(),
      phone_number: values.phone_number.trim() || undefined,
      description: values.description.trim() || undefined,
      role: values.role,
    }),
  });

  const [classes, setClasses] = useState<any[]>([]);

  // Backup State
  const [backupStatus, setBackupStatus] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    confirmColor?: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const runConfirmedAction = async () => {
    if (!confirmState) return;
    try {
      setConfirmLoading(true);
      await confirmState.onConfirm();
      setConfirmState(null);
    } finally {
      setConfirmLoading(false);
    }
  };

  const loadAllAdminData = useCallback(async () => {
    try {
      const [uRes, rRes, cRes, secRes] = await Promise.all([
        api.getUsers(),
        api.getRegistrations('all').catch(() => ({ registrations: [] })),
        api.getClasses(),
        api.getSections().catch(() => ({ sections: [] }))
      ]);
      setUsers(uRes.users || []);
      setRegistrations(rRes.registrations || []);
      setClasses(cRes.classes || []);
      setSections(secRes.sections || []);
    } catch (err) {
      console.error('Failed to load admin data:', err);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadAllAdminData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadAllAdminData]);

  const reloadSections = async () => {
    try {
      const [secRes, cRes] = await Promise.all([
        api.getSections(),
        api.getClasses()
      ]);
      setSections(secRes.sections || []);
      setClasses(cRes.classes || []);
    } catch (err) {
      console.error('Failed to reload sections:', err);
    }
  };

  // Section Handlers with @mantine/form
  const handleOpenAddSection = () => {
    setEditingSection(null);
    sectionForm.reset();
    setShowSectionModal(true);
  };

  const handleOpenEditSection = (sec: any) => {
    setEditingSection(sec);
    sectionForm.setValues({
      name: sec.name,
      description: sec.description || ''
    });
    setShowSectionModal(true);
  };

  const handleSaveSection = sectionForm.onSubmit(async (transformedValues) => {
    try {
      if (editingSection) {
        await api.updateSection(editingSection.id, transformedValues);
      } else {
        await api.createSection(transformedValues);
      }
      setShowSectionModal(false);
      sectionForm.reset();
      await reloadSections();
      toast.showSuccess(editingSection ? 'Section updated successfully.' : 'Section created successfully.');
    } catch (err: any) {
      toast.showError(`Failed to save section: ${err.message}`);
    }
  });

  const handleDeleteSection = (sec: any) => {
    setConfirmState({
      title: 'Delete School Section',
      message: `Are you sure you want to delete section "${sec.name}"? Classes in this section will be unassigned, but will NOT be deleted.`,
      confirmLabel: 'Delete Section',
      confirmColor: 'statusRed',
      onConfirm: async () => {
        try {
          await api.deleteSection(sec.id);
          await reloadSections();
          toast.showSuccess(`Section "${sec.name}" deleted.`);
        } catch (err: any) {
          toast.showError(`Failed to delete section: ${err.message}`);
        }
      }
    });
  };

  // Section Classes Handlers
  const handleOpenAssignClasses = (sec: any) => {
    setTargetSectionForClasses(sec);
    const existingIds = (sec.classes || []).map((c: any) => c.id);
    setSelectedClassIdsForSection(existingIds);
    setShowAssignClassesModal(true);
  };

  const handleSaveAssignedClasses = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetSectionForClasses) return;
    try {
      await api.assignSectionClasses(targetSectionForClasses.id, selectedClassIdsForSection);
      setShowAssignClassesModal(false);
      await reloadSections();
      toast.showSuccess('Classes linked to section successfully.');
    } catch (err: any) {
      toast.showError(`Failed to assign classes: ${err.message}`);
    }
  };

  const handleUnassignClassFromSection = async (sectionId: number, classId: number) => {
    try {
      await api.unassignSectionClass(sectionId, classId);
      await reloadSections();
      toast.showSuccess('Class unassigned from section.');
    } catch (err: any) {
      toast.showError(`Failed to unassign class: ${err.message}`);
    }
  };

  // Section Head Handlers
  const handleOpenAssignHead = (sec: any) => {
    setTargetSectionForHead(sec);
    setSelectedHeadUserId('');
    setShowAssignHeadModal(true);
  };

  const handleSaveSectionHead = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetSectionForHead || !selectedHeadUserId) return;
    try {
      await api.assignSectionHead(targetSectionForHead.id, Number(selectedHeadUserId));
      setShowAssignHeadModal(false);
      await reloadSections();
      toast.showSuccess('Section Head assigned successfully.');
    } catch (err: any) {
      toast.showError(`Failed to assign section head: ${err.message}`);
    }
  };

  const handleRemoveSectionHead = (sectionId: number, userId: number) => {
    setConfirmState({
      title: 'Remove Section Head',
      message: 'Remove this Section Head assignment from the section?',
      confirmLabel: 'Remove',
      confirmColor: 'statusRed',
      onConfirm: async () => {
        try {
          await api.removeSectionHead(sectionId, userId);
          await reloadSections();
          toast.showSuccess('Section Head assignment removed.');
        } catch (err: any) {
          toast.showError(`Failed to remove section head: ${err.message}`);
        }
      }
    });
  };

  const canActorManageTarget = (targetUser: any): boolean => {
    if (!targetUser || !actorUser) return false;
    if (Number(targetUser.id) === Number(actorUser.id)) return false;
    if (targetUser.role === 'super_admin' && !isActorSuperAdmin) return false;
    if (targetUser.role === 'admin' && !isActorSuperAdmin) return false;
    return true;
  };

  const canActorResetPassword = (targetUser: any): boolean => {
    if (!targetUser || !actorUser) return false;
    if (targetUser.role === 'super_admin' && !isActorSuperAdmin) return false;
    if (targetUser.role === 'admin' && Number(targetUser.id) !== Number(actorUser.id) && !isActorSuperAdmin) return false;
    return true;
  };

  const handleOpenVerifyModal = (reg: any) => {
    setVerifyingReg(reg);
    setVerifyRole('teacher');
    setVerifyClassIds([]);
    setVerifySectionIds([]);
    setVerifyNotes('');
  };

  const handleConfirmVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyingReg) return;
    if (verifyRole === 'teacher' && verifyClassIds.length === 0) {
      toast.showError('Select at least one assigned class for this Teacher.');
      return;
    }
    if (verifyRole === 'section_head' && verifySectionIds.length === 0) {
      toast.showError('Select at least one school section for this Sectional Head.');
      return;
    }
    try {
      setVerifySubmitting(true);
      const res = await api.verifyRegistration(verifyingReg.id, {
        role: verifyRole,
        classIds: verifyRole === 'teacher' ? verifyClassIds.map(Number) : undefined,
        sectionIds: verifyRole === 'section_head' ? verifySectionIds.map(Number) : undefined,
        notes: verifyNotes.trim() || undefined
      });
      toast.showSuccess(res.message || 'Staff registration verified and activated!');
      setVerifyingReg(null);
      await loadAllAdminData();
    } catch (err: any) {
      toast.showError(err.message || 'Verification failed.');
    } finally {
      setVerifySubmitting(false);
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectingReg) return;
    if (rejectReason.trim().length < 3) {
      toast.showError('Please enter a clear rejection reason.');
      return;
    }
    try {
      setRejectSubmitting(true);
      const res = await api.rejectRegistration(rejectingReg.id, rejectReason.trim());
      toast.showSuccess(res.message || 'Registration rejected.');
      setRejectingReg(null);
      setRejectReason('');
      await loadAllAdminData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to reject registration.');
    } finally {
      setRejectSubmitting(false);
    }
  };

  const handleReopenRegistration = async (reg: any) => {
    try {
      const res = await api.reopenRegistration(reg.id);
      toast.showSuccess(res.message || 'Registration reopened.');
      await loadAllAdminData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to reopen registration.');
    }
  };

  const handleSaveUserRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAccount) return;
    try {
      setEditAccountSubmitting(true);
      await api.updateUser(editingAccount.id, { role: editAccountRole });
      toast.showSuccess(`Role updated for ${cleanStaffDisplayName(editingAccount.full_name)}.`);
      setEditingAccount(null);
      await loadAllAdminData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to update account role.');
    } finally {
      setEditAccountSubmitting(false);
    }
  };

  const handleResetUserTempPassword = (targetUser: any) => {
    const displayName = cleanStaffDisplayName(targetUser.full_name);
    setConfirmState({
      title: 'Generate Temporary Password',
      message: `Generate a one-time temporary password for "${displayName}"? This will immediately invalidate all active sessions for this user and require a password change at their next login.`,
      confirmLabel: 'Generate Password',
      confirmColor: 'statusAmber',
      onConfirm: async () => {
        try {
          const res = await api.resetUserPassword(targetUser.id);
          setCopiedTempPass(false);
          setTempPasswordModal({
            fullName: displayName,
            email: targetUser.email,
            temporaryPassword: res.temporaryPassword
          });
        } catch (err: any) {
          toast.showError(err.message || 'Failed to generate temporary password.');
        }
      }
    });
  };

  const handleCopyTempPassword = async () => {
    if (!tempPasswordModal) return;
    try {
      await navigator.clipboard.writeText(tempPasswordModal.temporaryPassword);
      setCopiedTempPass(true);
      toast.showSuccess('Temporary password copied to clipboard.');
    } catch {
      toast.showError('Copy failed — please copy manually.');
    }
  };

  const handleCreateUser = createUserForm.onSubmit(async (transformedValues) => {
    try {
      const res = await api.createUser(transformedValues);
      setShowAddUserModal(false);
      createUserForm.reset();
      await loadAllAdminData();
      if (res.temporaryPassword) {
        setCopiedTempPass(false);
        setTempPasswordModal({
          fullName: transformedValues.full_name,
          email: transformedValues.email,
          temporaryPassword: res.temporaryPassword
        });
      } else {
        toast.showSuccess('Account created and verified successfully!');
      }
    } catch (err: any) {
      toast.showError(err.message || 'Failed to create user.');
    }
  });

  const handleDownloadBackup = async () => {
    try {
      setBackupStatus('Generating full database JSON backup...');
      const data = await api.getBackup();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `skoolsys-backup-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setBackupStatus('Backup exported and downloaded successfully!');
      toast.showSuccess('Database backup downloaded.');
      setTimeout(() => setBackupStatus(null), 4000);
    } catch (err: any) {
      toast.showError(`Backup failed: ${err.message}`);
      setBackupStatus(null);
    }
  };

  const handleToggleUserStatus = (targetUser: any) => {
    const nextAccountStatus = targetUser.account_status === 'verified' ? 'suspended' : 'verified';
    const actionLabel = nextAccountStatus === 'verified' ? 'Reactivate' : 'Suspend';
    const displayName = cleanStaffDisplayName(targetUser.full_name);
    setConfirmState({
      title: `${actionLabel} User Account`,
      message: `Are you sure you want to ${actionLabel.toLowerCase()} "${displayName}" (${targetUser.email})?${nextAccountStatus === 'suspended' ? ' Their active sessions will be invalidated immediately.' : ''}`,
      confirmLabel: actionLabel,
      confirmColor: nextAccountStatus === 'suspended' ? 'statusRed' : 'statusGreen',
      onConfirm: async () => {
        try {
          await api.updateUser(targetUser.id, { account_status: nextAccountStatus });
          toast.showSuccess(`Account ${actionLabel.toLowerCase()}d successfully.`);
          await loadAllAdminData();
        } catch (err: any) {
          toast.showError(err.message || 'Failed to update account status.');
        }
      }
    });
  };

  return (
    <div>
      {/* Top Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: '1.5rem',
          flexWrap: 'wrap',
          gap: '1rem'
        }}
      >
        <div>
          <h2 style={{ margin: 0 }}>User Role Management & School Structure</h2>
        </div>

        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
          <button
            onClick={() => setActiveTab('users')}
            className={`btn btn-sm ${activeTab === 'users' ? 'btn-primary' : 'btn-secondary'}`}
          >
            <Users size={14} /> User Role Management
            {registrations.filter((r) => r.account_status === 'pending_verification').length > 0 && (
              <span
                className="badge"
                style={{
                  marginLeft: '0.35rem',
                  background: '#f59e0b',
                  color: '#ffffff',
                  fontSize: '0.68rem',
                  padding: '0.1rem 0.4rem'
                }}
              >
                {registrations.filter((r) => r.account_status === 'pending_verification').length}
              </span>
            )}
          </button>
          <button
            onClick={() => setActiveTab('sections')}
            className={`btn btn-sm ${activeTab === 'sections' ? 'btn-primary' : 'btn-secondary'}`}
          >
            <Layers size={14} /> School Sections & Structure
          </button>
          <button
            onClick={() => setActiveTab('classes')}
            className={`btn btn-sm ${activeTab === 'classes' ? 'btn-primary' : 'btn-secondary'}`}
          >
            <School size={14} /> Class Directory
          </button>
          <button
            onClick={() => setActiveTab('backup')}
            className={`btn btn-sm ${activeTab === 'backup' ? 'btn-primary' : 'btn-secondary'}`}
          >
            <Database size={14} /> Backup & Restore
          </button>
        </div>
      </div>

      {/* Tab 0: School Sections & Structure (Phase 1) */}
      {activeTab === 'sections' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {/* Header Card */}
          <div className="card" style={{ padding: '1.25rem 1.5rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h3 style={{ fontSize: '1.15rem', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
                  <Layers size={18} style={{ color: 'var(--kcc-primary, #075E3B)' }} />
                  School Sections & Organizational Structure
                </h3>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                {sections.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={expandAllSections}
                      className="btn btn-secondary btn-sm"
                      title="Expand all sections"
                    >
                      Expand All
                    </button>
                    <button
                      type="button"
                      onClick={collapseAllSections}
                      className="btn btn-secondary btn-sm"
                      title="Collapse all sections"
                    >
                      Collapse All
                    </button>
                  </>
                )}
                <button onClick={handleOpenAddSection} className="btn btn-primary btn-sm">
                  <Plus size={14} /> Add New Section
                </button>
              </div>
            </div>
          </div>

          {/* Unassigned Classes Notice */}
          {classes.filter((c) => !c.section_id).length > 0 && (
            <div
              style={{
                padding: '0.85rem 1.25rem',
                borderRadius: 'var(--radius-md, 8px)',
                background: 'var(--late-bg, #fef3c7)',
                border: '1px solid var(--late-border, #fde68a)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                fontSize: '0.85rem'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <AlertTriangle size={16} style={{ color: 'var(--late, #d97706)', flexShrink: 0 }} />
                <span>
                  <strong>{classes.filter((c) => !c.section_id).length} classes</strong> are currently unassigned to any section. Link them to a section below for classroom monitoring and reporting.
                </span>
              </div>
            </div>
          )}

          {/* Sections List */}
          {sections.length === 0 ? (
            <div className="card" style={{ textAlign: 'center', padding: '3rem 1.5rem' }}>
              <School size={36} style={{ color: 'var(--text-muted)', margin: '0 auto 0.75rem', opacity: 0.5 }} />
              <h4>No School Sections Configured Yet</h4>
              <p style={{ color: 'var(--text-muted)', fontSize: '0.875rem', margin: '0.5rem 0 1.25rem' }}>
                Get started by creating your first school section (e.g. "Junior Secondary (Grades 6–9)").
              </p>
              <button onClick={handleOpenAddSection} className="btn btn-primary btn-sm">
                <Plus size={14} /> Create First Section
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {sections.map((sec) => {
                const isExpanded = expandedSectionIds.has(sec.id);
                const isEditing = !!editingSections[sec.id];
                return (
                  <div
                    key={sec.id}
                    className="card"
                    style={{
                      padding: isExpanded ? '1.25rem 1.5rem' : '1rem 1.25rem',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    {/* Section Top Header (Collapsible Toggle) */}
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '0.75rem',
                        paddingBottom: isExpanded ? '1rem' : 0,
                        borderBottom: isExpanded ? '1px solid var(--border-color)' : 'none'
                      }}
                    >
                      <div
                        onClick={() => toggleSectionCollapse(sec.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.65rem',
                          cursor: 'pointer',
                          userSelect: 'none',
                          flex: 1,
                          minWidth: '220px'
                        }}
                      >
                        <button
                          type="button"
                          aria-label={isExpanded ? `Collapse ${sec.name}` : `Expand ${sec.name}`}
                          style={{
                            background: 'var(--bg-subtle, #f1f5f9)',
                            border: '1px solid var(--border-color)',
                            borderRadius: '6px',
                            width: '28px',
                            height: '28px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            color: 'var(--text-color, #1e293b)',
                            flexShrink: 0
                          }}
                        >
                          {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        </button>
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                            <h4 style={{ fontSize: '1.05rem', fontWeight: 700, margin: 0 }}>{sec.name}</h4>
                            {sec.grade_range && (
                              <span
                                className="badge"
                                style={{
                                  background: 'var(--kcc-primary-soft, #e9f5ed)',
                                  color: 'var(--kcc-primary, #075E3B)',
                                  fontWeight: 600,
                                  fontSize: '0.75rem'
                                }}
                              >
                                Grades {sec.grade_range}
                              </span>
                            )}
                            {sec.academic_year_name && (
                              <span
                                className="badge"
                                style={{
                                  background: 'var(--bg-subtle, #f1f5f9)',
                                  color: 'var(--text-muted)',
                                  fontSize: '0.75rem'
                                }}
                              >
                                {sec.academic_year_name}
                              </span>
                            )}
                            <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                              ({sec.section_heads?.length || 0} Heads &middot; {sec.classes?.length || 0} Classes)
                            </span>
                          </div>
                          {sec.description && isExpanded && (
                            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '0.25rem', marginBottom: 0 }}>
                              {sec.description}
                            </p>
                          )}
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                        {!isEditing ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingSections((prev) => ({ ...prev, [sec.id]: true }));
                              setExpandedSectionIds((prev) => new Set([...prev, sec.id]));
                            }}
                            className="btn btn-primary btn-sm"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.35rem',
                              fontWeight: 600
                            }}
                            title="Edit Section, Heads, and Classes"
                          >
                            <Edit3 size={13} /> Edit
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenEditSection(sec);
                              }}
                              className="btn btn-secondary btn-sm"
                              title="Edit Section Name & Details"
                            >
                              <Edit3 size={13} /> Edit Info
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteSection(sec);
                              }}
                              className="btn btn-secondary btn-sm"
                              style={{ color: '#ef4444' }}
                              title="Delete Section"
                            >
                              <Trash2 size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingSections((prev) => ({ ...prev, [sec.id]: false }));
                                toast.showSuccess(`Section "${sec.name}" changes saved.`);
                              }}
                              className="btn btn-primary btn-sm"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.35rem',
                                fontWeight: 600
                              }}
                              title="Save Section"
                            >
                              <Save size={13} /> Save
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Collapsible Content */}
                    {isExpanded && (
                      <div style={{ marginTop: '1rem' }}>
                        {/* Sectional Heads Sub-Section */}
                        <div style={{ padding: '0.75rem 1rem', background: 'var(--bg-subtle, #f8fafc)', border: '1px solid var(--border-color, #e2e8f0)', borderRadius: '6px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                            <span style={{ fontSize: '0.8rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--text-muted)' }}>
                              Sectional Heads ({sec.section_heads?.length || 0})
                            </span>
                            {isEditing && (
                              <button
                                type="button"
                                onClick={() => handleOpenAssignHead(sec)}
                                className="btn btn-secondary btn-sm"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.35rem',
                                  fontSize: '0.75rem',
                                  fontWeight: 600,
                                  minHeight: '28px',
                                  padding: '0.25rem 0.65rem',
                                  borderRadius: '6px',
                                  background: '#ffffff',
                                  border: '1px solid var(--border-color, #cbd5e1)',
                                  color: 'var(--primary, #2563eb)'
                                }}
                              >
                                <UserPlus size={13} /> Add Head
                              </button>
                            )}
                          </div>

                          {(!sec.section_heads || sec.section_heads.length === 0) ? (
                            <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>
                              No sectional heads assigned.{isEditing ? ' Click "Add Head" to assign a supervisor.' : ''}
                            </span>
                          ) : (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                              {sec.section_heads.map((head: any) => (
                                <span
                                  key={head.id}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    padding: '0.25rem 0.6rem',
                                    borderRadius: '20px',
                                    background: '#ffffff',
                                    border: '1px solid var(--border-color)',
                                    fontSize: '0.8rem',
                                    fontWeight: 500
                                  }}
                                >
                                  <UserCheck size={12} style={{ color: 'var(--primary, #2563eb)' }} />
                                  <span>{head.full_name}</span>
                                  {isEditing && (
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveSectionHead(sec.id, head.id)}
                                      style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '0 2px' }}
                                      title="Remove section head assignment"
                                    >
                                      <X size={12} />
                                    </button>
                                  )}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Assigned Classes Table */}
                        <div style={{ marginTop: '1rem' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                            <span style={{ fontSize: '0.8rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--text-muted)' }}>
                              Linked Classes ({sec.classes?.length || 0})
                            </span>
                            {isEditing && (
                              <button
                                type="button"
                                onClick={() => handleOpenAssignClasses(sec)}
                                className="btn btn-secondary btn-sm"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.35rem',
                                  fontSize: '0.75rem',
                                  fontWeight: 600,
                                  minHeight: '28px',
                                  padding: '0.25rem 0.65rem',
                                  borderRadius: '6px',
                                  background: '#ffffff',
                                  border: '1px solid var(--border-color, #cbd5e1)',
                                  color: 'var(--primary, #2563eb)'
                                }}
                              >
                                <Plus size={13} /> Link More Classes
                              </button>
                            )}
                          </div>

                          {(!sec.classes || sec.classes.length === 0) ? (
                            <div style={{ padding: '1.25rem', textAlign: 'center', background: 'var(--bg-subtle, #f8fafc)', border: '1px dashed var(--border-color, #cbd5e1)', borderRadius: '6px' }}>
                              <p style={{ margin: '0 0 0.5rem 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                                No classes linked to this section yet.{isEditing ? ' Click "Link More Classes" to assign classes.' : ''}
                              </p>
                              {isEditing && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenAssignClasses(sec)}
                                  className="btn btn-secondary btn-sm"
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '0.35rem',
                                    fontSize: '0.75rem',
                                    fontWeight: 600,
                                    minHeight: '28px',
                                    padding: '0.25rem 0.65rem',
                                    borderRadius: '6px',
                                    background: '#ffffff',
                                    border: '1px solid var(--border-color, #cbd5e1)',
                                    color: 'var(--primary, #2563eb)'
                                  }}
                                >
                                  <Plus size={13} /> Link More Classes
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="table-responsive">
                              <table className="data-table" style={{ fontSize: '0.825rem' }}>
                                <thead>
                                  <tr>
                                    <th style={{ width: '120px' }}>Class</th>
                                    <th style={{ width: '80px' }}>Grade</th>
                                    <th style={{ width: '90px' }}>Pupils</th>
                                    <th>Assigned Class Teacher(s)</th>
                                    <th style={{ textAlign: 'right', width: '190px' }}>Actions</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {sec.classes.map((cls: any) => (
                                    <tr key={cls.id}>
                                      <td>
                                        <strong>{cls.name}</strong>
                                      </td>
                                      <td>Grade {cls.grade}</td>
                                      <td>{cls.student_count || 0}</td>
                                      <td>
                                        {(!cls.class_teachers || cls.class_teachers.length === 0) ? (
                                          <span style={{ color: 'var(--late, #d97706)', fontStyle: 'italic', fontSize: '0.775rem' }}>
                                            No Class Teacher assigned
                                          </span>
                                        ) : (
                                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                                            {cls.class_teachers.map((t: any) => (
                                              <span
                                                key={t.id}
                                                style={{
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: '0.3rem',
                                                  padding: '0.15rem 0.5rem',
                                                  borderRadius: '4px',
                                                  background: 'var(--primary-light, #eff6ff)',
                                                  color: 'var(--primary, #2563eb)',
                                                  border: '1px solid var(--primary-border, #bfdbfe)',
                                                  fontSize: '0.75rem',
                                                  fontWeight: 600
                                                }}
                                              >
                                                {t.full_name}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </td>
                                      <td style={{ textAlign: 'right' }}>
                                        {isEditing ? (
                                          <Group gap="xs" justify="flex-end" wrap="nowrap">
                                            <button
                                              onClick={() => onNavigate?.('staff')}
                                              className="btn btn-secondary btn-sm"
                                              style={{ fontSize: '0.75rem', padding: '0.2rem 0.55rem' }}
                                              title="Manage teacher assignments in Staff Directory"
                                            >
                                              Edit in Staff Directory
                                            </button>
                                            <button
                                              onClick={() => handleUnassignClassFromSection(sec.id, cls.id)}
                                              className="btn btn-secondary btn-sm"
                                              style={{ fontSize: '0.75rem', padding: '0.2rem 0.5rem', color: 'var(--text-muted)' }}
                                              title="Unassign class from this section"
                                            >
                                              Unlink
                                            </button>
                                          </Group>
                                        ) : (
                                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                            {cls.class_teachers?.length || 0} Teacher(s)
                                          </span>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab: Class Management */}
      {activeTab === 'classes' && (
        <ClassManagement
          onClassChanged={loadAllAdminData}
          onNavigateToStaff={() => onNavigate?.('staff')}
        />
      )}

      {/* Tab 1: User Role Management (Pending Registrations Verification + System Role Governance) */}
      {activeTab === 'users' && (
        <Stack gap="lg">
          {/* 1A. Unverified / Pending Verification & Rejected Registrations Queue */}
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div
              style={{
                padding: '1.15rem 1.5rem',
                borderBottom: '1px solid var(--border-color)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem'
              }}
            >
              <div>
                <Group gap="xs">
                  <Clock size={18} color="#d97706" />
                  <h3 style={{ fontSize: '1.05rem', margin: 0 }}>Staff Registration Requests</h3>
                  <Badge color="amber" variant="light" size="sm">
                    {registrations.filter((r) => r.account_status === 'pending_verification').length} Pending
                  </Badge>
                </Group>
                <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '0.2rem 0 0' }}>
                  Review self-registered staff requests, assign Teacher or Sectional Head roles, and verify access before Staff Directory entry.
                </p>
              </div>
              <SegmentedControl
                size="xs"
                value={regStatusFilter}
                onChange={(v) => setRegStatusFilter(v as any)}
                data={[
                  {
                    label: `Pending (${registrations.filter((r) => r.account_status === 'pending_verification').length})`,
                    value: 'pending_verification'
                  },
                  {
                    label: `Rejected (${registrations.filter((r) => r.account_status === 'rejected').length})`,
                    value: 'rejected'
                  },
                  { label: 'All Requests', value: 'all' }
                ]}
              />
            </div>

            {(() => {
              const filteredRegs = registrations.filter((r) =>
                regStatusFilter === 'all'
                  ? ['pending_verification', 'rejected'].includes(r.account_status)
                  : r.account_status === regStatusFilter
              );
              if (filteredRegs.length === 0) {
                return (
                  <div style={{ padding: '2rem 1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
                    No {regStatusFilter === 'rejected' ? 'rejected' : 'pending verification'} staff registrations right now.
                  </div>
                );
              }
              return (
                <div className="table-responsive">
                  <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Staff Name & ID</Table.Th>
                        <Table.Th>Email & Phone</Table.Th>
                        <Table.Th style={{ whiteSpace: 'nowrap' }}>Status</Table.Th>
                        <Table.Th style={{ whiteSpace: 'nowrap' }}>Submitted</Table.Th>
                        <Table.Th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>Actions</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {filteredRegs.map((reg) => (
                        <Table.Tr key={reg.id}>
                          <Table.Td>
                            <div style={{ fontWeight: 600 }}>{cleanStaffDisplayName(reg.full_name)}</div>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              ID: <code>{reg.staff_id || reg.username}</code>
                            </div>
                          </Table.Td>
                          <Table.Td>
                            <div style={{ fontSize: '0.85rem' }}>{reg.email}</div>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              {reg.phone_number || 'No phone provided'}
                            </div>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            {reg.account_status === 'pending_verification' ? (
                              <Badge color="amber" variant="light" size="sm">Pending Verification</Badge>
                            ) : (
                              <Tooltip label={reg.rejection_reason || 'Rejected'}>
                                <Badge color="red" variant="light" size="sm">Rejected</Badge>
                              </Tooltip>
                            )}
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Text size="xs" c="dimmed">
                              {reg.created_at ? new Date(reg.created_at).toLocaleDateString() : '—'}
                            </Text>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Group gap={6} justify="flex-end" wrap="nowrap">
                              <Tooltip label="View Registration Details">
                                <ActionIcon variant="subtle" color="gray" onClick={() => setViewingReg(reg)}>
                                  <Eye size={16} />
                                </ActionIcon>
                              </Tooltip>
                              {reg.account_status === 'pending_verification' && (
                                <>
                                  <Button
                                    size="xs"
                                    color="statusGreen"
                                    variant="light"
                                    leftSection={<CheckCircle2 size={14} />}
                                    onClick={() => handleOpenVerifyModal(reg)}
                                  >
                                    Verify
                                  </Button>
                                  <Button
                                    size="xs"
                                    color="red"
                                    variant="subtle"
                                    leftSection={<XCircle size={14} />}
                                    onClick={() => {
                                      setRejectingReg(reg);
                                      setRejectReason('');
                                    }}
                                  >
                                    Reject
                                  </Button>
                                </>
                              )}
                              {reg.account_status === 'rejected' && (
                                <Button
                                  size="xs"
                                  color="blue"
                                  variant="light"
                                  leftSection={<RotateCcw size={13} />}
                                  onClick={() => handleReopenRegistration(reg)}
                                >
                                  Reopen
                                </Button>
                              )}
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </div>
              );
            })()}
          </div>

          {/* 1B. Verified System Accounts & 4-Role Access Governance */}
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div
              style={{
                padding: '1.15rem 1.5rem',
                borderBottom: '1px solid var(--border-color)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem'
              }}
            >
              <div>
                <h3 style={{ fontSize: '1.05rem', margin: 0 }}>System User Accounts & Role Governance</h3>
                <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '0.2rem 0 0' }}>
                  4-Role Security Model: Super Admin (Developers), Admin (Principal), Sectional Head, and Teacher.
                </p>
              </div>
              <Group gap="xs">
                {onNavigate && (
                  <Button variant="default" size="xs" onClick={() => onNavigate('staff')}>
                    Open Staff Directory
                  </Button>
                )}
                <Button size="xs" color="refinedBlue" leftSection={<UserPlus size={14} />} onClick={() => setShowAddUserModal(true)}>
                  Provision Account
                </Button>
              </Group>
            </div>

            <div className="table-responsive">
              <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Full Name & Staff ID</Table.Th>
                    <Table.Th>Login Email</Table.Th>
                    <Table.Th style={{ whiteSpace: 'nowrap' }}>System Role</Table.Th>
                    <Table.Th style={{ whiteSpace: 'nowrap' }}>Status</Table.Th>
                    <Table.Th style={{ whiteSpace: 'nowrap' }}>Last Login</Table.Th>
                    <Table.Th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>Account Controls</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {users
                    .filter((u) => ['verified', 'suspended'].includes(u.account_status || 'verified'))
                    .map((u) => {
                      const canManage = canActorManageTarget(u);
                      const canReset = canActorResetPassword(u);
                      const isSuspended = u.account_status === 'suspended' || !u.is_active;
                      const roleColor =
                        u.role === 'super_admin'
                          ? 'grape'
                          : u.role === 'admin'
                          ? 'indigo'
                          : u.role === 'section_head'
                          ? 'teal'
                          : 'blue';

                      return (
                        <Table.Tr key={u.id}>
                          <Table.Td>
                            <div style={{ fontWeight: 600 }}>{cleanStaffDisplayName(u.full_name)}</div>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              {u.role === 'super_admin' ? 'System Account' : <>ID: <code>{u.staff_id || u.username}</code></>}
                            </div>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Text size="sm">{u.email}</Text>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Badge color={roleColor} variant="light" size="sm">
                              {getRoleDisplayLabel(u.role)}
                            </Badge>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Badge color={isSuspended ? 'red' : 'green'} variant="dot" size="sm">
                              {isSuspended ? 'Suspended' : 'Verified'}
                            </Badge>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Text size="xs" c="dimmed">
                              {u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'Never'}
                            </Text>
                          </Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <Group gap={6} justify="flex-end" wrap="nowrap">
                              <Tooltip
                                label={
                                  canManage
                                    ? 'Change System Role'
                                    : u.role === 'super_admin'
                                    ? 'Only a Super Admin can manage Super Admin accounts'
                                    : Number(u.id) === Number(actorUser?.id)
                                    ? 'You cannot change your own role'
                                    : 'Only a Super Admin can change Admin roles'
                                }
                              >
                                <ActionIcon
                                  variant="subtle"
                                  color="blue"
                                  disabled={!canManage}
                                  style={!canManage ? { backgroundColor: 'transparent', opacity: 0.35 } : undefined}
                                  onClick={() => {
                                    setEditingAccount(u);
                                    setEditAccountRole(u.role);
                                  }}
                                >
                                  <Edit3 size={15} />
                                </ActionIcon>
                              </Tooltip>

                              <Tooltip
                                label={
                                  canReset
                                    ? 'Generate One-Time Temporary Password'
                                    : 'Super Admin required to reset credentials for this account'
                                }
                              >
                                <ActionIcon
                                  variant="subtle"
                                  color="amber"
                                  disabled={!canReset}
                                  style={!canReset ? { backgroundColor: 'transparent', opacity: 0.35 } : undefined}
                                  onClick={() => handleResetUserTempPassword(u)}
                                >
                                  <KeyRound size={15} />
                                </ActionIcon>
                              </Tooltip>

                              <Button
                                size="xs"
                                variant={isSuspended ? 'light' : 'subtle'}
                                color={isSuspended ? 'green' : 'red'}
                                disabled={!canManage}
                                style={!canManage ? { backgroundColor: 'transparent', opacity: 0.35 } : undefined}
                                onClick={() => handleToggleUserStatus(u)}
                              >
                                {isSuspended ? 'Reactivate' : 'Suspend'}
                              </Button>
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                </Table.Tbody>
              </Table>
            </div>
          </div>
        </Stack>
      )}

      {/* Tab 3: Backup & Recovery */}
      {activeTab === 'backup' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {/* Security & Data Safety Notice Banner */}
          <div
            style={{
              padding: '1rem 1.25rem',
              borderRadius: 'var(--radius-md)',
              background: 'var(--late-bg)',
              border: '1px solid var(--late-border)',
              display: 'flex',
              alignItems: 'flex-start',
              gap: '0.75rem'
            }}
          >
            <AlertTriangle size={20} style={{ color: 'var(--late)', flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong style={{ fontSize: '0.875rem', color: 'var(--late)' }}>
                Data export and recovery
              </strong>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-main)', marginTop: '0.25rem' }}>
                Live database restore and demo reset are disabled. Recovery uses a verified SQLite snapshot during offline maintenance.
              </p>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: '1.5rem' }}>
            <div className="card">
              <div className="card-header">
                <div>
                  <div className="card-title">Restricted JSON export</div>
                  <div className="card-subtitle">Download the records available to your account</div>
                </div>
              </div>

              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: '1.25rem' }}>
                This export contains student and staff information. Store it securely. Use a verified SQLite snapshot for recovery.
              </p>

              <button onClick={handleDownloadBackup} className="btn btn-primary">
                <Download size={16} /> Download JSON Export
              </button>

              {backupStatus && (
                <p style={{ marginTop: '0.75rem', fontSize: '0.825rem', color: 'var(--present)' }}>
                  {backupStatus}
                </p>
              )}

              <div style={{ borderTop: '1px solid var(--border-color)', marginTop: '2rem', paddingTop: '1.5rem' }}>
                <div className="card-title" style={{ color: 'var(--text-muted)', fontSize: '0.95rem' }}>
                  Pilot Demonstration Reset (Disabled)
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0.5rem 0 1rem' }}>
                  The demo seed is available from the CLI for explicitly authorized disposable databases.
                </p>
                <button disabled className="btn btn-secondary btn-sm" style={{ opacity: 0.5, cursor: 'not-allowed' }}>
                  <RotateCcw size={14} /> Re-seed Demo Database (Disabled)
                </button>
              </div>
            </div>

            <div className="card" style={{ opacity: 0.85 }}>
              <div className="card-header">
                <div>
                  <div className="card-title">Restore Database Snapshot (Locked)</div>
                  <div className="card-subtitle">Offline maintenance required</div>
                </div>
                <span className="badge badge-late">Safety Locked</span>
              </div>

              <div className="form-group">
                <label className="form-label">Paste Backup JSON Content</label>
                <textarea
                  className="form-textarea"
                  rows={8}
                  disabled
                  placeholder="Restore operations are locked to prevent unrecoverable data loss..."
                  style={{ fontFamily: 'monospace', fontSize: '0.75rem', opacity: 0.6, cursor: 'not-allowed' }}
                />
              </div>

              <button
                disabled
                className="btn btn-secondary"
                style={{ opacity: 0.5, cursor: 'not-allowed' }}
              >
                <Upload size={16} />
                <span>Restore Endpoint Disabled (Safety Containment)</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Account Modal powered by @mantine/form */}
      <Modal
        opened={showAddUserModal}
        onClose={() => setShowAddUserModal(false)}
        title={
          <Group gap="xs">
            <UserPlus size={18} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">Provision Verified User Account</Text>
          </Group>
        }
        size="md"
        radius="md"
        centered
      >
        <form onSubmit={handleCreateUser}>
          <Stack gap="sm">
            <TextInput
              label="Full Name"
              required
              placeholder="e.g. Mrs. Sunethra Jayasinghe"
              key={createUserForm.key('full_name')}
              {...createUserForm.getInputProps('full_name')}
            />

            <TextInput
              label="Staff ID (Optional for Super Admin)"
              placeholder="e.g. STF-105"
              key={createUserForm.key('staff_id')}
              {...createUserForm.getInputProps('staff_id')}
            />

            <TextInput
              label="Email Address (Login Username)"
              required
              type="email"
              placeholder="teacher@skoolsys.edu"
              key={createUserForm.key('email')}
              {...createUserForm.getInputProps('email')}
            />

            <TextInput
              label="Phone Number"
              placeholder="+94 77 000 0000"
              key={createUserForm.key('phone_number')}
              {...createUserForm.getInputProps('phone_number')}
            />

            <Select
              label="System Role"
              required
              data={[
                { value: 'teacher', label: 'Teacher' },
                { value: 'section_head', label: 'Sectional Head' },
                ...(isActorSuperAdmin
                  ? [
                      { value: 'admin', label: 'Admin (Principal)' },
                      { value: 'super_admin', label: 'Super Admin (Developer)' }
                    ]
                  : [])
              ]}
              key={createUserForm.key('role')}
              {...createUserForm.getInputProps('role')}
            />

            <Textarea
              label="Description / Responsibilities"
              minRows={2}
              placeholder="Optional role or teaching notes..."
              key={createUserForm.key('description')}
              {...createUserForm.getInputProps('description')}
            />

            <PasswordInput
              label="Initial Password (Leave blank to auto-generate one-time credential)"
              placeholder="Leave blank to generate secure temporary password"
              description="If provided manually, must be >= 8 characters with letters and numbers."
              key={createUserForm.key('password')}
              {...createUserForm.getInputProps('password')}
            />

            <Group justify="flex-end" gap="sm" mt="md">
              <Button variant="default" onClick={() => setShowAddUserModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={createUserForm.submitting}>
                Create & Verify Account
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* Registration Details Modal */}
      <Modal
        opened={Boolean(viewingReg)}
        onClose={() => setViewingReg(null)}
        title={<Text fw={700}>Registration Application Details</Text>}
        size="md"
        centered
      >
        {viewingReg && (
          <Stack gap="sm">
            <Paper withBorder p="md" radius="md">
              <Stack gap={6}>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">Full Name</Text>
                  <Text size="sm" fw={600}>{cleanStaffDisplayName(viewingReg.full_name)}</Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">Staff ID</Text>
                  <Text size="sm" fw={600}>{viewingReg.staff_id || viewingReg.username}</Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">Login Email</Text>
                  <Text size="sm">{viewingReg.email}</Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">Phone Number</Text>
                  <Text size="sm">{viewingReg.phone_number || 'Not provided'}</Text>
                </Group>
                <Group justify="space-between">
                  <Text size="xs" c="dimmed">Status</Text>
                  <Badge color={viewingReg.account_status === 'pending_verification' ? 'amber' : 'red'}>
                    {viewingReg.account_status === 'pending_verification' ? 'Pending Verification' : 'Rejected'}
                  </Badge>
                </Group>
              </Stack>
            </Paper>
            <Paper withBorder p="md" radius="md">
              <Text size="xs" c="dimmed" mb={4}>Applicant Description / Responsibilities</Text>
              <Text size="sm">{viewingReg.description || 'No description submitted.'}</Text>
            </Paper>
            {viewingReg.rejection_reason && (
              <Alert color="red" variant="light" title="Rejection Reason">
                <Text size="xs">{viewingReg.rejection_reason}</Text>
              </Alert>
            )}
            <Group justify="flex-end" mt="xs">
              <Button variant="default" onClick={() => setViewingReg(null)}>Close</Button>
              {viewingReg.account_status === 'pending_verification' && (
                <Button
                  color="statusGreen"
                  onClick={() => {
                    const target = viewingReg;
                    setViewingReg(null);
                    handleOpenVerifyModal(target);
                  }}
                >
                  Proceed to Verify
                </Button>
              )}
            </Group>
          </Stack>
        )}
      </Modal>

      {/* Verify Staff Registration Modal (Step A: Role, Step B: Dynamic Class / Section Access) */}
      <Modal
        opened={Boolean(verifyingReg)}
        onClose={() => setVerifyingReg(null)}
        title={<Text fw={700}>Verify Registration & Assign Access</Text>}
        size="lg"
        centered
      >
        {verifyingReg && (
          <form onSubmit={handleConfirmVerify}>
            <Stack gap="md">
              <Paper withBorder p="sm" radius="md" bg="var(--mantine-color-gray-0)">
                <Group justify="space-between">
                  <div>
                    <Text fw={700} size="sm">{cleanStaffDisplayName(verifyingReg.full_name)}</Text>
                    <Text size="xs" c="dimmed">
                      ID: {verifyingReg.staff_id || verifyingReg.username} • {verifyingReg.email}
                    </Text>
                  </div>
                  <Badge color="amber" variant="light">Pending Verification</Badge>
                </Group>
              </Paper>

              <div>
                <Text size="sm" fw={600} mb={6}>A. Assign System Role *</Text>
                <SegmentedControl
                  fullWidth
                  value={verifyRole}
                  onChange={(val) => setVerifyRole(val as 'teacher' | 'section_head')}
                  data={[
                    { label: 'Teacher', value: 'teacher' },
                    { label: 'Sectional Head', value: 'section_head' }
                  ]}
                />
              </div>

              {verifyRole === 'teacher' ? (
                <MultiSelect
                  label="B. Assign Classes (One or multiple) *"
                  description="Dynamically populated from Class Directory"
                  placeholder="Search and select classes (e.g. 6A, 6B)..."
                  searchable
                  required
                  value={verifyClassIds}
                  onChange={setVerifyClassIds}
                  data={classes.map((c) => ({
                    value: String(c.id),
                    label: `${c.name} — Grade ${c.grade}${c.section_name ? ` (${c.section_name})` : ''}`
                  }))}
                />
              ) : (
                <MultiSelect
                  label="B. Assign School Sections (One or multiple) *"
                  description="Dynamically populated from School Section Structure"
                  placeholder="Search and select school sections..."
                  searchable
                  required
                  value={verifySectionIds}
                  onChange={setVerifySectionIds}
                  data={sections.map((s) => ({
                    value: String(s.id),
                    label: `${s.name}${s.grade_range ? ` (Grades ${s.grade_range})` : ''}`
                  }))}
                />
              )}

              <Textarea
                label="Verification Notes (Optional)"
                placeholder="e.g. Verified homeroom responsibility for Grade 6A"
                minRows={2}
                value={verifyNotes}
                onChange={(e) => setVerifyNotes(e.currentTarget.value)}
              />

              <Group justify="flex-end" mt="xs">
                <Button variant="default" onClick={() => setVerifyingReg(null)}>Cancel</Button>
                <Button type="submit" color="statusGreen" loading={verifySubmitting} leftSection={<CheckCircle2 size={16} />}>
                  Confirm Verification & Activate
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>

      {/* Reject Registration Modal */}
      <Modal
        opened={Boolean(rejectingReg)}
        onClose={() => setRejectingReg(null)}
        title={<Text fw={700} c="red">Reject Staff Registration</Text>}
        size="md"
        centered
      >
        {rejectingReg && (
          <form onSubmit={handleConfirmReject}>
            <Stack gap="sm">
              <Text size="sm">
                Reject registration request from <strong>{cleanStaffDisplayName(rejectingReg.full_name)}</strong> ({rejectingReg.email})?
              </Text>
              <Textarea
                label="Rejection Reason *"
                description="Shown to the applicant if they revise and resubmit their registration."
                placeholder="e.g. Invalid Staff ID — please verify your school code with the office and resubmit."
                required
                minRows={3}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.currentTarget.value)}
              />
              <Group justify="flex-end" mt="xs">
                <Button variant="default" onClick={() => setRejectingReg(null)}>Cancel</Button>
                <Button type="submit" color="red" loading={rejectSubmitting}>
                  Confirm Rejection
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>

      {/* Change Account Role Modal */}
      <Modal
        opened={Boolean(editingAccount)}
        onClose={() => setEditingAccount(null)}
        title={<Text fw={700}>Update System Role</Text>}
        size="sm"
        centered
      >
        {editingAccount && (
          <form onSubmit={handleSaveUserRole}>
            <Stack gap="sm">
              <Text size="sm">
                Account: <strong>{cleanStaffDisplayName(editingAccount.full_name)}</strong> ({editingAccount.email})
              </Text>
              <Select
                label="System Role"
                required
                value={editAccountRole}
                onChange={(val) => val && setEditAccountRole(val)}
                data={[
                  { value: 'teacher', label: 'Teacher' },
                  { value: 'section_head', label: 'Sectional Head' },
                  ...(isActorSuperAdmin
                    ? [
                        { value: 'admin', label: 'Admin (Principal)' },
                        { value: 'super_admin', label: 'Super Admin (Developer)' }
                      ]
                    : [])
                ]}
              />
              <Group justify="flex-end" mt="xs">
                <Button variant="default" onClick={() => setEditingAccount(null)}>Cancel</Button>
                <Button type="submit" color="refinedBlue" loading={editAccountSubmitting}>
                  Save Role
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>

      {/* One-Time Temporary Password Modal */}
      <Modal
        opened={Boolean(tempPasswordModal)}
        onClose={() => setTempPasswordModal(null)}
        title={
          <Group gap="xs">
            <KeyRound size={18} color="#1e40af" />
            <Text fw={700}>One-Time Temporary Password</Text>
          </Group>
        }
        size="md"
        centered
      >
        {tempPasswordModal && (
          <Stack gap="md">
            <Alert icon={<AlertTriangle size={16} />} color="amber" variant="light">
              <Text size="xs">
                This temporary credential is shown <strong>only once</strong>. Copy and deliver it securely to <strong>{tempPasswordModal.fullName}</strong> ({tempPasswordModal.email}). They will be forced to change it at their next login.
              </Text>
            </Alert>
            <Paper withBorder p="md" radius="md" bg="var(--mantine-color-gray-0)">
              <Group justify="space-between" align="center">
                <code style={{ fontSize: '1.15rem', fontWeight: 700, letterSpacing: '0.06em' }}>
                  {tempPasswordModal.temporaryPassword}
                </code>
                <Button
                  size="xs"
                  variant={copiedTempPass ? 'filled' : 'light'}
                  color={copiedTempPass ? 'statusGreen' : 'refinedBlue'}
                  leftSection={copiedTempPass ? <Check size={14} /> : <Copy size={14} />}
                  onClick={handleCopyTempPassword}
                >
                  {copiedTempPass ? 'Copied' : 'Copy'}
                </Button>
              </Group>
            </Paper>
            <Group justify="flex-end">
              <Button onClick={() => setTempPasswordModal(null)} color="refinedBlue">
                Done
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      {/* 1. Add / Edit Section Modal powered by @mantine/form */}
      <Modal
        opened={showSectionModal}
        onClose={() => setShowSectionModal(false)}
        title={
          <Group gap="xs">
            <Layers size={18} color="var(--primary, #2563eb)" />
            <Text fw={650} size="md">{editingSection ? 'Edit Section' : 'Create New Section'}</Text>
          </Group>
        }
        size="md"
        radius="md"
        centered
      >
        <form onSubmit={handleSaveSection}>
          <Stack gap="sm">
            <TextInput
              label="Section Name"
              required
              placeholder="e.g. Junior Secondary (Grades 6–9)"
              key={sectionForm.key('name')}
              {...sectionForm.getInputProps('name')}
            />

            <Textarea
              label="Description (Optional)"
              rows={3}
              placeholder="Optional description of grades, buildings, or administrative scope..."
              key={sectionForm.key('description')}
              {...sectionForm.getInputProps('description')}
            />

            <Group justify="flex-end" gap="sm" mt="md">
              <Button variant="default" onClick={() => setShowSectionModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={sectionForm.submitting}>
                {editingSection ? 'Save Changes' : 'Create Section'}
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* 2. Assign Classes to Section Modal */}
      {showAssignClassesModal && targetSectionForClasses && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '540px' }}>
            <div className="modal-header">
              <div>
                <h3 style={{ fontSize: '1.15rem' }}>Link Classes to Section</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Section: <strong>{targetSectionForClasses.name}</strong>
                </p>
              </div>
              <button onClick={() => setShowAssignClassesModal(false)} className="btn btn-secondary btn-icon btn-sm">
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveAssignedClasses}>
              <div className="modal-body">
                <p style={{ fontSize: '0.825rem', color: 'var(--text-muted)', marginBottom: '0.75rem' }}>
                  Select the classes belonging to this section. Any class selected will be linked to this section:
                </p>

                <div style={{ maxHeight: '280px', overflowY: 'auto', border: '1px solid var(--border-color)', borderRadius: '6px', padding: '0.5rem' }}>
                  {classes.map((cls) => {
                    const isChecked = selectedClassIdsForSection.includes(cls.id);
                    const isOtherSection = cls.section_id && cls.section_id !== targetSectionForClasses.id;
                    return (
                      <label
                        key={cls.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '0.5rem 0.65rem',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          background: isChecked ? 'var(--kcc-primary-soft, #e9f5ed)' : 'transparent',
                          marginBottom: '2px'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedClassIdsForSection([...selectedClassIdsForSection, cls.id]);
                              } else {
                                setSelectedClassIdsForSection(selectedClassIdsForSection.filter((id) => id !== cls.id));
                              }
                            }}
                          />
                          <span style={{ fontWeight: 600, fontSize: '0.85rem' }}>{cls.name}</span>
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Grade {cls.grade}</span>
                        </div>
                        {isOtherSection && (
                          <span className="badge" style={{ fontSize: '0.7rem', background: '#fee2e2', color: '#991b1b' }}>
                            Currently in {cls.section_name || 'other section'}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" onClick={() => setShowAssignClassesModal(false)} className="btn btn-secondary">
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Save Linked Classes ({selectedClassIdsForSection.length})
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 3. Assign Section Head Modal */}
      {showAssignHeadModal && targetSectionForHead && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '480px' }}>
            <div className="modal-header">
              <div>
                <h3 style={{ fontSize: '1.15rem' }}>Assign Sectional Head</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Section: <strong>{targetSectionForHead.name}</strong>
                </p>
              </div>
              <button onClick={() => setShowAssignHeadModal(false)} className="btn btn-secondary btn-icon btn-sm">
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveSectionHead}>
              <div className="modal-body">
                <p style={{ fontSize: '0.825rem', color: 'var(--text-muted)', marginBottom: '0.75rem' }}>
                  Select a faculty or staff member to assign as Sectional Head with supervisory monitoring access for this section:
                </p>

                <div className="form-group">
                  <label className="form-label">Faculty Member *</label>
                  <select
                    className="form-select"
                    value={selectedHeadUserId}
                    onChange={(e) => setSelectedHeadUserId(e.target.value)}
                    required
                  >
                    <option value="">Select Faculty Member</option>
                    {users
                      .filter((u) => u.account_status === 'verified' && u.role !== 'super_admin')
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.full_name} ({u.staff_id || u.username} • {getRoleDisplayLabel(u.role)})
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" onClick={() => setShowAssignHeadModal(false)} className="btn btn-secondary">
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Assign as Section Head
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmModal
        opened={Boolean(confirmState)}
        onClose={() => setConfirmState(null)}
        onConfirm={runConfirmedAction}
        title={confirmState?.title || 'Confirm Action'}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        confirmColor={confirmState?.confirmColor || 'refinedBlue'}
        loading={confirmLoading}
        icon={<AlertTriangle size={18} color="#d97706" />}
      />
    </div>
  );
};
