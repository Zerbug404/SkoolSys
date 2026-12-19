import React, { useState } from 'react';
import {
  Lock,
  Mail,
  User,
  Phone,
  IdCard,
  FileText,
  AlertCircle,
  CheckCircle2,
  Clock,
  KeyRound,
  ArrowRight,
  UserPlus,
  RefreshCw
} from 'lucide-react';
import { useForm, isNotEmpty, isEmail } from '@mantine/form';
import {
  TextInput,
  PasswordInput,
  Textarea,
  Button,
  Alert,
  Stack,
  SegmentedControl,
  SimpleGrid,
  Paper,
  Text,
  Group
} from '@mantine/core';
import { api, setAuthSession } from '../api/client';
import { SCHOOL_PROFILE } from '../config/schoolConfig';
import './login.css';

interface LoginProps {
  onLoginSuccess: (user: any) => void;
  notice?: string;
}

interface DemoAccount {
  roleTitle: string;
  name: string;
  email: string;
  password: string;
  roleTag: string;
}

const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    roleTitle: 'Super Admin — Developer',
    name: 'System Developer (Super Admin)',
    email: 'superadmin@skoolsys.edu',
    password: 'superadmin123',
    roleTag: 'Super Admin'
  },
  {
    roleTitle: 'Admin — Principal',
    name: `Principal (${SCHOOL_PROFILE.principalName} Profile)`,
    email: 'admin@skoolsys.edu',
    password: 'admin123',
    roleTag: 'Admin'
  },
  {
    roleTitle: 'Sectional Head (Grades 6–9)',
    name: 'Sectional Head (Grades 6–9)',
    email: 'sh.junior@skoolsys.edu',
    password: 'teacher123',
    roleTag: 'Sectional Head'
  },
  {
    roleTitle: 'Sectional Head (Grades 10–13)',
    name: 'Sectional Head (Grades 10–13)',
    email: 'sh.senior@skoolsys.edu',
    password: 'teacher123',
    roleTag: 'Sectional Head'
  },
  {
    roleTitle: 'Teacher (Grade 8-A)',
    name: 'Mrs. Nimali Perera',
    email: 'nimali.perera@skoolsys.edu',
    password: 'teacher123',
    roleTag: 'Teacher'
  },
  {
    roleTitle: 'Teacher (Grade 8-B / 9-A)',
    name: 'Mr. Samantha Silva',
    email: 'samantha.silva@skoolsys.edu',
    password: 'teacher123',
    roleTag: 'Teacher'
  }
];

type AuthMode = 'login' | 'register' | 'resubmit';

