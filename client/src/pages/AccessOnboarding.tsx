import React, { useState, useEffect, useCallback } from 'react';
import {
  User,
  IdCard,
  Mail,
  Clock,
  AlertCircle,
  RefreshCw,
  LogOut
} from 'lucide-react';
import {
  TextInput,
  Button,
  Alert,
  Stack,
  Text,
  Group
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { api, setAuthSession, setAccessState } from '../api/client';
import { SCHOOL_PROFILE } from '../config/schoolConfig';
import './login.css';

interface AccessOnboardingProps {
  initialAccess: any;
  onActivated: (user: any) => void;
  onSwitchAccount: () => Promise<void> | void;
}

export const AccessOnboarding: React.FC<AccessOnboardingProps> = ({
  initialAccess,
  onActivated,
  onSwitchAccount
}) => {
  const [access, setAccess] = useState<any>(initialAccess);
  const [checking, setChecking] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const form = useForm({
    mode: 'uncontrolled',
    initialValues: {
      fullName: initialAccess?.displayName || '',
      staffReference: ''
    },
    validate: {
      fullName: (val) => (val.trim().length < 2 ? 'Please enter your full name (at least 2 characters).' : null)
    }
  });

  const refreshAndMaybeActivate = useCallback(async (manualClick: boolean = false) => {
    try {
      if (manualClick) {
        setChecking(true);
        setError(null);
        setStatusMessage(null);
      }
      const res = await api.getAccessStatus();
      if (res.access) {
        setAccess(res.access);
        setAccessState(res.access);
        if (res.access.canActivate) {
          const act = await api.activateGoogleSession();
          if (act.token && act.user) {
            setAuthSession(act.token, act.user);
            onActivated(act.user);
            return;
          }
        } else if (manualClick) {
          if (res.access.accountStatus === 'pending_approval') {
            setStatusMessage('Still awaiting administrator review.');
          } else if (res.access.accountStatus === 'rejected') {
            setStatusMessage('Your request was not approved.');
          }
        }
      }
    } catch (err: any) {
      setError(err.message || 'Unable to check status right now.');
    } finally {
      setChecking(false);
    }
  }, [onActivated]);

  useEffect(() => {
    let active = true;
    api.getAccessStatus()
      .then(async (res) => {
        if (!active || !res.access) return;
        setAccess(res.access);
        setAccessState(res.access);
        if (res.access.canActivate) {
          const act = await api.activateGoogleSession();
          if (active && act.token && act.user) {
            setAuthSession(act.token, act.user);
            onActivated(act.user);
          }
        }
      })
      .catch((err: any) => {
        if (active) setError(err.message || 'Unable to verify status right now.');
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [onActivated]);

  const handleSubmitRequest = form.onSubmit(async (values) => {
    try {
      setSubmitting(true);
      setError(null);
      setStatusMessage(null);
      const res = await api.submitAccessRequest({
        fullName: values.fullName.trim(),
        staffReference: values.staffReference.trim() || undefined
      });
      if (res.access) {
        setAccess(res.access);
        setAccessState(res.access);
      }
      setStatusMessage('Request submitted for approval.');
    } catch (err: any) {
      setError(err.message || 'Failed to submit access request.');
    } finally {
      setSubmitting(false);
    }
  });

  const status = access?.accountStatus || 'unlinked';
  const latestReq = access?.latestRequest;

  const heading = access?.canSubmitRequest
    ? 'Request access'
    : status === 'pending_approval'
    ? 'Pending approval'
    : status === 'revoked'
    ? 'Access revoked'
    : 'Not approved';

  return (
    <div className="login-viewport">
      <main className="login-card">
        <header className="login-header">
          <img
            src="/kcc-logo.png"
            alt={`${SCHOOL_PROFILE.name} Crest`}
            className="login-crest"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
            }}
          />
          {status === 'pending_approval' && !access?.canSubmitRequest && (
            <div className="onboarding-icon onboarding-icon--pending" aria-hidden="true">
              <Clock size={18} />
            </div>
          )}
          {!access?.canSubmitRequest && status !== 'pending_approval' && (
            <div className="onboarding-icon onboarding-icon--error" aria-hidden="true">
              <AlertCircle size={18} />
            </div>
          )}
          <h1 className="login-title">{heading}</h1>
          <p className="login-school">{SCHOOL_PROFILE.name}</p>
        </header>

        <div className="onboarding-account">
          <Mail size={14} className="onboarding-account-icon" />
          <span className="onboarding-account-email">{access?.email || 'Verified Google Account'}</span>
        </div>

        {error && (
          <Alert icon={<AlertCircle size={15} />} color="red" variant="light" radius="md" mb="sm" role="alert">
            <Text size="xs">{error}</Text>
          </Alert>
        )}

        {statusMessage && (
          <Alert color="blue" variant="light" radius="md" mb="sm" role="status">
            <Text size="xs">{statusMessage}</Text>
          </Alert>
        )}

        {access?.canSubmitRequest ? (
          <form onSubmit={handleSubmitRequest} className="login-form">
            <Stack gap="sm">
              <TextInput
                label="Full Name"
                placeholder="e.g. Mrs. Nimali Perera"
                required
                leftSection={<User size={15} />}
                key={form.key('fullName')}
                {...form.getInputProps('fullName')}
              />

              <TextInput
                label="Staff ID (Optional)"
                placeholder="e.g. STF-104"
                leftSection={<IdCard size={15} />}
                key={form.key('staffReference')}
                {...form.getInputProps('staffReference')}
              />

              <Button
                type="submit"
                color="dark"
                size="md"
                fullWidth
                loading={submitting}
                className="login-submit-btn"
                mt="xs"
              >
                Submit Access Request
              </Button>

              <Button
                type="button"
                variant="subtle"
                color="gray"
                size="xs"
                leftSection={<LogOut size={13} />}
                onClick={() => void onSwitchAccount()}
              >
                Switch account
              </Button>
            </Stack>
          </form>
        ) : status === 'pending_approval' ? (
          <Stack gap="md">
            <Text size="xs" c="dimmed" ta="center" lh={1.5}>
              Your request is waiting for administrator approval. You will be signed in once linked.
            </Text>

            {latestReq && (
              <div className="onboarding-summary">
                <div className="onboarding-summary-row">
                  <span>Name</span>
                  <strong>{latestReq.submittedFullName}</strong>
                </div>
                {latestReq.submittedStaffRef && (
                  <div className="onboarding-summary-row">
                    <span>Staff ID</span>
                    <strong>{latestReq.submittedStaffRef}</strong>
                  </div>
                )}
              </div>
            )}

            <Group grow gap="xs">
              <Button
                variant="filled"
                color="dark"
                size="sm"
                loading={checking}
                leftSection={<RefreshCw size={14} />}
                onClick={() => void refreshAndMaybeActivate(true)}
              >
                Check status
              </Button>
              <Button
                variant="default"
                size="sm"
                leftSection={<LogOut size={14} />}
                onClick={() => void onSwitchAccount()}
              >
                Switch account
              </Button>
            </Group>
          </Stack>
        ) : (
          <Stack gap="md">
            <Text size="xs" c="dimmed" ta="center" lh={1.5}>
              {status === 'revoked'
                ? 'This Google account no longer has access. Contact school administration.'
                : 'Your request was not approved. Contact school administration for help.'}
            </Text>

            {latestReq?.reason && (
              <Alert color="red" variant="light" radius="md">
                <Text size="xs">{latestReq.reason}</Text>
              </Alert>
            )}

            <Group grow gap="xs">
              <Button
                variant="default"
                size="sm"
                loading={checking}
                leftSection={<RefreshCw size={14} />}
                onClick={() => void refreshAndMaybeActivate(true)}
              >
                Check status
              </Button>
              <Button
                variant="filled"
                color="dark"
                size="sm"
                leftSection={<LogOut size={14} />}
                onClick={() => void onSwitchAccount()}
              >
                Switch account
              </Button>
            </Group>
          </Stack>
        )}

        <footer className="login-footer">
          <span>SkoolSys v{SCHOOL_PROFILE.systemVersion}</span>
        </footer>
      </main>
    </div>
  );
};
