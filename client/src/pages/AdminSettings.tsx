import React, { useState, useEffect, useCallback } from 'react';
import {
  UserPlus,
  UserCheck,
  Database,
  Download,
  Upload,
  RotateCcw,
  Trash2,
  AlertTriangle,
  Plus,
  X,
  Layers,
  Edit3,
  School,
  ChevronRight,
  ChevronDown,
  Save
} from 'lucide-react';
import {
  Modal,
  TextInput,
  Textarea,
  Button,
  Stack,
  Group,
  Text
} from '@mantine/core';
import { useForm, isNotEmpty } from '@mantine/form';
import { useToast } from '../ui';
import { ConfirmModal } from '../ui/mantine';
import { api } from '../api/client';
import { getRoleDisplayLabel } from '../utils/authUtils';
import { ClassManagement } from './ClassManagement';

interface AdminSettingsProps {
  initialTab?: 'sections' | 'classes' | 'backup';
  user?: any;
  onNavigate?: (tab: string) => void;
}

export const AdminSettings: React.FC<AdminSettingsProps> = ({ initialTab = 'sections', onNavigate }) => {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<'sections' | 'classes' | 'backup'>(initialTab);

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

  // Staff directory list (used by Assign Sectional Head dropdown)
  const [users, setUsers] = useState<any[]>([]);

  useEffect(() => {
    if (!initialTab) return;
    const timer = setTimeout(() => {
      setActiveTab(initialTab);
    }, 0);
    return () => clearTimeout(timer);
  }, [initialTab]);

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
      const [uRes, cRes, secRes] = await Promise.all([
        api.getUsers(),
        api.getClasses(),
        api.getSections().catch(() => ({ sections: [] }))
      ]);
      setUsers(uRes.users || []);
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
          <h2 style={{ margin: 0 }}>School Administration</h2>
        </div>

        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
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
                                  background: 'var(--bg-surface)',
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
                                    background: 'var(--bg-surface)',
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
                                  background: 'var(--bg-surface)',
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
                          <span className="badge" style={{ fontSize: '0.7rem', background: 'var(--absent-bg)', color: 'var(--absent)' }}>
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
