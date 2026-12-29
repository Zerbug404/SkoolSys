import React, { useState, useEffect, useRef, useCallback, Suspense, lazy } from 'react';
import {
  getCurrentUser,
  clearAuthSession,
  setAuthSession,
  getAuthToken,
  getAuthTokenExpiry,
  getSessionType,
  getAccessState,
  isOfflineSessionWithinValidity,
  markOnlineSessionVerified,
  invalidateAuthSession,
  isAuthStorageEvent,
  api
} from './api/client';
import { Login } from './pages/Login';
import { AccessOnboarding } from './pages/AccessOnboarding';
import { Sidebar } from './components/Sidebar';
import { Navbar } from './components/Navbar';
import { OfflineBanner } from './components/OfflineBanner';
import { getUnsyncedWorkSummary, clearCachedRostersForUser } from './api/offlineQueue';
import { ToastProvider } from './ui';
import { isUserSectionHead, isUserAdmin } from './utils/authUtils';
import { Modal, PasswordInput, Button, Stack, Alert, Text, useMantineColorScheme } from '@mantine/core';
import { KeyRound, AlertTriangle } from 'lucide-react';
import { ErrorState, LoadingState, PageContainer } from './ui/mantine';
import { MobileBottomNav } from './components/MobileBottomNav';

const Dashboard = lazy(() => import('./pages/Dashboard').then((m) => ({ default: m.Dashboard })));
const Students = lazy(() => import('./pages/Students').then((m) => ({ default: m.Students })));
const Attendance = lazy(() => import('./pages/Attendance').then((m) => ({ default: m.Attendance })));
const AttendanceReports = lazy(() => import('./pages/AttendanceReports').then((m) => ({ default: m.AttendanceReports })));
const AdminSettings = lazy(() => import('./pages/AdminSettings').then((m) => ({ default: m.AdminSettings })));
const UserManagement = lazy(() => import('./pages/UserManagement').then((m) => ({ default: m.UserManagement })));
const SchoolSettings = lazy(() => import('./pages/SchoolSettings').then((m) => ({ default: m.SchoolSettings })));
const UserProfile = lazy(() => import('./pages/UserProfile').then((m) => ({ default: m.UserProfile })));
const AuditLogs = lazy(() => import('./pages/AuditLogs').then((m) => ({ default: m.AuditLogs })));
const ClassroomStatusMonitoring = lazy(() => import('./pages/ClassroomStatusMonitoring').then((m) => ({ default: m.ClassroomStatusMonitoring })));
const MobileClassroomStatus = lazy(() => import('./pages/MobileClassroomStatus').then((m) => ({ default: m.MobileClassroomStatus })));
const Teachers = lazy(() => import('./pages/Teachers').then((m) => ({ default: m.Teachers })));

const VALID_TABS = [
  'dashboard',
  'students',
  'staff',
  'teachers',
  'sections',
  'attendance',
  'mobile-attendance',
  'attendance-reports',
  'classroom-status',
  'mobile-classroom-status',
  'user-management',
  'admin',
  'admin-backup',
  'admin-rollover',
  'settings',
  'profile',
  'audit'
];

function getInitialTab(): string {
  const hash = window.location.hash.replace('#/', '').replace('#', '').trim();
  return VALID_TABS.includes(hash) ? hash : 'dashboard';
}

