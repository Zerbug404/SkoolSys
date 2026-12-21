import React, { useState, useEffect } from 'react';
import {
  User,
  Shield,
  Key,
  Mail,
  Phone,
  School,
  Layers,
  CheckCircle2,
  Lock,
  RotateCcw,
  Save,
  ArrowRight,
  History,
  BookOpen
} from 'lucide-react';
import {
  Tabs,
  Card,
  Group,
  Stack,
  TextInput,
  PasswordInput,
  Textarea,
  Button,
  Badge,
  Text,
  Title,
  Paper,
  SimpleGrid,
  Divider,
  LoadingOverlay,
  List,
  ThemeIcon,
  Table
} from '@mantine/core';
import { useForm, isNotEmpty, isEmail, matchesField } from '@mantine/form';
import { api, setAuthSession, getAuthToken } from '../api/client';
import { useToast } from '../ui';
import { PageContainer } from '../ui/mantine';
import {
  isUserSectionHead,
  isUserClassTeacher,
  isUserAdmin,
  getRoleDisplayLabel,
  cleanStaffDisplayName
} from '../utils/authUtils';

interface UserProfileProps {
  user: any;
  onUpdateUser?: (updated: any) => void;
  onNavigate?: (tab: string) => void;
}

const ACTIVITY_META: Record<string, { label: string; color: string }> = {
  USER_LOGIN: { label: 'Signed In', color: 'green' },
  USER_LOGOUT: { label: 'Signed Out', color: 'gray' },
  USER_PROFILE_UPDATE: { label: 'Profile Updated', color: 'blue' },
  USER_EMAIL_CHANGE: { label: 'Email Changed', color: 'indigo' },
  PASSWORD_CHANGE: { label: 'Password Changed', color: 'teal' },
  REGISTRATION_VERIFIED: { label: 'Account Verified', color: 'emerald' },
  ADMIN_PASSWORD_RESET: { label: 'Admin Password Reset', color: 'orange' }
};

function formatMetaTimestamp(ts?: string | null, fallback: string = 'Not recorded'): string {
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

function formatCivilDateDisplay(dateStr?: string | null, fallback: string = 'Not set'): string {
  if (!dateStr) return fallback;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr).trim());
  if (!match) return String(dateStr);
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(dt.getTime())) return String(dateStr);
  return dt.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

function extractProfileFormValues(userObj: any) {
  const sp = userObj?.staff_profile || {};
  return {
    full_name: cleanStaffDisplayName(userObj?.full_name) || '',
    phone_number: sp.phone_number || '',
    description: sp.description || ''
  };
}

function validateOptionalPhone(val: string): string | null {
  if (!val || !val.trim()) return null;
  const digits = val.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return 'Phone number must contain 7–15 digits';
  }
  return null;
}

