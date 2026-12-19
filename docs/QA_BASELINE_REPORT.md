# SkoolSys v2.0.1 QA baseline report

- **Run date** 17 December 2026, Asia/Colombo
- **QA branch** `mvp-final-qa`
- **Baseline** `a3f3822d31d408abc8ddaf06a380a69a208cfbf3`

The combined automated run returned exit 1 with 311 passed and 1 failed. The production browser checks also confirmed defects in offline attendance reopening, sign-out, and student CSV date validation.

## Baseline and environment

The worktree and index were clean before branch creation. The checked-out commit, local `MVP-LOOK`, local tracking ref, and live remote `MVP-LOOK` all matched `a3f3822`. The QA branch was created directly at that commit. Local and remote `MVP-LOOK` still matched it after testing.

The run reused Windows, Node.js 24.18.0, npm 12.0.2, Playwright 1.64.1, and installed Chrome 158.0.8127.108. It used the existing lockfiles and configuration. Automated fixtures ran against temporary or in-memory SQLite databases. The supplementary browser checks used the production bundle and a separate in-memory copy of the synthetic seed with 220 students. The normal development SQLite file had the same SHA-256 before and after the run. The development frontend was restored on port 5173 and returned HTTP 200. The API on port 5000 and the frontend's API proxy both reported healthy. [Environment](../logs/qa-baseline-2026-12-17/environment.txt) · [Restored services](../logs/qa-baseline-2026-12-17/restored-environment.txt)

## Automated results

| Command or suite | Result | Evidence |
| --- | --- | --- |
| `npm test` | Exit 0. **294 passed**, 0 failed, 0 skipped across 25 files and 67 suites. | [Backend log](../logs/qa-baseline-2026-12-17/backend.log) |
| `npm run test:browser`, attendance suite | **6 passed**, 0 failed, 0 skipped. | [Browser log](../logs/qa-baseline-2026-12-17/browser.log) |
| `npm run test:browser`, full-system suite | **2 passed, 1 failed**, 0 skipped. The runner named the failing suite and exited 1 before the principal walkthrough. | [Browser log](../logs/qa-baseline-2026-12-17/browser.log) |
| `npm run test:browser:walkthrough` | Exit 0. **9 passed**, 0 failed, 0 skipped with a real browser. | [Walkthrough log](../logs/qa-baseline-2026-12-17/browser-walkthrough.log) |
| `npm run test:all` | Exit 1. **312 tests, 311 passed, 1 failed, 0 skipped, 0 cancelled** across 28 files and 70 suites. The same full-system calendar test failed again. | [Combined log](../logs/qa-baseline-2026-12-17/all.log) |
| `npm run lint` | Exit 0. The JSON-format verification reported 57 files, 116 rules, and zero diagnostics. | [Lint log](../logs/qa-baseline-2026-12-17/lint-detail.log) |
| `npm run typecheck` | Exit 0. Backend TypeScript passed. | [Type check log](../logs/qa-baseline-2026-12-17/typecheck.log) |
| `npm run build` | Exit 0. Backend compile, frontend project type checking, and Vite production build passed. | [Build log](../logs/qa-baseline-2026-12-17/build.log) |

The combined run is the count of unique baseline tests. The component runs above overlap with it. The supplementary checks below are separate observations against the same revision.

## Workflow and role coverage

