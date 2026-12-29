import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ShieldCheck,
  Clock,
  Link2,
  UserCheck,
  XCircle,
  RotateCcw,
  AlertTriangle,
  Search,
  CheckCircle2,
  RefreshCw,
  Ban,
  Users,
  Edit3
} from 'lucide-react';
import {
  Modal,
  TextInput,
  Textarea,
  Select,
  SegmentedControl,
  Button,
  Alert,
  Paper,
  Table,
  Stack,
  Group,
  Text,
  Radio,
  ActionIcon,
  Tooltip
} from '@mantine/core';
import { api, getCurrentUser } from '../api/client';
import { useToast } from '../ui';
import { PageContainer, PageHeader, LoadingState } from '../ui/mantine';
import { cleanStaffDisplayName, getRoleDisplayLabel, isUserSuperAdmin } from '../utils/authUtils';

interface UserManagementProps {
  user?: any;
  onNavigate?: (tab: string) => void;
}

export const UserManagement: React.FC<UserManagementProps> = ({ user: propUser, onNavigate }) => {
  const toast = useToast();
  const actorUser = propUser || getCurrentUser();
  const isSuperAdmin = isUserSuperAdmin(actorUser);

  const [activeFilter, setActiveFilter] = useState<'pending' | 'linked' | 'disabled_rejected' | 'all'>('pending');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const [requests, setRequests] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [staffDirectory, setStaffDirectory] = useState<any[]>([]);

  // Approve & Link modal state
  const [approvingReq, setApprovingReq] = useState<any | null>(null);
  const [selectedStaffId, setSelectedStaffId] = useState<string | null>(null);
  const [linkMode, setLinkMode] = useState<'add' | 'replace'>('add');
  const [oldLinkId, setOldLinkId] = useState<string | null>(null);
  const [internalNotes, setInternalNotes] = useState('');
  const [approveLoading, setApproveLoading] = useState(false);

  // Reject modal state
  const [rejectingReq, setRejectingReq] = useState<any | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectInternalNotes, setRejectInternalNotes] = useState('');
  const [rejectLoading, setRejectLoading] = useState(false);

  // Revoke / Restore modal state
  const [revokingAccount, setRevokingAccount] = useState<any | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeLoading, setRevokeLoading] = useState(false);

  const [restoringAccount, setRestoringAccount] = useState<any | null>(null);
  const [restoreReason, setRestoreReason] = useState('');
  const [restoreLoading, setRestoreLoading] = useState(false);

  // Edit linked staff role modal state
  const [editingRoleAccount, setEditingRoleAccount] = useState<any | null>(null);
  const [editRoleValue, setEditRoleValue] = useState<string>('teacher');
  const [editRoleLoading, setEditRoleLoading] = useState(false);

  const handleSaveAccountRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRoleAccount?.staff_id) return;
    try {
      setEditRoleLoading(true);
      await api.updateUser(editingRoleAccount.staff_id, { role: editRoleValue });
      toast.showSuccess(`Role updated for ${cleanStaffDisplayName(editingRoleAccount.staff_name)}.`);
      setEditingRoleAccount(null);
      await loadData(false);
    } catch (err: any) {
      toast.showError(err.message || 'Failed to update role.');
    } finally {
      setEditRoleLoading(false);
    }
  };

  const loadData = useCallback(async (showSpinner: boolean = true) => {
    try {
      if (showSpinner) setLoading(true);
      const focusStaffId = sessionStorage.getItem('skoolsys_user_mgmt_staff_id');
      if (focusStaffId) {
        sessionStorage.removeItem('skoolsys_user_mgmt_staff_id');
        setActiveFilter('linked');
      }

      const [reqRes, accRes, staffRes] = await Promise.all([
        api.getAccessRequests({ status: 'all' }),
        api.getUserAccounts({ status: 'all' }),
        api.getStaff()
      ]);

      setRequests(reqRes.requests || []);
      setAccounts(accRes.accounts || []);
      setStaffDirectory(staffRes.staff || staffRes.teachers || []);

      if (focusStaffId) {
        const matched = (staffRes.staff || []).find((s: any) => String(s.id) === String(focusStaffId));
        if (matched?.full_name) {
          setSearchQuery(cleanStaffDisplayName(matched.full_name));
        }
      }
    } catch (err: any) {
      toast.showError(err.message || 'Failed to load User Management data.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    let active = true;
    const focusStaffId = sessionStorage.getItem('skoolsys_user_mgmt_staff_id');
    Promise.all([
      api.getAccessRequests({ status: 'all' }),
      api.getUserAccounts({ status: 'all' }),
      api.getStaff()
    ])
      .then(([reqRes, accRes, staffRes]) => {
        if (!active) return;
        if (focusStaffId) {
          sessionStorage.removeItem('skoolsys_user_mgmt_staff_id');
          setActiveFilter('linked');
        }
        setRequests(reqRes.requests || []);
        setAccounts(accRes.accounts || []);
        const list = staffRes.staff || staffRes.teachers || [];
        setStaffDirectory(list);
        if (focusStaffId) {
          const matched = list.find((s: any) => String(s.id) === String(focusStaffId));
          if (matched?.full_name) {
            setSearchQuery(cleanStaffDisplayName(matched.full_name));
          }
        }
      })
      .catch((err: any) => {
        if (active) toast.showError(err.message || 'Failed to load User Management data.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [toast]);

  const pendingRequests = useMemo(
    () => requests.filter((r) => r.status === 'pending'),
    [requests]
  );

  const filteredPending = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return pendingRequests;
    return pendingRequests.filter((r) =>
      [r.submitted_full_name, r.submitted_staff_ref, r.email_snapshot, r.display_name]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }, [pendingRequests, searchQuery]);

  const filteredAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return accounts.filter((a) => {
      if (activeFilter === 'linked' && a.status !== 'active') return false;
      if (
        activeFilter === 'disabled_rejected' &&
        !['rejected', 'revoked', 'disabled', 'unlinked'].includes(a.status)
      ) {
        return false;
      }
      if (!q) return true;
      return [a.email_snapshot, a.display_name, a.staff_name, a.staff_code, a.latest_submitted_name]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [accounts, activeFilter, searchQuery]);

  const selectedStaff = useMemo(() => {
    if (!selectedStaffId) return null;
    return staffDirectory.find((s) => String(s.id) === String(selectedStaffId)) || null;
  }, [selectedStaffId, staffDirectory]);

  const selectedStaffActiveLinks = useMemo(() => {
    return (selectedStaff?.linked_accounts || []) as Array<{
      link_id: number;
      account_id: number;
      provider: string;
      email_snapshot: string | null;
      display_name: string | null;
      linked_at: string;
    }>;
  }, [selectedStaff]);

  const selectedStaffDuplicateName = useMemo(() => {
    if (!selectedStaff) return false;
    const key = String(selectedStaff.full_name || '').trim().toLowerCase();
    return staffDirectory.filter((s) => String(s.full_name || '').trim().toLowerCase() === key).length > 1;
  }, [selectedStaff, staffDirectory]);

  const staffPickerOptions = useMemo(() => {
    return staffDirectory
      .filter((s) => s.is_active && (isSuperAdmin || s.role !== 'admin'))
      .filter((s) => Number(s.id) !== Number(actorUser?.id))
      .map((s) => {
        const assignCount = (s.assigned_classes?.length || 0) + (s.assigned_sections?.length || 0);
        const linkedCount = s.linked_accounts_count || 0;
        return {
          value: String(s.id),
          label: `${s.staff_id || `ID-${s.id}`} · ${cleanStaffDisplayName(s.full_name)} (${getRoleDisplayLabel(s.role)} · ${assignCount} assignments · ${linkedCount} linked)`
        };
      });
  }, [staffDirectory, isSuperAdmin, actorUser?.id]);

  const openApproveModal = (reqItem: any) => {
    setApprovingReq(reqItem);
    setSelectedStaffId(null);
    setLinkMode('add');
    setOldLinkId(null);
    setInternalNotes('');
  };

  const handleConfirmApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!approvingReq || !selectedStaffId) {
      toast.showError('Select the target staff member first.');
      return;
    }
    if (linkMode === 'replace' && !oldLinkId) {
      toast.showError('Select which existing login should be replaced and revoked.');
      return;
    }

    try {
      setApproveLoading(true);
      const res = await api.approveAccessRequest(approvingReq.id, {
        staffId: Number(selectedStaffId),
        mode: linkMode,
        oldLinkId: linkMode === 'replace' && oldLinkId ? Number(oldLinkId) : undefined,
        internalNotes: internalNotes.trim() || undefined
      });
      toast.showSuccess(res.message || 'Google account linked to staff record.');
      setApprovingReq(null);
      await loadData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to approve access request.');
    } finally {
      setApproveLoading(false);
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectingReq) return;
    if (rejectReason.trim().length < 3) {
      toast.showError('Provide a clear reason (at least 3 characters).');
      return;
    }

    try {
      setRejectLoading(true);
      await api.rejectAccessRequest(rejectingReq.id, {
        reason: rejectReason.trim(),
        internalNotes: rejectInternalNotes.trim() || undefined
      });
      toast.showSuccess('Access request rejected.');
      setRejectingReq(null);
      await loadData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to reject access request.');
    } finally {
      setRejectLoading(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokingAccount) return;
    if (revokeReason.trim().length < 3) {
      toast.showError('Please enter a revocation reason (at least 3 characters).');
      return;
    }

    try {
      setRevokeLoading(true);
      const res = await api.revokeUserAccount(revokingAccount.id, revokeReason.trim());
      toast.showSuccess(res.message || 'Account revoked.');
      setRevokingAccount(null);
      setRevokeReason('');
      await loadData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to revoke account.');
    } finally {
      setRevokeLoading(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!restoringAccount) return;
    if (restoreReason.trim().length < 3) {
      toast.showError('Please enter a restoration reason (at least 3 characters).');
      return;
    }

    try {
      setRestoreLoading(true);
      const res = await api.restoreUserAccount(restoringAccount.id, restoreReason.trim());
      toast.showSuccess(res.message || 'Account restored to request eligibility.');
      setRestoringAccount(null);
      setRestoreReason('');
      await loadData();
    } catch (err: any) {
      toast.showError(err.message || 'Failed to restore account.');
    } finally {
      setRestoreLoading(false);
    }
  };

  const oldLinkBeingReplaced = useMemo(() => {
    if (linkMode !== 'replace' || !oldLinkId) return null;
    return selectedStaffActiveLinks.find((l) => String(l.link_id) === String(oldLinkId)) || null;
  }, [linkMode, oldLinkId, selectedStaffActiveLinks]);

  const linkedCount = accounts.filter((a) => a.status === 'active').length;
  const disabledRejectedCount = accounts.filter((a) =>
    ['rejected', 'revoked', 'disabled', 'unlinked'].includes(a.status)
  ).length;

  return (
    <PageContainer>
      <PageHeader
        title="User Management"
        subtitle="Verify Google sign-in requests, link personal Google accounts to staff members, replace lost logins, and revoke access."
        actions={
          <Group gap="xs">
            {onNavigate && (
              <Button variant="default" size="sm" leftSection={<Users size={15} />} onClick={() => onNavigate('staff')}>
                Staff Directory
              </Button>
            )}
            <Button variant="light" size="sm" leftSection={<RefreshCw size={15} />} onClick={() => void loadData()}>
              Refresh
            </Button>
          </Group>
        }
      />

      {/* Filter & Search Bar */}
      <Paper withBorder p="md" radius="md" mb="md">
        <Group justify="space-between" wrap="wrap" gap="sm">
          <SegmentedControl
            value={activeFilter}
            onChange={(v) => setActiveFilter(v as any)}
            data={[
              { label: `Pending Requests (${pendingRequests.length})`, value: 'pending' },
              { label: `Linked Accounts (${linkedCount})`, value: 'linked' },
              { label: `Disabled / Rejected (${disabledRejectedCount})`, value: 'disabled_rejected' },
              { label: `All Accounts (${accounts.length})`, value: 'all' }
            ]}
          />

          <TextInput
            placeholder="Search email, name, or Staff ID..."
            leftSection={<Search size={15} />}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.currentTarget.value)}
            style={{ minWidth: 260 }}
          />
        </Group>
      </Paper>

      {loading ? (
        <LoadingState message="Loading access requests and linked accounts..." />
      ) : activeFilter === 'pending' ? (
        <Paper withBorder radius="md" style={{ overflow: 'hidden' }}>
          <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid var(--border-color)' }}>
            <Group gap="xs">
              <Clock size={18} color="#d97706" />
              <Text fw={650}>Pending Google Access Requests</Text>
              <Text span size="sm" fw={700} c="yellow.8">{filteredPending.length}</Text>
            </Group>
            <Text size="xs" c="dimmed" mt={4}>
              Verify the applicant's identity through a known school contact before linking their Google account to a staff profile.
            </Text>
          </div>

          {filteredPending.length === 0 ? (
            <div style={{ padding: '2.5rem 1.5rem', textAlign: 'center', color: 'var(--text-muted)' }}>
              <CheckCircle2 size={32} style={{ opacity: 0.45, marginBottom: 8 }} />
              <Text size="sm" fw={600}>No pending Google access requests.</Text>
            </div>
          ) : (
            <div className="table-responsive">
              <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Google Account</Table.Th>
                    <Table.Th>Submitted Name & Reference</Table.Th>
                    <Table.Th>Submitted</Table.Th>
                    <Table.Th style={{ textAlign: 'right' }}>Decision</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {filteredPending.map((reqItem) => (
                    <Table.Tr key={reqItem.id}>
                      <Table.Td>
                        <Text size="sm" fw={600}>{reqItem.email_snapshot}</Text>
                        <Text size="xs" c="dimmed">
                          Google Display: {reqItem.display_name || '—'} · Verified Email
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6}>
                          <Text size="sm" fw={600}>{reqItem.submitted_full_name}</Text>
                          {reqItem.duplicateNameWarning && (
                            <Group gap={4} style={{ color: '#d97706' }}>
                              <AlertTriangle size={12} />
                              <Text span size="xs" fw={700} tt="uppercase" style={{ letterSpacing: '0.03em' }}>
                                Duplicate name match
                              </Text>
                            </Group>
                          )}
                        </Group>
                        <Text size="xs" c="dimmed">
                          Staff Ref: {reqItem.submitted_staff_ref ? <code>{reqItem.submitted_staff_ref}</code> : 'Not provided'}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {reqItem.submitted_at ? new Date(reqItem.submitted_at).toLocaleString() : '—'}
                        </Text>
                      </Table.Td>
                      <Table.Td style={{ textAlign: 'right' }}>
                        <Group gap="xs" justify="flex-end" wrap="nowrap">
                          <Button
                            size="xs"
                            color="statusGreen"
                            variant="light"
                            leftSection={<Link2 size={14} />}
                            onClick={() => openApproveModal(reqItem)}
                          >
                            Review &amp; Link
                          </Button>
                          <Button
                            size="xs"
                            color="red"
                            variant="subtle"
                            leftSection={<XCircle size={14} />}
                            onClick={() => {
                              setRejectingReq(reqItem);
                              setRejectReason('');
                              setRejectInternalNotes('');
                            }}
                          >
                            Reject
                          </Button>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </div>
          )}
        </Paper>
      ) : (
        <Paper withBorder radius="md" style={{ overflow: 'hidden' }}>
          <div style={{ padding: '1rem 1.25rem', borderBottom: '1px solid var(--border-color)' }}>
            <Group gap="xs">
              <ShieldCheck size={18} color="#2563eb" />
              <Text fw={650}>
                {activeFilter === 'linked'
                  ? 'Active Linked Login Accounts'
                  : activeFilter === 'disabled_rejected'
                  ? 'Disabled, Revoked & Rejected Accounts'
                  : 'All Login Accounts'}
              </Text>
            </Group>
          </div>

          {filteredAccounts.length === 0 ? (
            <div style={{ padding: '2.5rem 1.5rem', textAlign: 'center', color: 'var(--text-muted)' }}>
              <Text size="sm">No accounts match your filter.</Text>
            </div>
          ) : (
            <div className="table-responsive">
              <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Login Account</Table.Th>
                    <Table.Th>Linked Staff Member</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Last Sign-In</Table.Th>
                    <Table.Th style={{ textAlign: 'right' }}>Actions</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {filteredAccounts.map((acc) => {
                    const isSelf = acc.staff_id && Number(acc.staff_id) === Number(actorUser?.id);
                    const canManageRole =
                      Boolean(acc.staff_id) &&
                      !isSelf &&
                      (isSuperAdmin || !['admin', 'super_admin'].includes(acc.staff_role));
                    const canRevoke =
                      acc.status === 'active' &&
                      !isSelf &&
                      (isSuperAdmin || !['admin', 'super_admin'].includes(acc.staff_role));
                    const canRestore = ['revoked', 'rejected', 'disabled'].includes(acc.status) && !acc.active_link_id;

                    return (
                      <Table.Tr key={acc.id}>
                        <Table.Td>
                          <Group gap={6}>
                            <Text
                              span
                              size="xs"
                              fw={700}
                              tt="uppercase"
                              c={acc.provider === 'google' ? 'blue' : 'dimmed'}
                              style={{ letterSpacing: '0.04em' }}
                            >
                              {acc.provider === 'google' ? 'Google' : 'Legacy'}
                            </Text>
                            <Text size="sm" fw={600}>{acc.email_snapshot || acc.display_name || `Account #${acc.id}`}</Text>
                          </Group>
                          <Text size="xs" c="dimmed">
                            {acc.display_name || acc.latest_submitted_name || '—'}
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          {acc.staff_id ? (
                            <div>
                              <Text size="sm" fw={600}>
                                {cleanStaffDisplayName(acc.staff_name)}
                              </Text>
                              <Text size="xs" c="dimmed">
                                <code>{acc.staff_code || `ID-${acc.staff_id}`}</code> · {getRoleDisplayLabel(acc.staff_role)}
                                {acc.staff_is_active === 0 ? ' (Staff Inactive)' : ''}
                              </Text>
                            </div>
                          ) : (
                            <Text size="xs" c="dimmed" fs="italic">Not linked to staff</Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <Text
                            span
                            size="xs"
                            fw={700}
                            tt="uppercase"
                            c={
                              acc.status === 'active'
                                ? 'green'
                                : acc.status === 'pending_approval'
                                ? 'yellow.8'
                                : acc.status === 'unlinked'
                                ? 'blue'
                                : 'red'
                            }
                            style={{ letterSpacing: '0.04em' }}
                          >
                            {acc.status.replace('_', ' ')}
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          <Text size="xs" c="dimmed">
                            {acc.last_login_at ? new Date(acc.last_login_at).toLocaleString() : 'Never'}
                          </Text>
                        </Table.Td>
                        <Table.Td style={{ textAlign: 'right' }}>
                          <Group gap="xs" justify="flex-end" wrap="nowrap">
                            {acc.staff_id && (
                              <Tooltip
                                label={
                                  canManageRole
                                    ? 'Change System Role'
                                    : isSelf
                                    ? 'You cannot change your own role'
                                    : 'Only a Super Admin can change Admin/Super Admin roles'
                                }
                              >
                                <ActionIcon
                                  variant="subtle"
                                  color="gray"
                                  size="sm"
                                  disabled={!canManageRole}
                                  aria-label="Change System Role"
                                  onClick={() => {
                                    setEditingRoleAccount(acc);
                                    setEditRoleValue(acc.staff_role || 'teacher');
                                  }}
                                >
                                  <Edit3 size={14} />
                                </ActionIcon>
                              </Tooltip>
                            )}
                            {acc.status === 'active' && (
                              <Button
                                size="xs"
                                color="red"
                                variant="subtle"
                                leftSection={<Ban size={13} />}
                                disabled={!canRevoke}
                                onClick={() => {
                                  setRevokingAccount(acc);
                                  setRevokeReason('');
                                }}
                              >
                                Revoke
                              </Button>
                            )}
                            {canRestore && (
                              <Button
                                size="xs"
                                color="blue"
                                variant="light"
                                leftSection={<RotateCcw size={13} />}
                                onClick={() => {
                                  setRestoringAccount(acc);
                                  setRestoreReason('');
                                }}
                              >
                                Restore to Request
                              </Button>
                            )}
                          </Group>
                        </Table.Td>
                      </Table.Tr>
                    );
                  })}
                </Table.Tbody>
              </Table>
            </div>
          )}
        </Paper>
      )}

      {/* MODAL 1: APPROVE & LINK GOOGLE ACCOUNT TO STAFF */}
      <Modal
        opened={Boolean(approvingReq)}
        onClose={() => setApprovingReq(null)}
        title={<Text fw={600} size="sm">Approve &amp; Link Google Account</Text>}
        size="md"
        centered
      >
        {approvingReq && (
          <form onSubmit={handleConfirmApprove}>
            <Stack gap="sm">
              <div style={{ paddingBottom: '0.65rem', borderBottom: '1px solid var(--border-color)' }}>
                <Text size="sm" fw={600}>{approvingReq.email_snapshot}</Text>
                <Text size="xs" c="dimmed">
                  Submitted: {approvingReq.submitted_full_name}
                  {approvingReq.submitted_staff_ref ? ` · Ref: ${approvingReq.submitted_staff_ref}` : ''}
                </Text>
              </div>

              {approvingReq.duplicateNameWarning ? (
                <Alert icon={<AlertTriangle size={14} />} color="yellow" variant="light" py="xs" px="sm" radius="md">
                  <Text size="xs">
                    Multiple staff records match &ldquo;{approvingReq.submitted_full_name}&rdquo;. Verify the exact Staff ID before linking.
                  </Text>
                </Alert>
              ) : (
                <Text size="xs" c="dimmed">
                  Verify identity through a known school contact before linking.
                </Text>
              )}

              <Select
                label="Select Target Staff Member"
                placeholder="Search by Staff ID, name, or role..."
                searchable
                allowDeselect={false}
                required
                size="sm"
                data={staffPickerOptions}
                value={selectedStaffId}
                onChange={(val) => {
                  setSelectedStaffId(val);
                  setLinkMode('add');
                  setOldLinkId(null);
                }}
              />

              {selectedStaff && (
                <div
                  style={{
                    padding: '0.65rem 0.75rem',
                    borderRadius: 8,
                    backgroundColor: 'var(--bg-app, #f8fafc)',
                    border: '1px solid var(--border-color)'
                  }}
                >
                  <Group justify="space-between" gap="xs" mb={4}>
                    <Group gap={6}>
                      <UserCheck size={14} color="#64748b" />
                      <Text size="xs" fw={600}>
                        {selectedStaff.staff_id || `ID-${selectedStaff.id}`} · {cleanStaffDisplayName(selectedStaff.full_name)}
                      </Text>
                    </Group>
                    <Text span size="xs" fw={700} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.04em' }}>
                      {getRoleDisplayLabel(selectedStaff.role)}
                    </Text>
                  </Group>

                  {selectedStaffDuplicateName && (
                    <Text size="xs" c="yellow.8" mb={4}>
                      Duplicate name warning: another staff record shares this full name.
                    </Text>
                  )}

                  <Text size="xs" c="dimmed">
                    Assignments:{' '}
                    {(selectedStaff.assigned_sections || []).map((s: any) => s.name).concat(
                      (selectedStaff.assigned_classes || []).map((c: any) => c.name)
                    ).join(', ') || 'None'}
                  </Text>
                  <Text size="xs" c="dimmed" mt={2}>
                    Linked logins ({selectedStaffActiveLinks.length}):{' '}
                    {selectedStaffActiveLinks.length > 0
                      ? selectedStaffActiveLinks.map((l) => l.email_snapshot || l.provider).join(', ')
                      : 'None'}
                  </Text>
                  {linkMode === 'replace' && oldLinkBeingReplaced && (
                    <Text size="xs" c="red" mt={4}>
                      Revokes immediately: {oldLinkBeingReplaced.email_snapshot || oldLinkBeingReplaced.provider}
                    </Text>
                  )}
                </div>
              )}

              {selectedStaff && selectedStaffActiveLinks.length > 0 && (
                <div>
                  <Text size="xs" fw={500} mb={4}>Link mode</Text>
                  <SegmentedControl
                    fullWidth
                    size="xs"
                    value={linkMode}
                    onChange={(val) => {
                      setLinkMode(val as 'add' | 'replace');
                      if (val === 'add') setOldLinkId(null);
                    }}
                    data={[
                      { label: 'Add account', value: 'add' },
                      { label: 'Replace existing', value: 'replace' }
                    ]}
                  />
                </div>
              )}

              {selectedStaff && linkMode === 'replace' && selectedStaffActiveLinks.length > 0 && (
                <Radio.Group
                  label="Select login to replace and revoke"
                  size="xs"
                  required
                  value={oldLinkId || ''}
                  onChange={setOldLinkId}
                >
                  <Stack gap={6} mt={6}>
                    {selectedStaffActiveLinks.map((link) => (
                      <Paper key={link.link_id} withBorder p="xs" radius="sm">
                        <Radio
                          size="xs"
                          value={String(link.link_id)}
                          label={`${link.email_snapshot || link.display_name || 'Legacy Account'} (${link.provider})`}
                          description={`Linked ${new Date(link.linked_at).toLocaleDateString()}`}
                        />
                      </Paper>
                    ))}
                  </Stack>
                </Radio.Group>
              )}

              <Textarea
                label="Notes (optional, internal)"
                placeholder="e.g. Confirmed via Principal"
                size="sm"
                autosize
                minRows={2}
                maxRows={3}
                value={internalNotes}
                onChange={(e) => setInternalNotes(e.currentTarget.value)}
              />

              <Group justify="flex-end" gap="xs" mt={4}>
                <Button variant="default" size="sm" onClick={() => setApprovingReq(null)}>Cancel</Button>
                <Button
                  type="submit"
                  color="dark"
                  size="sm"
                  loading={approveLoading}
                  disabled={!selectedStaffId || (linkMode === 'replace' && !oldLinkId)}
                >
                  {linkMode === 'replace' ? 'Confirm Replace & Link' : 'Confirm Add & Link'}
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>

      {/* MODAL 2: REJECT ACCESS REQUEST */}
      <Modal
        opened={Boolean(rejectingReq)}
        onClose={() => setRejectingReq(null)}
        title={<Text fw={700}>Reject Access Request</Text>}
        size="md"
        centered
      >
        {rejectingReq && (
          <form onSubmit={handleConfirmReject}>
            <Stack gap="sm">
              <Text size="sm">
                Reject access request from <strong>{rejectingReq.email_snapshot}</strong> ({rejectingReq.submitted_full_name})?
              </Text>
              <Textarea
                label="Reason shown to applicant"
                placeholder="e.g. Unable to verify staff identity; please contact the school office."
                required
                minRows={2}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.currentTarget.value)}
              />
              <Textarea
                label="Internal Admin Notes (Admin-only, optional)"
                placeholder="Optional internal verification note..."
                minRows={2}
                value={rejectInternalNotes}
                onChange={(e) => setRejectInternalNotes(e.currentTarget.value)}
              />
              <Group justify="flex-end" mt="xs">
                <Button variant="default" onClick={() => setRejectingReq(null)}>Cancel</Button>
                <Button type="submit" color="red" loading={rejectLoading}>
                  Reject Request
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>

      {/* MODAL 3: REVOKE ACCOUNT */}
      <Modal
        opened={Boolean(revokingAccount)}
        onClose={() => setRevokingAccount(null)}
        title={<Text fw={700}>Revoke Login Account</Text>}
        size="md"
        centered
      >
        {revokingAccount && (
          <Stack gap="sm">
            <Text size="sm">
              Revoke access for <strong>{revokingAccount.email_snapshot}</strong> (linked to {cleanStaffDisplayName(revokingAccount.staff_name)})? Active sessions stop immediately and historical school records stay intact.
            </Text>
            <Textarea
              label="Revocation Reason"
              placeholder="e.g. Lost phone / replaced personal email / left role"
              required
              minRows={2}
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.currentTarget.value)}
            />
            <Group justify="flex-end" mt="xs">
              <Button variant="default" onClick={() => setRevokingAccount(null)}>Cancel</Button>
              <Button color="red" loading={revokeLoading} onClick={() => void handleConfirmRevoke()}>
                Revoke Access
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      {/* MODAL 4: RESTORE ACCOUNT TO REQUEST ELIGIBILITY */}
      <Modal
        opened={Boolean(restoringAccount)}
        onClose={() => setRestoringAccount(null)}
        title={<Text fw={700}>Restore Account to Request Eligibility</Text>}
        size="md"
        centered
      >
        {restoringAccount && (
          <Stack gap="sm">
            <Text size="sm">
              Allow <strong>{restoringAccount.email_snapshot}</strong> to submit a new access request? This does NOT restore school access until a request is submitted and approved.
            </Text>
            <Textarea
              label="Restoration Reason"
              placeholder="e.g. Staff member verified in person; allow re-linking request"
              required
              minRows={2}
              value={restoreReason}
              onChange={(e) => setRestoreReason(e.currentTarget.value)}
            />
            <Group justify="flex-end" mt="xs">
              <Button variant="default" onClick={() => setRestoringAccount(null)}>Cancel</Button>
              <Button color="blue" loading={restoreLoading} onClick={() => void handleConfirmRestore()}>
                Restore Eligibility
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      {/* MODAL 5: UPDATE LINKED STAFF SYSTEM ROLE */}
      <Modal
        opened={Boolean(editingRoleAccount)}
        onClose={() => setEditingRoleAccount(null)}
        title={<Text fw={600} size="sm">Update System Role</Text>}
        size="sm"
        centered
      >
        {editingRoleAccount && (
          <form onSubmit={handleSaveAccountRole}>
            <Stack gap="sm">
              <Text size="xs" c="dimmed">
                Staff: <strong style={{ color: 'var(--text-main)' }}>{cleanStaffDisplayName(editingRoleAccount.staff_name)}</strong>
              </Text>
              <Select
                label="System Role"
                required
                size="sm"
                value={editRoleValue}
                onChange={(val) => val && setEditRoleValue(val)}
                data={[
                  { value: 'teacher', label: 'Teacher' },
                  { value: 'section_head', label: 'Sectional Head' },
                  ...(isSuperAdmin
                    ? [
                        { value: 'admin', label: 'Admin (Principal)' },
                        { value: 'super_admin', label: 'Super Admin (Developer)' }
                      ]
                    : [])
                ]}
              />
              <Group justify="flex-end" gap="xs" mt="xs">
                <Button variant="default" size="sm" onClick={() => setEditingRoleAccount(null)}>Cancel</Button>
                <Button type="submit" color="dark" size="sm" loading={editRoleLoading}>
                  Save Role
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>
    </PageContainer>
  );
};