export const UserProfile: React.FC<UserProfileProps> = ({
  user,
  onUpdateUser,
  onNavigate
}) => {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<string | null>(() => {
    const requested = sessionStorage.getItem('skoolsys_profile_subtab');
    if (requested) {
      sessionStorage.removeItem('skoolsys_profile_subtab');
      if (requested === 'session') return 'responsibilities';
      if (['details', 'security', 'responsibilities'].includes(requested)) {
        return requested;
      }
    }
    return 'details';
  });
  const [freshUser, setFreshUser] = useState<any>(user);
  const [loadingFresh, setLoadingFresh] = useState<boolean>(false);
  const [savingProfile, setSavingProfile] = useState<boolean>(false);
  const [savingEmail, setSavingEmail] = useState<boolean>(false);
  const [changingPassword, setChangingPassword] = useState<boolean>(false);

  const cleanFullName =
    cleanStaffDisplayName(freshUser?.full_name) || freshUser?.username || 'Faculty Member';
  const userInitial = cleanFullName.charAt(0)?.toUpperCase() || 'U';
  const isAdmin = isUserAdmin(freshUser);
  const isSectionHead = isUserSectionHead(freshUser);
  const isClassTeacher = isUserClassTeacher(freshUser);

  const roleDisplay =
    freshUser?.role === 'super_admin'
      ? 'Super Admin (System Administrator)'
      : freshUser?.role === 'admin'
      ? 'Principal (School Administrator)'
      : freshUser?.role === 'section_head'
      ? 'Sectional Head'
      : freshUser?.role === 'teacher'
      ? 'Teacher'
      : getRoleDisplayLabel(freshUser?.role);

  const profileForm = useForm({
    mode: 'uncontrolled',
    initialValues: extractProfileFormValues(freshUser),
    validate: {
      full_name: isNotEmpty('Full name is required'),
      phone_number: validateOptionalPhone
    }
  });

  const emailForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      newEmail: '',
      confirmEmail: '',
      currentPassword: ''
    },
    validate: {
      newEmail: (val) => {
        const basic = isEmail('Please enter a valid email address')(val);
        if (basic) return basic;
        if (val.trim().toLowerCase() === String(freshUser?.email || '').toLowerCase()) {
          return 'New email matches your current email address';
        }
        return null;
      },
      confirmEmail: matchesField('newEmail', 'Email addresses do not match'),
      currentPassword: isNotEmpty('Current password is required to verify email change')
    }
  });

  const passwordForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: ''
    },
    validate: {
      currentPassword: isNotEmpty('Current password is required'),
      newPassword: (val, values) => {
        if (!val || val.length < 8) return 'Password must be at least 8 characters long';
        if (!/[a-zA-Z]/.test(val) || !/[0-9]/.test(val)) {
          return 'Password must contain both letters and numbers';
        }
        if (values.currentPassword && val === values.currentPassword) {
          return 'New password must be different from your current password';
        }
        return null;
      },
      confirmPassword: matchesField('newPassword', 'Passwords do not match')
    }
  });

  const watchedCurrentPass = passwordForm.useWatchValue('currentPassword');
  const watchedNewPass = passwordForm.useWatchValue('newPassword');
  const watchedConfirmPass = passwordForm.useWatchValue('confirmPassword');

  const syncUserState = (updatedUser: any, nextToken?: string) => {
    setFreshUser(updatedUser);
    profileForm.setValues(extractProfileFormValues(updatedUser));
    profileForm.resetDirty();
    const tok = nextToken || getAuthToken();
    if (tok) {
      setAuthSession(tok, updatedUser);
    }
    onUpdateUser?.(updatedUser);
  };

  const profileFormRef = React.useRef(profileForm);
  const onUpdateUserRef = React.useRef(onUpdateUser);
  useEffect(() => {
    profileFormRef.current = profileForm;
    onUpdateUserRef.current = onUpdateUser;
  });

  useEffect(() => {
    let active = true;

    const handleSubTabEvent = (evt: Event) => {
      const target = (evt as CustomEvent<string>).detail;
      if (target === 'session') {
        setActiveTab('responsibilities');
      } else if (['details', 'security', 'responsibilities'].includes(target)) {
        setActiveTab(target);
      }
    };
    window.addEventListener('skoolsys:profile-tab', handleSubTabEvent);

    api.getMe()
      .then((res) => {
        if (!active || !res?.user) return;
        const u = res.user;
        setFreshUser(u);
        profileFormRef.current.setValues(extractProfileFormValues(u));
        profileFormRef.current.resetDirty();
        onUpdateUserRef.current?.(u);
      })
      .catch(() => {
        // Fallback to cached user session
      });

    return () => {
      active = false;
      window.removeEventListener('skoolsys:profile-tab', handleSubTabEvent);
    };
  }, []);

  const handleReloadProfile = async () => {
    try {
      setLoadingFresh(true);
      const res = await api.getMe();
      if (res?.user) {
        syncUserState(res.user);
        toast.showSuccess('Profile refreshed.');
      }
    } catch (err: any) {
      toast.showError(err.message || 'Could not refresh profile data.');
    } finally {
      setLoadingFresh(false);
    }
  };

  const handleSaveProfile = async (values: typeof profileForm.values) => {
    try {
      setSavingProfile(true);
      const res = await api.updateMyProfile({
        full_name: values.full_name.trim(),
        phone_number: values.phone_number.trim() || null,
        description: values.description.trim() || null
      });
      if (res?.success && res?.user) {
        syncUserState(res.user, res.token);
        toast.showSuccess('Profile updated successfully.');
      }
    } catch (err: any) {
      toast.showError(err.message || 'Failed to update profile.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangeEmail = async (values: typeof emailForm.values) => {
    try {
      setSavingEmail(true);
      const res = await api.updateMyEmail({
        newEmail: values.newEmail.trim(),
        confirmEmail: values.confirmEmail.trim(),
        currentPassword: values.currentPassword
      });
      if (res?.success && res?.user) {
        syncUserState(res.user, res.token);
        emailForm.reset();
        toast.showSuccess(res.message || 'Login email updated successfully.');
      }
    } catch (err: any) {
      toast.showError(err.message || 'Failed to update login email.');
    } finally {
      setSavingEmail(false);
    }
  };

  const handleChangePassword = async (values: typeof passwordForm.values) => {
    try {
      setChangingPassword(true);
      const res = await api.changePassword({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword
      });
      if (res?.success) {
        const nextUser = res.user || { ...freshUser, mustChangePassword: false };
        syncUserState(nextUser, res.token);
        passwordForm.reset();
        toast.showSuccess('Password updated successfully! Your active session has been renewed.');
      }
    } catch (err: any) {
      toast.showError(err.message || 'Failed to change password.');
    } finally {
      setChangingPassword(false);
    }
  };

  const assignedClassesList = freshUser?.assigned_classes || [];
  const assignedSectionsList = freshUser?.assigned_sections || [];
  const assignedSubjectsList = freshUser?.assigned_subjects || [];
  const assignmentHistoryList = freshUser?.assignment_history || [];
  const recentActivityList = freshUser?.recent_activity || [];

  const metaDateCards = [
    {
      label: 'Account Created',
      value: formatMetaTimestamp(freshUser?.created_at)
    },
    {
      label: 'Last Sign-In',
      value: formatMetaTimestamp(freshUser?.last_login_at, 'Active session')
    },
    {
      label: 'Password Changed',
      value: formatMetaTimestamp(freshUser?.password_changed_at, 'Initial credential')
    },
    {
      label: 'Email Updated',
      value: formatMetaTimestamp(freshUser?.email_updated_at, 'Unchanged')
    }
  ];

  const passChecks = [
    { ok: (watchedNewPass || '').length >= 8, text: 'At least 8 characters in length' },
    { ok: /[a-zA-Z]/.test(watchedNewPass || ''), text: 'Includes alphabetical letters (A–Z, a–z)' },
    { ok: /[0-9]/.test(watchedNewPass || ''), text: 'Includes at least one numeric digit (0–9)' },
    {
      ok: Boolean(watchedNewPass) && watchedNewPass !== watchedCurrentPass,
      text: 'Different from your current password'
    },
    {
      ok: Boolean(watchedNewPass) && watchedNewPass === watchedConfirmPass,
      text: 'Matches password confirmation'
    }
  ];

  return (
    <PageContainer>
      <div style={{ paddingBottom: '2.5rem' }}>
        {/* Clean White Profile Header & Login Meta Summary */}
        <Paper withBorder p="lg" radius="lg" shadow="xs" mb="lg">
          <Group justify="space-between" align="center" wrap="wrap" gap="md">
            <Group gap="md" align="center" wrap="wrap">
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: '50%',
                  backgroundColor: '#1e3a8a',
                  color: '#ffffff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '1.25rem',
                  fontWeight: 700,
                  flexShrink: 0
                }}
              >
                {userInitial}
              </div>

              <div>
                <Group gap="xs" wrap="wrap" align="center">
                  <Title order={3} style={{ margin: 0, fontWeight: 700 }}>
                    {cleanFullName}
                  </Title>
                  <Badge color={freshUser?.is_active ? 'green' : 'red'} variant="light" size="sm">
                    {freshUser?.is_active ? 'Active Staff' : 'Inactive'}
                  </Badge>
                  <Badge color="indigo" variant="light" size="sm">
                    {roleDisplay}
                  </Badge>
                </Group>
                <Text size="sm" c="dimmed" mt={2}>
                  {freshUser?.staff_profile?.staff_id || freshUser?.username} &middot; {freshUser?.email}
                </Text>
              </div>
            </Group>

            <Button
              variant="default"
              size="xs"
              leftSection={<RotateCcw size={13} />}
              onClick={handleReloadProfile}
              loading={loadingFresh}
            >
              Refresh
            </Button>
          </Group>

          <Divider my="md" />

          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            {metaDateCards.map((card) => (
              <div key={card.label}>
                <Text size="xs" c="dimmed" fw={600}>
                  {card.label}
                </Text>
                <Text size="xs" fw={600} mt={2} lineClamp={1} title={card.value}>
                  {card.value}
                </Text>
              </div>
            ))}
          </SimpleGrid>
        </Paper>

        {/* Profile Navigation Tabs */}
        <Tabs value={activeTab} onChange={setActiveTab} variant="outline" radius="md">
          <Tabs.List style={{ marginBottom: '1.25rem', backgroundColor: 'var(--bg-surface, #fff)', overflowX: 'auto', flexWrap: 'nowrap' }}>
            <Tabs.Tab value="details" leftSection={<User size={16} />}>
              Profile &amp; Contact
            </Tabs.Tab>
            <Tabs.Tab value="security" leftSection={<Key size={16} />}>
              Email &amp; Password Security
            </Tabs.Tab>
            <Tabs.Tab value="responsibilities" leftSection={<Layers size={16} />}>
              Assignments &amp; Past Activity
            </Tabs.Tab>
          </Tabs.List>

          {/* ================================================================ */}
          {/* TAB 1: PROFILE & CONTACT DETAILS                                 */}
          {/* ================================================================ */}
          <Tabs.Panel value="details">
            <Paper p="lg" radius="md" withBorder style={{ position: 'relative' }}>
              <LoadingOverlay visible={loadingFresh || savingProfile} />

              <form onSubmit={profileForm.onSubmit(handleSaveProfile)}>
                <Stack gap="md">
                  <div>
                    <Text fw={600} size="md">
                      Staff Details
                    </Text>
                    <Text size="xs" c="dimmed">
                      Update your display name, contact phone number, or role description. Use Email &amp; Password Security to change login credentials.
                    </Text>
                  </div>
                  <Divider />

                  {/* Read-Only Account Identity Row */}
                  <Paper withBorder p="sm" radius="sm" style={{ backgroundColor: 'var(--bg-subtle)' }}>
                    <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
                      <div>
                        <Text size="xs" c="dimmed" fw={600}>Staff ID</Text>
                        <Text size="sm" fw={600}>{freshUser?.staff_profile?.staff_id || freshUser?.username || '—'}</Text>
                      </div>
                      <div>
                        <Text size="xs" c="dimmed" fw={600}>Login Username</Text>
                        <Text size="sm">@{freshUser?.username || '—'}</Text>
                      </div>
                      <div>
                        <Text size="xs" c="dimmed" fw={600}>System Role</Text>
                        <Text size="sm">{roleDisplay}</Text>
                      </div>
                      <div>
                        <Text size="xs" c="dimmed" fw={600}>Account Status</Text>
                        <Text size="sm">{freshUser?.is_active ? 'Verified · Active' : 'Suspended'}</Text>
                      </div>
                    </SimpleGrid>
                  </Paper>

                  <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
                    <TextInput
                      label="Full Name"
                      placeholder="e.g. Mr. A. L. M. Sabry"
                      required
                      leftSection={<User size={14} />}
                      key={profileForm.key('full_name')}
                      {...profileForm.getInputProps('full_name')}
                    />

                    <TextInput
                      label="Phone Number"
                      placeholder="+94 77 000 0000"
                      leftSection={<Phone size={14} />}
                      key={profileForm.key('phone_number')}
                      {...profileForm.getInputProps('phone_number')}
                    />
                  </SimpleGrid>

                  <Textarea
                    label="Description / Responsibilities"
                    placeholder="e.g. Grade 8-A Class Teacher & Debate Society In-Charge"
                    minRows={2}
                    key={profileForm.key('description')}
                    {...profileForm.getInputProps('description')}
                  />

                  <Group justify="flex-end" mt="xs">
                    <Button
                      variant="default"
                      size="sm"
                      leftSection={<RotateCcw size={14} />}
                      onClick={handleReloadProfile}
                    >
                      Reload
                    </Button>
                    <Button
                      type="submit"
                      color="blue"
                      size="sm"
                      leftSection={<Save size={16} />}
                      loading={savingProfile}
                    >
                      Save Profile
                    </Button>
                  </Group>
                </Stack>
              </form>
            </Paper>
          </Tabs.Panel>

          {/* ================================================================ */}
          {/* TAB 2: EMAIL & PASSWORD SECURITY MANAGEMENT                      */}
          {/* ================================================================ */}
          <Tabs.Panel value="security">
            {freshUser?.authProvider === 'google' ? (
              <Stack gap="lg">
                <Paper p="lg" radius="md" withBorder>
                  <Stack gap="md">
                    <Group justify="space-between" wrap="wrap">
                      <div>
                        <Text fw={600} size="md">
                          Google Sign-In Account Identity
                        </Text>
                        <Text size="xs" c="dimmed">
                          Signed in with Google: <strong>{freshUser?.authEmail || freshUser?.email}</strong>
                        </Text>
                      </div>
                      <Badge color="blue" variant="light" size="sm">
                        Managed by Google
                      </Badge>
                    </Group>
                    <Divider />
                    <Text size="sm" c="dimmed">
                      Your login credentials and two-step verification are managed through your Google account. To add a backup Google account or replace a lost account, contact a school administrator via User Management.
                    </Text>
                    {(freshUser?.linked_accounts || []).length > 0 && (
                      <Stack gap="xs">
                        <Text size="xs" fw={600} c="dimmed">Active Linked Logins ({freshUser.linked_accounts.length})</Text>
                        {freshUser.linked_accounts.map((acc: any) => (
                          <Group key={acc.link_id} justify="space-between">
                            <Text size="sm">{acc.email_snapshot || acc.display_name || `Account #${acc.account_id}`}</Text>
                            <Badge size="xs" variant="outline">{acc.provider}</Badge>
                          </Group>
                        ))}
                      </Stack>
                    )}
                  </Stack>
                </Paper>
              </Stack>
            ) : (
            <Stack gap="lg">
              {/* Card A: Update Login Email */}
              <Paper p="lg" radius="md" withBorder style={{ position: 'relative' }}>
                <LoadingOverlay visible={savingEmail} />
                <form onSubmit={emailForm.onSubmit(handleChangeEmail)}>
                  <Stack gap="md">
                    <Group justify="space-between" wrap="wrap">
                      <div>
                        <Text fw={600} size="md">
                          Login Email & Account Identity
                        </Text>
                        <Text size="xs" c="dimmed">
                          Current login email: <strong>{freshUser?.email}</strong>
                        </Text>
                      </div>
                      <Badge color="indigo" variant="light" size="sm">
                        Last updated: {formatMetaTimestamp(freshUser?.email_updated_at, 'Never changed')}
                      </Badge>
                    </Group>
                    <Divider />

                    <SimpleGrid cols={{ base: 1, md: 3 }} spacing="md">
                      <TextInput
                        label="New Email Address"
                        placeholder="new.email@kcc.sch.lk"
                        required
                        leftSection={<Mail size={14} />}
                        key={emailForm.key('newEmail')}
                        {...emailForm.getInputProps('newEmail')}
                      />

                      <TextInput
                        label="Confirm New Email Address"
                        placeholder="Re-enter new email"
                        required
                        leftSection={<Mail size={14} />}
                        key={emailForm.key('confirmEmail')}
                        {...emailForm.getInputProps('confirmEmail')}
                      />

                      <PasswordInput
                        label="Current Password"
                        placeholder="Verify your identity"
                        required
                        leftSection={<Lock size={14} />}
                        key={emailForm.key('currentPassword')}
                        {...emailForm.getInputProps('currentPassword')}
                      />
                    </SimpleGrid>

                    <Group justify="flex-end">
                      <Button
                        type="submit"
                        color="indigo"
                        size="sm"
                        leftSection={<Mail size={16} />}
                        loading={savingEmail}
                      >
                        Update Login Email
                      </Button>
                    </Group>
                  </Stack>
                </form>
              </Paper>

              {/* Card B: Change Password */}
              <Paper p="lg" radius="md" withBorder style={{ position: 'relative' }}>
                <LoadingOverlay visible={changingPassword} />

                <form onSubmit={passwordForm.onSubmit(handleChangePassword)}>
                  <Stack gap="lg">
                    <Group justify="space-between" wrap="wrap">
                      <div>
                        <Text fw={600} size="md">
                          Change Account Password
                        </Text>
                        <Text size="xs" c="dimmed">
                          Ensure your account uses a strong password to protect confidential student registers.
                        </Text>
                      </div>
                      <Badge color="teal" variant="light" size="sm">
                        Last changed: {formatMetaTimestamp(freshUser?.password_changed_at, 'Initial credential')}
                      </Badge>
                    </Group>
                    <Divider />

                    <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
                      <Stack gap="md">
                        <PasswordInput
                          label="Current Password"
                          description="Enter your existing account password"
                          placeholder="••••••••"
                          required
                          leftSection={<Lock size={14} />}
                          key={passwordForm.key('currentPassword')}
                          {...passwordForm.getInputProps('currentPassword')}
                        />

                        <PasswordInput
                          label="New Password"
                          description="Minimum 8 characters with letters and numbers"
                          placeholder="••••••••"
                          required
                          leftSection={<Key size={14} />}
                          key={passwordForm.key('newPassword')}
                          {...passwordForm.getInputProps('newPassword')}
                        />

                        <PasswordInput
                          label="Confirm New Password"
                          description="Re-type your new password to verify"
                          placeholder="••••••••"
                          required
                          leftSection={<CheckCircle2 size={14} />}
                          key={passwordForm.key('confirmPassword')}
                          {...passwordForm.getInputProps('confirmPassword')}
                        />
                      </Stack>

                      <Card withBorder padding="md" radius="sm" style={{ backgroundColor: 'var(--bg-subtle, #f8fafc)' }}>
                        <Text fw={600} size="sm" mb="xs">
                          Institutional Password Policy
                        </Text>
                        <Text size="xs" c="dimmed" mb="md">
                          Live validation against school data protection standards:
                        </Text>

                        <List spacing="xs" size="xs">
                          {passChecks.map((rule) => (
                            <List.Item
                              key={rule.text}
                              icon={
                                <ThemeIcon
                                  color={rule.ok ? 'teal' : 'gray'}
                                  variant={rule.ok ? 'filled' : 'light'}
                                  size={20}
                                  radius="xl"
                                >
                                  <CheckCircle2 size={12} />
                                </ThemeIcon>
                              }
                            >
                              <Text size="xs" fw={rule.ok ? 600 : 400} c={rule.ok ? 'teal.8' : 'dimmed'}>
                                {rule.text}
                              </Text>
                            </List.Item>
                          ))}
                        </List>

                        <Text size="xs" c="dimmed" mt="md">
                          Changing your password automatically rotates older session tokens and keeps this session signed in.
                        </Text>
                      </Card>
                    </SimpleGrid>

                    <Group justify="flex-end" mt="md">
                      <Button
                        type="submit"
                        color="blue"
                        size="sm"
                        leftSection={<Key size={16} />}
                        loading={changingPassword}
                      >
                        Update Password
                      </Button>
                    </Group>
                  </Stack>
                </form>
              </Paper>
            </Stack>
            )}
          </Tabs.Panel>

          {/* ================================================================ */}
          {/* TAB 3: ACADEMIC RESPONSIBILITIES, ASSIGNMENTS & HISTORY          */}
          {/* ================================================================ */}
          <Tabs.Panel value="responsibilities">
            <Stack gap="lg">
              {isAdmin && (
                <Card withBorder padding="md" radius="sm">
                  <Group gap="xs" mb="xs">
                    <Shield size={18} color="#2563eb" />
                    <Text fw={600} size="sm">
                      School Administration & System Ownership
                    </Text>
                    <Badge color="blue" variant="light" size="sm">
                      Full Institutional Authority
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed" mb="md">
                    As the Principal / School Administrator, you have authority across institutional metadata, yearly calendar overrides, faculty assignments, student admissions, attendance oversight, and audit logs.
                  </Text>

                  <Group gap="xs" wrap="wrap">
                    <Button
                      variant="light"
                      size="xs"
                      color="blue"
                      rightSection={<ArrowRight size={14} />}
                      onClick={() => onNavigate?.('settings')}
                    >
                      School Settings & Calendar
                    </Button>
                    <Button
                      variant="light"
                      size="xs"
                      color="blue"
                      rightSection={<ArrowRight size={14} />}
                      onClick={() => onNavigate?.('teachers')}
                    >
                      Staff Directory
                    </Button>
                    <Button
                      variant="light"
                      size="xs"
                      color="blue"
                      rightSection={<ArrowRight size={14} />}
                      onClick={() => onNavigate?.('admin')}
                    >
                      User & Role Management
                    </Button>
                  </Group>
                </Card>
              )}

              {isSectionHead && (
                <Card withBorder padding="md" radius="sm">
                  <Group gap="xs" mb="xs">
                    <Layers size={18} color="#7c3aed" />
                    <Text fw={600} size="sm">
                      Section Head Academic Supervision
                    </Text>
                    <Badge color="grape" variant="light" size="sm">
                      Sectional Head
                    </Badge>
                  </Group>

                  {assignedSectionsList.length > 0 ? (
                    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                      {assignedSectionsList.map((sec: any) => (
                        <Paper key={sec.id} withBorder p="xs" radius="sm">
                          <Group justify="space-between" gap="xs">
                            <Text fw={600} size="xs">
                              {sec.name}
                            </Text>
                            {sec.assigned_at && (
                              <Badge size="xs" variant="light" color="grape">
                                Assigned {formatCivilDateDisplay(sec.assigned_at)}
                              </Badge>
                            )}
                          </Group>
                          <Text size="xs" c="dimmed">
                            Grades: {sec.grade_range || 'All'}
                          </Text>
                        </Paper>
                      ))}
                    </SimpleGrid>
                  ) : (
                    <Text size="xs" c="dimmed" fs="italic">
                      No specific school sections are currently assigned to your account.
                    </Text>
                  )}

                  <Group justify="flex-end" mt="sm">
                    <Button
                      variant="light"
                      size="xs"
                      color="grape"
                      rightSection={<ArrowRight size={14} />}
                      onClick={() => onNavigate?.('mobile-classroom-status')}
                    >
                      Launch Section Walkthrough
                    </Button>
                  </Group>
                </Card>
              )}

              {(isClassTeacher || assignedClassesList.length > 0) && (
                <Card withBorder padding="md" radius="sm">
                  <Group gap="xs" mb="xs">
                    <School size={18} color="#059669" />
                    <Text fw={600} size="sm">
                      Homeroom Class Teacher Responsibilities
                    </Text>
                    <Badge color="green" variant="light" size="sm">
                      Class Teacher
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed" mb="md">
                    You are authorized to manage daily student attendance and maintain the roll-call register for your assigned homeroom classes.
                  </Text>

                  {assignedClassesList.length > 0 ? (
                    <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="xs">
                      {assignedClassesList.map((cls: any) => (
                        <Paper key={cls.id} withBorder p="xs" radius="sm">
                          <Group justify="space-between" gap="xs">
                            <Text fw={600} size="xs">
                              {cls.name}
                            </Text>
                            {cls.is_primary_class_teacher === 1 && (
                              <Badge size="xs" color="green" variant="light">
                                Primary
                              </Badge>
                            )}
                          </Group>
                          <Text size="xs" c="dimmed">
                            Grade {cls.grade} • Section: {cls.section_name || 'Standard'}
                          </Text>
                        </Paper>
                      ))}
                    </SimpleGrid>
                  ) : (
                    <Text size="xs" c="dimmed" fs="italic">
                      No homeroom classes currently assigned. Contact Administration if this should be updated.
                    </Text>
                  )}

                  <Group justify="flex-end" mt="sm">
                    <Button
                      variant="light"
                      size="xs"
                      color="green"
                      rightSection={<ArrowRight size={14} />}
                      onClick={() => {
                        if (assignedClassesList.length > 0) {
                          sessionStorage.setItem('skoolsys_target_attendance_class', String(assignedClassesList[0].id));
                        }
                        onNavigate?.('mobile-attendance');
                      }}
                    >
                      Start Roll-Call
                    </Button>
                  </Group>
                </Card>
              )}

              {assignedSubjectsList.length > 0 && (
                <Card withBorder padding="md" radius="sm">
                  <Group gap="xs" mb="xs">
                    <BookOpen size={18} color="#475569" />
                    <Text fw={600} size="sm">
                      Subject Teaching Allocations
                    </Text>
                  </Group>
                  <Group gap="xs" wrap="wrap">
                    {assignedSubjectsList.map((sub: any) => (
                      <Badge key={sub.assignment_id} color="gray" variant="outline" size="md">
                        {sub.class_name}: {sub.subject_name} ({sub.subject_code})
                      </Badge>
                    ))}
                  </Group>
                </Card>
              )}

              {/* Assignment History Timeline */}
              <Card withBorder padding="md" radius="sm">
                <Group gap="xs" mb="sm">
                  <History size={18} color="#2563eb" />
                  <Text fw={600} size="sm">
                    Role & Assignment Meta Date Timeline
                  </Text>
                </Group>
                {assignmentHistoryList.length > 0 ? (
                  <Stack gap="xs">
                    {assignmentHistoryList.map((item: any) => (
                      <Paper key={item.id} withBorder p="xs" radius="sm">
                        <Group justify="space-between" wrap="wrap">
                          <Text size="xs">
                            <strong>{String(item.action).replace(/_/g, ' ')}</strong> — {item.target_label}
                            {item.changed_by_name ? ` (updated by ${item.changed_by_name})` : ''}
                          </Text>
                          <Text size="xs" c="dimmed">
                            {formatMetaTimestamp(item.created_at)}
                          </Text>
                        </Group>
                        {item.notes && (
                          <Text size="xs" c="dimmed" mt={2}>
                            {item.notes}
                          </Text>
                        )}
                      </Paper>
                    ))}
                  </Stack>
                ) : (
                  <Text size="xs" c="dimmed">
                    No assignment changes have been recorded yet.
                  </Text>
                )}
              </Card>

              {/* Past Activity */}
              <Paper p="lg" radius="md" withBorder>
                <Group justify="space-between" mb="sm">
                  <Group gap="xs">
                    <History size={16} color="#2563eb" />
                    <Text fw={600} size="sm">
                      Past Activity
                    </Text>
                  </Group>
                  <Badge color="blue" variant="light" size="sm">
                    Latest {recentActivityList.length} events
                  </Badge>
                </Group>
                <Divider mb="md" />

                {recentActivityList.length > 0 ? (
                  <Table.ScrollContainer minWidth={560}>
                    <Table striped highlightOnHover verticalSpacing="xs">
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>Date &amp; Time</Table.Th>
                          <Table.Th>Event</Table.Th>
                          <Table.Th>Summary</Table.Th>
                          <Table.Th>IP Address</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {recentActivityList.map((evt: any) => {
                          const meta = ACTIVITY_META[evt.action] || { label: evt.action, color: 'gray' };
                          const summaryText =
                            evt.details?.message ||
                            (evt.details?.newEmail
                              ? `Updated login email to ${evt.details.newEmail}`
                              : evt.details?.full_name
                              ? `Saved profile (${evt.details.full_name})`
                              : 'Account event');
                          return (
                            <Table.Tr key={evt.id}>
                              <Table.Td>
                                <Text size="xs" fw={500}>
                                  {formatMetaTimestamp(evt.timestamp)}
                                </Text>
                              </Table.Td>
                              <Table.Td>
                                <Badge color={meta.color} variant="light" size="xs">
                                  {meta.label}
                                </Badge>
                              </Table.Td>
                              <Table.Td>
                                <Text size="xs" c="dimmed">
                                  {summaryText}
                                </Text>
                              </Table.Td>
                              <Table.Td>
                                <Text size="xs" c="dimmed" ff="monospace">
                                  {evt.ip_address || '—'}
                                </Text>
                              </Table.Td>
                            </Table.Tr>
                          );
                        })}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                ) : (
                  <Text size="xs" c="dimmed">
                    No recent account activity logged yet.
                  </Text>
                )}
              </Paper>
            </Stack>
          </Tabs.Panel>
        </Tabs>
      </div>
    </PageContainer>
  );
};

export default UserProfile;
