import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Card,
  Table,
  Button,
  Group,
  Stack,
  TextInput,
  Select,
  Modal,
  Text,
  ActionIcon,
  Tooltip,
  Paper,
  SimpleGrid,
  Alert,
  Box
} from '@mantine/core';
import { useForm, isNotEmpty } from '@mantine/form';
import {
  School,
  Plus,
  Search,
  Edit2,
  Trash2,
  AlertCircle,
  ExternalLink,
  Users,
  X
} from 'lucide-react';
import { api } from '../api/client';
import {
  ConfirmModal,
  EmptyState,
  LoadingState,
  ErrorState,
  showAppNotification
} from '../ui/mantine';
import './classManagement.css';

interface ClassItem {
  id: number;
  grade: number;
  name: string;
  section_id?: number | null;
  section_name?: string | null;
  class_teacher_id?: number | null;
  class_teacher_name?: string | null;
  student_count?: number;
  class_teachers?: Array<{ id: number; full_name: string; email: string }>;
}

const cleanTeacherLabel = (name?: string | null): string => {
  if (!name) return '';
  return name
    .replace(/^DEMO ONLY:\s*/i, '')
    .replace(/\s*\(Synthetic[^)]*\)/i, '')
    .trim();
};

export interface ClassManagementProps {
  onClassChanged?: () => void;
  onNavigateToStaff?: () => void;
}