export const Login: React.FC<LoginProps> = ({ onLoginSuccess, notice }) => {
  const isDemoEnabled = import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO_LOGIN === 'true';

  const [mode, setMode] = useState<AuthMode>('login');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [rejectionDetails, setRejectionDetails] = useState<string | null>(null);
  const [filledFeedback, setFilledFeedback] = useState<string | null>(null);
  const [pendingSuccess, setPendingSuccess] = useState<{
    fullName: string;
    staffId: string;
    email: string;
    resubmitted?: boolean;
  } | null>(null);

  const loginForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      email: '',
      password: ''
    },
    validate: {
      email: isNotEmpty('Registered email address is required'),
      password: isNotEmpty('Password is required')
    }
  });

  const registerForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      full_name: '',
      staff_id: '',
      email: '',
      phone_number: '',
      description: '',
      password: '',
      confirm_password: ''
    },
    validate: {
      full_name: (val) => (val.trim().length < 2 ? 'Full name is required' : null),
      staff_id: (val) => (val.trim().length < 2 ? 'Valid Staff ID is required (e.g. STF-104)' : null),
      email: isEmail('Please enter a valid school or personal email address'),
      phone_number: (val) => (val.trim().length < 7 ? 'Valid contact phone number is required' : null),
      password: (val) => {
        if (!val || val.length < 8) return 'Password must be at least 8 characters long';
        if (!/[a-zA-Z]/.test(val) || !/[0-9]/.test(val)) return 'Password must include both letters and numbers';
        return null;
      },
      confirm_password: (val, values) =>
        val !== values.password ? 'Passwords do not match' : null
    }
  });

  const resubmitForm = useForm({
    mode: 'uncontrolled',
    initialValues: {
      email: '',
      password: '',
      full_name: '',
      staff_id: '',
      phone_number: '',
      description: ''
    },
    validate: {
      email: isEmail('Registered email address is required'),
      password: isNotEmpty('Your existing account password is required to verify ownership'),
      full_name: (val) => (val.trim().length < 2 ? 'Full name is required' : null),
      staff_id: (val) => (val.trim().length < 2 ? 'Valid Staff ID is required' : null),
      phone_number: (val) => (val.trim().length < 7 ? 'Valid phone number is required' : null)
    }
  });

  const performLogin = async (emailVal: string, passwordVal: string) => {
    try {
      setLoading(true);
      setError(null);
      setErrorCode(null);
      setRejectionDetails(null);
      const res = await api.login(emailVal.trim(), passwordVal);
      setAuthSession(res.token, res.user);
      onLoginSuccess(res.user);
    } catch (err: any) {
      setErrorCode(err.code || null);
      setError(err.message || 'Login failed. Please check credentials.');
      if (err.code === 'ACCOUNT_REJECTED' && err.problemDetails?.rejectionReason) {
        setRejectionDetails(err.problemDetails.rejectionReason);
        resubmitForm.setFieldValue('email', emailVal.trim());
      }
    } finally {
      setLoading(false);
    }
  };

  const handleLoginSubmit = loginForm.onSubmit((values) => {
    return performLogin(values.email, values.password);
  });

  const handleRegisterSubmit = registerForm.onSubmit(async (values) => {
    try {
      setLoading(true);
      setError(null);
      setErrorCode(null);
      const res = await api.register({
        full_name: values.full_name.trim(),
        staff_id: values.staff_id.trim().toUpperCase(),
        email: values.email.trim().toLowerCase(),
        phone_number: values.phone_number.trim(),
        description: values.description.trim(),
        password: values.password,
        confirm_password: values.confirm_password
      });
      setPendingSuccess({
        fullName: values.full_name.trim(),
        staffId: values.staff_id.trim().toUpperCase(),
        email: values.email.trim().toLowerCase(),
        resubmitted: false
      });
      registerForm.reset();
      return res;
    } catch (err: any) {
      setErrorCode(err.code || null);
      setError(err.message || 'Registration failed. Please check your details.');
    } finally {
      setLoading(false);
    }
  });

  const handleResubmitSubmit = resubmitForm.onSubmit(async (values) => {
    try {
      setLoading(true);
      setError(null);
      setErrorCode(null);
      await api.resubmitRegistration({
        email: values.email.trim().toLowerCase(),
        password: values.password,
        full_name: values.full_name.trim(),
        staff_id: values.staff_id.trim().toUpperCase(),
        phone_number: values.phone_number.trim(),
        description: values.description.trim()
      });
      setPendingSuccess({
        fullName: values.full_name.trim(),
        staffId: values.staff_id.trim().toUpperCase(),
        email: values.email.trim().toLowerCase(),
        resubmitted: true
      });
      resubmitForm.reset();
    } catch (err: any) {
      setErrorCode(err.code || null);
      setError(err.message || 'Resubmission failed. Please verify your email and password.');
    } finally {
      setLoading(false);
    }
  });

  const handleFillCredentials = (email: string, p: string, roleName: string) => {
    setMode('login');
    setPendingSuccess(null);
    loginForm.setValues({ email, password: p });
    setError(null);
    setErrorCode(null);
    setFilledFeedback(`Loaded ${roleName} (${email})`);
    setTimeout(() => setFilledFeedback(null), 3000);
  };

  const handleQuickDemo = (email: string, p: string) => {
    setMode('login');
    setPendingSuccess(null);
    loginForm.setValues({ email, password: p });
    performLogin(email, p);
  };

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setError(null);
    setErrorCode(null);
    setRejectionDetails(null);
    setPendingSuccess(null);
  };

  return (
    <div className="login-viewport">
      <div className={`login-card card ${mode !== 'login' ? 'login-card--wide' : ''}`}>
        {/* Minimalist School Header */}
        <header className="login-header">
          <img
            src="/kcc-logo.png"
            alt="Kattankudy Central College Official Crest"
            className="login-crest"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
            }}
          />
          <h1 className="login-title">{SCHOOL_PROFILE.name}</h1>
          <div className="login-tamil">{SCHOOL_PROFILE.nameTamil}</div>
          <p className="login-meta">
            {SCHOOL_PROFILE.secondaryTitle} • Census No. {SCHOOL_PROFILE.censusNo}
          </p>
        </header>

        {notice && <p role="status">{notice}</p>}

        {/* Login / Register Mode Switcher */}
        <SegmentedControl
          fullWidth
          mb="md"
          value={mode === 'resubmit' ? 'register' : mode}
          onChange={(val) => switchMode(val as AuthMode)}
          data={[
            { label: 'Sign In', value: 'login' },
            { label: 'Staff Registration', value: 'register' }
          ]}
        />

        {/* Registration Submitted Pending Verification Screen */}
        {pendingSuccess ? (
          <Paper withBorder p="lg" radius="md" bg="var(--mantine-color-gray-0)" mb="md">
            <Stack gap="sm" align="center" ta="center">
              <CheckCircle2 size={36} color="#059669" />
              <Text fw={700} size="lg">
                {pendingSuccess.resubmitted ? 'Registration Resubmitted' : 'Registration Submitted'}
              </Text>
              <Text size="sm" c="dimmed">
                Your staff account is currently <strong>Pending Verification</strong>. Protected school management modules remain restricted until the Principal verifies your registration and assigns your role and access permissions.
              </Text>
              <Paper withBorder p="xs" px="md" radius="sm" w="100%" bg="white">
                <Group justify="space-between" fz="xs">
                  <Text c="dimmed">Staff Name</Text>
                  <Text fw={600}>{pendingSuccess.fullName}</Text>
                </Group>
                <Group justify="space-between" fz="xs" mt={4}>
                  <Text c="dimmed">Staff ID</Text>
                  <Text fw={600}>{pendingSuccess.staffId}</Text>
                </Group>
                <Group justify="space-between" fz="xs" mt={4}>
                  <Text c="dimmed">Login Email</Text>
                  <Text fw={600}>{pendingSuccess.email}</Text>
                </Group>
              </Paper>
              <Button
                fullWidth
                variant="light"
                color="refinedBlue"
                mt="xs"
                onClick={() => switchMode('login')}
              >
                Return to Sign In
              </Button>
            </Stack>
          </Paper>
        ) : (
          <>
            {/* Status / Error Alerts */}
            {error && (
              <Alert
                icon={errorCode === 'ACCOUNT_PENDING_VERIFICATION' ? <Clock size={16} /> : <AlertCircle size={16} />}
                color={errorCode === 'ACCOUNT_PENDING_VERIFICATION' ? 'yellow' : 'red'}
                title={
                  errorCode === 'ACCOUNT_PENDING_VERIFICATION'
                    ? 'Pending Administrator Verification'
                    : errorCode === 'ACCOUNT_REJECTED'
                    ? 'Registration Rejected'
                    : errorCode === 'ACCOUNT_SUSPENDED'
                    ? 'Account Suspended'
                    : undefined
                }
                radius="md"
                mb="sm"
                role="alert"
              >
                <Stack gap={6}>
                  <Text size="xs">{error}</Text>
                  {rejectionDetails && (
                    <Text size="xs" fw={600}>
                      Reason: {rejectionDetails}
                    </Text>
                  )}
                  {errorCode === 'ACCOUNT_REJECTED' && (
                    <Button
                      size="xs"
                      variant="light"
                      color="red"
                      leftSection={<RefreshCw size={13} />}
                      onClick={() => {
                        setError(null);
                        setErrorCode(null);
                        setMode('resubmit');
                      }}
                      mt={2}
                      w="fit-content"
                    >
                      Revise & Resubmit Registration
                    </Button>
                  )}
                </Stack>
              </Alert>
            )}

            {/* Credential Fill Confirmation */}
            {filledFeedback && (
              <Alert
                icon={<CheckCircle2 size={16} />}
                color="statusGreen"
                radius="md"
                mb="sm"
                role="status"
              >
                {filledFeedback}
              </Alert>
            )}

            {/* 1. SIGN IN FORM */}
            {mode === 'login' && (
              <form onSubmit={handleLoginSubmit} className="login-form">
                <Stack gap="sm">
                  <TextInput
                    label="Email Address"
                    placeholder="e.g. admin@skoolsys.edu"
                    required
                    autoComplete="email"
                    leftSection={<Mail size={16} />}
                    key={loginForm.key('email')}
                    {...loginForm.getInputProps('email')}
                  />

                  <PasswordInput
                    label="Password"
                    placeholder="••••••••"
                    required
                    autoComplete="current-password"
                    leftSection={<Lock size={16} />}
                    key={loginForm.key('password')}
                    {...loginForm.getInputProps('password')}
                  />

                  <Button
                    type="submit"
                    variant="filled"
                    color="refinedBlue"
                    size="md"
                    fullWidth
                    loading={loading}
                    className="login-submit-btn"
                    rightSection={<ArrowRight size={16} />}
                    mt="xs"
                  >
                    Sign In
                  </Button>
                </Stack>
              </form>
            )}

            {/* 2. STAFF SELF-REGISTRATION FORM */}
            {mode === 'register' && (
              <form onSubmit={handleRegisterSubmit} className="login-form">
                <Stack gap="xs">
                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                    <TextInput
                      label="Full Name"
                      placeholder="e.g. Mrs. Ayesha Rahman"
                      required
                      leftSection={<User size={15} />}
                      key={registerForm.key('full_name')}
                      {...registerForm.getInputProps('full_name')}
                    />
                    <TextInput
                      label="Staff ID"
                      placeholder="e.g. STF-104"
                      required
                      leftSection={<IdCard size={15} />}
                      key={registerForm.key('staff_id')}
                      {...registerForm.getInputProps('staff_id')}
                    />
                  </SimpleGrid>

                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                    <TextInput
                      label="Email Address"
                      placeholder="name@school.edu"
                      required
                      autoComplete="email"
                      leftSection={<Mail size={15} />}
                      key={registerForm.key('email')}
                      {...registerForm.getInputProps('email')}
                    />
                    <TextInput
                      label="Phone Number"
                      placeholder="+94 77 000 0000"
                      required
                      leftSection={<Phone size={15} />}
                      key={registerForm.key('phone_number')}
                      {...registerForm.getInputProps('phone_number')}
                    />
                  </SimpleGrid>

                  <Textarea
                    label="Description"
                    description="Class teacher role or responsibilities"
                    placeholder="e.g. Grade 8-B Class Teacher"
                    minRows={2}
                    leftSection={<FileText size={15} />}
                    key={registerForm.key('description')}
                    {...registerForm.getInputProps('description')}
                  />

                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                    <PasswordInput
                      label="Password"
                      placeholder="Min 8 chars, letters & numbers"
                      required
                      autoComplete="new-password"
                      leftSection={<Lock size={15} />}
                      key={registerForm.key('password')}
                      {...registerForm.getInputProps('password')}
                    />
                    <PasswordInput
                      label="Confirm Password"
                      placeholder="Repeat password"
                      required
                      autoComplete="new-password"
                      leftSection={<Lock size={15} />}
                      key={registerForm.key('confirm_password')}
                      {...registerForm.getInputProps('confirm_password')}
                    />
                  </SimpleGrid>

                  <Button
                    type="submit"
                    variant="filled"
                    color="refinedBlue"
                    size="md"
                    fullWidth
                    loading={loading}
                    leftSection={<UserPlus size={16} />}
                    mt="xs"
                  >
                    Submit Registration for Approval
                  </Button>
                </Stack>
              </form>
            )}

            {/* 3. REJECTED APPLICATION RESUBMISSION FORM */}
            {mode === 'resubmit' && (
              <form onSubmit={handleResubmitSubmit} className="login-form">
                <Stack gap="xs">
                  <Alert color="blue" variant="light" radius="md">
                    <Text size="xs">
                      Enter your registered email and existing password to correct your staff details and resubmit for Principal verification.
                    </Text>
                  </Alert>

                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                    <TextInput
                      label="Registered Email"
                      required
                      leftSection={<Mail size={15} />}
                      key={resubmitForm.key('email')}
                      {...resubmitForm.getInputProps('email')}
                    />
                    <PasswordInput
                      label="Current Account Password"
                      required
                      leftSection={<Lock size={15} />}
                      key={resubmitForm.key('password')}
                      {...resubmitForm.getInputProps('password')}
                    />
                  </SimpleGrid>

                  <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                    <TextInput
                      label="Corrected Full Name"
                      required
                      leftSection={<User size={15} />}
                      key={resubmitForm.key('full_name')}
                      {...resubmitForm.getInputProps('full_name')}
                    />
                    <TextInput
                      label="Corrected Staff ID"
                      required
                      leftSection={<IdCard size={15} />}
                      key={resubmitForm.key('staff_id')}
                      {...resubmitForm.getInputProps('staff_id')}
                    />
                  </SimpleGrid>

                  <TextInput
                    label="Phone Number"
                    required
                    leftSection={<Phone size={15} />}
                    key={resubmitForm.key('phone_number')}
                    {...resubmitForm.getInputProps('phone_number')}
                  />

                  <Textarea
                    label="Updated Description"
                    minRows={2}
                    key={resubmitForm.key('description')}
                    {...resubmitForm.getInputProps('description')}
                  />

                  <Group justify="space-between" mt="xs">
                    <Button variant="subtle" color="gray" onClick={() => switchMode('login')}>
                      Cancel
                    </Button>
                    <Button type="submit" color="refinedBlue" loading={loading} leftSection={<RefreshCw size={15} />}>
                      Resubmit Registration
                    </Button>
                  </Group>
                </Stack>
              </form>
            )}
          </>
        )}

        {/* Testing & Demo Accounts (Minimalist Quick-Access) */}
        {isDemoEnabled && mode === 'login' && !pendingSuccess && (
          <section className="login-demo-section" aria-label="Development Demo Accounts">
            <div className="login-demo-header">
              <KeyRound size={12} className="login-demo-icon" />
              <span>Testing & Demo Accounts</span>
            </div>

            <div className="login-demo-chips">
              {DEMO_ACCOUNTS.map((acc) => (
                <div key={acc.email} className="demo-chip-group">
                  <button
                    type="button"
                    className="demo-chip-btn"
                    onClick={() => handleFillCredentials(acc.email, acc.password, acc.roleTitle)}
                    title={`Fill ${acc.roleTitle} (${acc.email})`}
                  >
                    <span className="demo-chip-role">{acc.roleTitle}</span>
                    <span className="demo-chip-tag">{acc.roleTag}</span>
                  </button>
                  <button
                    type="button"
                    className="demo-chip-go"
                    onClick={() => handleQuickDemo(acc.email, acc.password)}
                    title={`Instant 1-Click Sign In as ${acc.roleTitle}`}
                  >
                    ➔
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Minimal Institutional Reference Footer */}
        <footer className="login-footer">
          <span>{SCHOOL_PROFILE.systemTitle}</span>
          <span className="footer-dot">•</span>
          <span>Principal: {SCHOOL_PROFILE.principalName}</span>
        </footer>
      </div>
    </div>
  );
};