| Area | Verified behavior |
| --- | --- |
| Authentication and roles | Browser sign-in and dashboard/API access worked for Super Admin, Principal, IT Admin, Vice Principal Academic, junior and senior Section Heads, a homeroom teacher, and a science teacher with a subject-only assignment for Grade 8-A. The backend suite covered pending, rejected, suspended, and deactivated accounts, forced password change, and role guards. See the sign-out and role-label issues below. |
| Dashboards and scope | Principal saw 220 students and 18 classes. The Vice Principal received 18 classes. Junior and senior Section Heads received 8 and 10 classes respectively, and the cross-section checks matched the seeded assignments. The classroom status screen loaded for the principal and both heads. |
| Students and academics | Search by admission number, full profile, and class roster loaded. The student CSV preview detected duplicates and a valid upload committed. The current academic year returned 3 terms and the subject catalogue returned 19 subjects. The impossible DOB check failed in preview and on import. |
| Staff, users, sections and classes | Staff directory and class and section screens loaded. Existing tests covered registrations, verification, staff CSV, role changes, class management, and assignment scope. Both full-system staff browser tests passed, covering profile, login email and password changes and the responsive staff directory. |
| Attendance and offline synchronization | Existing tests covered daily registers, submit validation, mobile roll-call logic, revision conflicts, queue scoping, stale review, migration and retries. Grade 8-A attendance was read-only for the science subject assignment. A production browser queued a real offline draft and synced it to server revision 1 after reconnect. Reopening the cached roster after an offline reload failed. |
| Reports and classroom tracking | Daily and monthly attendance report screens and API responses were verified. The existing suite covered report calculations and scoping, classroom status entry and history, timetable periods, and classroom CSV export. |
| Settings, calendar, audit and backup | School profile, timetables, calendar and audit loaded. A focused browser check used the visible calendar Edit button, saved a holiday, observed the month and list views and the classroom closure banner, then removed it. JSON backup export passed. The existing tests confirmed that the live restore and reset guards return their disabled responses. |

Supplementary evidence lives in [workflow-probes.log](../logs/qa-baseline-2026-12-17/workflow-probes.log), [focused-probes.log](../logs/qa-baseline-2026-12-17/focused-probes.log), and [closing-probes.log](../logs/qa-baseline-2026-12-17/closing-probes.log). The first calendar probe waited on the wrong API prefix. The corrected focused check is the calendar workflow result.

## Confirmed issues and fixing order

