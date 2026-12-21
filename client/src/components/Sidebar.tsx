import React, { useEffect } from 'react';
import {
  LayoutDashboard,
  Users,
  CalendarCheck,
  FileSpreadsheet,
  ShieldCheck,
  History,
  LogOut,
  X,
  ChevronLeft,
  ChevronRight,
  Activity,
  Settings,
  UserCircle,
  UserCheck
} from 'lucide-react';
import { Tooltip } from '@mantine/core';
import { isUserClassTeacher, isUserAdmin, isUserSectionHead, getRoleDisplayLabel } from '../utils/authUtils';
import './sidebar.css';

interface SidebarProps {
  currentTab: string;
  setCurrentTab: (tab: string) => void;
  user: any;
  onLogout: () => void;
  isOpen: boolean;
  onClose: () => void;
  theme?: 'light' | 'dark';
  toggleTheme?: () => void;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  setCurrentTab,
  user,
  onLogout,
  isOpen,
  onClose,
  isCollapsed = false,
  onToggleCollapse
}) => {
  const isAdmin = isUserAdmin(user);
  const isSectionHead = isUserSectionHead(user);
  const isClassTeacher = isUserClassTeacher(user);

  // Handle Escape key to close mobile drawer
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const handleNav = (tab: string) => {
    setCurrentTab(tab);
    if (window.innerWidth < 1024) {
      onClose();
    }
  };

  const navClass = (tab: string) => `nav-item ${currentTab === tab ? 'active' : ''}`;

  const cleanFullName = user?.full_name?.replace(/^DEMO ONLY:\s*/i, '').replace(/\s*\([^)]*\)/g, '').trim() || 'Faculty Member';
  const userInitial = cleanFullName.charAt(0)?.toUpperCase() || 'U';
  const authorizations = user?.authorizations || [];
  const roleDisplay = authorizations.some((entry: any) => entry.auth_role === 'principal')
    ? 'Principal'
    : authorizations.some((entry: any) => entry.auth_role === 'vice_principal_academic')
      ? 'Vice Principal Academic'
      : getRoleDisplayLabel(user?.role);

  return (
    <>
      {isOpen && (
        <div
          onClick={onClose}
          aria-label="Close sidebar overlay"
          className="sidebar-backdrop"
        />
      )}

      <aside
        id="app-sidebar"
        className={`sidebar ${isCollapsed ? 'sidebar--collapsed' : ''} ${isOpen ? 'open' : ''}`}
        aria-label="Main Navigation"
      >
        {/* Brand Header */}
        <div className="sidebar-header">
          <div className="brand-wrapper" title="Kattankudy Central College">
            <div className="brand-logo-container">
              <img
                src="/kcc-logo.png"
                alt="Kattankudy Central College Emblem"
                className="brand-logo-img"
              />
            </div>
            <div className="brand-info">
              <h2>Kattankudy Central College</h2>
              <p>National School</p>
            </div>
          </div>

          {/* Desktop Collapse Toggle */}
          {onToggleCollapse && (
            <Tooltip
              label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              position="right"
              withArrow
              disabled={isOpen}
            >
              <button
                type="button"
                onClick={onToggleCollapse}
                className="sidebar-collapse-toggle"
                aria-expanded={!isCollapsed}
                aria-controls="app-sidebar"
                aria-label={isCollapsed ? 'Expand navigation sidebar' : 'Collapse navigation sidebar'}
              >
                {isCollapsed ? (
                  <ChevronRight size={16} strokeWidth={2.2} />
                ) : (
                  <ChevronLeft size={16} strokeWidth={2.2} />
                )}
              </button>
            </Tooltip>
          )}

          {/* Mobile Close Button */}
          {isOpen && (
            <button
              type="button"
              onClick={onClose}
              className="btn btn-secondary btn-icon sidebar-mobile-close"
              aria-label="Close navigation"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Primary Navigation Links */}
        <nav className="nav-links" aria-label="Primary Navigation">
          {/* SECTION 1: OVERVIEW */}
          <div className="nav-section-title">Overview</div>

          <button
            type="button"
            className={navClass('dashboard')}
            onClick={() => handleNav('dashboard')}
            aria-current={currentTab === 'dashboard' ? 'page' : undefined}
            data-tooltip="Dashboard"
            title={isCollapsed ? 'Dashboard' : undefined}
          >
            <LayoutDashboard size={18} aria-hidden="true" />
            <span className="nav-item-label">Dashboard</span>
          </button>

          {/* SECTION 2: OPERATIONS */}
          <div className="nav-section-title">Operations</div>

          {(isAdmin || isSectionHead) && (
            <button
              type="button"
              className={navClass('classroom-status')}
              onClick={() => handleNav('classroom-status')}
              aria-current={currentTab === 'classroom-status' ? 'page' : undefined}
              data-tooltip="Classroom Status"
              title={isCollapsed ? 'Classroom Status' : undefined}
            >
              <Activity size={18} aria-hidden="true" />
              <span className="nav-item-label">Classroom Status</span>
            </button>
          )}

          {(isAdmin || isClassTeacher) && (
            <button
              type="button"
              className={navClass('attendance')}
              onClick={() => handleNav('attendance')}
              aria-current={currentTab === 'attendance' || currentTab === 'mobile-attendance' ? 'page' : undefined}
              data-tooltip="Daily Attendance"
              title={isCollapsed ? 'Daily Attendance' : undefined}
            >
              <CalendarCheck size={18} aria-hidden="true" />
              <span className="nav-item-label">Daily Attendance</span>
            </button>
          )}

          <button
            type="button"
            className={navClass('attendance-reports')}
            onClick={() => handleNav('attendance-reports')}
            aria-current={currentTab === 'attendance-reports' ? 'page' : undefined}
            data-tooltip="Attendance Reports"
            title={isCollapsed ? 'Attendance Reports' : undefined}
          >
            <FileSpreadsheet size={18} aria-hidden="true" />
            <span className="nav-item-label">Attendance Reports</span>
          </button>

          {/* SECTION 3: SCHOOL RECORDS */}
          <div className="nav-section-title">School Records</div>

          <button
            type="button"
            className={navClass('students')}
            onClick={() => handleNav('students')}
            aria-current={currentTab === 'students' ? 'page' : undefined}
            data-tooltip="Student Records"
            title={isCollapsed ? 'Student Records' : undefined}
          >
            <Users size={18} aria-hidden="true" />
            <span className="nav-item-label">Students</span>
          </button>

          {(isAdmin || isSectionHead) && (
            <button
              type="button"
              className={`nav-item ${currentTab === 'staff' || currentTab === 'teachers' ? 'active' : ''}`}
              onClick={() => handleNav('staff')}
              aria-current={currentTab === 'staff' || currentTab === 'teachers' ? 'page' : undefined}
              data-tooltip="Staff Directory"
              title={isCollapsed ? 'Staff Directory' : undefined}
            >
              <Users size={18} aria-hidden="true" />
              <span className="nav-item-label">Staff</span>
            </button>
          )}

          {/* SECTION 4: ADMINISTRATION (Admin Only) */}
          {isAdmin && (
            <>
              <div className="nav-section-title">Administration</div>

              <button
                type="button"
                className={navClass('settings')}
                onClick={() => handleNav('settings')}
                aria-current={currentTab === 'settings' ? 'page' : undefined}
                data-tooltip="School Settings"
                title={isCollapsed ? 'School Settings' : undefined}
              >
                <Settings size={18} aria-hidden="true" />
                <span className="nav-item-label">School Settings</span>
              </button>

              <button
                type="button"
                className={navClass('user-management')}
                onClick={() => handleNav('user-management')}
                aria-current={currentTab === 'user-management' ? 'page' : undefined}
                data-tooltip="User Management"
                title={isCollapsed ? 'User Management' : undefined}
              >
                <UserCheck size={18} aria-hidden="true" />
                <span className="nav-item-label">User Management</span>
              </button>

              <button
                type="button"
                className={navClass('admin')}
                onClick={() => handleNav('admin')}
                aria-current={currentTab === 'admin' ? 'page' : undefined}
                data-tooltip="School Administration"
                title={isCollapsed ? 'School Administration' : undefined}
              >
                <ShieldCheck size={18} aria-hidden="true" />
                <span className="nav-item-label">School Administration</span>
              </button>

              <button
                type="button"
                className={navClass('audit')}
                onClick={() => handleNav('audit')}
                aria-current={currentTab === 'audit' ? 'page' : undefined}
                data-tooltip="Activity Logs"
                title={isCollapsed ? 'Activity Logs' : undefined}
              >
                <History size={18} aria-hidden="true" />
                <span className="nav-item-label">Activity Logs</span>
              </button>
            </>
          )}

          {/* SECTION 5: PERSONAL ACCOUNT */}
          <div className="nav-section-title">Account</div>

          <button
            type="button"
            className={navClass('profile')}
            onClick={() => handleNav('profile')}
            aria-current={currentTab === 'profile' ? 'page' : undefined}
            data-tooltip="My Profile"
            title={isCollapsed ? 'My Profile' : undefined}
          >
            <UserCircle size={18} aria-hidden="true" />
            <span className="nav-item-label">My Profile</span>
          </button>
        </nav>

        {/* User Profile & Sign Out Footer */}
        <div className="sidebar-footer">
          <div
            className={`user-snippet ${currentTab === 'profile' ? 'user-snippet--active' : ''}`}
            onClick={() => handleNav('profile')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                handleNav('profile');
              }
            }}
            aria-label="View user profile & settings"
            title="View personal profile and security settings"
          >
            <Tooltip
              label={`Profile: ${cleanFullName} (${roleDisplay})`}
              position="right"
              disabled={!isCollapsed}
              withArrow
            >
              <div
                className="user-avatar"
                title={`${cleanFullName} (${roleDisplay})`}
              >
                {userInitial}
              </div>
            </Tooltip>

            <div className="user-details">
              <div className="user-name" title={cleanFullName}>
                {cleanFullName}
              </div>
              <span className="user-role-badge">
                {roleDisplay}
              </span>
            </div>
          </div>

          <div className="sidebar-actions-row">
            <Tooltip
              label="Sign Out"
              position="right"
              disabled={!isCollapsed}
              withArrow
            >
              <button
                type="button"
                onClick={onLogout}
                className="btn btn-secondary btn-sm sidebar-logout-btn"
                title="Sign Out"
                aria-label="Sign Out"
                data-tooltip="Sign Out"
              >
                <LogOut size={16} />
                <span className="sidebar-logout-text">Sign Out</span>
              </button>
            </Tooltip>
          </div>
        </div>
      </aside>
    </>
  );
};

export default Sidebar;
