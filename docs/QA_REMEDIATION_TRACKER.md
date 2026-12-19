# SkoolSys v2.0.1 remediation tracker

Work takes place on `mvp-final-qa` from baseline `a3f3822`. The local baseline and independent audit supply the finding names and evidence. The [baseline report](QA_BASELINE_REPORT.md) remains the record of the original QA run.

## Final acceptance

The independent acceptance report found 16 fully resolved and eight partially resolved findings out of the original 24. The rows below record the final corrections and the checks used to verify them. [Final test results](FINAL_TEST_RESULTS.md)

| Finding | Final correction and evidence |
| --- | --- |
| C02 and H09 · Roster access and sign-out | Real Chromium tabs cleared visible and cached rosters after denied mobile saves, rejected synchronization, session expiry, and sign-out. A second signed-in account could access neither the first account’s roster nor its rejected queue. Server sign-out returned 200 and an old session request returned 401. The account’s pending work survived expiry. A legitimate read-only class grant continues to permit viewing. |
| H03 · Production offline reopening | Production assets reopened in Chrome behind static-first Express, Express returning `Vary: Origin`, static files behind the API middleware, and Vite preview. Precache lookups use the stored representation for the known public bundle paths. The existing offline tap, date, and reconnect regression still tests the saved result. |
| H04 · Transfer-day records | Real transfer and submission requests exercised both finalization orders. SQLite retained both raw class entries. Equal marks counted once in reports. A disagreement appeared once as **Needs review** and produced no absence follow-up. Class registers retain their own history. |
| H06 · Attendance presentation | Present plus late days supply both the attendance numerator and displayed fraction. The eight-day API fixture returned **75% (6/8)**, with four present, two late, one absent, and one excused. Zero assessed days render as **Unassessed**. The student calendar distinguishes the four statuses and any transfer dispute. |
| H07 · CSV import | Blank, whitespace, missing, null, and reposted invalid gender values failed validation. SQLite contained none of those rows. Valid gender imports still passed. |
| M02 · Classroom periods | Explicit overview requests rejected zero, out-of-range, fractional, nonnumeric, empty, and repeated period parameters with HTTP 400. Normal configured-period requests still passed. |
| M06 · Quarantine disposal | The confirmation describes permanent removal from the browser and the absence of a server audit entry. The authorization, normal click, confirmation, and removal were checked in the production browser. |
| C01 follow-up · Register notes | The real conflict test verified the server note at revision 4 after a later ordinary save and API reopen. SQLite still held both reconciled pupil remarks. |
| Mobile attendance correction | With a real HTTP 409 on an attempted save during view switching, the changed mark remained on screen. A correction to a submitted register stayed in the mobile view until explicitly submitted. SQLite held the corrected late status and original class note at revision 2. |
| Mobile classroom controls | Both phone-sized layouts accepted normal **Save** and **Save & Next** taps. The API stored both class observations and the expected period and revision. |
| Dashboard zero-class state | Chromium held the real API response long enough to exercise loading, then received a synthetic year with zero classes. Neither state showed 100% finalized. |

### Outstanding school and operating decisions

- Approve the governing register and reconciliation process when a transfer-day mark differs, the treatment of excused days in rates, and the process for reinstating a transferred subject in the same year.
- Approve who can edit subject enrollments, how appointments and assignments combine on revocation, the academic vice-principal’s visibility, and the permissible classroom observation date range. Review real homeroom and timetable mappings.
- Rehearse the intended host, installed app updates, physical Android and iOS/Safari, touch and keyboard behaviour, 200% zoom, and sustained offline retention and reconnect. Server-side revocations reach a completely disconnected browser when it contacts the server. Local session expiry and sign-out apply while disconnected.
- Rehearse backup, verified restoration and migration with an authorized copy of the actual school ledger on a separate target. The restricted JSON export does not provide database recovery. Production peak load remains unverified.

## Earlier remediation and evidence

