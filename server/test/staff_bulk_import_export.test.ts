import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { closeDatabase } from '../src/db/database.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb, createTestStaffLogin, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';

describe('Staff Bulk CSV Import (Create/Update), RBAC Export & Batch History', () => {
  let fixture: TestFixtureData;
  let server: TestServerInstance;
  let sqlite: DatabaseSync;

  let superAdminToken = '';
  let adminToken = '';
  let principalToken = '';
  let sectionHeadToken = '';
  let classTeacherToken = '';
  let subjectTeacherToken = '';
  let targetAdminStaffCode = '';
  let linkedTeacherToken = '';
  let linkedTeacherAccountId = 0;

  let juniorSectionId = 0;
  let seniorSectionId = 0;
  let seniorTeacherId = 0;
  let classTeacherFullName = '';

  function apiReq(
    urlPath: string,
    token?: string,
    options?: { method?: string; body?: any }
  ): Promise<Response> {
    return server.request(urlPath, {
      method: options?.method || 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: options?.body
    });
  }

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username, password } as any
    });
    assert.equal(res.status, 200, `Login failed for ${username}`);
    const data = await res.json();
    return data.token;
  }

  before(async () => {
    fixture = setupIsolatedTestDb();
    sqlite = new DatabaseSync(fixture.dbPath);

    // Ensure Junior Section (testClassA) and Senior Section (unassigned to section head)
    const junRes = sqlite
      .prepare("INSERT INTO sections (name, description, grade_range) VALUES ('Junior Staff Section', 'Test Junior', '6-9')")
      .run();
    juniorSectionId = Number(junRes.lastInsertRowid);
    sqlite.prepare('UPDATE classes SET section_id = ? WHERE id = ?').run(juniorSectionId, fixture.testClassA.id);

    const senRes = sqlite
      .prepare("INSERT INTO sections (name, description, grade_range) VALUES ('Senior Staff Section', 'Test Senior', '12-13')")
      .run();
    seniorSectionId = Number(senRes.lastInsertRowid);
    const senClassRes = sqlite
      .prepare('INSERT INTO classes (grade, name, academic_year_id, section_id) VALUES (12, ?, 1, ?)')
      .run('Grade 12-Art Test', seniorSectionId);
    const senClassId = Number(senClassRes.lastInsertRowid);

    const passHash = bcrypt.hashSync('TestPass123!', 10);

    // Section Head for Junior Section
    const sh = createTestStaffLogin(sqlite, {
      username: 'staff_bulk_sh',
      email: 'staff_bulk_sh@test.local',
      passwordHash: passHash,
      fullName: 'Junior Section Head',
      role: 'section_head',
      staffCode: 'STF-SB-SH1'
    });
    sqlite
      .prepare('INSERT INTO section_head_assignments (section_id, user_id) VALUES (?, ?)')
      .run(juniorSectionId, sh.staffId);
    // Attach sensitive PII to SH and classTeacher to verify redaction in basic_roster export
    sqlite
      .prepare(
        `UPDATE staff_profiles
         SET designation = 'Head of Junior', date_of_birth = '1980-03-14', address = '44 Secret Lane',
             emergency_contact_name = 'Hidden ICE Name', emergency_contact_phone = '+94 77 999 8888'
         WHERE user_id = ?`
      )
      .run(sh.staffId);
    sqlite
      .prepare(
        `UPDATE staff_profiles
         SET designation = '=CMD() Class Teacher', phone_number = '+94 77 123 4567',
             date_of_birth = '1991-07-08', address = 'Private Address Only',
             emergency_contact_name = 'Private Guardian', emergency_contact_phone = '+94 77 000 1111'
         WHERE user_id = ?`
      )
      .run(fixture.classTeacher.id);

    // Appointed Principal (non-admin role with principal authorization)
    const prin = createTestStaffLogin(sqlite, {
      username: 'staff_bulk_principal',
      email: 'staff_bulk_prin@test.local',
      passwordHash: passHash,
      fullName: 'Appointed Principal User',
      role: 'section_head',
      staffCode: 'STF-SB-PRN'
    });
    sqlite
      .prepare(
        `INSERT INTO academic_staff_authorizations (user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id)
         VALUES (?, 1, 'principal', 'all', 1, ?)`
      )
      .run(prin.staffId, fixture.adminUser.id);

    // Senior Section Teacher (outside Junior SH scope)
    const senTeacher = createTestStaffLogin(sqlite, {
      username: 'staff_bulk_senior_t',
      email: 'staff_bulk_sen@test.local',
      passwordHash: passHash,
      fullName: 'Senior Unassigned Teacher',
      role: 'teacher',
      staffCode: 'STF-SB-SEN'
    });
    seniorTeacherId = senTeacher.staffId;
    sqlite.prepare('UPDATE classes SET class_teacher_id = ? WHERE id = ?').run(seniorTeacherId, senClassId);

    // Peer Admin (regular Admin must NOT bulk-update another Admin; Super Admin CAN)
    targetAdminStaffCode = 'STF-SB-ADM2';
    createTestStaffLogin(sqlite, {
      username: 'staff_bulk_peer_admin',
      email: 'staff_bulk_adm2@test.local',
      passwordHash: passHash,
      fullName: 'Peer Admin Officer',
      role: 'admin',
      staffCode: targetAdminStaffCode
    });

    // Linked Teacher for token_version invalidation test
    const linked = createTestStaffLogin(sqlite, {
      username: 'staff_bulk_linked_t',
      email: 'staff_bulk_linked@test.local',
      passwordHash: passHash,
      fullName: 'Linked Active Teacher',
      role: 'teacher',
      staffCode: 'STF-SB-LNK'
    });
    linkedTeacherAccountId = linked.accountId;

    server = await startTestServer({ DB_PATH: fixture.dbPath });

    superAdminToken = await loginAs(fixture.superAdminUser.username, fixture.superAdminUser.password);
    adminToken = await loginAs(fixture.adminUser.username, fixture.adminUser.password);
    principalToken = await loginAs('staff_bulk_principal', 'TestPass123!');
    sectionHeadToken = await loginAs('staff_bulk_sh', 'TestPass123!');
    classTeacherToken = await loginAs(fixture.classTeacher.username, fixture.classTeacher.password);
    subjectTeacherToken = await loginAs(fixture.subjectTeacher.username, fixture.subjectTeacher.password);
    linkedTeacherToken = await loginAs('staff_bulk_linked_t', 'TestPass123!');
    const ctRow = sqlite.prepare('SELECT full_name FROM staff WHERE id = ?').get(fixture.classTeacher.id) as {
      full_name: string;
    };
    classTeacherFullName = ctRow.full_name;
  });

  after(async () => {
    await server.close();
    sqlite.close();
    closeDatabase();
    teardownIsolatedTestDb(fixture.dbPath);
  });

  it('1. Rejects unauthenticated and standard Teacher access to staff export endpoints', async () => {
    assert.equal((await apiReq('/api/admin/staff/export')).status, 401);
    assert.equal((await apiReq('/api/academic/staff/export')).status, 401);

    const capTeacher = await apiReq('/api/academic/staff/export-capabilities', classTeacherToken);
    assert.equal(capTeacher.status, 200);
    const capBody = await capTeacher.json();
    assert.equal(capBody.canExportFull, false);
    assert.equal(capBody.canExportBasicRoster, false);

    assert.equal((await apiReq('/api/admin/staff/export', classTeacherToken)).status, 403);
    assert.equal((await apiReq('/api/academic/staff/export', classTeacherToken)).status, 403);
    assert.equal((await apiReq('/api/academic/staff/export', subjectTeacherToken)).status, 403);
  });

  it('2. Section Head exports only assigned section staff via basic_roster with PII redacted and UTF-8 BOM', async () => {
    const capRes = await apiReq('/api/academic/staff/export-capabilities', sectionHeadToken);
    assert.equal(capRes.status, 200);
    const cap = await capRes.json();
    assert.equal(cap.canExportFull, false);
    assert.equal(cap.canExportBasicRoster, true);

    assert.equal((await apiReq('/api/admin/staff/export', sectionHeadToken)).status, 403);
    assert.equal((await apiReq('/api/academic/staff/export?scope=full', sectionHeadToken)).status, 403);
    assert.equal((await apiReq(`/api/academic/staff/export?sectionId=${seniorSectionId}`, sectionHeadToken)).status, 403);

    const res = await apiReq('/api/academic/staff/export?scope=basic_roster', sectionHeadToken);
    assert.equal(res.status, 200);
    const rawBuf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'Export CSV must begin with UTF-8 BOM');

    const csvText = rawBuf.toString('utf8');
    assert.ok(csvText.includes('STF-SB-SH1'));
    assert.ok(csvText.includes(classTeacherFullName));
    assert.ok(!csvText.includes('STF-SB-SEN'));
    assert.ok(!csvText.includes(targetAdminStaffCode));

    assert.ok(!csvText.includes('Date of Birth'));
    assert.ok(!csvText.includes('Emergency Contact Phone'));
    assert.ok(!csvText.includes('Private Address Only'));
    assert.ok(!csvText.includes('44 Secret Lane'));
    assert.ok(!csvText.includes('Hidden ICE Name'));
    assert.ok(!csvText.includes('1991-07-08'));

    assert.ok(csvText.includes("'=CMD() Class Teacher"));

    const auditRow = sqlite
      .prepare("SELECT action, details FROM audit_logs WHERE action = 'STAFF_CSV_EXPORT' ORDER BY id DESC LIMIT 1")
      .get() as { action: string; details: string } | undefined;
    assert.ok(auditRow);
    const details = JSON.parse(auditRow.details);
    assert.equal(details.exportScope, 'basic_roster');
  });

  it('3. Admin, Super Admin & Principal can export full directory & import-compatible CSV without super_admin leaks', async () => {
    const prinCap = await (await apiReq('/api/academic/staff/export-capabilities', principalToken)).json();
    assert.equal(prinCap.canExportFull, true);

    const prinExport = await apiReq('/api/academic/staff/export?scope=full', principalToken);
    assert.equal(prinExport.status, 200);
    const prinText = await prinExport.text();
    assert.ok(prinText.includes('Date of Birth'));
    assert.ok(prinText.includes('Emergency Contact Phone'));
    assert.ok(prinText.includes('1991-07-08'));
    assert.ok(prinText.includes('STF-SB-SEN'));

    const impExport = await apiReq(
      `/api/admin/staff/export?format=import_template&search=${encodeURIComponent(classTeacherFullName)}`,
      adminToken
    );
    assert.equal(impExport.status, 200);
    const impText = await impExport.text();
    const lines = impText.trim().split(/\r?\n/);
    assert.equal(lines.length, 2, 'Filtered export should contain header + 1 matching staff row');
    assert.ok(!impText.includes(fixture.superAdminUser.username));

    const saCap = await (await apiReq('/api/admin/staff/export-capabilities', superAdminToken)).json();
    assert.equal(saCap.canExportFull, true);
    const saExport = await apiReq('/api/admin/staff/export', superAdminToken);
    assert.equal(saExport.status, 200);
    const saText = await saExport.text();
    assert.ok(!saText.includes('password_hash'));
    assert.ok(!saText.includes(fixture.superAdminUser.username));
  });

  it('4. Serves both Create and Update templates with UTF-8 BOM', async () => {
    const createRes = await apiReq('/api/admin/staff/template?mode=create', adminToken);
    assert.equal(createRes.status, 200);
    const createBuf = Buffer.from(await createRes.arrayBuffer());
    assert.deepEqual([...createBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(createBuf.toString('utf8').includes('full_name,staff_id,email,phone_number,role,description'));

    const updateRes = await apiReq('/api/admin/staff/template?mode=update', adminToken);
    assert.equal(updateRes.status, 200);
    const updateBuf = Buffer.from(await updateRes.arrayBuffer());
    assert.deepEqual([...updateBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const updateText = updateBuf.toString('utf8');
    assert.ok(updateText.includes('staff_id'));
    assert.ok(updateText.includes('status'));
  });

  it('5. Create mode enforces reject_all default, supports valid_only with idempotencyKey, persists metadata, and creates zero login accounts', async () => {
    const mixedCsv = [
      'full_name,staff_id,email,phone_number,role,description,designation,qualifications,joined_date,date_of_birth,address,emergency_contact_name,emergency_contact_phone',
      'New Credential-Free Teacher,STF-NEW-101,new101@kcc.lk,+94 77 501 1001,teacher,Maths lead,Teacher of Mathematics,"B.Sc., PGDE",2023-01-15,1992-05-20,"10 Park St, Kattankudy",A. Mother,+94 77 501 0000',
      'Second Section Head,STF-NEW-102,,0775012002,section_head,Middle School Lead,Sectional Head,M.Ed.,2020-03-01,1986-09-12,"22 Lake Rd",B. Spouse,+94 77 502 0000',
      `Duplicate Code Teacher,${targetAdminStaffCode},dup@kcc.lk,+94 77 503 0000,teacher,Dup,,,,,,`,
      'Invalid SuperAdmin Row,STF-BAD-999,bad-email,123,super_admin,Bad role,,,'
    ].join('\n');

    const beforeAccounts = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM user_accounts').get() as { cnt: number }).cnt;
    const beforeStaff = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM staff').get() as { cnt: number }).cnt;

    const previewRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: { csvData: mixedCsv, mode: 'preview', importMode: 'create', errorPolicy: 'reject_all' }
    });
    assert.equal(previewRes.status, 200);
    const previewBody = await previewRes.json();
    assert.equal(previewBody.validCount, 2);
    assert.equal(previewBody.duplicateCount, 1);
    assert.equal(previewBody.invalidCount, 1);
    assert.ok(previewBody.errorCsv && previewBody.errorCsv.includes('STF-BAD-999'));

    const rejectRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: { csvData: mixedCsv, mode: 'commit', importMode: 'create' }
    });
    assert.equal(rejectRes.status, 400);
    const rejectBody = await rejectRes.json();
    assert.equal(rejectBody.code, 'STAFF_IMPORT_REJECTED_WITH_ERRORS');
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS cnt FROM staff').get() as { cnt: number }).cnt, beforeStaff);

    const idemKey = `staff-create-${Date.now()}`;
    const commitRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: {
        csvData: mixedCsv,
        mode: 'commit',
        importMode: 'create',
        errorPolicy: 'valid_only',
        idempotencyKey: idemKey
      }
    });
    assert.equal(commitRes.status, 200);
    const commitBody = await commitRes.json();
    assert.equal(commitBody.importedCount, 2);
    assert.equal(commitBody.skippedCount, 2);
    assert.ok(commitBody.batchId > 0);
    assert.ok(commitBody.errorCsv && commitBody.errorCsv.includes('Duplicate'));

    assert.equal((sqlite.prepare('SELECT COUNT(*) AS cnt FROM user_accounts').get() as { cnt: number }).cnt, beforeAccounts);
    const newProfile = sqlite
      .prepare(
        `SELECT sp.*, s.full_name, s.role
         FROM staff_profiles sp JOIN staff s ON sp.user_id = s.id
         WHERE sp.staff_id = 'STF-NEW-101'`
      )
      .get() as any;
    assert.equal(newProfile.full_name, 'New Credential-Free Teacher');
    assert.equal(newProfile.designation, 'Teacher of Mathematics');
    assert.equal(newProfile.qualifications, 'B.Sc., PGDE');
    assert.equal(newProfile.joined_date, '2023-01-15');
    assert.equal(newProfile.date_of_birth, '1992-05-20');
    assert.equal(newProfile.address, '10 Park St, Kattankudy');
    assert.equal(newProfile.emergency_contact_name, 'A. Mother');
    assert.equal(newProfile.emergency_contact_phone, '+94 77 501 0000');

    const dupSubRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: {
        csvData: mixedCsv,
        mode: 'commit',
        importMode: 'create',
        errorPolicy: 'valid_only',
        idempotencyKey: idemKey
      }
    });
    assert.equal(dupSubRes.status, 409);
    assert.equal((await dupSubRes.json()).code, 'DUPLICATE_SUBMISSION');

    const loginAttempt = await server.request('/api/auth/login', {
      method: 'POST',
      body: { username: 'new101@kcc.lk', password: 'anypassword' } as any
    });
    assert.equal(loginAttempt.status, 401);

    const historyRes = await apiReq('/api/admin/staff/import-batches', adminToken);
    assert.equal(historyRes.status, 200);
    const historyBody = await historyRes.json();
    assert.ok(Array.isArray(historyBody.batches));
    assert.ok(historyBody.batches.some((b: any) => b.id === commitBody.batchId && b.imported_count === 2));
  });

  it('6. Update mode rejects unknown or changed staff_id, blocks peer-admin edits, preserves blanks, requires governance confirmation & bumps token_version', async () => {
    const badUpdateCsv = [
      'staff_id,new_staff_id,full_name,designation',
      'STF-NEW-101,STF-RENAMED,Changed Name,',
      'STF-UNKNOWN-404,,Nobody,Teacher'
    ].join('\n');
    const badPreview = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: { csvData: badUpdateCsv, mode: 'preview', importMode: 'update' }
    });
    assert.equal(badPreview.status, 200);
    const badBody = await badPreview.json();
    assert.equal(badBody.validCount, 0);
    assert.equal(badBody.invalidCount, 2);

    const peerAdminCsv = [
      'staff_id,full_name,designation,role,status',
      `${targetAdminStaffCode},Edited Peer Admin,Deputy Principal,teacher,inactive`
    ].join('\n');
    const peerAdminPreviewByAdmin = await (
      await apiReq('/api/admin/staff/import', adminToken, {
        method: 'POST',
        body: { csvData: peerAdminCsv, mode: 'preview', importMode: 'update' }
      })
    ).json();
    assert.equal(peerAdminPreviewByAdmin.validCount, 0);
    assert.equal(peerAdminPreviewByAdmin.invalidCount, 1);

    const peerAdminPreviewBySuper = await (
      await apiReq('/api/admin/staff/import', superAdminToken, {
        method: 'POST',
        body: { csvData: peerAdminCsv, mode: 'preview', importMode: 'update' }
      })
    ).json();
    assert.equal(peerAdminPreviewBySuper.validCount, 1);

    const tokenVersionBefore = (
      sqlite.prepare('SELECT token_version FROM user_accounts WHERE id = ?').get(linkedTeacherAccountId) as {
        token_version: number;
      }
    ).token_version;

    const updateCsv = [
      'staff_id,full_name,phone_number,designation,role,status',
      'STF-NEW-101,,,Senior Lead Maths,,',
      'STF-SB-LNK,,+94 77 888 9999,Promoted Coordinator,section_head,active'
    ].join('\n');

    const updatePreview = await (
      await apiReq('/api/admin/staff/import', adminToken, {
        method: 'POST',
        body: { csvData: updateCsv, mode: 'preview', importMode: 'update' }
      })
    ).json();
    assert.equal(updatePreview.validCount, 2);
    assert.equal(updatePreview.requiresGovernanceConfirmation, true);
    assert.equal(updatePreview.governanceChangeCount, 1);
    const firstRow = updatePreview.preview.find((p: any) => p.staff_id === 'STF-NEW-101');
    assert.equal(firstRow.changes.length, 1);
    assert.equal(firstRow.changes[0].field, 'designation');
    assert.equal(firstRow.changes[0].newValue, 'Senior Lead Maths');

    const unconfirmedRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: { csvData: updateCsv, mode: 'commit', importMode: 'update', errorPolicy: 'reject_all' }
    });
    assert.equal(unconfirmedRes.status, 400);
    assert.equal((await unconfirmedRes.json()).code, 'GOVERNANCE_CONFIRMATION_REQUIRED');

    const confirmedRes = await apiReq('/api/admin/staff/import', adminToken, {
      method: 'POST',
      body: {
        csvData: updateCsv,
        mode: 'commit',
        importMode: 'update',
        errorPolicy: 'reject_all',
        confirmGovernanceChanges: true
      }
    });
    assert.equal(confirmedRes.status, 200);
    const confirmedBody = await confirmedRes.json();
    assert.equal(confirmedBody.updatedCount, 2);

    const preserved = sqlite
      .prepare(
        `SELECT s.full_name, sp.designation, sp.qualifications, sp.address, sp.emergency_contact_name
         FROM staff s JOIN staff_profiles sp ON s.id = sp.user_id
         WHERE sp.staff_id = 'STF-NEW-101'`
      )
      .get() as any;
    assert.equal(preserved.full_name, 'New Credential-Free Teacher');
    assert.equal(preserved.designation, 'Senior Lead Maths');
    assert.equal(preserved.qualifications, 'B.Sc., PGDE');
    assert.equal(preserved.address, '10 Park St, Kattankudy');
    assert.equal(preserved.emergency_contact_name, 'A. Mother');

    const tokenVersionAfter = (
      sqlite.prepare('SELECT token_version FROM user_accounts WHERE id = ?').get(linkedTeacherAccountId) as {
        token_version: number;
      }
    ).token_version;
    assert.equal(tokenVersionAfter, tokenVersionBefore + 1);

    const oldSessionCheck = await apiReq('/api/auth/me', linkedTeacherToken);
    assert.equal(oldSessionCheck.status, 401);

    const updateAudit = sqlite
      .prepare("SELECT action FROM audit_logs WHERE action = 'STAFF_BULK_UPDATE' ORDER BY id DESC LIMIT 1")
      .get() as { action: string } | undefined;
    assert.ok(updateAudit);
  });
});
