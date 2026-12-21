import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import bcrypt from 'bcryptjs';
import { runMigration011 } from '../../src/db/migrations/011_google_auth_and_staff_linking.js';

export interface TestFixtureData {
  dbPath: string;
  superAdminUser: { id: number; username: string; email: string; password: string };
  adminUser: { id: number; username: string; password: string };
  classTeacher: { id: number; username: string; password: string; classId: number };
  subjectTeacher: { id: number; username: string; password: string; classId: number; subjectId: number };
  deactivatedUser: { id: number; username: string; password: string };
  testClassA: { id: number; name: string };
  testClassB: { id: number; name: string };
  testSubjectMath: { id: number; code: string; name: string };
  studentA: { id: number; admissionNo: string; name: string; classId: number };
  studentB: { id: number; admissionNo: string; name: string; classId: number };
}

/**
 * Creates an isolated, synthetic SQLite database strictly in a temporary folder.
 * NEVER accesses or modifies any existing production or development database.
 */
export function setupIsolatedTestDb(options?: { schemaVersion?: 10 | 11 }): TestFixtureData {
  const tempDir = os.tmpdir();
  const dbName = `skoolsys_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`;
  const dbPath = path.join(tempDir, dbName);

  const testDb = new DatabaseSync(dbPath);
  testDb.exec('PRAGMA journal_mode = WAL;');
  testDb.exec('PRAGMA foreign_keys = ON;');

  // Initialize schema
  testDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('super_admin', 'admin', 'section_head', 'teacher')),
      is_active INTEGER DEFAULT 1,
      account_status TEXT NOT NULL DEFAULT 'verified'
        CHECK(account_status IN ('pending_verification', 'verified', 'rejected', 'suspended')),
      verified_by_user_id INTEGER REFERENCES users(id),
      verified_at TEXT,
      rejected_by_user_id INTEGER REFERENCES users(id),
      rejected_at TEXT,
      rejection_reason TEXT,
      suspended_by_user_id INTEGER REFERENCES users(id),
      suspended_at TEXT,
      suspension_reason TEXT,
      must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
      last_login_at TEXT,
      password_changed_at TEXT,
      email_updated_at TEXT,
      token_version INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE staff_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      staff_id TEXT NOT NULL UNIQUE,
      phone_number TEXT,
      description TEXT,
      designation TEXT,
      qualifications TEXT,
      joined_date TEXT,
      date_of_birth TEXT,
      address TEXT,
      emergency_contact_name TEXT,
      emergency_contact_phone TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE assignment_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      staff_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id INTEGER,
      target_label TEXT,
      changed_by_user_id INTEGER REFERENCES users(id),
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE academic_years (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      is_current INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      grade_range TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS section_head_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section_id INTEGER NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now')),
      assigned_at TEXT DEFAULT (datetime('now')),
      UNIQUE(section_id, user_id)
    );

    CREATE TABLE classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grade INTEGER NOT NULL CHECK(grade >= 6 AND grade <= 13),
      name TEXT NOT NULL,
      academic_year_id INTEGER REFERENCES academic_years(id),
      class_teacher_id INTEGER REFERENCES users(id),
      section_id INTEGER REFERENCES sections(id) ON DELETE SET NULL
    );

    CREATE TABLE subjects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'Core',
      grade_level TEXT NOT NULL
    );

    CREATE TABLE class_subjects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
      UNIQUE(class_id, subject_id)
    );

    CREATE TABLE teacher_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      subject_id INTEGER REFERENCES subjects(id) ON DELETE CASCADE,
      assignment_type TEXT NOT NULL CHECK(assignment_type IN ('class_teacher', 'subject_teacher')),
      academic_year_id INTEGER REFERENCES academic_years(id)
    );

    CREATE TABLE students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_no TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      name_with_initials TEXT,
      calling_name TEXT NOT NULL,
      dob TEXT NOT NULL,
      gender TEXT NOT NULL CHECK(gender IN ('Male', 'Female', 'Other')),
      address TEXT,
      guardian_name TEXT NOT NULL,
      guardian_relation TEXT NOT NULL,
      guardian_occupation TEXT,
      guardian_phone TEXT NOT NULL,
      guardian_phone_2 TEXT,
      guardian_email TEXT,
      guardian_nic TEXT,
      emergency_contact TEXT,
      status TEXT DEFAULT 'Active' CHECK(status IN ('Active', 'Transferred', 'Graduated', 'Suspended')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      academic_year_id INTEGER NOT NULL REFERENCES academic_years(id),
      roll_number INTEGER,
      status TEXT DEFAULT 'enrolled' CHECK(status IN ('enrolled', 'transferred', 'promoted')),
      UNIQUE(student_id, academic_year_id)
    );

    CREATE TABLE attendance_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      academic_year_id INTEGER REFERENCES academic_years(id),
      taken_by_user_id INTEGER REFERENCES users(id),
      status TEXT DEFAULT 'submitted' CHECK(status IN ('draft', 'submitted')),
      notes TEXT,
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(class_id, date)
    );

    CREATE TABLE IF NOT EXISTS attendance_sync_receipts (
      client_mutation_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      class_id INTEGER NOT NULL REFERENCES classes(id),
      date TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      resulting_revision INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('applied', 'replayed')),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE attendance_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('present', 'absent', 'late', 'excused')),
      remarks TEXT,
      synced_at TEXT DEFAULT (datetime('now')),
      UNIQUE(session_id, student_id)
    );

    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      username TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details TEXT,
      ip_address TEXT,
      timestamp TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS school_periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_number INTEGER NOT NULL UNIQUE CHECK(period_number >= 1 AND period_number <= 9),
      name TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      is_active INTEGER DEFAULT 1 CHECK(is_active IN (0, 1)),
      sort_order INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS timetable_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS classroom_period_statuses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      school_date TEXT NOT NULL,
      period_number INTEGER NOT NULL CHECK(period_number >= 1 AND period_number <= 9),
      status TEXT NOT NULL CHECK(status IN ('teaching', 'not_teaching', 'other_activity')),
      substitute_teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      activity_note TEXT,
      recorded_by_user_id INTEGER NOT NULL REFERENCES users(id),
      revision INTEGER DEFAULT 1 CHECK(revision >= 1),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(class_id, school_date, period_number)
    );

    CREATE TABLE IF NOT EXISTS school_information (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      school_name_en TEXT NOT NULL,
      school_name_ta TEXT,
      school_name_si TEXT,
      secondary_title TEXT,
      census_no TEXT NOT NULL,
      school_type TEXT NOT NULL,
      address_line1 TEXT NOT NULL,
      address_line2 TEXT,
      district TEXT NOT NULL,
      province TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Sri Lanka',
      postal_code TEXT,
      zone TEXT NOT NULL,
      division TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      principal_name TEXT NOT NULL,
      principal_notes TEXT,
      founded_year INTEGER,
      student_category TEXT DEFAULT 'Boys',
      medium TEXT DEFAULT 'Tamil / English',
      supported_grades TEXT DEFAULT 'Grades 6–13',
      emblem_status TEXT DEFAULT 'verified',
      updated_at TEXT DEFAULT (datetime('now')),
      updated_by_user_id INTEGER REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS school_daily_period_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day_of_week TEXT NOT NULL CHECK(day_of_week IN ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')),
      period_number INTEGER NOT NULL CHECK(period_number >= 1 AND period_number <= 12),
      name TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      period_type TEXT NOT NULL DEFAULT 'teaching' CHECK(period_type IN ('assembly', 'teaching', 'interval', 'prayer', 'extra_curricular', 'other')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
      sort_order INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(day_of_week, period_number)
    );
  `);

  // Seed strictly synthetic test fixtures
  testDb.exec(`
    INSERT INTO academic_years (name, start_date, end_date, is_current)
    VALUES ('2026-TEST', '2026-01-01', '2026-12-31', 1);
  `);
  const yearId = 1;

  const salt = bcrypt.genSaltSync(8); // Fast salt for tests
  const superAdminPass = 'SuperAdminTest123!';
  const adminPass = 'AdminTest123!';
  const teacherPass = 'TeacherTest123!';
  const deactPass = 'DeactTest123!';

  const insertUser = testDb.prepare(`
    INSERT INTO users (username, email, password_hash, full_name, role, is_active, account_status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const superAdminRes = insertUser.run('synth_super_admin', 'synth_superadmin@test.local', bcrypt.hashSync(superAdminPass, salt), 'Synthetic Super Admin', 'super_admin', 1, 'verified');
  const adminRes = insertUser.run('synth_admin', 'synth_admin@test.local', bcrypt.hashSync(adminPass, salt), 'Synthetic Admin', 'admin', 1, 'verified');
  const classTeacherRes = insertUser.run('synth_class_teacher', 'synth_ct@test.local', bcrypt.hashSync(teacherPass, salt), 'Synthetic Class Teacher', 'teacher', 1, 'verified');
  const subjectTeacherRes = insertUser.run('synth_subject_teacher', 'synth_st@test.local', bcrypt.hashSync(teacherPass, salt), 'Synthetic Subject Teacher', 'teacher', 1, 'verified');
  const deactivatedRes = insertUser.run('synth_deactivated', 'synth_deact@test.local', bcrypt.hashSync(deactPass, salt), 'Synthetic Deactivated', 'teacher', 0, 'suspended');

  const superAdminId = Number(superAdminRes.lastInsertRowid);
  const adminId = Number(adminRes.lastInsertRowid);
  const classTeacherId = Number(classTeacherRes.lastInsertRowid);
  const subjectTeacherId = Number(subjectTeacherRes.lastInsertRowid);
  const deactivatedId = Number(deactivatedRes.lastInsertRowid);

  const insertProfile = testDb.prepare(`
    INSERT INTO staff_profiles (user_id, staff_id, phone_number, description)
    VALUES (?, ?, ?, ?)
  `);
  insertProfile.run(adminId, 'SYNTH-ADM', '+94 77 000 0001', 'Synthetic Principal');
  insertProfile.run(classTeacherId, 'SYNTH-CT', '+94 77 000 0002', 'Synthetic Class Teacher');
  insertProfile.run(subjectTeacherId, 'SYNTH-ST', '+94 77 000 0003', 'Synthetic Subject Teacher');
  insertProfile.run(deactivatedId, 'SYNTH-DEA', '+94 77 000 0004', 'Synthetic Deactivated Teacher');

  // Classes
  const insertClass = testDb.prepare(`
    INSERT INTO classes (grade, name, academic_year_id, class_teacher_id)
    VALUES (?, ?, ?, ?)
  `);
  const classARes = insertClass.run(8, 'Grade 8-A Test', yearId, classTeacherId);
  const classBRes = insertClass.run(8, 'Grade 8-B Test', yearId, null);
  const classAId = Number(classARes.lastInsertRowid);
  const classBId = Number(classBRes.lastInsertRowid);

  // Subjects
  const insertSubject = testDb.prepare(`
    INSERT INTO subjects (code, name, category, grade_level)
    VALUES (?, ?, ?, ?)
  `);
  const subRes = insertSubject.run('MATH-TEST', 'Mathematics Test', 'Core', '8');
  const subjectId = Number(subRes.lastInsertRowid);

  testDb.prepare(`INSERT INTO class_subjects (class_id, subject_id) VALUES (?, ?)`).run(classAId, subjectId);
  testDb.prepare(`INSERT INTO class_subjects (class_id, subject_id) VALUES (?, ?)`).run(classBId, subjectId);

  // Teacher Assignments
  testDb.prepare(`
    INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(classTeacherId, classAId, null, 'class_teacher', yearId);

  testDb.prepare(`
    INSERT INTO teacher_assignments (teacher_id, class_id, subject_id, assignment_type, academic_year_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(subjectTeacherId, classAId, subjectId, 'subject_teacher', yearId);

  // Synthetic Students
  const insertStudent = testDb.prepare(`
    INSERT INTO students (admission_no, full_name, calling_name, dob, gender, address, guardian_name, guardian_relation, guardian_phone, status)
    VALUES (?, ?, ?, '2012-01-01', 'Male', '123 Test St', 'Synthetic Guardian', 'Father', '0770000000', 'Active')
  `);
  const stuARes = insertStudent.run('SYNTH-001', 'Synthetic Student Alpha', 'Alpha');
  const stuBRes = insertStudent.run('SYNTH-002', 'Synthetic Student Beta', 'Beta');
  const stuAId = Number(stuARes.lastInsertRowid);
  const stuBId = Number(stuBRes.lastInsertRowid);

  // Enrollments
  testDb.prepare(`
    INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status)
    VALUES (?, ?, ?, ?, 'enrolled')
  `).run(stuAId, classAId, yearId, 1);

  testDb.prepare(`
    INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status)
    VALUES (?, ?, ?, ?, 'enrolled')
  `).run(stuBId, classBId, yearId, 2);

  // Subject Enrollments & Academic Authorizations (synthetic test compatibility)
  testDb.exec(`
    CREATE TABLE IF NOT EXISTS academic_terms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
      term_number INTEGER NOT NULL CHECK(term_number IN (1, 2, 3)),
      name TEXT NOT NULL,
      start_date TEXT,
      end_date TEXT,
      is_verified INTEGER NOT NULL DEFAULT 0 CHECK(is_verified IN (0, 1)),
      UNIQUE(academic_year_id, term_number)
    );

    CREATE TABLE IF NOT EXISTS academic_staff_authorizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
      auth_role TEXT NOT NULL CHECK(auth_role IN (
        'principal',
        'vice_principal_academic',
        'section_head'
      )),
      grade_band TEXT NOT NULL CHECK(grade_band IN ('junior_6_9', 'ol_10_11', 'al_12_13', 'all')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
      granted_by_user_id INTEGER NOT NULL REFERENCES users(id),
      granted_at TEXT DEFAULT (datetime('now')),
      revoked_by_user_id INTEGER REFERENCES users(id),
      revoked_at TEXT,
      revocation_reason TEXT,
      UNIQUE(user_id, academic_year_id, auth_role, grade_band)
    );

    CREATE TABLE IF NOT EXISTS student_subject_enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
      class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
      enrollment_status TEXT NOT NULL DEFAULT 'confirmed' CHECK(enrollment_status IN (
        'confirmed',
        'provisional_unverified',
        'dropped',
        'transferred'
      )),
      enrollment_category TEXT NOT NULL DEFAULT 'core_compulsory',
      created_at TEXT DEFAULT (datetime('now')),
      verified_by_user_id INTEGER REFERENCES users(id),
      verified_at TEXT DEFAULT (datetime('now')),
      UNIQUE(student_id, subject_id, academic_year_id)
    );
  `);

  testDb.prepare(`
    INSERT INTO student_subject_enrollments (student_id, subject_id, class_id, academic_year_id, enrollment_status, enrollment_category, verified_by_user_id, verified_at)
    VALUES (?, ?, ?, ?, 'confirmed', 'core_compulsory', ?, datetime('now'))
  `).run(stuAId, subjectId, classAId, yearId, adminId);

  // Stamp verified disposable fixture marker and set schema version V10 so test fixtures stay intact
  testDb.exec(`
    CREATE TABLE IF NOT EXISTS _skoolsys_disposable_marker (
      marker_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      environment TEXT NOT NULL,
      disposable_token TEXT NOT NULL,
      disclaimer TEXT NOT NULL
    );
    INSERT OR REPLACE INTO _skoolsys_disposable_marker (marker_id, created_at, environment, disposable_token, disclaimer)
    VALUES ('primary_marker', datetime('now'), 'test', 'DISPOSABLE_ISOLATED_TEST_FIXTURE', 'AUTHORIZED_DISPOSABLE_DEMO_OR_SYNTHETIC_FIXTURE_ONLY');
    PRAGMA user_version = 10;
  `);

  if (options?.schemaVersion !== 10) {
    runMigration011(testDb);
  }

  testDb.close();

  return {
    dbPath,
    superAdminUser: { id: superAdminId, username: 'synth_super_admin', email: 'synth_superadmin@test.local', password: superAdminPass },
    adminUser: { id: adminId, username: 'synth_admin', password: adminPass },
    classTeacher: { id: classTeacherId, username: 'synth_class_teacher', password: teacherPass, classId: classAId },
    subjectTeacher: { id: subjectTeacherId, username: 'synth_subject_teacher', password: teacherPass, classId: classAId, subjectId },
    deactivatedUser: { id: deactivatedId, username: 'synth_deactivated', password: deactPass },
    testClassA: { id: classAId, name: 'Grade 8-A Test' },
    testClassB: { id: classBId, name: 'Grade 8-B Test' },
    testSubjectMath: { id: subjectId, code: 'MATH-TEST', name: 'Mathematics Test' },
    studentA: { id: stuAId, admissionNo: 'SYNTH-001', name: 'Synthetic Student Alpha', classId: classAId },
    studentB: { id: stuBId, admissionNo: 'SYNTH-002', name: 'Synthetic Student Beta', classId: classBId }
  };
}

export function createTestStaffLogin(
  targetDb: DatabaseSync,
  opts: {
    username: string;
    email?: string | null;
    passwordHash?: string;
    fullName: string;
    role: string;
    isActive?: number;
    isQuarantined?: number;
    staffCode?: string | null;
    phone?: string | null;
    description?: string | null;
    mustChangePassword?: number;
    tokenVersion?: number;
    skipAccount?: boolean;
  }
): { staffId: number; accountId: number | null; linkId: number | null } {
  const cleanEmail = opts.email ? String(opts.email).trim().toLowerCase() : null;
  const staffRes = targetDb
    .prepare(
      `INSERT INTO staff (full_name, role, is_active, contact_email, is_quarantined)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      opts.fullName,
      opts.role,
      opts.isActive ?? 1,
      cleanEmail,
      opts.isQuarantined ?? 0
    );
  const staffId = Number(staffRes.lastInsertRowid);

  if (opts.staffCode || opts.phone || opts.description) {
    targetDb
      .prepare(
        `INSERT INTO staff_profiles (user_id, staff_id, phone_number, description)
         VALUES (?, ?, ?, ?)`
      )
      .run(
        staffId,
        (opts.staffCode || opts.username).toUpperCase(),
        opts.phone ?? null,
        opts.description ?? null
      );
  }

  if (opts.skipAccount || !opts.passwordHash) {
    return { staffId, accountId: null, linkId: null };
  }

  const accRes = targetDb
    .prepare(
      `INSERT INTO user_accounts (provider, provider_subject, email_snapshot, email_verified, display_name, status, token_version)
       VALUES ('legacy', ?, ?, ?, ?, 'active', ?)`
    )
    .run(
      `legacy:${staffId}`,
      cleanEmail,
      cleanEmail ? 1 : 0,
      opts.fullName,
      opts.tokenVersion ?? 1
    );
  const accountId = Number(accRes.lastInsertRowid);

  targetDb
    .prepare(
      `INSERT INTO legacy_credentials (account_id, staff_id, username, email, password_hash, must_change_password, is_enabled)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      accountId,
      staffId,
      opts.username.toLowerCase(),
      cleanEmail,
      opts.passwordHash,
      opts.mustChangePassword ?? 0
    );

  const linkRes = targetDb
    .prepare(
      `INSERT INTO staff_account_links (account_id, staff_id, linked_at)
       VALUES (?, ?, datetime('now'))`
    )
    .run(accountId, staffId);

  return {
    staffId,
    accountId,
    linkId: Number(linkRes.lastInsertRowid)
  };
}

/**
 * Deterministically cleans up an isolated test database and its temporary WAL/SHM artifacts.
 */
export function teardownIsolatedTestDb(dbPath: string): void {
  try {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);
    if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
  } catch {
    // Ignore cleanup errors on temp files
  }
}
