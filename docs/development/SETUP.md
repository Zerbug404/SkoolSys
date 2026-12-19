# Local development and synthetic QA

## Install from the lockfiles

Use Node.js 22.12 or later on a supported release line and npm. From the repository root, install the three packages with their development dependencies. The backend start script resolves the local `tsx`.

```powershell
npm ci --include=dev
npm --prefix server ci --include=dev
npm --prefix client ci --include=dev
```

## Configure and seed a new disposable database

The example backend environment file lists the available variables. Set a random JWT signing secret of at least 32 characters. The following PowerShell example uses a new development-only fixture. Run it from the repository root and ensure the named database file is new. The seed requires explicit disposable authorization and confirmation.

```powershell
$env:NODE_ENV = 'development'
$env:DB_PATH = Join-Path (Get-Location).Path 'server/skoolsys-demo.db'
$env:JWT_SECRET = node -p "require('node:crypto').randomBytes(48).toString('hex')"
npm --prefix server run seed -- --confirm-seed --allow-disposable-seed
npm run dev:server
```

To persist local settings across sessions, save the database path and generated secret in the ignored `server/.env` file. The seed CLI reads its process environment, so supply the database path directly when seeding. Start `npm run dev:client` in a second terminal and open [localhost:5173](http://localhost:5173/). The health endpoint reports service liveness. Verify database readiness with a normal sign-in and scoped record read.

Keep demo data in the disposable fixture. The seed refuses production and staging and guards existing populated databases. Use the demo guide's in-year date for an attendance rehearsal. [Principal demo](../demo/PRINCIPAL_DEMO_GUIDE.md)

Online Sign Out asks the API to revoke all sessions for that account. Offline sign-out clears the local session and roster cache. Pending work remains tied to the original account and needs a fresh sign-in before synchronization.

## Run the checks

Build with a normal production environment. Use the existing local browser or install Playwright Chromium from the project, then run suites with isolated database settings.

```powershell
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
npm run lint
npm run typecheck
npm run build
npm exec -- playwright install chromium
$env:NODE_ENV = 'test'
$env:DB_PATH = ':memory:'
$env:JWT_SECRET = node -p "require('node:crypto').randomBytes(48).toString('hex')"
npm test
npm run test:browser
npm run test:all
```

## Backup and recovery

An authorized operator performs recovery during offline maintenance. Use the SQLite backup utility to produce and verify a point-in-time snapshot. Restore to a separate, new SQLite file for rehearsal. Verify `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, counts, and representative records before any operational cutover. Keep the original database and its accompanying WAL files together. A genuine school ledger needs an independently verified upgrade and restore rehearsal before use. [SQLite backup utility](../../server/src/db/backupUtils.ts)

The administrative JSON export omits credential material and other restricted fields. It still contains student and staff data. Store it securely and restrict access. The audit viewer displays recorded events. Transactional audit writes roll back their associated edit on failure where explicitly implemented.
