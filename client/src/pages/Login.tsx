import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Lock,
  Mail,
  AlertCircle,
  ArrowRight,
  RefreshCw
} from 'lucide-react';
import { useForm, isNotEmpty } from '@mantine/form';
import {
  TextInput,
  PasswordInput,
  Button,
  Alert,
  Stack,
  Text,
  Divider,
  Loader
} from '@mantine/core';
import { api, setAuthSession, setRestrictedSession } from '../api/client';
import { SCHOOL_PROFILE } from '../config/schoolConfig';
import './login.css';

interface LoginProps {
  onLoginSuccess: (user: any) => void;
  onRestrictedLogin?: (access: any) => void;
  notice?: string;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (config: any) => void;
          renderButton: (parent: HTMLElement, options: any) => void;
          disableAutoSelect?: () => void;
        };
      };
    };
  }
}

export const Login: React.FC<LoginProps> = ({ onLoginSuccess, onRestrictedLogin, notice }) => {
  const envClientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  const hasValidClientIdFormat = (id: string) =>
    Boolean(id) && !id.startsWith('REPLACE_WITH_') && id.endsWith('.apps.googleusercontent.com');

  const [authConfig, setAuthConfig] = useState<{
    googleEnabled: boolean;
    googleClientId?: string;
    legacyLoginEnabled: boolean;
    legacyAdminRecoveryEnabled: boolean;
  }>({
    googleEnabled: import.meta.env.VITE_GOOGLE_LOGIN_ENABLED === 'true' || hasValidClientIdFormat(envClientId),
    googleClientId: envClientId || undefined,
    legacyLoginEnabled: import.meta.env.VITE_LEGACY_LOGIN_ENABLED !== 'false',
    legacyAdminRecoveryEnabled: false
  });
  const googleClientId = (authConfig.googleClientId || envClientId).trim();
  const isValidGoogleClientId = hasValidClientIdFormat(googleClientId);
  const [showRecoveryForm, setShowRecoveryForm] = useState(false);

  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleScriptReady, setGoogleScriptReady] = useState(
    () => typeof window !== 'undefined' && Boolean(window.google?.accounts?.id)
  );
  const [googleScriptError, setGoogleScriptError] = useState<string | null>(null);
  const [googleChallengeReady, setGoogleChallengeReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const initGoogleButtonRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let active = true;
    api.getAuthConfig()
      .then((cfg) => {
        if (!active || !cfg) return;
        setAuthConfig({
          googleEnabled: Boolean(cfg.googleEnabled),
          googleClientId: cfg.googleClientId || envClientId || undefined,
          legacyLoginEnabled: Boolean(cfg.legacyLoginEnabled),
          legacyAdminRecoveryEnabled: Boolean(cfg.legacyAdminRecoveryEnabled)
        });
      })
      .catch(() => {
        // Keep initial config fallback when offline
      });
    return () => {
      active = false;
    };
  }, [envClientId]);

  const showGoogleButton = authConfig.googleEnabled && isValidGoogleClientId;

  const initGoogleButton = useCallback(async () => {
    if (!showGoogleButton || !googleBtnRef.current || !window.google?.accounts?.id) return;
    try {
      setGoogleScriptError(null);
      setGoogleChallengeReady(false);
      const challenge = await api.getGoogleChallenge();
      if (!googleBtnRef.current || !window.google?.accounts?.id) return;

      window.google.accounts.id.disableAutoSelect?.();
      window.google.accounts.id.initialize({
        client_id: googleClientId,
        nonce: challenge.nonce,
        auto_select: false,
        ux_mode: 'popup',
        context: 'signin',
        callback: async (response: { credential?: string }) => {
          if (!response?.credential) {
            setError('Google sign-in did not return an identity credential.');
            return;
          }
          try {
            setGoogleLoading(true);
            setError(null);
            const res = await api.loginWithGoogle(response.credential);
            if (res.sessionType === 'school' && res.token && res.user) {
              setAuthSession(res.token, res.user);
              onLoginSuccess(res.user);
              return;
            }
            if (res.sessionType === 'restricted' && res.token && res.access) {
              setRestrictedSession(res.token, res.access);
              onRestrictedLogin?.(res.access);
              return;
            }
            setError('Unexpected response from Google authentication.');
          } catch (err: any) {
            setError(err.message || 'Google sign-in verification failed.');
            void initGoogleButtonRef.current();
          } finally {
            setGoogleLoading(false);
          }
        }
      });

      googleBtnRef.current.innerHTML = '';
      window.google.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'outline',
        size: 'large',
        shape: 'rectangular',
        text: 'signin_with',
        width: 300
      });
      setGoogleChallengeReady(true);
    } catch (err: any) {
      setGoogleScriptError(err.message || 'Unable to initialize Google sign-in.');
    }
  }, [showGoogleButton, googleClientId, onLoginSuccess, onRestrictedLogin]);

  useEffect(() => {
    if (!showGoogleButton || googleScriptReady) return;

    const existing = document.querySelector('script[src="https://accounts.google.com/gsi/client"]') as HTMLScriptElement | null;
    if (existing) {
      const onLoad = () => {
        setGoogleScriptError(null);
        setGoogleScriptReady(true);
      };
      existing.addEventListener('load', onLoad);
      return () => existing.removeEventListener('load', onLoad);
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => {
      setGoogleScriptError(null);
      setGoogleScriptReady(true);
    };
    script.onerror = () => setGoogleScriptError('Failed to load Google Sign-In. Check your connection and retry.');
    document.head.appendChild(script);
  }, [showGoogleButton, googleScriptReady]);

  useEffect(() => {
    initGoogleButtonRef.current = initGoogleButton;
    if (showGoogleButton && googleScriptReady) {
      const timer = setTimeout(() => {
        void initGoogleButton();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [showGoogleButton, googleScriptReady, initGoogleButton]);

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

  const performLogin = async (emailVal: string, passwordVal: string) => {
    try {
      setLoading(true);
      setError(null);
      const res = await api.login(emailVal.trim(), passwordVal);
      setAuthSession(res.token, res.user);
      onLoginSuccess(res.user);
    } catch (err: any) {
      setError(err.message || 'Login failed. Please check credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handleLoginSubmit = loginForm.onSubmit((values) => {
    return performLogin(values.email, values.password);
  });

  const showPasswordForm =
    authConfig.legacyLoginEnabled || (authConfig.legacyAdminRecoveryEnabled && showRecoveryForm);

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
          <h1 className="login-title">Sign in</h1>
          <p className="login-school">{SCHOOL_PROFILE.name}</p>
        </header>

        {notice && (
          <Alert color="blue" variant="light" radius="md" mb="md" role="status">
            <Text size="xs">{notice}</Text>
          </Alert>
        )}

        {error && (
          <Alert icon={<AlertCircle size={15} />} color="red" variant="light" radius="md" mb="md" role="alert">
            <Text size="xs">{error}</Text>
          </Alert>
        )}

        {authConfig.googleEnabled && (
          <section className="login-google" aria-label="Google Sign-In">
            {isValidGoogleClientId ? (
              <Stack gap="xs" align="center" w="100%">
                <div className="login-google-slot">
                  {(!googleScriptReady || (!googleChallengeReady && !googleScriptError)) && (
                    <div className="login-google-status login-google-status--overlay" aria-live="polite">
                      <Loader size="xs" color="gray" />
                      <Text size="xs" c="dimmed">Loading...</Text>
                    </div>
                  )}
                  <div
                    ref={googleBtnRef}
                    data-testid="google-signin-button-container"
                    className="login-google-btn"
                    style={{ opacity: googleChallengeReady ? 1 : 0 }}
                  />
                </div>

                {googleScriptError && (
                  <Stack gap={6} align="center">
                    <Text size="xs" c="red" ta="center">{googleScriptError}</Text>
                    <Button
                      variant="subtle"
                      size="xs"
                      color="gray"
                      leftSection={<RefreshCw size={12} />}
                      onClick={() => void initGoogleButton()}
                    >
                      Retry
                    </Button>
                  </Stack>
                )}

                {googleLoading && (
                  <div className="login-google-status" aria-live="polite">
                    <Loader size="xs" color="gray" />
                    <Text size="xs" c="dimmed">Signing in...</Text>
                  </div>
                )}
              </Stack>
            ) : (
              <Alert color="yellow" variant="light" w="100%" radius="md">
                <Text size="xs">
                  Google Sign-In is enabled on the server, but <code>VITE_GOOGLE_CLIENT_ID</code> is not set.
                </Text>
              </Alert>
            )}
          </section>
        )}

        {authConfig.googleEnabled && showPasswordForm && (
          <Divider label="or" labelPosition="center" my="lg" />
        )}

        {showPasswordForm && (
          <form onSubmit={handleLoginSubmit} className="login-form">
            <Stack gap="sm">
              <TextInput
                label="Email Address"
                placeholder="e.g. admin@skoolsys.edu"
                required
                autoComplete="email"
                leftSection={<Mail size={15} />}
                key={loginForm.key('email')}
                {...loginForm.getInputProps('email')}
              />

              <PasswordInput
                label="Password"
                placeholder="••••••••"
                required
                autoComplete="current-password"
                leftSection={<Lock size={15} />}
                key={loginForm.key('password')}
                {...loginForm.getInputProps('password')}
              />

              <Button
                type="submit"
                variant="filled"
                color="dark"
                size="md"
                fullWidth
                loading={loading}
                className="login-submit-btn"
                rightSection={<ArrowRight size={15} />}
                mt="xs"
              >
                Sign In
              </Button>
            </Stack>
          </form>
        )}

        {!authConfig.legacyLoginEnabled && authConfig.legacyAdminRecoveryEnabled && (
          <div className="login-recovery">
            <Button
              variant="subtle"
              size="xs"
              color="gray"
              onClick={() => setShowRecoveryForm((prev) => !prev)}
            >
              {showRecoveryForm ? 'Hide recovery' : 'Admin recovery'}
            </Button>
          </div>
        )}

        <footer className="login-footer">
          <span>SkoolSys v{SCHOOL_PROFILE.systemVersion}</span>
        </footer>
      </main>
    </div>
  );
};
