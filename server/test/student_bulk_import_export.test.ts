import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import { closeDatabase } from '../src/db/database.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb, createTestStaffLogin, TestFixtureData } from './helpers/testDb.js';
import { startTestServer, TestServerInstance } from './helpers/testServer.js';

describe('Student Registry Check, Bulk Import (Create/Update) & RBAC Export', () => {
  let fixture: TestFixtureData;
  let server: TestServerInstance;
  let sqlite: DatabaseSync;

  let superAdminToken = '';
  let adminToken = '';
  let principalToken = '';
  let sectionHeadToken = '';
  let classTeacherToken = '';
  let subjectTeacherToken = '';

  let juniorSectionId = 0;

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

    // Create a Junior section and attach ONLY testClassA to it (testClassB remains outside)
    const secRes = sqlite
      .prepare("INSERT INTO sections (name, description, grade_range) VALUES ('Junior Test Section', 'Test section', '6-9')")
      .run();
    juniorSectionId = Number(secRes.lastInsertRowid);
    sqlite.prepare('UPDATE classes SET section_id = ? WHERE id = ?').run(juniorSectionId, fixture.testClassA.id);

    const passHash = bcrypt.hashSync('TestPass123!', 10);

    // Section Head assigned to juniorSectionId
    const sh = createTestStaffLogin(sqlite, {
      username: 'synth_section_head',
      email: 'synth_sh@test.local',
      passwordHash: passHash,
      fullName: 'Synthetic Section Head',
      role: 'section_head',
      staffCode: 'STF-SH-01'
    });
    sqlite
      .prepare('INSERT INTO section_head_assignments (section_id, user_id) VALUES (?, ?)')
      .run(juniorSectionId, sh.staffId);

    // Non-admin Principal appointed via academic_staff_authorizations (grade_band: junior_6_9)
    const prin = createTestStaffLogin(sqlite, {
      username: 'synth_principal_auth',
      email: 'synth_principal@test.local',
      passwordHash: passHash,
      fullName: 'Synthetic Appointed Principal',
      role: 'section_head',
      staffCode: 'STF-PR-01'
    });
    sqlite
      .prepare(
        `INSERT INTO academic_staff_authorizations (user_id, academic_year_id, auth_role, grade_band, is_active, granted_by_user_id)
         VALUES (?, 1, 'principal', 'all', 1, ?)`
      )
      .run(prin.staffId, fixture.adminUser.id);

    // Put a Grade 12 class outside Junior Section to verify Section Head & Class Teacher scoping
    sqlite.prepare('INSERT INTO classes (grade, name, academic_year_id) VALUES (12, ?, 1)').run('Grade 12-Sci Test');

    // Add leading-zero & formula-trigger test student in Class A
    const leadZeroRes = sqlite
      .prepare(
        `INSERT INTO students (
          admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
          guardian_name, guardian_relation, guardian_phone, status
        ) VALUES ('00042', '=CMD() Leading Zero Pupil', 'L.Z. Pupil', 'Pupil', '2012-04-10', 'Male', '+45 Formula Rd',
                  '@Evil Guardian', 'Father', '0771112233', 'Active')`
      )
      .run();
    sqlite
      .prepare("INSERT INTO enrollments (student_id, class_id, academic_year_id, roll_number, status) VALUES (?, ?, 1, 2, 'enrolled')")
      .run(Number(leadZeroRes.lastInsertRowid), fixture.testClassA.id);

    server = await startTestServer({ DB_PATH: fixture.dbPath });

    superAdminToken = await loginAs(fixture.superAdminUser.username, fixture.superAdminUser.password);
    adminToken = await loginAs(fixture.adminUser.username, fixture.adminUser.password);
    principalToken = await loginAs('synth_principal_auth', 'TestPass123!');
    sectionHeadToken = await loginAs('synth_section_head', 'TestPass123!');
    classTeacherToken = await loginAs(fixture.classTeacher.username, fixture.classTeacher.password);
    subjectTeacherToken = await loginAs(fixture.subjectTeacher.username, fixture.subjectTeacher.password);
  });

  after(async () => {
    sqlite.close();
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixture.dbPath);
  });

  it('enforces Admin/Super-Admin-only RBAC on /export, /export-capabilities, and bulk endpoints while allowing Teacher/Section Head single student add & edit', async () => {
    // Unauthenticated rejected
    const unauth = await server.request('/api/students/export');
    assert.equal(unauth.status, 401);

    // Non-admin roles (subject teacher, class teacher, section head, principal) have no bulk export/import access
    for (const token of [subjectTeacherToken, classTeacherToken, sectionHeadToken, principalToken]) {
      const cap = await (
        await server.request('/api/students/export-capabilities', {
          headers: { Authorization: `Bearer ${token}` }
        })
      ).json();
      assert.deepEqual(
        { canExportFull: cap.canExportFull, canExportBasicRoster: cap.canExportBasicRoster },
        { canExportFull: false, canExportBasicRoster: false }
      );
      const exportRes = await server.request('/api/students/export', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(exportRes.status, 403);

      const tplRes = await server.request('/api/students/import-template', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(tplRes.status, 403);

      const importRes = await server.request('/api/students/import-csv', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: { csvText: 'index_no\n99999', execute: false } as any
      });
      assert.equal(importRes.status, 403);
    }

    // Class teacher CAN add & edit a student in assigned Class A, and is rejected (403) for unassigned Class B
    const ctCreateOk = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${classTeacherToken}` },
      body: {
        admission_no: '00043',
        full_name: 'Teacher Added Pupil',
        name_with_initials: 'T.A. Pupil',
        dob: '2012-03-14',
        gender: 'Male',
        address: '12 Teacher Lane',
        class_id: fixture.testClassA.id,
        guardian_name: 'Teacher Parent',
        guardian_relation: 'Father',
        guardian_phone: '0772223344'
      } as any
    });
    assert.equal(ctCreateOk.status, 201);
    const ctCreated = await ctCreateOk.json();

    const ctEditOk = await server.request(`/api/students/${ctCreated.studentId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${classTeacherToken}` },
      body: { address: '15 Updated Teacher Lane' } as any
    });
    assert.equal(ctEditOk.status, 200);

    const ctCreateCross = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${classTeacherToken}` },
      body: {
        admission_no: '00044',
        full_name: 'Blocked Cross Class',
        name_with_initials: 'B.C. Class',
        dob: '2012-03-14',
        gender: 'Male',
        address: '99 Cross Rd',
        class_id: fixture.testClassB.id,
        guardian_name: 'Cross Parent',
        guardian_relation: 'Father',
        guardian_phone: '0772223355'
      } as any
    });
    assert.equal(ctCreateCross.status, 403);

    const ctEditCross = await server.request(`/api/students/${fixture.studentB.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${classTeacherToken}` },
      body: { address: 'Tamper' } as any
    });
    assert.equal(ctEditCross.status, 403);

    // Section head CAN add & edit in assigned Junior section, and is rejected (403) for Grade 12 outside section
    const shCreateOk = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sectionHeadToken}` },
      body: {
        admission_no: '00045',
        full_name: 'Section Head Added Pupil',
        name_with_initials: 'S.H. Pupil',
        dob: '2012-08-21',
        gender: 'Female',
        address: '20 Section Ave',
        class_id: fixture.testClassA.id,
        guardian_name: 'Section Parent',
        guardian_relation: 'Mother',
        guardian_phone: '0773334455'
      } as any
    });
    assert.equal(shCreateOk.status, 201);
    const shCreated = await shCreateOk.json();

    const shEditOk = await server.request(`/api/students/${shCreated.studentId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${sectionHeadToken}` },
      body: { address: '22 Section Ave' } as any
    });
    assert.equal(shEditOk.status, 200);

    const g12Class = sqlite.prepare("SELECT id FROM classes WHERE name = 'Grade 12-Sci Test'").get() as { id: number };
    const shCreateCross = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sectionHeadToken}` },
      body: {
        admission_no: '00046',
        full_name: 'Blocked Senior Pupil',
        name_with_initials: 'B.S. Pupil',
        dob: '2008-01-10',
        gender: 'Male',
        address: '10 Senior Rd',
        class_id: g12Class.id,
        guardian_name: 'Senior Parent',
        guardian_relation: 'Father',
        guardian_phone: '0774445566'
      } as any
    });
    assert.equal(shCreateCross.status, 403);

    // Admin and Super Admin can export Full Registry and Basic Roster with UTF-8 BOM, leading zeros, & formula sanitization
    for (const token of [adminToken, superAdminToken]) {
      const cap = await (
        await server.request('/api/students/export-capabilities', {
          headers: { Authorization: `Bearer ${token}` }
        })
      ).json();
      assert.equal(cap.canExportFull, true);
      assert.equal(cap.canExportBasicRoster, true);

      const fullRes = await server.request('/api/students/export?scope=full', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(fullRes.status, 200);
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.deepEqual([...fullBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      const fullCsv = fullBuf.toString('utf8');
      assert.ok(fullCsv.includes('Guardian Name'));
      assert.ok(fullCsv.includes('00042'), 'Export must preserve leading zeros in admission_no');
      assert.ok(fullCsv.includes("'=CMD() Leading Zero Pupil"), 'Export must neutralize formula triggers');
      assert.ok(fullCsv.includes("'+45 Formula Rd"));
      assert.ok(fullCsv.includes("'@Evil Guardian"));
      assert.ok(fullCsv.includes('SYNTH-002'));

      const rosterRes = await server.request('/api/students/export?scope=basic_roster', {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(rosterRes.status, 200);
      const rosterCsv = await rosterRes.text();
      const headerLine = rosterCsv.replace(/^\uFEFF/, '').split(/\r?\n/)[0];
      assert.ok(!headerLine.includes('Date of Birth'), 'Basic roster must exclude DOB');
      assert.ok(!headerLine.includes('Guardian'), 'Basic roster must exclude Guardian info');
    }

    // Verify STUDENT_CSV_EXPORT audit log entries were recorded
    const exportLogs = sqlite
      .prepare("SELECT COUNT(*) as cnt FROM audit_logs WHERE action = 'STUDENT_CSV_EXPORT'")
      .get() as { cnt: number };
    assert.ok(exportLogs.cnt >= 4, 'Every CSV export must be recorded in audit_logs');
  });

  it('downloads import templates with proper RBAC and UTF-8 BOM', async () => {
    const teacherRes = await server.request('/api/students/import-template', {
      headers: { Authorization: `Bearer ${classTeacherToken}` }
    });
    assert.equal(teacherRes.status, 403);

    const createTplRes = await server.request('/api/students/import-template?mode=create', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(createTplRes.status, 200);
    const createBuf = Buffer.from(await createTplRes.arrayBuffer());
    assert.deepEqual([...createBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const createTpl = createBuf.toString('utf8');
    assert.ok(createTpl.includes('index_no'));
    assert.ok(createTpl.includes('00125'));

    const updateTplRes = await server.request('/api/students/import-template?mode=update', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(updateTplRes.status, 200);
    const updateTpl = await updateTplRes.text();
    assert.ok(updateTpl.includes('status'));
  });

  it('supports Create mode with reject_all default, valid_only explicit partial import, Name+DOB warning review, and idempotency protection', async () => {
    const mixedCsv = [
      'index_no,full_name,name_with_initials,dob,gender,address,class_name,guardian_name,guardian_relation,guardian_occupation,phone_1,phone_2,email',
      `00125,Amina Careem,A. Careem,2012-06-12,Female,"No 10, Sea Rd",${fixture.testClassA.name},Abdul Careem,Father,Teacher,0771234567,,amina@example.com`,
      `00126,=BadFormula,B. Formula,2012-13-45,Unknown,"Bad Addr",${fixture.testClassA.name},Bad Guard,Father,,abc,,bad-email`
    ].join('\n');

    // Preview returns errorCsv and reject_all default
    const previewRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: mixedCsv, execute: false, importMode: 'create' } as any
    });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.errorPolicy, 'reject_all');
    assert.equal(preview.validCount, 1);
    assert.equal(preview.errorCount, 1);
    assert.ok(preview.errorCsv && preview.errorCsv.includes("'=BadFormula"));

    // Default reject_all aborts commit when any row has error
    const abortRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: mixedCsv, execute: true, importMode: 'create' } as any
    });
    assert.equal(abortRes.status, 400);
    assert.equal((await abortRes.json()).code, 'IMPORT_REJECTED_WITH_ERRORS');
    assert.equal(sqlite.prepare("SELECT id FROM students WHERE admission_no = '00125'").get(), undefined);

    // Explicit valid_only commits valid row and skips invalid row, preserving leading zeros
    const batchKey = `create-batch-${Date.now()}`;
    const partialRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        csvText: mixedCsv,
        execute: true,
        importMode: 'create',
        errorPolicy: 'valid_only',
        idempotencyKey: batchKey
      } as any
    });
    assert.equal(partialRes.status, 200);
    const partialJson = await partialRes.json();
    assert.equal(partialJson.importedCount, 1);
    assert.equal(partialJson.skippedCount, 1);
    assert.ok(partialJson.batchId > 0);
    const inserted = sqlite
      .prepare("SELECT id, admission_no, full_name FROM students WHERE admission_no = '00125'")
      .get() as any;
    assert.equal(inserted?.admission_no, '00125');

    // Duplicate submission with same idempotencyKey blocked with 409
    const dupSubmitRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        csvText: mixedCsv,
        execute: true,
        importMode: 'create',
        errorPolicy: 'valid_only',
        idempotencyKey: batchKey
      } as any
    });
    assert.equal(dupSubmitRes.status, 409);
    assert.equal((await dupSubmitRes.json()).code, 'DUPLICATE_SUBMISSION');

    // Create mode rejects existing admission_no and Name + Index No duplicates (never automatic upsert)
    const existingAdmCsv = [
      'index_no,full_name,dob,gender,address,class_name,guardian_name,phone_1',
      `00125,Amina Careem,2012-09-09,Female,Some Rd,${fixture.testClassA.name},Parent,0779998888`,
      `00125,Someone Else,2012-09-09,Female,Some Rd,${fixture.testClassA.name},Parent,0779998888`
    ].join('\n');
    const existingAdmRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: existingAdmCsv, execute: true, importMode: 'create' } as any
    });
    assert.equal(existingAdmRes.status, 400);
    const existingAdmJson = await existingAdmRes.json();
    assert.ok(existingAdmJson.preview[0].errors.some((e: string) => e.includes('Duplicate student')));

    // Single student creation also rejects same Name + Index No, while allowing DOB (and Name + DOB) duplication across distinct Index Nos
    const dupSingleRes = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        admission_no: '00125',
        full_name: 'Amina Careem',
        name_with_initials: 'A. Careem',
        dob: '2012-06-12',
        gender: 'Female',
        address: 'No 10, Sea Rd',
        guardian_name: 'Abdul Careem',
        guardian_relation: 'Father',
        guardian_phone: '0771234567',
        class_id: fixture.testClassA.id
      } as any
    });
    assert.equal(dupSingleRes.status, 400);

    const sameDobSingleRes = await server.request('/api/students', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        admission_no: '00128',
        full_name: 'Amina Careem',
        name_with_initials: 'A. Careem',
        dob: '2012-06-12',
        gender: 'Female',
        address: 'Different Addr',
        guardian_name: 'Abdul Careem',
        guardian_relation: 'Father',
        guardian_phone: '0771234567',
        class_id: fixture.testClassA.id
      } as any
    });
    assert.equal(sameDobSingleRes.status, 201);

    // Bulk Create allows DOB and Name + DOB duplication without warnings or confirmation gate when Index No is unique
    const dupNameDobCsv = [
      'index_no,full_name,dob,gender,address,class_name,guardian_name,phone_1',
      `00127,Amina Careem,2012-06-12,Female,Another Addr,${fixture.testClassA.name},Abdul Careem,0772223344`
    ].join('\n');
    const warnPreviewRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: dupNameDobCsv, execute: false, importMode: 'create' } as any
    });
    const warnPreview = await warnPreviewRes.json();
    assert.equal(warnPreview.validCount, 1);
    assert.equal(warnPreview.warningCount, 0);
    assert.equal(warnPreview.requiresDuplicateReview, false);

    const directCommit = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        csvText: dupNameDobCsv,
        execute: true,
        importMode: 'create'
      } as any
    });
    assert.equal(directCommit.status, 200);
    assert.equal((await directCommit.json()).importedCount, 1);
  });

  it('supports Update mode with unknown index rejection, identifier protection, blank-field preservation, diffs, and enrollment confirmation', async () => {
    // Reject unknown admission_no & attempts to alter permanent identifiers
    const badUpdateCsv = [
      'index_no,new_index_no,address',
      '99999,,Updated Address',
      '00125,00999,Updated Address'
    ].join('\n');
    const badPrev = await (
      await server.request('/api/students/import-csv', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { csvText: badUpdateCsv, execute: false, importMode: 'update' } as any
      })
    ).json();
    assert.equal(badPrev.errorCount, 2);
    assert.ok(badPrev.preview[0].errors.some((e: string) => e.includes('Unknown Index No')));
    assert.ok(badPrev.preview[1].errors.some((e: string) => e.includes('Permanent student identifiers')));

    // Valid update leaving optional fields blank preserves existing DB values, computes diffs, and requires enrollment confirmation on class transfer
    const updateCsv = [
      'index_no,full_name,address,class_name,guardian_occupation,phone_1',
      `00125,,No 99 Updated Beach Rd,${fixture.testClassB.name},Principal Engineer,`
    ].join('\n');

    const prevRes = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: updateCsv, execute: false, importMode: 'update' } as any
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();
    assert.equal(prev.validCount, 1);
    assert.equal(prev.enrollmentChangeCount, 1);
    assert.equal(prev.requiresEnrollmentConfirmation, true);
    assert.ok(prev.preview[0].changes.some((c: any) => c.field === 'address' && c.newValue === 'No 99 Updated Beach Rd'));
    assert.ok(prev.preview[0].changes.some((c: any) => c.field === 'class_id' && c.newValue === fixture.testClassB.name));

    // Unconfirmed enrollment change rejected
    const unconfirmed = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { csvText: updateCsv, execute: true, importMode: 'update' } as any
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal((await unconfirmed.json()).code, 'ENROLLMENT_CONFIRMATION_REQUIRED');

    // Confirmed update persists changes and preserves untouched fields (full_name, guardian_phone, admission_no)
    const confirmed = await server.request('/api/students/import-csv', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        csvText: updateCsv,
        execute: true,
        importMode: 'update',
        confirmEnrollmentChanges: true
      } as any
    });
    assert.equal(confirmed.status, 200);
    const commitJson = await confirmed.json();
    assert.equal(commitJson.updatedCount, 1);

    const updatedRow = sqlite
      .prepare(
        `SELECT s.admission_no, s.full_name, s.address, s.guardian_occupation, s.guardian_phone, e.class_id
         FROM students s JOIN enrollments e ON e.student_id = s.id AND e.academic_year_id = 1
         WHERE s.admission_no = '00125'`
      )
      .get() as any;
    assert.deepEqual(
      { ...updatedRow },
      {
        admission_no: '00125',
        full_name: 'Amina Careem',
        address: 'No 99 Updated Beach Rd',
        guardian_occupation: 'Principal Engineer',
        guardian_phone: '0771234567',
        class_id: fixture.testClassB.id
      }
    );

    // Import batch history lists committed batches
    const batchesRes = await server.request('/api/students/import-batches', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    assert.ok(batches.batches.length >= 3);
  });

  it('reports registry integrity diagnostics and enforces RBAC on /integrity-check', async () => {
    // Subject-only teacher rejected
    const subjCheck = await server.request('/api/students/integrity-check', {
      headers: { Authorization: `Bearer ${subjectTeacherToken}` }
    });
    assert.equal(subjCheck.status, 403);

    // Insert an unassigned active student missing address & initials
    sqlite
      .prepare(
        `INSERT INTO students (
          admission_no, full_name, name_with_initials, calling_name, dob, gender, address,
          guardian_name, guardian_relation, guardian_phone, status
        ) VALUES ('00199', 'Unassigned Incomplete Student', '', 'Incomplete', '2011-05-05', 'Male', '', 'Guardian', 'Father', '0775556666', 'Active')`
      )
      .run();

    const adminCheckRes = await server.request('/api/students/integrity-check', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminCheckRes.status, 200);
    const report = await adminCheckRes.json();
    assert.ok(report.summary.unassignedCount >= 1);
    assert.ok(report.summary.missingDataCount >= 1);
    assert.equal(report.summary.duplicateIndexGroupsCount, 0);

    const unassignedList = await (
      await server.request('/api/students?unassigned=1', {
        headers: { Authorization: `Bearer ${adminToken}` }
      })
    ).json();
    assert.ok(unassignedList.students.some((s: any) => s.admission_no === '00199'));
  });
});
