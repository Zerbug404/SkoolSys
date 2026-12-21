# SkoolSys v2.0.1

SkoolSys is a school management MVP for Grades 6–13. It runs locally with React and Vite, an Express API, and SQLite.

## Included workflows

- Student records, guardian and enrollment details, search, CSV import preview, and roster export
- Desktop and mobile attendance, draft and final registers, absence reasons, offline drafts, and revision-aware synchronization
- Daily and monthly attendance reports and submitted-register absence follow-up
- Staff profiles, account verification, role and assignment administration, and scoped dashboards
- School sections, classes, academic years and terms, subject catalogue, timetables, and calendar overrides
- Classroom status walkthroughs, history, and CSV export
- Audit event viewer and restricted administrative JSON export

An exam day is a calendar override. Examination administration, marks processing, publication, and terminal report cards are outside this release. Live restore and demo reset are disabled.

## Local setup and demonstration

Use Node.js 22.12 or later on a supported release line. The [development setup guide](docs/development/SETUP.md) covers locked installs, local configuration, a disposable demo seed, and testing. The [principal demo guide](docs/demo/PRINCIPAL_DEMO_GUIDE.md) gives the rehearsal steps and an in-year attendance date.

| Service | Local address |
| --- | --- |
| Web application | [localhost:5173](http://localhost:5173/) |
| API liveness | [localhost:5000/api/health](http://localhost:5000/api/health) |

From the repository root, run `npm run dev:server` and `npm run dev:client` in separate terminals. Run `npm run build` before `npm run test:browser` or `npm run test:all` to exercise the production frontend.

For recovery, an authorized operator should take and verify a SQLite snapshot, then rehearse restoring to a separate file with the application stopped. The JSON export has restricted fields and is intended for authorized record inspection. [Development setup and recovery](docs/development/SETUP.md)

For managed Hostinger Node.js hosting, see [Hostinger deployment instructions](HOSTINGER_DEPLOYMENT.md).
