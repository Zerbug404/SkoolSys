import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  GraduationCap,
  Users,
  CalendarRange
} from 'lucide-react';
import {
  Paper,
  Group,
  Stack,
  Text,
  Button,
  Select,
  Switch,
  Table,
  Alert,
  Modal,
  LoadingOverlay
} from '@mantine/core';
import { api } from '../api/client';
import { useToast } from '../ui';

interface AcademicRolloverWizardProps {
  onNavigate?: (tab: string) => void;
  onRolloverComplete?: () => void;
}

type RolloverAction = 'promote' | 'retain' | 'graduate' | 'pending_stream';

export const AcademicRolloverWizard: React.FC<AcademicRolloverWizardProps> = ({
  onNavigate,
  onRolloverComplete
}) => {
  const toast = useToast();
  const [years, setYears] = useState<any[]>([]);
  const [sourceYearId, setSourceYearId] = useState<string>('');
  const [targetYearId, setTargetYearId] = useState<string>('');

  const [loadingYears, setLoadingYears] = useState(true);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<any | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  // Rollover options
  const [cloneClasses, setCloneClasses] = useState(true);
  const [copyTeacherAssignments, setCopyTeacherAssignments] = useState(true);
  const [createPreRolloverBackup, setCreatePreRolloverBackup] = useState(true);
  const [activateTargetYear, setActivateTargetYear] = useState(true);

  // Class-level overrides & Grade 11 student-level overrides
  const [classOverrides, setClassOverrides] = useState<
    Record<number, { action: RolloverAction; targetClassId: number | null }>
  >({});
  const [studentOverrides, setStudentOverrides] = useState<
    Record<number, { action: RolloverAction; targetClassId: number | null }>
  >({});
  const [showGrade11Modal, setShowGrade11Modal] = useState(false);

  // Confirmation & execution state
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<any | null>(null);

  const applyYearsList = useCallback((allYears: any[]) => {
    setYears(allYears);
    if (allYears.length > 0) {
      const sortedAsc = [...allYears].sort((a, b) =>
        String(a.start_date || a.name).localeCompare(String(b.start_date || b.name))
      );
      const current = sortedAsc.find((y) => Number(y.is_current) === 1) || sortedAsc[0];
      setSourceYearId((prev) => prev || String(current.id));

      const nextCandidate =
        sortedAsc.find(
          (y) =>
            y.id !== current.id &&
            String(y.start_date || y.name) > String(current.start_date || current.name)
        ) || sortedAsc.find((y) => y.id !== current.id);
      if (nextCandidate) {
        setTargetYearId((prev) => prev || String(nextCandidate.id));
      }
    }
  }, []);

  const loadAcademicYears = useCallback(async () => {
    try {
      setLoadingYears(true);
      const res = await api.getAcademicPeriods();
      applyYearsList(res?.years || []);
    } catch (err: any) {
      toast.showError(err?.message || 'Failed to load academic years.');
    } finally {
      setLoadingYears(false);
    }
  }, [applyYearsList, toast]);

  useEffect(() => {
    let cancelled = false;
    api.getAcademicPeriods()
      .then((res) => {
        if (!cancelled) applyYearsList(res?.years || []);
      })
      .catch((err: any) => {
        if (!cancelled) toast.showError(err?.message || 'Failed to load academic years.');
      })
      .finally(() => {
        if (!cancelled) setLoadingYears(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyYearsList, toast]);

  const loadPreview = useCallback(async () => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!sourceYearId || !targetYearId || sourceYearId === targetYearId) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => setLoadingPreview(true), 0);
    api.getRolloverPreview(Number(sourceYearId), Number(targetYearId))
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setPreviewError(null);
        setClassOverrides({});
        setStudentOverrides({});
      })
      .catch((err: any) => {
        if (cancelled) return;
        setPreview(null);
        setPreviewError(err?.message || 'Failed to calculate rollover preview.');
      })
      .finally(() => {
        clearTimeout(timer);
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sourceYearId, targetYearId, reloadTick]);

  const yearOptions = useMemo(
    () =>
      years.map((y) => ({
        value: String(y.id),
        label: `${y.name} (${y.start_date} → ${y.end_date})${Number(y.is_current) === 1 ? ' — Current' : ''}`
      })),
    [years]
  );

  const targetGrade12Classes = useMemo(() => {
    const tClasses: any[] = preview?.targetClasses || [];
    return tClasses
      .filter((c) => Number(c.grade) === 12)
      .map((c) => ({ value: String(c.id), label: c.name }));
  }, [preview]);

  const handleClassActionChange = (
    sourceClassId: number,
    action: RolloverAction,
    targetClassId: number | null = null
  ) => {
    setClassOverrides((prev) => ({
      ...prev,
      [sourceClassId]: { action, targetClassId }
    }));
  };

  const handleExecute = async () => {
    if (!sourceYearId || !targetYearId) return;
    try {
      setExecuting(true);
      const classActionsPayload = Object.entries(classOverrides).map(([cid, cfg]) => ({
        sourceClassId: Number(cid),
        action: cfg.action,
        targetClassId: cfg.targetClassId
      }));
      const studentOverridesPayload = Object.entries(studentOverrides).map(([sid, cfg]) => ({
        studentId: Number(sid),
        action: cfg.action,
        targetClassId: cfg.targetClassId
      }));

      const res = await api.executeRollover({
        sourceYearId: Number(sourceYearId),
        targetYearId: Number(targetYearId),
        cloneClasses,
        copyTeacherAssignments,
        activateTargetYear,
        createPreRolloverBackup,
        classActions: classActionsPayload,
        studentOverrides: studentOverridesPayload
      });

      setExecutionResult(res);
      setConfirmOpen(false);
      window.dispatchEvent(new Event('skoolsys:academic-year-updated'));
      toast.showSuccess(res?.message || 'Academic year rollover completed.');
      await loadAcademicYears();
      await loadPreview();
      onRolloverComplete?.();
    } catch (err: any) {
      toast.showError(err?.message || 'Academic rollover failed.');
    } finally {
      setExecuting(false);
    }
  };

  const canExecute =
    Boolean(preview) &&
    Number(preview.sourceClassCount) > 0 &&
    !loadingPreview &&
    Number(preview.sourceAlreadyRolledOverCount || 0) === 0;

  return (
    <Stack gap="md">
      <Paper withBorder p="lg" radius="md" style={{ position: 'relative' }}>
        <LoadingOverlay visible={loadingYears} />
        <Group justify="space-between" align="flex-start" wrap="wrap" gap="md">
          <div>
            <Group gap="xs" align="center">
              <CalendarRange size={18} color="#2563eb" />
              <Text fw={700} size="md">
                Academic Year Rollover Wizard
              </Text>
            </Group>
            <Text size="xs" c="dimmed" mt={4}>
              Safely clone class structure, optionally carry over Class Teachers & Section Head authorizations, promote students, and graduate Grade 13.
            </Text>
          </div>

          <Group gap="xs">
            {onNavigate && (
              <Button
                variant="default"
                size="xs"
                onClick={() => onNavigate('settings')}
              >
                Open School Calendar
              </Button>
            )}
            <Button
              variant="default"
              size="xs"
              leftSection={<RefreshCw size={13} />}
              onClick={() => {
                void loadAcademicYears();
                void loadPreview();
              }}
              loading={loadingPreview}
            >
              Refresh Preview
            </Button>
          </Group>
        </Group>

        {years.length < 2 ? (
          <Alert color="amber" variant="light" icon={<AlertTriangle size={16} />} mt="md" radius="md">
            <Group justify="space-between" align="center" wrap="wrap" gap="sm">
              <Text size="xs" fw={600}>
                At least two Academic Years (e.g. 2026 and 2027) must be defined in School Calendar before running a rollover.
              </Text>
              {onNavigate && (
                <Button size="xs" variant="light" onClick={() => onNavigate('settings')}>
                  Configure 2027 in Calendar
                </Button>
              )}
            </Group>
          </Alert>
        ) : (
          <Group grow align="flex-end" mt="md" wrap="wrap">
            <Select
              label="Source Academic Year (Closing)"
              data={yearOptions}
              value={sourceYearId}
              onChange={(v) => setSourceYearId(v || '')}
              allowDeselect={false}
              size="sm"
            />
            <Select
              label="Target Academic Year (Opening)"
              data={yearOptions.filter((o) => o.value !== sourceYearId)}
              value={targetYearId}
              onChange={(v) => setTargetYearId(v || '')}
              allowDeselect={false}
              size="sm"
            />
          </Group>
        )}
      </Paper>

      {previewError && (
        <Alert color="red" variant="light" icon={<AlertTriangle size={16} />} radius="md">
          <Text size="xs" fw={600}>
            {previewError}
          </Text>
        </Alert>
      )}

      {executionResult && (
        <Alert color="teal" variant="light" icon={<CheckCircle2 size={18} />} radius="md">
          <Stack gap={4}>
            <Text size="sm" fw={700}>
              Rollover Completed: {executionResult.sourceYear?.name} → {executionResult.targetYear?.name}
            </Text>
            <Text size="xs">
              Classes cloned: {executionResult.clonedClassesCount} &bull; Promoted: {executionResult.promotedCount} &bull; Pending Grade 12 stream: {executionResult.pendingStreamCount} &bull; Retained: {executionResult.retainedCount} &bull; Graduated: {executionResult.graduatedCount} &bull; Roll numbers assigned: {executionResult.rollNumbersUpdated}
              {executionResult.backup?.fileName ? ` • Pre-rollover Master Backup: ${executionResult.backup.fileName}` : ''}
            </Text>
          </Stack>
        </Alert>
      )}

      {preview && (
        <Paper withBorder p="lg" radius="md" style={{ position: 'relative' }}>
          <LoadingOverlay visible={loadingPreview} />
          <Stack gap="md">
            {Number(preview.sourceAlreadyRolledOverCount) > 0 && (
              <Alert color="orange" variant="light" icon={<AlertTriangle size={16} />} radius="md">
                <Text size="xs" fw={600}>
                  {preview.sourceAlreadyRolledOverCount} student(s) from {preview.sourceYear.name} already have enrollments in {preview.targetYear.name}. Duplicate full rollover is blocked to prevent double promotion.
                </Text>
              </Alert>
            )}

            {/* Minimalist Summary Row */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                gap: '0.75rem',
                paddingBottom: '0.75rem',
                borderBottom: '1px solid var(--border-color, #e2e8f0)'
              }}
            >
              <div>
                <Text size="xs" c="dimmed">Enrolled in {preview.sourceYear.name}</Text>
                <Text fw={700} size="lg">{preview.totalEnrolledStudents}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed">Default Promotions</Text>
                <Text fw={700} size="lg" c="blue">{preview.summary.willPromoteCount}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed">Grade 11 (O/L Cohort)</Text>
                <Text fw={700} size="lg" c="orange">{preview.summary.grade11Count}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed">Grade 13 Graduating</Text>
                <Text fw={700} size="lg" c="teal">{preview.summary.willGraduateCount}</Text>
              </div>
              <div>
                <Text size="xs" c="dimmed">Classes to Clone</Text>
                <Text fw={700} size="lg">{preview.sourceClassCount}</Text>
              </div>
            </div>

            {/* Policy Switches */}
            <Stack gap="xs">
              <Switch
                label={`Clone Grades 6–13 class structure into ${preview.targetYear.name}`}
                checked={cloneClasses}
                onChange={(e) => setCloneClasses(e.currentTarget.checked)}
              />
              <Switch
                label={`Copy Class Teacher assignments (${preview.summary.homeroomTeachersToCopyCount}) & Section Head / Principal authorizations (${preview.summary.authorizationsToCopyCount}) into ${preview.targetYear.name}`}
                checked={copyTeacherAssignments}
                onChange={(e) => setCopyTeacherAssignments(e.currentTarget.checked)}
              />
              <Switch
                label="Create an automatic pre-rollover Master Backup before making changes"
                checked={createPreRolloverBackup}
                onChange={(e) => setCreatePreRolloverBackup(e.currentTarget.checked)}
              />
              <Switch
                label={`Set Academic Year ${preview.targetYear.name} as the active system year immediately`}
                checked={activateTargetYear}
                onChange={(e) => setActivateTargetYear(e.currentTarget.checked)}
              />
            </Stack>

            {/* Grade 11 Review Trigger */}
            {preview.grade11Students?.length > 0 && (
              <Paper withBorder p="sm" radius="md">
                <Group justify="space-between" align="center" wrap="wrap" gap="sm">
                  <div>
                    <Text size="xs" fw={700}>
                      Grade 11 Transition ({preview.grade11Students.length} student(s))
                    </Text>
                    <Text size="xs" c="dimmed">
                      Defaults to Pending Stream Assignment so students are not placed into an incorrect A/L stream automatically.
                      {targetGrade12Classes.length > 0
                        ? ' You may optionally assign students to existing Grade 12 classes now.'
                        : ''}
                    </Text>
                  </div>
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<Users size={13} />}
                    onClick={() => setShowGrade11Modal(true)}
                  >
                    Review Grade 11 Cohort
                  </Button>
                </Group>
              </Paper>
            )}

            {/* Class Mapping Table */}
            <div style={{ overflowX: 'auto', border: '1px solid var(--border-color, #e2e8f0)', borderRadius: 8 }}>
              <Table verticalSpacing="xs" style={{ fontSize: '0.82rem' }}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>{preview.sourceYear.name} Class</Table.Th>
                    <Table.Th>Grade</Table.Th>
                    <Table.Th>Students</Table.Th>
                    <Table.Th>Class Teacher</Table.Th>
                    <Table.Th>Transition Action</Table.Th>
                    <Table.Th>Destination in {preview.targetYear.name}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {(preview.classMappings || []).map((row: any) => {
                    const currentCfg = classOverrides[row.sourceClassId] || {
                      action: row.defaultAction,
                      targetClassId: null
                    };
                    const isG13 = Number(row.sourceGrade) === 13;
                    const isG11 = Number(row.sourceGrade) === 11;

                    const actionOptions = isG13
                      ? [
                          { value: 'graduate', label: 'Graduate Cohort' },
                          { value: 'retain', label: `Retain in Grade ${row.sourceGrade}` }
                        ]
                      : isG11
                        ? [
                            { value: 'pending_stream', label: 'Pending Stream Assignment' },
                            { value: 'promote', label: 'Promote to Grade 12 Stream' },
                            { value: 'retain', label: 'Retain in Grade 11' }
                          ]
                        : [
                            { value: 'promote', label: `Promote to Grade ${row.suggestedNextGrade}` },
                            { value: 'retain', label: `Retain in Grade ${row.sourceGrade}` }
                          ];

                    return (
                      <Table.Tr key={row.sourceClassId}>
                        <Table.Td fw={600}>{row.sourceClassName}</Table.Td>
                        <Table.Td>Grade {row.sourceGrade}</Table.Td>
                        <Table.Td>{row.enrolledCount}</Table.Td>
                        <Table.Td>
                          <Text size="xs" c={row.classTeacherName ? undefined : 'dimmed'}>
                            {row.classTeacherName || '—'}
                          </Text>
                        </Table.Td>
                        <Table.Td style={{ minWidth: 210 }}>
                          <Select
                            size="xs"
                            data={actionOptions}
                            value={currentCfg.action}
                            allowDeselect={false}
                            onChange={(val) =>
                              handleClassActionChange(
                                row.sourceClassId,
                                (val as RolloverAction) || row.defaultAction,
                                null
                              )
                            }
                          />
                        </Table.Td>
                        <Table.Td>
                          {currentCfg.action === 'graduate' ? (
                            <Text size="xs" c="teal" fw={600}>
                              Mark Graduated
                            </Text>
                          ) : currentCfg.action === 'pending_stream' ? (
                            <Text size="xs" c="orange" fw={600}>
                              Pending Grade 12 Stream
                            </Text>
                          ) : currentCfg.action === 'retain' ? (
                            <Text size="xs">
                              {row.cloneTargetClassName} (Grade {row.sourceGrade})
                            </Text>
                          ) : isG11 && targetGrade12Classes.length > 0 ? (
                            <Select
                              size="xs"
                              placeholder="Choose Grade 12 class"
                              data={targetGrade12Classes}
                              value={currentCfg.targetClassId ? String(currentCfg.targetClassId) : null}
                              onChange={(v) =>
                                handleClassActionChange(
                                  row.sourceClassId,
                                  'promote',
                                  v ? Number(v) : null
                                )
                              }
                            />
                          ) : (
                            <Text size="xs" c="blue" fw={600}>
                              {row.suggestedTargetClassName}
                              {row.existingTargetClassId ? '' : ' (auto-created)'}
                            </Text>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    );
                  })}
                </Table.Tbody>
              </Table>
            </div>

            <Group justify="flex-end" mt="xs">
              <Button
                color="blue"
                leftSection={<GraduationCap size={16} />}
                rightSection={<ArrowRight size={14} />}
                disabled={!canExecute || executing}
                onClick={() => setConfirmOpen(true)}
              >
                Execute {preview.sourceYear.name} → {preview.targetYear.name} Rollover
              </Button>
            </Group>
          </Stack>
        </Paper>
      )}

      {/* Grade 11 Per-Student Modal */}
      <Modal
        opened={showGrade11Modal}
        onClose={() => setShowGrade11Modal(false)}
        title="Grade 11 Student Transition Options"
        size="lg"
        radius="md"
        centered
      >
        <Stack gap="sm">
          <Text size="xs" c="dimmed">
            Grade 11 students default to Pending Stream Assignment. If Grade 12 classes already exist in {preview?.targetYear?.name}, you can optionally assign students now.
          </Text>
          <div style={{ maxHeight: 340, overflowY: 'auto' }}>
            <Table verticalSpacing="xs" style={{ fontSize: '0.8rem' }}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Index No</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Class</Table.Th>
                  <Table.Th>Decision</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(preview?.grade11Students || []).map((st: any) => {
                  const ov = studentOverrides[st.studentId];
                  const val =
                    ov?.action === 'retain'
                      ? 'retain'
                      : ov?.targetClassId
                        ? `class:${ov.targetClassId}`
                        : 'pending_stream';
                  const selectOpts = [
                    { value: 'pending_stream', label: 'Pending Stream Assignment' },
                    { value: 'retain', label: 'Retain in Grade 11' },
                    ...targetGrade12Classes.map((gc) => ({
                      value: `class:${gc.value}`,
                      label: `Assign to ${gc.label}`
                    }))
                  ];
                  return (
                    <Table.Tr key={st.studentId}>
                      <Table.Td>{st.admissionNo}</Table.Td>
                      <Table.Td fw={600}>{st.fullName}</Table.Td>
                      <Table.Td>{st.sourceClassName}</Table.Td>
                      <Table.Td>
                        <Select
                          size="xs"
                          data={selectOpts}
                          value={val}
                          allowDeselect={false}
                          onChange={(nextVal) => {
                            if (!nextVal || nextVal === 'pending_stream') {
                              setStudentOverrides((prev) => {
                                const copy = { ...prev };
                                delete copy[st.studentId];
                                return copy;
                              });
                            } else if (nextVal === 'retain') {
                              setStudentOverrides((prev) => ({
                                ...prev,
                                [st.studentId]: { action: 'retain', targetClassId: null }
                              }));
                            } else if (nextVal.startsWith('class:')) {
                              setStudentOverrides((prev) => ({
                                ...prev,
                                [st.studentId]: {
                                  action: 'promote',
                                  targetClassId: Number(nextVal.replace('class:', ''))
                                }
                              }));
                            }
                          }}
                        />
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </div>
          <Group justify="flex-end">
            <Button size="xs" onClick={() => setShowGrade11Modal(false)}>
              Done
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Final Confirmation Modal */}
      <Modal
        opened={confirmOpen}
        onClose={() => !executing && setConfirmOpen(false)}
        title={
          <Group gap="xs">
            <ShieldCheck size={18} color="#2563eb" />
            <Text fw={700} size="md">
              Confirm Academic Year Rollover
            </Text>
          </Group>
        }
        size="md"
        radius="md"
        centered
      >
        <Stack gap="sm">
          <Text size="sm">
            You are about to roll over <strong>{preview?.sourceYear?.name}</strong> into{' '}
            <strong>{preview?.targetYear?.name}</strong>.
          </Text>
          <Text size="xs" c="dimmed">
            &bull; Historical attendance and {preview?.sourceYear?.name} enrollment logs remain preserved and inspectable.
            <br />
            &bull; {createPreRolloverBackup ? 'A verified pre-rollover Master Backup will be created first.' : 'Pre-rollover Master Backup is disabled.'}
            <br />
            &bull; Roll numbers for all enrolled students in {preview?.targetYear?.name} will be calculated automatically.
          </Text>
          <Group justify="flex-end" gap="xs" mt="sm">
            <Button variant="default" onClick={() => setConfirmOpen(false)} disabled={executing}>
              Cancel
            </Button>
            <Button color="blue" loading={executing} onClick={() => void handleExecute()}>
              Confirm & Execute Rollover
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
};