export const ClassManagement: React.FC<ClassManagementProps> = ({ onClassChanged, onNavigateToStaff }) => {
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [sections, setSections] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGrade, setSelectedGrade] = useState<string | null>(null);
  const [selectedSection, setSelectedSection] = useState<string | null>(null);

  // Create Modal & Form powered by @mantine/form
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createLoading, setCreateLoading] = useState(false);
  const createClassForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      grade: '8',
      name: '',
      section_id: '',
    },
    validate: {
      name: isNotEmpty('Class name is required (e.g. Grade 8-C)'),
      grade: isNotEmpty('Grade level is required'),
    },
    transformValues: (values) => ({
      grade: Number(values.grade),
      name: values.name.trim(),
      section_id: values.section_id ? Number(values.section_id) : undefined,
    }),
  });

  // Edit Modal & Form powered by @mantine/form
  const [showEditModal, setShowEditModal] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [editingClass, setEditingClass] = useState<ClassItem | null>(null);
  const editClassForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      grade: '8',
      name: '',
      section_id: '',
    },
    validate: {
      name: isNotEmpty('Class name cannot be empty'),
      grade: isNotEmpty('Grade level is required'),
    },
    transformValues: (values) => ({
      grade: Number(values.grade),
      name: values.name.trim(),
      section_id: values.section_id ? Number(values.section_id) : null,
    }),
  });

  // Delete Confirm Modal
  const [deletingClass, setDeletingClass] = useState<ClassItem | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const [classesRes, sectionsRes] = await Promise.all([
        api.getClasses(),
        api.getSections().catch(() => ({ sections: [] }))
      ]);

      setClasses(classesRes.classes || []);
      setSections(sectionsRes.sections || []);
    } catch (err: any) {
      setError(err.message || 'Failed to load school classes and sections.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadData]);

  const isFiltered = Boolean(searchQuery.trim() || selectedGrade || selectedSection);

  // Filtered classes
  const filteredClasses = useMemo(() => {
    return classes.filter((c) => {
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesName = c.name?.toLowerCase().includes(q);
        const matchesSection = c.section_name?.toLowerCase().includes(q);
        const matchesTeacher = c.class_teachers?.some(
          (t) =>
            t.full_name?.toLowerCase().includes(q) ||
            cleanTeacherLabel(t.full_name).toLowerCase().includes(q)
        );
        if (!matchesName && !matchesSection && !matchesTeacher) return false;
      }
      if (selectedGrade && Number(selectedGrade) !== c.grade) {
        return false;
      }
      if (selectedSection) {
        if (selectedSection === 'unassigned') {
          if (c.section_id) return false;
        } else if (Number(selectedSection) !== c.section_id) {
          return false;
        }
      }
      return true;
    });
  }, [classes, searchQuery, selectedGrade, selectedSection]);

  // Aggregate Metrics
  const metrics = useMemo(() => {
    const total = classes.length;
    const withSection = classes.filter((c) => c.section_id).length;
    const unassigned = total - withSection;
    const totalStudents = classes.reduce((sum, c) => sum + (c.student_count || 0), 0);
    return { total, withSection, unassigned, totalStudents };
  }, [classes]);

  // Handle Create Class with @mantine/form
  const handleCreateSubmit = createClassForm.onSubmit(async (transformedValues) => {
    try {
      setCreateLoading(true);
      await api.createClass(transformedValues);

      showAppNotification.success('Class Created', `Class "${transformedValues.name}" created successfully.`);
      setShowCreateModal(false);
      createClassForm.reset();
      loadData();
      onClassChanged?.();
    } catch (err: any) {
      showAppNotification.error('Failed to Create Class', err.message || 'An error occurred.');
    } finally {
      setCreateLoading(false);
    }
  });

  // Open Edit Modal
  const openEditModal = (c: ClassItem) => {
    setEditingClass(c);
    editClassForm.setValues({
      grade: String(c.grade),
      name: c.name,
      section_id: c.section_id ? String(c.section_id) : '',
    });
    setShowEditModal(true);
  };

  // Handle Edit Submit with @mantine/form
  const handleEditSubmit = editClassForm.onSubmit(async (transformedValues) => {
    if (!editingClass) return;

    try {
      setEditLoading(true);
      await api.updateClass(editingClass.id, transformedValues);

      showAppNotification.success('Class Updated', `Class "${transformedValues.name}" updated successfully.`);
      setShowEditModal(false);
      setEditingClass(null);
      loadData();
      onClassChanged?.();
    } catch (err: any) {
      showAppNotification.error('Update Failed', err.message || 'Failed to update class details.');
    } finally {
      setEditLoading(false);
    }
  });

  // Handle Safe Delete
  const handleConfirmDelete = async () => {
    if (!deletingClass) return;

    try {
      setDeleteLoading(true);
      await api.deleteClass(deletingClass.id);
      showAppNotification.success('Class Deleted', `Class "${deletingClass.name}" was safely removed.`);
      setDeletingClass(null);
      loadData();
      onClassChanged?.();
    } catch (err: any) {
      showAppNotification.error(
        'Deletion Blocked',
        err.message || 'Cannot delete class due to existing student or historical records.'
      );
    } finally {
      setDeleteLoading(false);
    }
  };

  const navigateToStaffDirectory = () => {
    if (onNavigateToStaff) {
      onNavigateToStaff();
    } else {
      window.location.hash = '/staff';
    }
  };

  if (loading) {
    return <LoadingState message="Loading classes and school organizational structure..." />;
  }

  if (error) {
    return <ErrorState title="Error Loading Classes" message={error} onRetry={loadData} />;
  }

  return (
    <Stack gap="lg">
      {/* 1. Summary Metrics Cards */}
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="md">
        <Paper p="md" radius="md" withBorder bg="var(--bg-surface)">
          <Text size="xs" c="dimmed" fw={700} tt="uppercase" style={{ letterSpacing: '0.04em' }}>
            Total Classes
          </Text>
          <Text size="xl" fw={800} c="refinedBlue.7" mt={4} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {metrics.total}
          </Text>
        </Paper>

        <Paper p="md" radius="md" withBorder bg="var(--bg-surface)">
          <Text size="xs" c="dimmed" fw={700} tt="uppercase" style={{ letterSpacing: '0.04em' }}>
            Section Assigned
          </Text>
          <Text size="xl" fw={800} c="statusGreen.7" mt={4} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {metrics.withSection}
          </Text>
        </Paper>

        <Paper p="md" radius="md" withBorder bg="var(--bg-surface)">
          <Text size="xs" c="dimmed" fw={700} tt="uppercase" style={{ letterSpacing: '0.04em' }}>
            Unassigned Classes
          </Text>
          <Text
            size="xl"
            fw={800}
            c={metrics.unassigned > 0 ? 'statusAmber.7' : 'dimmed'}
            mt={4}
            style={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {metrics.unassigned}
          </Text>
        </Paper>

        <Paper p="md" radius="md" withBorder bg="var(--bg-surface)">
          <Text size="xs" c="dimmed" fw={700} tt="uppercase" style={{ letterSpacing: '0.04em' }}>
            Total Enrollment
          </Text>
          <Text size="xl" fw={800} c="var(--text-main)" mt={4} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {metrics.totalStudents}{' '}
            <Text component="span" size="xs" fw={500} c="dimmed">
              pupils
            </Text>
          </Text>
        </Paper>
      </SimpleGrid>

      {/* 2. Main Directory Card */}
      <Card radius="md" withBorder p={0} bg="var(--bg-surface)" className="cm-directory-card">
        <div className="cm-header-block">
          <div className="cm-header-top">
            <div className="cm-header-titles">
              <h2 className="cm-title">Class Directory &amp; Grade Assignments</h2>
              <p className="cm-subtitle">
                Principal management of classroom divisions, section linkages, and homeroom teachers.
              </p>
            </div>

            <Button
              size="sm"
              color="refinedBlue"
              leftSection={<Plus size={15} />}
              onClick={() => setShowCreateModal(true)}
              className="cm-add-btn"
            >
              Add New Class
            </Button>
          </div>

          {/* Filters Toolbar */}
          <div className="cm-toolbar">
            <div className="cm-search-wrap">
              <TextInput
                placeholder="Search class, section, or teacher..."
                leftSection={<Search size={14} />}
                rightSection={
                  searchQuery ? (
                    <ActionIcon
                      size="xs"
                      variant="subtle"
                      color="slate"
                      aria-label="Clear search"
                      onClick={() => setSearchQuery('')}
                    >
                      <X size={13} />
                    </ActionIcon>
                  ) : null
                }
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                size="sm"
              />
            </div>

            <div className="cm-filter-group">
              <Select
                placeholder="All Grades"
                aria-label="Filter by grade"
                data={[6, 7, 8, 9, 10, 11, 12, 13].map((g) => ({
                  value: String(g),
                  label: `Grade ${g}`
                }))}
                value={selectedGrade}
                onChange={(val) => setSelectedGrade(val)}
                clearable
                size="sm"
                className="cm-filter-grade"
              />

              <Select
                placeholder="All Sections"
                aria-label="Filter by section"
                data={[
                  { value: 'unassigned', label: 'Unassigned Only' },
                  ...sections.map((s) => ({
                    value: String(s.id),
                    label: s.name
                  }))
                ]}
                value={selectedSection}
                onChange={(val) => setSelectedSection(val)}
                clearable
                size="sm"
                className="cm-filter-section"
              />
            </div>

            {isFiltered && (
              <Group gap="xs" align="center" wrap="nowrap">
                <Text size="xs" c="dimmed" fw={500} style={{ whiteSpace: 'nowrap' }}>
                  {filteredClasses.length} of {classes.length}
                </Text>
                <Button
                  variant="subtle"
                  color="slate"
                  size="xs"
                  leftSection={<X size={13} />}
                  onClick={() => {
                    setSearchQuery('');
                    setSelectedGrade(null);
                    setSelectedSection(null);
                  }}
                >
                  Reset
                </Button>
              </Group>
            )}
          </div>
        </div>

        {/* 3. Table */}
        {filteredClasses.length === 0 ? (
          <Box p="xl">
            <EmptyState
              icon={<School size={36} />}
              title="No Classes Match Filters"
              description="Try adjusting your grade, section, or search query filter to view classes."
              withBorder={false}
            />
          </Box>
        ) : (
          <Table.ScrollContainer minWidth={720}>
            <Table className="cm-table" verticalSpacing="xs" horizontalSpacing="md" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th style={{ width: 105 }}>Class Name</Table.Th>
                  <Table.Th style={{ width: 105 }}>Grade</Table.Th>
                  <Table.Th style={{ width: 190 }}>Assigned Section</Table.Th>
                  <Table.Th style={{ width: 115 }}>Students</Table.Th>
                  <Table.Th>Class Teacher(s)</Table.Th>
                  <Table.Th style={{ textAlign: 'right', width: 120 }}>Actions</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {filteredClasses.map((cls) => {
                  const studentCount = cls.student_count || 0;
                  const hasStudents = studentCount > 0;
                  const teachersList = cls.class_teachers || [];

                  return (
                    <Table.Tr key={cls.id}>
                      <Table.Td style={{ whiteSpace: 'nowrap' }}>
                        <Text fw={700} size="sm" c="var(--text-main)">
                          {cls.name}
                        </Text>
                      </Table.Td>

                      <Table.Td style={{ whiteSpace: 'nowrap' }}>
                        <span className="cm-badge cm-badge--grade">Grade {cls.grade}</span>
                      </Table.Td>

                      <Table.Td style={{ whiteSpace: 'nowrap' }}>
                        {cls.section_id ? (
                          <span className="cm-badge cm-badge--section">{cls.section_name}</span>
                        ) : (
                          <span className="cm-badge cm-badge--unassigned">Unassigned</span>
                        )}
                      </Table.Td>

                      <Table.Td style={{ whiteSpace: 'nowrap' }}>
                        <span
                          className={`cm-badge ${
                            hasStudents ? 'cm-badge--students-active' : 'cm-badge--students-empty'
                          }`}
                        >
                          {studentCount} {studentCount === 1 ? 'pupil' : 'pupils'}
                        </span>
                      </Table.Td>

                      <Table.Td>
                        {teachersList.length > 0 ? (
                          <div className="cm-teacher-list">
                            {teachersList.map((t) => {
                              const displayName = cleanTeacherLabel(t.full_name) || t.full_name;
                              return (
                                <Tooltip
                                  key={t.id}
                                  label={`${displayName}${t.email ? ` · ${t.email}` : ''}`}
                                  withArrow
                                  position="top"
                                >
                                  <span className="cm-teacher-chip">
                                    <span className="cm-teacher-chip-text">{displayName}</span>
                                  </span>
                                </Tooltip>
                              );
                            })}
                          </div>
                        ) : (
                          <Text size="xs" c="dimmed" fs="italic">
                            No teacher assigned
                          </Text>
                        )}
                      </Table.Td>

                      <Table.Td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div className="cm-actions-group">
                          <Tooltip label="Edit class details & section" withArrow position="top">
                            <ActionIcon
                              variant="subtle"
                              color="refinedBlue"
                              size="md"
                              className="cm-action-btn cm-action-btn--edit"
                              aria-label={`Edit ${cls.name}`}
                              onClick={() => openEditModal(cls)}
                            >
                              <Edit2 size={15} />
                            </ActionIcon>
                          </Tooltip>

                          <Tooltip label="Edit assigned teacher in Staff Directory" withArrow position="top">
                            <ActionIcon
                              variant="subtle"
                              color="slate"
                              size="md"
                              className="cm-action-btn cm-action-btn--teachers"
                              aria-label={`View or edit teacher assignment for ${cls.name} in Staff Directory`}
                              onClick={navigateToStaffDirectory}
                            >
                              <Users size={15} />
                            </ActionIcon>
                          </Tooltip>

                          <Tooltip
                            label={
                              hasStudents
                                ? `Cannot delete: ${studentCount} enrolled student${studentCount === 1 ? '' : 's'}`
                                : 'Delete empty class'
                            }
                            withArrow
                            position="top"
                          >
                            <span style={{ display: 'inline-flex' }}>
                              <ActionIcon
                                variant="subtle"
                                color="red"
                                size="md"
                                className="cm-action-btn cm-action-btn--delete"
                                aria-label={`Delete ${cls.name}`}
                                disabled={hasStudents}
                                onClick={() => setDeletingClass(cls)}
                              >
                                <Trash2 size={15} />
                              </ActionIcon>
                            </span>
                          </Tooltip>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </Card>

      {/* 4. Create Class Modal powered by @mantine/form */}
      <Modal
        opened={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        title={
          <Group gap="xs">
            <School size={18} />
            <Text fw={600}>Create New Class</Text>
          </Group>
        }
        centered
        size="md"
      >
        <form onSubmit={handleCreateSubmit}>
          <Stack gap="sm">
            <Select
              label="Grade Level"
              required
              data={[6, 7, 8, 9, 10, 11, 12, 13].map((g) => ({
                value: String(g),
                label: `Grade ${g}`
              }))}
              key={createClassForm.key('grade')}
              {...createClassForm.getInputProps('grade')}
            />

            <TextInput
              label="Class Name"
              required
              placeholder="e.g. Grade 8-C"
              key={createClassForm.key('name')}
              {...createClassForm.getInputProps('name')}
            />

            <Select
              label="School Section"
              placeholder="Select containing section (optional)"
              data={[
                { value: '', label: 'None (Unassigned)' },
                ...sections.map((s) => ({
                  value: String(s.id),
                  label: s.name
                }))
              ]}
              key={createClassForm.key('section_id')}
              {...createClassForm.getInputProps('section_id')}
              clearable
            />

            <Alert color="blue" variant="light" icon={<Users size={15} />}>
              <Text size="xs">
                Teacher assignments are managed centrally from the <strong>Staff Directory</strong> and reflected here automatically.
              </Text>
            </Alert>

            <Group justify="flex-end" mt="md">
              <Button variant="default" onClick={() => setShowCreateModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={createLoading || createClassForm.submitting}>
                Create Class
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* 5. Edit Class Modal powered by @mantine/form */}
      <Modal
        opened={showEditModal}
        onClose={() => setShowEditModal(false)}
        title={
          <Group gap="xs">
            <Edit2 size={18} />
            <Text fw={600}>Edit Class: {editingClass?.name}</Text>
          </Group>
        }
        centered
        size="md"
      >
        <form onSubmit={handleEditSubmit}>
          <Stack gap="sm">
            <Select
              label="Grade Level"
              required
              data={[6, 7, 8, 9, 10, 11, 12, 13].map((g) => ({
                value: String(g),
                label: `Grade ${g}`
              }))}
              key={editClassForm.key('grade')}
              {...editClassForm.getInputProps('grade')}
            />

            <TextInput
              label="Class Name"
              required
              placeholder="e.g. Grade 8-C"
              key={editClassForm.key('name')}
              {...editClassForm.getInputProps('name')}
            />

            <Select
              label="School Section"
              placeholder="Assign to section"
              data={[
                { value: '', label: 'None (Unassigned)' },
                ...sections.map((s) => ({
                  value: String(s.id),
                  label: s.name
                }))
              ]}
              key={editClassForm.key('section_id')}
              {...editClassForm.getInputProps('section_id')}
              clearable
            />

            <Alert color="blue" variant="light" icon={<Users size={15} />}>
              <Group justify="space-between" align="center" wrap="nowrap">
                <Text size="xs">
                  Class teachers are managed in Staff Directory.
                </Text>
                <Button
                  size="xs"
                  variant="subtle"
                  rightSection={<ExternalLink size={12} />}
                  onClick={() => {
                    setShowEditModal(false);
                    navigateToStaffDirectory();
                  }}
                >
                  Open Staff Directory
                </Button>
              </Group>
            </Alert>

            {editingClass?.student_count && editingClass.student_count > 0 ? (
              <Alert color="blue" variant="light" icon={<AlertCircle size={16} />}>
                This class currently has {editingClass.student_count} enrolled student(s). Updating class details preserves all student records and historical attendance.
              </Alert>
            ) : null}

            <Group justify="flex-end" mt="md">
              <Button variant="default" onClick={() => setShowEditModal(false)}>
                Cancel
              </Button>
              <Button type="submit" color="refinedBlue" loading={editLoading || editClassForm.submitting}>
                Save Changes
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* 6. Safe Delete Confirmation Modal */}
      {deletingClass && (
        <ConfirmModal
          opened={Boolean(deletingClass)}
          onClose={() => setDeletingClass(null)}
          onConfirm={handleConfirmDelete}
          title="Delete Class"
          confirmLabel="Delete Class"
          confirmColor="red"
          loading={deleteLoading}
          message={
            <Stack gap="xs">
              <Text size="sm">
                Are you sure you want to delete class <strong>{deletingClass.name}</strong>?
              </Text>
              <Text size="xs" c="dimmed">
                This class currently has 0 enrolled students and 0 attendance registers. Empty classes can be safely removed without data loss.
              </Text>
            </Stack>
          }
        />
      )}
    </Stack>
  );
};

export default ClassManagement;
