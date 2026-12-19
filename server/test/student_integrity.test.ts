import { it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase } from '../src/db/database.js';
import { createSafeDatabaseBackup, restoreFromBackup } from '../src/db/backupUtils.js';
import { runMigration009 } from '../src/db/migrations/009_student_metadata_and_roll_numbers.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb } from './helpers/testDb.js';
import { startTestServer } from './helpers/testServer.js';

it('H07/H08/H11: import validates original rows and student edits commit with their active-year enrollment', async () => {
  const fixture = setupIsolatedTestDb();
  const server = await startTestServer({ DB_PATH: fixture.dbPath });
  const sqlite = new DatabaseSync(fixture.dbPath);
  try {
    const login = await server.request('/api/auth/login', {
      method: 'POST', body: { username: fixture.adminUser.username, password: fixture.adminUser.password } as any
    });
    assert.equal(login.status, 200);
    const headers = { Authorization: 'Bearer ' + (await login.json()).token };
    const request = (route: string, method = 'GET', body?: object) =>
      server.request(route, { headers, method, body: body as any });
    sqlite.exec("INSERT INTO academic_years (id, name, start_date, end_date, is_current) VALUES (2, 'Future', '2027-01-01', '2027-12-31', 0)");
    const future = Number(sqlite.prepare('INSERT INTO classes (grade, name, academic_year_id) VALUES (8, ?, 2)')
      .run(fixture.testClassA.name).lastInsertRowid);
    sqlite.prepare("INSERT INTO enrollments (student_id, class_id, academic_year_id, status) VALUES (?, ?, 2, 'enrolled')")
      .run(fixture.studentA.id, future);
    const list = await (await request('/api/students')).json();
    assert.equal(list.students.filter((row: any) => row.id === fixture.studentA.id).length, 1);
    assert.equal(list.students.find((row: any) => row.id === fixture.studentA.id).class_id, fixture.testClassA.id);

    const good = {
      admission_no: '98001', full_name: 'Synthetic QA Student', dob: '2012-02-29',
      gender: 'Female', guardian_name: 'Synthetic Guardian', guardian_phone: '0700000000',
      address: 'Synthetic Address', class_name: fixture.testClassA.name
    };
    const invalid = { ...good, admission_no: '98002', dob: '2012-02-30', guardian_phone: 'abc', gender: 'Unknown' };
    const path = '/api/students/import-csv';
    const preview = await (await request(path, 'POST', { rows: [good, invalid, good], execute: false })).json();
    assert.deepEqual([preview.validCount, preview.errorCount, preview.duplicateCount], [1, 2, 1]);
    assert.equal(preview.preview[1].index, 2);
    assert.equal(preview.preview[1].data.gender, null);
    assert.equal((await request(path, 'POST', { rows: [invalid], execute: true })).status, 400);
    const invalidGenderRows = ['', '  ', null, undefined].map((gender, index) =>
      ({ ...good, admission_no: String(98010 + index), gender }));
    invalidGenderRows.push({ ...good, ...preview.preview[1].data, admission_no: '98014', dob: good.dob, guardian_phone: good.guardian_phone });
    const genderPreview = await (await request(path, 'POST', { rows: invalidGenderRows, execute: false })).json();
    assert.equal(genderPreview.validCount, 0);
    assert.ok(genderPreview.preview.every((row: any) => row.errors.some((message: string) => message.startsWith('Gender'))));
    assert.equal((await request(path, 'POST', { rows: invalidGenderRows, execute: true })).status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM students WHERE admission_no BETWEEN '98010' AND '98014'").get()?.count, 0);
    const commit = await (await request(path, 'POST', { rows: [good, invalid, good], execute: true })).json();
    assert.equal(commit.importedCount, 1);
    const imported = sqlite.prepare(`SELECT s.guardian_occupation, s.dob, e.class_id, e.academic_year_id
      FROM students s JOIN enrollments e ON e.student_id = s.id WHERE s.admission_no = '98001'`).get();
    assert.deepEqual({ ...imported }, { guardian_occupation: null, dob: '2012-02-29', class_id: fixture.testClassA.id, academic_year_id: 1 });
    assert.equal(sqlite.prepare("SELECT id FROM students WHERE admission_no = '98002'").get(), undefined);

    const student = '/api/students/' + fixture.studentA.id;
    assert.equal((await request(student, 'PUT', { class_id: future, guardian_name: 'Invalid update' })).status, 400);
    const original = sqlite.prepare('SELECT guardian_name FROM students WHERE id = ?').get(fixture.studentA.id)?.guardian_name;
    sqlite.exec(`CREATE TRIGGER reject_required_update_audit BEFORE INSERT ON audit_logs
      WHEN NEW.action = 'STUDENT_UPDATE' BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END`);
    assert.equal((await request(student, 'PUT', { class_id: fixture.testClassB.id, guardian_name: 'Rolled back' })).status, 500);
    assert.equal(sqlite.prepare('SELECT guardian_name FROM students WHERE id = ?').get(fixture.studentA.id)?.guardian_name, original);
    assert.equal(sqlite.prepare('SELECT class_id FROM enrollments WHERE student_id = ? AND academic_year_id = 1')
      .get(fixture.studentA.id)?.class_id, fixture.testClassA.id);
    sqlite.exec('DROP TRIGGER reject_required_update_audit');

    sqlite.prepare('DELETE FROM enrollments WHERE student_id = ?').run(fixture.studentB.id);
    assert.equal((await request('/api/students/' + fixture.studentB.id, 'PUT', { class_id: fixture.testClassB.id })).status, 200);
    assert.ok(sqlite.prepare('SELECT id FROM student_subject_enrollments WHERE student_id = ? AND academic_year_id = 1')
      .get(fixture.studentA.id));
    assert.equal((await request(student, 'PUT', { class_id: fixture.testClassB.id })).status, 200);
    assert.equal(sqlite.prepare('SELECT enrollment_status FROM student_subject_enrollments WHERE student_id = ?')
      .get(fixture.studentA.id)?.enrollment_status, 'transferred');
    assert.equal(sqlite.prepare('SELECT class_id FROM enrollments WHERE student_id = ? AND academic_year_id = 2')
      .get(fixture.studentA.id)?.class_id, future);
    sqlite.exec('UPDATE academic_years SET is_current = 0');
    assert.equal((await request(path, 'POST', { rows: [good], execute: true })).status, 409);
  } finally {
    sqlite.close();
    await server.close();
    closeDatabase();
    teardownIsolatedTestDb(fixture.dbPath);
  }
});

it('H12: upgrading a restored disposable snapshot preserves legacy and already assigned identifiers', () => {
  const fixture = setupIsolatedTestDb();
  const backupPath = fixture.dbPath + '.backup.db';
  const restoredPath = fixture.dbPath + '.restored.db';
  const source = new DatabaseSync(fixture.dbPath);
  try {
    source.exec('PRAGMA user_version = 8');
    source.prepare('UPDATE students SET admission_no = ? WHERE id = ?').run('LEGACY-7', fixture.studentA.id);
    source.prepare('UPDATE students SET admission_no = ? WHERE id = ?').run('16001', fixture.studentB.id);
    assert.equal(createSafeDatabaseBackup(source, backupPath).verified, true);
    assert.equal(restoreFromBackup(backupPath, restoredPath).restored, true);
    const restored = new DatabaseSync(restoredPath);
    try {
      assert.equal(runMigration009(restored).applied, true);
      const people = restored.prepare('SELECT admission_no, guardian_occupation, name_with_initials FROM students ORDER BY id').all();
      assert.deepEqual(people.map(row => row.admission_no), ['LEGACY-7', '16001']);
      assert.ok(people.every(row => row.guardian_occupation === null && row.name_with_initials));
      assert.equal(runMigration009(restored).applied, false);
      assert.equal(restored.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.equal(restored.prepare('PRAGMA foreign_key_check').all().length, 0);
      assert.equal(source.prepare('PRAGMA user_version').get()?.user_version, 8);
    } finally {
      restored.close();
    }
  } finally {
    source.close();
    for (const target of [fixture.dbPath, backupPath, restoredPath]) teardownIsolatedTestDb(target);
  }
});
