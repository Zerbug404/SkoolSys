import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from '../src/db/database.js';
import { setupIsolatedTestDb, teardownIsolatedTestDb } from './helpers/testDb.js';

describe('3. Database Isolation and Fixture Safety Verification', () => {
  it('uses an in-memory default database in test mode', () => {
    const previousDbPath = process.env.DB_PATH;
    process.env.DB_PATH = './skoolsys.db';
    try {
      assert.equal(getDbPath(), ':memory:');
    } finally {
      if (previousDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = previousDbPath;
    }
  });

  it('setupIsolatedTestDb creates a database exclusively in the system temp directory', () => {
    const fixtures = setupIsolatedTestDb();
    const tempDir = os.tmpdir();

    // Verify file path is in temp directory
    assert.ok(
      fixtures.dbPath.startsWith(tempDir),
      `Test DB path (${fixtures.dbPath}) must reside inside os.tmpdir (${tempDir})`
    );
    assert.ok(fs.existsSync(fixtures.dbPath), 'Isolated test DB file must exist on disk');

    teardownIsolatedTestDb(fixtures.dbPath);
    assert.ok(!fs.existsSync(fixtures.dbPath), 'Isolated test DB file must be cleaned up on teardown');
  });

  it('keeps synthetic mutations inside the isolated test database', () => {
    const fixtures = setupIsolatedTestDb();
    const testDb = new DatabaseSync(fixtures.dbPath);

    testDb.exec(`
      INSERT INTO students (admission_no, full_name, calling_name, dob, gender, guardian_name, guardian_relation, guardian_phone, status)
      VALUES ('ISOLATION-CHECK-999', 'Isolation Check Student', 'Isolation', '2012-01-01', 'Male', 'Guardian', 'Father', '0779999999', 'Active');
    `);

    const inserted = testDb.prepare("SELECT * FROM students WHERE admission_no = 'ISOLATION-CHECK-999'").get() as any;
    assert.ok(inserted, 'Record should exist in the isolated test DB');
    testDb.close();

    teardownIsolatedTestDb(fixtures.dbPath);
  });

  it('synthetic fixtures contain expected test seed entities with deterministic properties', () => {
    const fixtures = setupIsolatedTestDb();
    const testDb = new DatabaseSync(fixtures.dbPath);

    const userCount = testDb.prepare('SELECT COUNT(*) as count FROM staff').get() as { count: number };
    const classCount = testDb.prepare('SELECT COUNT(*) as count FROM classes').get() as { count: number };
    const studentCount = testDb.prepare('SELECT COUNT(*) as count FROM students').get() as { count: number };

    assert.equal(userCount.count, 5, 'Must seed exactly 5 synthetic users');
    assert.equal(classCount.count, 2, 'Must seed exactly 2 synthetic classes');
    assert.equal(studentCount.count, 2, 'Must seed exactly 2 synthetic students');

    testDb.close();
    teardownIsolatedTestDb(fixtures.dbPath);
  });
});
