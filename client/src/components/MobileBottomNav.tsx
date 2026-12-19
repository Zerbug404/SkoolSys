import React from 'react';
import {
  LayoutDashboard,
  Users,
  CalendarCheck,
  Activity,
  FileSpreadsheet,
  Menu
} from 'lucide-react';
import './mobileBottomNav.css';
import { isUserSectionHead, isUserClassTeacher } from '../utils/authUtils';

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
  const isSectionHead = isUserSectionHead(user);
  const isClassTeacher = isUserClassTeacher(user);
  const attendanceTarget = isClassTeacher ? 'mobile-attendance' : 'attendance-reports';
  const isAttendanceActive = currentTab === 'attendance' || currentTab === 'mobile-attendance' || currentTab === 'attendance-reports';
  const statusTarget = isSectionHead ? 'mobile-classroom-status' : 'classroom-status';
  const isStatusActive = currentTab === 'classroom-status' || currentTab === 'mobile-classroom-status';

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

      <button
        type="button"
        className={`mobile-nav-btn ${currentTab === 'students' ? 'active' : ''}`}
        onClick={() => onNavigate('students')}
        aria-current={currentTab === 'students' ? 'page' : undefined}
      >
        <Users size={20} aria-hidden="true" />
        <span>Students</span>
      </button>

      <button
        type="button"
        className={`mobile-nav-btn ${isAttendanceActive ? 'active' : ''}`}
        onClick={() => onNavigate(attendanceTarget)}
        aria-current={isAttendanceActive ? 'page' : undefined}
      >
        <CalendarCheck size={20} aria-hidden="true" />
        <span>Register</span>
      </button>

      {isSectionHead ? (
        <button
          type="button"
          className={`mobile-nav-btn ${isStatusActive ? 'active' : ''}`}
          onClick={() => onNavigate(statusTarget)}
          aria-current={isStatusActive ? 'page' : undefined}
        >
          <Activity size={20} aria-hidden="true" />
          <span>Live Status</span>
        </button>
      ) : (
        <button
          type="button"
          className={`mobile-nav-btn ${currentTab === 'attendance-reports' ? 'active' : ''}`}
          onClick={() => onNavigate('attendance-reports')}
          aria-current={currentTab === 'attendance-reports' ? 'page' : undefined}
        >
          <FileSpreadsheet size={20} aria-hidden="true" />
          <span>Reports</span>
        </button>
      )}

      <button
        type="button"
        className={`mobile-nav-btn ${['admin', 'settings', 'audit', 'staff', 'teachers', 'sections', 'profile'].includes(currentTab) ? 'active' : ''}`}
        onClick={onOpenMore}
        aria-label="More navigation options"
      >
        <Menu size={20} aria-hidden="true" />
        <span>More</span>
      </button>
    </nav>
  );
};
