import React from 'react';
import {
  LayoutDashboard,
  Users,
  CalendarCheck,
  Activity,
  FileSpreadsheet,
  Menu,
  UserCircle
} from 'lucide-react';
import './mobileBottomNav.css';
import { isUserAdmin, isUserSectionHead } from '../utils/authUtils';

interface MobileBottomNavProps {
  currentTab: string;
  onNavigate: (tab: string) => void;
  onOpenMore: () => void;
  user: any;
}

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  currentTab,
  onNavigate,
  onOpenMore,
  user
}) => {
  const isAdmin = isUserAdmin(user);
  const isSectionHead = isUserSectionHead(user);
  const hasHomeroom = Array.isArray(user?.classTeacherClassIds) && user.classTeacherClassIds.length > 0;

  const isAttendanceActive = currentTab === 'attendance' || currentTab === 'mobile-attendance';
  const isReportsActive = currentTab === 'attendance-reports';
  const isStatusActive = currentTab === 'classroom-status' || currentTab === 'mobile-classroom-status';

  const registerTarget = isAdmin && !hasHomeroom ? 'attendance' : 'mobile-attendance';
  const showRegisterTab = isAdmin || hasHomeroom;

  const moreActiveTabs = isSectionHead
    ? ['students', 'staff', 'teachers', 'profile', 'admin', 'settings', 'audit', 'sections', 'user-management']
    : ['admin', 'settings', 'audit', 'staff', 'teachers', 'sections', 'user-management', 'profile'];

  return (
    <nav className="mobile-bottom-nav" aria-label="Mobile Navigation">
      <button
        type="button"
        className={`mobile-nav-btn ${currentTab === 'dashboard' ? 'active' : ''}`}
        onClick={() => onNavigate('dashboard')}
        aria-current={currentTab === 'dashboard' ? 'page' : undefined}
      >
        <LayoutDashboard size={20} aria-hidden="true" />
        <span>Home</span>
      </button>

      {isSectionHead ? (
        <>
          <button
            type="button"
            className={`mobile-nav-btn ${isStatusActive ? 'active' : ''}`}
            onClick={() => onNavigate('mobile-classroom-status')}
            aria-current={isStatusActive ? 'page' : undefined}
          >
            <Activity size={20} aria-hidden="true" />
            <span>Live Status</span>
          </button>

          {showRegisterTab ? (
            <button
              type="button"
              className={`mobile-nav-btn ${isAttendanceActive ? 'active' : ''}`}
              onClick={() => onNavigate(registerTarget)}
              aria-current={isAttendanceActive ? 'page' : undefined}
            >
              <CalendarCheck size={20} aria-hidden="true" />
              <span>Register</span>
            </button>
          ) : (
            <button
              type="button"
              className={`mobile-nav-btn ${currentTab === 'staff' || currentTab === 'teachers' ? 'active' : ''}`}
              onClick={() => onNavigate('staff')}
              aria-current={currentTab === 'staff' || currentTab === 'teachers' ? 'page' : undefined}
            >
              <Users size={20} aria-hidden="true" />
              <span>Staff</span>
            </button>
          )}

          <button
            type="button"
            className={`mobile-nav-btn ${isReportsActive ? 'active' : ''}`}
            onClick={() => onNavigate('attendance-reports')}
            aria-current={isReportsActive ? 'page' : undefined}
          >
            <FileSpreadsheet size={20} aria-hidden="true" />
            <span>Reports</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className={`mobile-nav-btn ${currentTab === 'students' ? 'active' : ''}`}
            onClick={() => onNavigate('students')}
            aria-current={currentTab === 'students' ? 'page' : undefined}
          >
            <Users size={20} aria-hidden="true" />
            <span>Students</span>
          </button>

          {showRegisterTab ? (
            <button
              type="button"
              className={`mobile-nav-btn ${isAttendanceActive ? 'active' : ''}`}
              onClick={() => onNavigate(registerTarget)}
              aria-current={isAttendanceActive ? 'page' : undefined}
            >
              <CalendarCheck size={20} aria-hidden="true" />
              <span>Register</span>
            </button>
          ) : (
            <button
              type="button"
              className={`mobile-nav-btn ${currentTab === 'profile' ? 'active' : ''}`}
              onClick={() => onNavigate('profile')}
              aria-current={currentTab === 'profile' ? 'page' : undefined}
            >
              <UserCircle size={20} aria-hidden="true" />
              <span>Profile</span>
            </button>
          )}

          <button
            type="button"
            className={`mobile-nav-btn ${isReportsActive ? 'active' : ''}`}
            onClick={() => onNavigate('attendance-reports')}
            aria-current={isReportsActive ? 'page' : undefined}
          >
            <FileSpreadsheet size={20} aria-hidden="true" />
            <span>Reports</span>
          </button>
        </>
      )}

      <button
        type="button"
        className={`mobile-nav-btn ${moreActiveTabs.includes(currentTab) && (isSectionHead || (!showRegisterTab && currentTab !== 'profile') || showRegisterTab) ? 'active' : ''}`}
        onClick={onOpenMore}
        aria-label="More navigation options"
      >
        <Menu size={20} aria-hidden="true" />
        <span>More</span>
      </button>
    </nav>
  );
};