| Priority | Finding | Observed evidence and recommended next change |
| --- | --- | --- |
| P0 | **Production offline attendance cannot reliably reopen** | Offline refresh after the first online register visit failed to render attendance even though IndexedDB held a roster. After an online warm reload, the attendance screen rendered offline but showed **No Sections Assigned** and gave no way to select that cached roster. The attendance hierarchy falls back to empty lists when its API calls fail. Prioritize cold app-shell caching and restoration of the user's cached section and class context. [Service worker](../client/public/sw.js) · [Attendance hierarchy](../client/src/pages/Attendance.tsx#L266) · [First visit](../logs/qa-baseline-2026-12-17/focused-probes.log) · [Warm reload](../logs/qa-baseline-2026-12-17/closing-probes.log) |
| P0 | **Browser Sign Out leaves server revocation unrequested** | The production UI cleared local login state and returned to sign-in without making the server logout request. The direct server endpoint has a passing revocation test, while the browser walkthrough only observes a return to login. Connect sign-out to the existing endpoint and cover the online revocation and offline queue-preservation behavior together. [Client handler](../client/src/App.tsx#L135) · [Server handler](../server/src/routes/auth.ts#L571) · [Browser observation](../logs/qa-baseline-2026-12-17/workflow-probes.log) |
| P1 | **Student CSV import accepts an impossible birth date** | Preview marked `2026-02-30` valid with zero row errors. The synthetic commit imported the row, and reading the student record returned the same date. Validate calendar dates in both preview and commit, and cover invalid, leap-day and valid inputs. [Import validation](../server/src/routes/students.ts#L445) · [Preview](../logs/qa-baseline-2026-12-17/focused-probes.log) · [Commit](../logs/qa-baseline-2026-12-17/closing-probes.log) |
| P1 | **Backend runner can report a terminated test process as a pass** | A simulated child exit 1 produced npm exit 1. A simulated signal termination produced npm exit 0 because the runner defaults a null status to success. The browser aggregate correctly returned 1 in both cases. Treat signal and spawn failures as failed checks and print the reason. [Backend runner](../server/test/helpers/run_backend.ts#L35) · [Fault simulation](../logs/qa-baseline-2026-12-17/failure-reporting.log) |
| P1 | **Full-system calendar test selects a hidden button** | At line 194, the generic first Edit selector found a control in an inactive panel and timed out. A role locator scoped to the active calendar panel passed the focused create, view, live status, and removal path. Scope the remaining calendar selectors and rerun the full browser suite. The original case's later browser CSV import and exam-day segments remain unverified by that case. Calendar CSV and day-type behavior passed their API tests. [Failing test](../server/test/full_system_browser_real.test.ts#L194) · [Aggregate failure](../logs/qa-baseline-2026-12-17/browser.log) · [Focused workflow](../logs/qa-baseline-2026-12-17/focused-probes.log) |
| P1 | **Standalone walkthrough can exit successfully with no browser coverage** | Simulated browser launch failure produced 0 passed, 9 skipped and exit 0. The actual browser run passed all nine. Require a compatible engine or report a nonzero exit when the requested suite runs zero cases. [Walkthrough setup](../server/test/principal_walkthrough_browser_real.test.ts#L119) · [Missing-browser simulation](../logs/qa-baseline-2026-12-17/walkthrough-missing-browser.log) |
| P2 | **IT Administrator is labelled Principal in the sidebar** | The IT Administrator signed in with the expected stored system role and administrative navigation. The sidebar displayed **Principal** because it uses the same label for every `admin` account. The Vice Principal also displayed the generic Sectional Head label. Use the assigned office or a neutral role label and retain coverage for the role variants. [Sidebar mapping](../client/src/components/Sidebar.tsx#L71) · [Role evidence](../logs/qa-baseline-2026-12-17/workflow-probes.log) |

## Review blockers and essential missing coverage

- **Confirm the demo scope before sign-off.** The README and demo checklist describe examinations, marks entry, moderation and printable terminal report cards. At this revision the principal menu had no marks, examination or terminal report entry, and the documented marks sheet API returned HTTP 404. These workflows were unavailable for QA. Treat them as a scope blocker if the review expects them. The README also describes live restore and demo reset as available while this branch deliberately guards both operations. [README claims](../README.md#module-3-marks-management) · [Demo checklist](demo/MVP_FUNCTIONALITY_CHECKLIST.md) · [Guard implementation](../server/src/routes/admin.ts#L1619) · [Scope probe](../logs/qa-baseline-2026-12-17/closing-probes.log)
- **Add release-bundle attendance coverage.** Test initial roster caching, offline reopening after a reload or browser restart, offline save, and reconnect with persistence and one applied revision. Add a real mobile roll-call browser path alongside the existing pure state tests.
- **Exercise real UI sign-out and shared-browser switching.** Assert server revocation, roster cleanup, and preservation of the correct user's pending attendance. One existing shared-browser test directly deletes a fixture from IndexedDB, and the current sign-out walkthrough checks the login screen.
- **Add CSV validation and runner regression cases.** Cover invalid student DOBs in preview and commit, browser absence and terminated child failures, and calendar operations through the visible tab. Once the calendar test reaches its later sections, rerun browser coverage for calendar bulk CSV, exam-day messaging, and the classroom CSV download.

For the two-day review window, prioritize the offline attendance and sign-out paths, the test-runner failure signals, and the calendar Playwright selector. Re-run `npm run test:all` after fixes and explicitly confirm the review scope for examinations and report cards.

## Repository closeout

The tracked application, dependency manifests, lockfiles, and existing tests match the baseline. The only review deliverable is this report on local `mvp-final-qa`. QA logs and temporary harness scripts are in the Git-ignored `logs/qa-baseline-2026-12-17/` directory. The pre-existing clean review ZIP retained its original SHA-256. No commits, merges, pushes, deployments, or application fixes were made.
