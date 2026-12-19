import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeDatabase, db, switchDatabase } from '../src/db/database.js';
import { runSeed } from '../src/db/seed.js';
import { getAttendanceSessionWithRoster, processAttendanceSubmission, processSyncBatch } from '../src/services/attendanceService.js';

it('H10/M05: all 18 seeded homerooms can save and sync against valid synthetic student records', () => {
  process.env.NODE_ENV = 'test';
  process.env.ALLOW_DISPOSABLE_SEED = '1';
  process.env.CONFIRM_DISPOSABLE_SEED = '1';
  switchDatabase(':memory:');
  try {
    runSeed({ targetDbPath: ':memory:' });
    const students = db.prepare('SELECT admission_no, name_with_initials FROM students').all();
    assert.equal(students.length, 220);
    assert.ok(students.every(student => /^\d{5}$/.test(String(student.admission_no)) && student.name_with_initials));
    const classes = db.prepare('SELECT id, name, class_teacher_id FROM classes ORDER BY id').all();
    assert.equal(classes.length, 18);
    for (const entry of classes) {
      const classId = Number(entry.id);
      assert.ok(entry.class_teacher_id, String(entry.name));
      const teacher = { id: Number(entry.class_teacher_id) };
      for (const [date, synchronized] of [['2026-12-09', false], ['2026-12-10', true]] as const) {
        const session = getAttendanceSessionWithRoster(db, teacher as any, classId, date);
        const first = session.students.find(student => student.is_currently_enrolled === 1);
        assert.ok(first, String(entry.name));
        const payload = {
          classId, date, mode: 'draft' as const, clientMutationId: randomUUID(),
          rosterFingerprint: session.rosterFingerprint, baseRevision: session.serverRevision,
          records: [{ student_id: Number(first.student_id), status: 'present' as const, remarks: null }]
        };
        if (synchronized) {
          assert.equal(processSyncBatch(db, teacher, [payload]).results[0].status, 'applied', String(entry.name));
        } else {
          assert.equal(processAttendanceSubmission(db, teacher, payload).revision, 1, String(entry.name));
        }
        const persisted = getAttendanceSessionWithRoster(db, teacher as any, classId, date);
        assert.equal(persisted.students.find(student => student.student_id === first.student_id)?.attendance_status, 'present');
      }
    }
  } finally {
    closeDatabase();
  }
});