export function App() {
  const [sessionType, setSessionType] = useState<'school' | 'restricted' | null>(() => {
    const tok = getAuthToken();
    if (!tok || (getAuthTokenExpiry(tok) ?? Infinity) <= Date.now()) return null;
    return getSessionType();
  });
  const [restrictedAccess, setRestrictedAccess] = useState<any | null>(() =>
    getSessionType() === 'restricted' ? getAccessState() : null
  );
  const [user, setUser] = useState<any | null>(() => {
    const tok = getAuthToken();
    if (!tok || (getAuthTokenExpiry(tok) ?? Infinity) <= Date.now()) return null;
    if (getSessionType() !== 'school') return null;
    if (!navigator.onLine && !isOfflineSessionWithinValidity()) {
      clearAuthSession();
      return null;
    }
    return getCurrentUser();
  });
  const [currentTab, setCurrentTab] = useState<string>(getInitialTab);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    return localStorage.getItem('skoolsys_sidebar_collapsed') === 'true';
  });
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    return (localStorage.getItem('skoolsys_theme') as 'light' | 'dark') || 'light';
  });
  const { setColorScheme } = useMantineColorScheme();
  const [forcePassCurrent, setForcePassCurrent] = useState('');
  const [forcePassNew, setForcePassNew] = useState('');
  const [forcePassConfirm, setForcePassConfirm] = useState('');
  const [forcePassError, setForcePassError] = useState<string | null>(null);
  const [forcePassSubmitting, setForcePassSubmitting] = useState(false);
  const signingOut = useRef(false);
  const [signOutNotice, setSignOutNotice] = useState('');
  const displayedUser = useRef(getCurrentUser());

  // Navigation guard reference for unsubmitted attendance pop-up
  const navGuardRef = useRef<((targetTab: string) => boolean) | null>(null);

  const handleNavigate = useCallback((targetTab: string) => {
    if (targetTab === currentTab) return;
    if (navGuardRef.current) {
      const allow = navGuardRef.current(targetTab);
      if (!allow) {
        // Navigation was intercepted by unsubmitted register pop-up
        window.location.hash = `/${currentTab}`;
        return;
      }
    }
    setCurrentTab(targetTab);
  }, [currentTab]);

  const toggleSidebarCollapsed = () => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('skoolsys_sidebar_collapsed', String(next));
      return next;
    });
  };

  useEffect(() => {
    window.location.hash = `/${currentTab}`;
  }, [currentTab]);

  useEffect(() => {
    const handleHash = () => {
      const hash = window.location.hash.replace('#/', '').replace('#', '').trim();
      if (VALID_TABS.includes(hash)) {
        handleNavigate(hash);
      }
    };
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, [handleNavigate]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-mantine-color-scheme', theme);
    setColorScheme(theme);
    localStorage.setItem('skoolsys_theme', theme);
  }, [theme, setColorScheme]);

  useEffect(() => {
    const refreshSession = () => {
      const previous = displayedUser.current;
      const token = getAuthToken();
      if ((getAuthTokenExpiry(token) ?? Infinity) <= Date.now()) {
        invalidateAuthSession(token);
        return;
      }
      const nextType = getSessionType();
      const nextAccess = nextType === 'restricted' ? getAccessState() : null;
      const next = nextType === 'school' ? getCurrentUser() : null;
      if (previous?.id !== next?.id || previous?.accountId !== next?.accountId || previous?.linkId !== next?.linkId) {
        navGuardRef.current = null;
        if (previous?.id) void clearCachedRostersForUser(previous.id, undefined, previous.accountId, previous.linkId);
      }
      displayedUser.current = next;
      setSessionType(nextType);
      setRestrictedAccess(nextAccess);
      setUser(next);
    };
    const handleAuthInvalid = () => {
      setSignOutNotice('Your session has expired or been revoked. Sign in again to continue.');
      refreshSession();
    };
    const handleStorage = (event: StorageEvent) => {
      if (isAuthStorageEvent(event)) refreshSession();
    };
    window.addEventListener('auth-invalid', handleAuthInvalid);
    window.addEventListener('storage', handleStorage);

    // Verify session on startup if a school session exists; enforce bounded offline validity when offline
    if (getSessionType() === 'school' && getCurrentUser()) {
      const token = getAuthToken();
      if (navigator.onLine) {
        api.getMe().then((res) => {
          if (res.user && token === getAuthToken() && !signingOut.current) {
            markOnlineSessionVerified();
            displayedUser.current = res.user;
            setUser(res.user);
          }
        }).catch(() => {
          // Keep local user only if within bounded offline validity when network fails
          if (!isOfflineSessionWithinValidity()) {
            invalidateAuthSession(token);
          }
        });
      } else if (!isOfflineSessionWithinValidity()) {
        invalidateAuthSession(token);
      }
    }

    return () => {
      window.removeEventListener('auth-invalid', handleAuthInvalid);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  useEffect(() => {
    const token = getAuthToken();
    const expiry = getAuthTokenExpiry(token);
    if (expiry === null) return;
    let timer: number;
    const checkExpiry = () => {
      window.clearTimeout(timer);
      if (getAuthToken() !== token) return;
      const remaining = expiry - Date.now();
      if (remaining <= 0) invalidateAuthSession(token);
      else timer = window.setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    };
    checkExpiry();
    document.addEventListener('visibilitychange', checkExpiry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkExpiry);
    };
  }, [user]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  };

  const handleLogout = async () => {
    if (signingOut.current) return;
    const token = getAuthToken();
    signingOut.current = true;
    setSignOutNotice('');
    if (user?.id) {
      try {
        const summary = await getUnsyncedWorkSummary(user.id, user.accountId, user.linkId);
        if (summary.hasUnsyncedWork) {
          const breakdown: string[] = [];
          if (summary.pending > 0) breakdown.push(`${summary.pending} pending sync`);
          if (summary.conflicted > 0) breakdown.push(`${summary.conflicted} conflict(s) awaiting resolution`);
          if (summary.rejected > 0) breakdown.push(`${summary.rejected} rejected record(s)`);
          if (summary.staleReviewRequired > 0) breakdown.push(`${summary.staleReviewRequired} aged record(s) requiring review (>7d)`);
          if (summary.syncing > 0) breakdown.push(`${summary.syncing} in-flight sync operation(s)`);
          if (summary.quarantined > 0) breakdown.push(`${summary.quarantined} quarantined legacy record(s)`);

          const proceed = window.confirm(
            `Notice: Unsynced attendance records are stored locally on this computer:\n\n` +
            breakdown.map((b) => ` • ${b}`).join('\n') +
            `\n\nTotal: ${summary.total} unsynced item(s).\n\n` +
            `These records are securely partitioned for account "${user.email || user.username}" and will be retained without data loss.\n` +
            `They will NOT sync to the school server until this linked account signs in again.\n\n` +
            `Do you wish to proceed with logout?`
          );
          if (!proceed) {
            signingOut.current = false;
            return;
          }
        }
      } catch (err) {
        console.warn('Error during logout offline cleanup:', err);
      }
    }
    try {
      if (token && token === getAuthToken()) {
        if (navigator.onLine) await api.logout(AbortSignal.timeout(5000));
        else setSignOutNotice('Signed out of this browser offline. Server sign-out could not be confirmed.');
      }
    } catch (err) {
      console.warn('Server sign-out could not be confirmed:', err);
      setSignOutNotice('Signed out of this browser. Server sign-out could not be confirmed.');
    }
    if (token === getAuthToken()) {
      clearAuthSession();
      displayedUser.current = null;
      navGuardRef.current = null;
      setSessionType(null);
      setRestrictedAccess(null);
      setUser(null);
      setCurrentTab('dashboard');
    }
    if (user?.id) await clearCachedRostersForUser(user.id, undefined, user.accountId, user.linkId);
    signingOut.current = false;
  };

  const handleForcePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setForcePassError(null);
    if (!forcePassCurrent) {
      setForcePassError('Enter the temporary password you used to sign in.');
      return;
    }
    if (forcePassNew.length < 8 || !/[a-zA-Z]/.test(forcePassNew) || !/[0-9]/.test(forcePassNew)) {
      setForcePassError('New password must be at least 8 characters and include both letters and numbers.');
      return;
    }
    if (forcePassNew !== forcePassConfirm) {
      setForcePassError('New passwords do not match.');
      return;
    }
    if (forcePassNew === forcePassCurrent) {
      setForcePassError('Please choose a new password different from your temporary credential.');
      return;
    }

    try {
      setForcePassSubmitting(true);
      const res = await api.changePassword({
        currentPassword: forcePassCurrent,
        newPassword: forcePassNew
      });
      const updatedUser = res.user || { ...user, mustChangePassword: false };
      if (res.token) {
        setAuthSession(res.token, updatedUser);
      } else {
        const tok = getAuthToken();
        if (tok) setAuthSession(tok, updatedUser);
      }
      displayedUser.current = updatedUser;
      setUser(updatedUser);
      setForcePassCurrent('');
      setForcePassNew('');
      setForcePassConfirm('');
    } catch (err: any) {
      setForcePassError(err.message || 'Failed to update password.');
    } finally {
      setForcePassSubmitting(false);
    }
  };

  if (sessionType === 'restricted' && restrictedAccess) {
    return (
      <AccessOnboarding
        initialAccess={restrictedAccess}
        onActivated={(activatedUser) => {
          displayedUser.current = activatedUser;
          setSignOutNotice('');
          setRestrictedAccess(null);
          setSessionType('school');
          setUser(activatedUser);
        }}
        onSwitchAccount={handleLogout}
      />
    );
  }

  if (!user) {
    return (
      <Login
        notice={signOutNotice}
        onLoginSuccess={(next) => {
          displayedUser.current = next;
          setSignOutNotice('');
          setRestrictedAccess(null);
          setSessionType('school');
          setUser(next);
        }}
        onRestrictedLogin={(access) => {
          displayedUser.current = null;
          setSignOutNotice('');
          setUser(null);
          setRestrictedAccess(access);
          setSessionType('restricted');
        }}
      />
    );
  }

  const getPageTitle = () => {
    switch (currentTab) {
      case 'dashboard': return 'School Operations Dashboard';
      case 'students': return 'Student Information Records';
      case 'staff':
      case 'teachers': return 'Staff Directory';
      case 'sections': return 'School Sections & Classroom Assignments';
      case 'attendance': return 'Daily Attendance Register';
      case 'mobile-attendance': return 'Mobile Sequential Student Roll-Call';
      case 'attendance-reports': return 'Attendance Reports & Registry';
      case 'classroom-status': return 'Live Classroom Status Monitoring';
      case 'mobile-classroom-status': return 'Section Head Walkthrough';
      case 'user-management': return 'User Management & Google Linking';
      case 'admin': return 'School Administration & Security';
      case 'settings': return 'School Settings & Configuration';
      case 'profile': return 'User Profile & Account Security';
      case 'audit': return 'System Audit Trail';
      default: return 'SkoolSys Management Portal';
    }
  };

  return (
    <ToastProvider key={`${user.id}:${user.accountId ?? 0}:${user.linkId ?? 0}`}>
      <div className="app-container">
        <Sidebar
          currentTab={currentTab}
          setCurrentTab={handleNavigate}
          user={user}
          onLogout={handleLogout}
          isOpen={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          theme={theme}
          toggleTheme={toggleTheme}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={toggleSidebarCollapsed}
        />

        <div className="main-wrapper">
          <OfflineBanner currentUser={user} />

          <Navbar
            onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
            title={getPageTitle()}
            currentTab={currentTab}
            onNavigate={handleNavigate}
            user={user}
            theme={theme}
            toggleTheme={toggleTheme}
          />

          <main className="page-container">
            <Suspense fallback={<PageContainer><LoadingState message="Loading module..." /></PageContainer>}>
            {currentTab === 'dashboard' && (
              <Dashboard onNavigate={handleNavigate} user={user} />
            )}
            {currentTab === 'students' && (
              <Students
                user={user}
                onNavigate={handleNavigate}
                registerNavGuard={(guard) => { navGuardRef.current = guard; }}
              />
            )}
            {(currentTab === 'staff' || currentTab === 'teachers') && (
              (isUserAdmin(user) || isUserSectionHead(user)) ? (
                <Teachers user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Access Restricted"
                    message="The Staff Directory is restricted to school administrators and sectional heads."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'sections' && (
              isUserAdmin(user) ? (
                <AdminSettings initialTab="sections" user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="School sections and organizational structure management are restricted to authorized school administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'attendance' && (
              <Attendance
                key="attendance"
                user={user}
                onNavigate={handleNavigate}
                registerNavGuard={(guard) => { navGuardRef.current = guard; }}
              />
            )}
            {currentTab === 'mobile-attendance' && (
              <Attendance
                key="mobile-attendance"
                user={user}
                initialDisplayMode="card"
                onNavigate={handleNavigate}
                registerNavGuard={(guard) => { navGuardRef.current = guard; }}
              />
            )}
            {currentTab === 'attendance-reports' && (
              <AttendanceReports user={user} />
            )}
            {currentTab === 'classroom-status' && (
              (isUserAdmin(user) || isUserSectionHead(user)) ? (
                <ClassroomStatusMonitoring user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Access Restricted"
                    message="Classroom Status Monitoring is restricted to Sectional Heads and School Administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'mobile-classroom-status' && (
              isUserSectionHead(user) ? (
                <MobileClassroomStatus user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Section Head Access Restricted"
                    message="You do not currently have assigned school sections. The Section Walkthrough tool is restricted to assigned Section Heads and the Principal."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'user-management' && (
              isUserAdmin(user) ? (
                <UserManagement user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="Google access verification and account linking are restricted to authorized school administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'admin' && (
              isUserAdmin(user) ? (
                <AdminSettings initialTab="sections" user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="User role management and school administration are restricted to authorized school administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'admin-backup' && (
              isUserAdmin(user) ? (
                <AdminSettings initialTab="backup" user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="Daily and Master backup management is restricted to school administrators and super admins."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'admin-rollover' && (
              isUserAdmin(user) ? (
                <AdminSettings initialTab="rollover" user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="Academic year rollover is restricted to school administrators and super admins."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'settings' && (
              isUserAdmin(user) ? (
                <SchoolSettings user={user} onNavigate={handleNavigate} />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="Institutional school settings, Ministry of Education metadata, and daily timetable schedules are restricted to authorized school administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            {currentTab === 'profile' && (
              <UserProfile user={user} onUpdateUser={setUser} onNavigate={handleNavigate} />
            )}
            {currentTab === 'audit' && (
              isUserAdmin(user) ? (
                <AuditLogs />
              ) : (
                <PageContainer>
                  <ErrorState
                    title="Administrative Access Required"
                    message="System audit logs are restricted to authorized school administrators."
                    onRetry={() => handleNavigate('dashboard')}
                    retryLabel="Return to Dashboard"
                  />
                </PageContainer>
              )
            )}
            </Suspense>
          </main>

          <Modal
            opened={Boolean(user?.mustChangePassword)}
            onClose={() => {}}
            withCloseButton={false}
            closeOnClickOutside={false}
            closeOnEscape={false}
            centered
            title={
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
                <KeyRound size={18} color="#1e40af" />
                <span>Password Change Required</span>
              </div>
            }
          >
            <form onSubmit={handleForcePasswordSubmit}>
              <Stack gap="sm">
                <Alert icon={<AlertTriangle size={16} />} color="amber" variant="light">
                  <Text size="xs">
                    You signed in with an administrator-issued temporary password. You must set a personal password before accessing school records.
                  </Text>
                </Alert>
                {forcePassError && (
                  <Alert color="red" variant="light">
                    <Text size="xs">{forcePassError}</Text>
                  </Alert>
                )}
                <PasswordInput
                  label="Temporary Password"
                  placeholder="Enter temporary password"
                  required
                  value={forcePassCurrent}
                  onChange={(e) => setForcePassCurrent(e.currentTarget.value)}
                />
                <PasswordInput
                  label="New Password"
                  placeholder="Minimum 8 chars with letters & numbers"
                  required
                  value={forcePassNew}
                  onChange={(e) => setForcePassNew(e.currentTarget.value)}
                />
                <PasswordInput
                  label="Confirm New Password"
                  placeholder="Repeat new password"
                  required
                  value={forcePassConfirm}
                  onChange={(e) => setForcePassConfirm(e.currentTarget.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8 }}>
                  <Button variant="subtle" color="gray" onClick={handleLogout} type="button">
                    Sign Out
                  </Button>
                  <Button type="submit" color="refinedBlue" loading={forcePassSubmitting}>
                    Update Password & Continue
                  </Button>
                </div>
              </Stack>
            </form>
          </Modal>

          <MobileBottomNav
            currentTab={currentTab}
            onNavigate={handleNavigate}
            onOpenMore={() => setSidebarOpen(true)}
            user={user}
          />
        </div>
      </div>
    </ToastProvider>
  );
}

export default App;
