# SkoolSys v2.0.1 final acceptance results

**19 December 2026 · Asia/Colombo · `mvp-final-qa`**

The independent acceptance report recorded 322 passing tests on the earlier build under Node.js 22 and 24. The acceptance corrections use the existing test infrastructure and disposable synthetic SQLite fixtures. The final Windows run used Node.js 24.18.0, npm 12.0.2, Playwright 1.64.1 and Chrome 158.0.8127.108.

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run lint` | Passed with no reported warnings | [Lint](../logs/qa-acceptance/final-lint.log) |
| `npm run typecheck` | Passed | [Backend TypeScript](../logs/qa-acceptance/final-typecheck.log) |
| `npm run build` | Passed, including frontend TypeScript and both production builds | [Production build](../logs/qa-acceptance/final-build.log) |
| Targeted reporting, student integrity and classroom API tests | 40 passed | [API tests](../logs/qa-acceptance/targeted-backend.log) |
| Same-day transfer and both finalization orders | 13 reporting tests passed | [Transfer and reporting](../logs/qa-acceptance/transfer-reporting.log) |
| `npm run test:all` | 333 passed, 0 failed, 0 skipped and 0 cancelled | [Combined suite](../logs/qa-acceptance/final-test-all.log) |
| Seeded role and dashboard smoke check | 16 of 16 passed across eight accounts at desktop and phone widths | [Role smoke](../logs/qa-acceptance/role-smoke.log) |

The initial combined run correctly exited 1 when Playwright could see the disposal confirmation but the review panel intercepted normal clicks. The final build raises the confirmation above that panel. The regression requires a normal click and verifies removal from the review list. [Initial combined run](../logs/qa-acceptance/test-all.log)

## Release corrections

- **Roster access and offline work.** Two real tabs shared one browser session. A denied mobile save returned 403, synchronization returned a per-item authorization rejection, and expired synchronization returned 401. The tests verified roster removal from the page and IndexedDB, confirmed server sign-out with the old token returning 401, signed into a second account, and checked that the first account’s pending or rejected records remained isolated. An offline browser-clock test verified the existing token expiry while disconnected.
- **Transfer-day attendance.** Live API requests submitted and corrected attendance on both sides of a same-day transfer. The reports counted one official pupil-day, and matching absences produced one follow-up. Conflicting marks appeared once as **Needs review** and produced zero absence follow-ups. SQLite retained both class entries and exact remarks. The lowest session ID provides a stable reporting location for matching marks. School approval of authoritative class ownership and disagreement handling is pending.
- **Attendance notes and correction.** A conflict followed by an ordinary save and API reopen preserved the class note and both pupil remarks at revision 4. A mobile view switch after a 409 retained the local correction. The teacher then explicitly submitted the change against the current revision. SQLite confirmed a late mark and the original class note.
- **Rates and validation.** The profile API returned 75% for six attended days out of eight, including two late days. The calendar distinguishes present, absent, late, and excused. Zero assessed days display an unassessed state. The dashboard displayed a loading message and then a zero-class state without reporting 100%. Blank, whitespace, missing, and null CSV genders all failed validation. SQLite confirmed those rows were absent. Classroom overview rejected unsupported, malformed, empty, and repeated period inputs.
- **Phone workflows and hosting.** Both classroom save actions accepted normal touch input at 375 × 812 and 390 × 844, with the correct statuses and teaching period persisted. Chrome reopened the production app offline using static-first Express, assets carrying `Vary: Origin`, static files mounted after the API middleware, and Vite preview. The offline attendance regression checked that reconnect saved the intended date.

[Finding-by-finding tracker](QA_REMEDIATION_TRACKER.md)

## Readiness

**Synthetic demonstration · Ready for the verified MVP workflows.** Use the disposable demo fixture and an in-year date such as 10 December 2026. The package contains the loaded principal dashboard and mobile teacher register from that date. [Demo guide](demo/PRINCIPAL_DEMO_GUIDE.md)

**Real-school pilot · Hold.** The school needs to approve transfer-day ownership, disputed marks, the excused-day denominator, subject enrollment editing and reinstatement, the interaction of appointments and assignments, academic vice-principal visibility, and permitted classroom observation dates. Verify actual homerooms, year setup and timetable mappings before using a school ledger.

The operating rehearsal still needs the intended production host, physical Android and iOS/Safari, installed app updates, keyboard and 200% zoom checks, long offline retention and reconnect, and expected school load. An offline device learns about a server-side revocation when it next contacts the server. An offline sign-out clears local access and explicitly reports that server sign-out could not be confirmed. Rehearse backup, restoration, migration, row reconciliation, SQLite integrity, and foreign keys on an authorized copy of the real ledger. Prior disposable backup and restoration evidence remains available. [Local setup](development/SETUP.md) · [Original QA baseline](QA_BASELINE_REPORT.md)

## Review materials and branch protection

- [Loaded principal dashboard, 1440 × 1000](../review-screenshots/desktop-principal-dashboard.png)
- [Loaded teacher attendance register, 390 × 844](../review-screenshots/mobile-teacher-attendance.png)

The tested application and regressions are at `2ab55b6`. The clean source archive contains the two images in `review-screenshots/`, the final reports, and the original QA baseline. Raw logs and prior archives remain in the workspace. The local and remote `MVP-LOOK` references were verified at `a3f3822d31d408abc8ddaf06a380a69a208cfbf3`. The existing local SQLite file and original QA baseline matched their recorded hashes. All acceptance commits are local to `mvp-final-qa`. No merge, push or deployment occurred.