| Batch | Finding | Status and planned verification |
| --- | --- | --- |
| 1 | C01 Conflict data loss | Fixed in `Attendance.tsx`, `OfflineBanner.tsx` and `conflictDiffUtils.ts`. E2E-06 preserved the two competing SQLite marks and remarks. E2E-05 preserved the finalized queued status and remark. The new mixed-choice test rejects unreadable responses. |
| 1 | C02 Cached roster after denial | Fixed in the attendance views, API client and offline cache. E2E-06 observed HTTP 403 and zero visible pupil names after reopening. E2E-03 still passed account isolation. A disconnected device only learns of a revocation when it reconnects. |
| 1 | H09 Sign-out revocation | Fixed in `App.tsx` and `api/client.ts`. The principal walkthrough observed HTTP 200 and a one-step token-version increase. Offline sign-out clears local access and retains the user's queue. Revocation requires connectivity. |
| 2 | H01 Mobile stale register | Fixed in `MobileSequentialAttendance.tsx`. The production offline browser test switched to an uncached date, found no student or save controls there, and verified revision 0 for that date after reconnect. |
| 2 | H02 Mobile controls obstructed | Fixed in the mobile attendance component and stylesheet. Playwright tapped **Skip Reason** at 375 × 812 and **Confirm Absent** at 390 × 844 with normal browser actions. Physical device checks remain pending. |
| 2 | H03 Offline reopening | Fixed in `vite.config.ts`, `sw.js`, `offlineQueue.ts`, and the attendance screens. A first-visit production reload reopened the cached roster offline and synced the draft as revision 1 on reconnect. Installed PWA updates remain unverified. |
| 2 | H04 Historical marks and transfers | Attendance service and reports preserve transferred and suspended pupils' marks, show them as history, and exclude them from editable payloads. The API regression compared exact records and monthly rows. The transfer transaction preserves old subject links as transferred. The school still needs to confirm its same-year subject reinstatement policy. |
| 2 | H05 Drafts in official reports | Fixed in attendance, student, dashboard and report paths. The real API regression checked no draft counts, monthly marks or guardian follow-ups before submission. |
| 2 | H06 Late and excused statuses | Attendance views render and retain all four states. Reports and dashboards use the existing register convention of present plus late over the applicable roster or finalized marks. School approval of excused-day denominator policy remains pending. |
| 2 | H10 Homeroom assignments | The seed adds current-year links for listed homerooms, and the UI uses the same assignment authority as save and sync. `demo_seed.test.ts` wrote and synchronized a draft for all 18 homerooms. Existing school mappings still require operator review. |
| 3 | H07 Student CSV preview and validation | Fixed in `Students.tsx` and `students.ts`. Editing CSV clears the preview, commit sends original rows, and the API revalidates the date, phone, gender, class and duplicates. The disposable API case confirmed only the leap-date row persisted. |
| 3 | H08 Partial student update | Fixed in `students.ts`. The API case forced a required audit-write failure and confirmed both guardian and class changes rolled back. First enrollment and subject-transfer history were verified. |
| 3 | H11 Academic-year enrollment | Fixed in `students.ts`, record authorization, and daily report scoping. The two-year fixture returned one roster entry, selected the active-year class, rejected the future-year class for edits, and preserved the future enrollment. No-current-year import returns 409. |
| 3 | H12 Legacy identifiers | Fixed in migration 009. The synthetic restored copy preserved both a legacy identifier and an existing numeric identifier, retained unknown occupations, passed integrity and foreign-key checks, and accepted a second startup. A genuine legacy school ledger still needs a separate verified rehearsal. |
| 4 | M01 Classroom observation conflicts | Fixed in the mobile walkthrough and classroom API. Missing or stale revisions return conflict details. The test accepted a reviewed revision and rejected its reuse after the next write. Future or retrospective recording eligibility remains a school decision. |
| 4 | M02 Timetable limits | Settings, timetable resolution and monitoring now use supported slots 1–9. The schedule test rejected 10, 12 and fractional slots. Review any school schedule previously saved above the supported limit. |
| 4 | M03 Subject grade filter | `academic.ts` handles shared, exact and range grade catalogue values. The route test verified grades 8 and 12, unfiltered results and an out-of-range request. |
| 4 | M04 Both release browser tests | The attendance test uses sign-in to migrate IndexedDB in the production build. The calendar suite uses the active calendar panel and runs through holiday, exam day, CSV, and removal. Both original failures passed. |
| 4 | L03 Backend runner exit status | Backend and browser runners fail on a missing or failed child. Fault injection confirmed exit 1 for a failed child and a terminated child. Browser aggregation reports all suite outcomes. |
| 4 | QA-01 Standalone browser false success | A missing compatible browser causes the principal suite to fail setup. Controlled launch failure produced exit 1. |
| 4 | QA-02 IT admin sidebar label | The sidebar derives institutional titles from authorizations. Desktop checks showed **Admin** for IT, **Principal** for the principal, and **Vice Principal Academic** for the appointment. |
| 5 | H13 Advertised examination and report scope | README and demo docs describe the delivered scope. Examination processing, marks and terminal report cards remain outside this release. |
| 5 | M05 Setup and synthetic demo | Setup documents locked installs and explicit disposable seed flags. Fresh seed data has valid numeric IDs and initials. The guide uses an in-year demo date, and the seed test verified 220 records and 18 writable homerooms. Existing databases keep their identifiers. |
| 5 | M06 Export, recovery and audit claims | The UI and setup docs describe a restricted JSON export and offline SQLite recovery. Existing guards remain covered. A restored disposable copy passed both integrity checks, and the student audit-failure test verified rollback. Real-data recovery remains untested. |
| 5 | L01 Restricted viewport zoom | Removed the zoom restriction and fixed phone-width attendance header overflow. The production mobile browser test passed with zoom enabled. Physical 200% device testing remains open. |
| 5 | L02 Health endpoint description | Testing and setup docs describe liveness. Database-backed role and workflow tests passed separately. |

Batch 1 verification on Windows and Node 24.18.0 produced 28/28 targeted backend tests, 6/6 attendance browser tests, and 9/9 principal browser tests. [Backend](../logs/qa-remediation/batch1-backend.log) · [Attendance](../logs/qa-remediation/batch1-attendance-rerun.log) · [Principal](../logs/qa-remediation/batch1-logout-rerun.log)

Batch 2 verification produced 46/46 targeted backend tests and a passing production mobile/offline browser regression. [Backend](../logs/qa-remediation/batch2-targeted.log) · [Mobile and offline](../logs/qa-remediation/batch2-offline-current.log)

Batch 3 verification produced 21/21 targeted API, authorization and migration checks. [Student integrity](../logs/qa-remediation/batch3-integrity-rerun.log)
