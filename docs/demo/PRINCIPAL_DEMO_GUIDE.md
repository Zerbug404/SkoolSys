# Principal demonstration

Use a fresh disposable synthetic seed. The 2026 demo academic year ends on 15 December. Select **10 December 2026** when rehearsing attendance after the fixture's academic year ends. [Local setup](../development/SETUP.md)

| Demo role | Email | Password |
| --- | --- | --- |
| Principal | `admin@skoolsys.edu` | `admin123` |
| IT Administrator | `it.admin@skoolsys.edu` | `admin123` |
| Vice Principal Academic | `vp.academic@skoolsys.edu` | `teacher123` |
| Junior Section Head | `sh.junior@skoolsys.edu` | `teacher123` |
| Grade 8-A homeroom teacher | `nimali.perera@skoolsys.edu` | `teacher123` |

1. Sign in as principal. Check the dashboard shows 220 synthetic students and 18 classes.
2. Open Students and search for **16001**. Open the full profile and show the student information and finalized daily attendance history. The legacy demo used a different identifier for this synthetic student.
3. Open Staff and then User & Role Management. Demonstrate the staff listing, school sections, and class directory without changing accounts needed later in the demo.
4. Sign in as the Grade 8-A homeroom teacher, open Daily Attendance, select 10 December 2026, and mark a pupil. A draft is visible in the register and is excluded from finalized attendance and absence follow-up.
5. To demonstrate offline attendance, build the production frontend. Open the roster online and wait for service-worker activation. Disconnect, reopen the cached register for the same date, save a draft, then reconnect and verify the synchronized result against the roster.
6. Sign in as principal and open daily and monthly attendance reports. Demonstrate the submitted register and scoped absence follow-up. Show Classroom Status and the School Settings calendar. To demonstrate live recording, configure the synthetic school's timetable first and use an active teaching period. A calendar exam day pauses classroom walkthroughs while allowing student attendance.

Examination marks, approval and terminal report cards are outside this release. Restore and demo reset are disabled in the web UI. The administrative JSON export is restricted and contains sensitive fields even in a synthetic rehearsal.
