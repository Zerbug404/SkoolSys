# SkoolSys v2.0.1 — Hostinger Node.js deployment

This deployment serves the built React app and Express API from one Node.js
process at `https://kcc.haction.lk`. Do not deploy the `main` branch or run the
demo seed against school data.

## Confirm hosting capabilities before setup

The Hostinger plan and hPanel account must provide all of the following:

- A managed Node.js application with Node.js **22.12 or later**. SkoolSys uses
  Node's built-in `node:sqlite` module; do not select a runtime that lacks it.
- A writable SQLite directory that is **outside the public web root**, is
  writable by the Node.js app user, and persists when the app is rebuilt or
  redeployed. The database uses SQLite WAL mode, so the directory must also
  allow SQLite to create and remove sibling `-wal` and `-shm` files.
- hPanel environment variables for the application, HTTPS/domain assignment,
  and a deployment method that can use the `deploy/hostinger` branch.

These are account/plan capabilities, not repository settings. Confirm them
with Hostinger before using real school data. If a durable writable directory
or the required Node version is unavailable, stop and choose a suitable
hosting plan; do not put the database in a deployment directory that may be
replaced.

## hPanel application settings

In hPanel, open **Websites → Manage** for the site, then open its **Node.js**
application settings (the exact menu label can vary by plan). Create or edit
the app with:

| Setting | Value |
| --- | --- |
| Source repository | `Zerbug404/SkoolSys` |
| Branch | `deploy/hostinger` |
| Application/repository root | The repository root containing the root `package.json` |
| Node.js version | `22.12` or later; use the newest supported LTS that provides `node:sqlite` |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Startup command | `npm start` |
| Application domain | `kcc.haction.lk` |
| Public URL | `https://kcc.haction.lk` |

If hPanel has no separate install/build fields, use its normal root `npm ci`
install and configure its build/deploy step to run `npm run build`. The root
scripts build both `server/dist` and `client/dist`; `npm start` launches the
compiled Express server. Do not set a separate static-site document root to
`client/`: Express serves the UI, API and SPA routes from the same origin.

Map `kcc.haction.lk` to this Node.js app in hPanel and enable/issue its HTTPS
certificate there. Do not change DNS if the domain is already mapped to this
Hostinger site. Verify the app's public URL is HTTPS before entering real data.

## Environment variables

Add these in the Node.js app's hPanel environment-variable settings, not to
Git, a committed `.env` file, or a public directory:

| Name | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `JWT_SECRET` | A unique random secret of at least 32 characters (use the command below) |
| `JWT_EXPIRES_IN` | `7d` (or a shorter approved lifetime) |
| `CLIENT_URL` | `https://kcc.haction.lk` |
| `TRUST_PROXY` | `true` when the app is behind Hostinger's reverse proxy; the app trusts one proxy hop unless this is `false` |
| `DB_PATH` | Absolute path to the persistent private SQLite file, e.g. `/home/<account>/private/skoolsys/skoolsys.db` |
| `PORT` | Leave to hPanel/the managed Node.js runtime; do not hard-code a port |

Generate a secret locally with Node.js and paste its output directly into
hPanel:

```sh
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Replace `<account>` in the example with the real account path shown in hPanel.
Create the parent directory before the first start, ensure the app user can
write to it, and confirm with Hostinger that it is persistent across
redeployments. SQLite needs write access to the directory as well as the DB
file. Do not use a relative path, `~`, `$HOME`, `public_html`, or the source
checkout as `DB_PATH`.

The server validates `JWT_SECRET` and refuses to start if it is missing or
shorter than 32 characters. Keep the secret private and rotate it only with an
approved session/token invalidation plan.

## Deploy and verify

1. Wait for CI to pass on the pull request from `deploy/hostinger` into `main`.
   After approval, deploy **the `deploy/hostinger` branch** using hPanel's
   deployment action. Do not merge this PR or trigger a Hostinger deployment as
   part of CI validation.
2. Set the environment variables and persistent `DB_PATH` before starting the
   app. Do not run `npm run seed` on production.
3. Use hPanel's application logs to confirm a successful startup. If it exits,
   check the selected Node.js version, file permissions, `DB_PATH`, and
   `JWT_SECRET`; do not weaken the startup checks.
4. Open `https://kcc.haction.lk/api/health` and confirm it returns HTTP 200 and
   JSON with `"status":"healthy"`.
5. Open `https://kcc.haction.lk/` and a client-side route such as
   `https://kcc.haction.lk/students`. Both should return the React app; API
   requests should remain on the same HTTPS origin.
6. Confirm the database file is at the configured private path and survives an
   hPanel rebuild/redeploy before entering school data.

## Back up and restore SQLite

Keep backups outside the code/deployment directory and outside `public_html`.
Download each verified backup to a separate, access-controlled location. Take
and test backups before every application update; retain at least one
off-host copy according to the school's retention policy.

### Create a verified online snapshot

Run this in an SSH session on the hosting account. Replace both example paths
with absolute paths and choose a new destination filename for every backup.
The source value must match the app's `DB_PATH`.

```sh
BACKUP_DIR='/home/<account>/private/skoolsys-backups'
BACKUP="$BACKUP_DIR/skoolsys-$(date -u +%Y%m%dT%H%M%SZ).db"
mkdir -p "$BACKUP_DIR"
DB_PATH='/home/<account>/private/skoolsys/skoolsys.db' node -e '
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
if (!fs.existsSync(process.env.DB_PATH)) throw new Error("DB_PATH does not exist");
const source = new DatabaseSync(process.env.DB_PATH);
const integrity = source.prepare("PRAGMA integrity_check").get();
if (integrity.integrity_check !== "ok") throw new Error("Source database integrity check failed");
const target = process.argv[1];
const quote = String.fromCharCode(39);
const sqlPath = quote + target.replaceAll(quote, quote + quote) + quote;
source.exec("VACUUM INTO " + sqlPath);
source.close();
const backup = new DatabaseSync(target, { readOnly: true });
const result = backup.prepare("PRAGMA integrity_check").get();
backup.close();
if (result.integrity_check !== "ok") throw new Error("Backup integrity check failed");
console.log(`Verified ${target}`);
' "$BACKUP"
```

The `VACUUM INTO` snapshot is consistent with SQLite WAL mode and refuses to
overwrite an existing destination. Use a unique filename for every backup.
Download the resulting file off-host and restrict access because it contains
school records.

### Restore a snapshot

Restore only during a planned maintenance window:

1. Stop the Node.js app in hPanel and wait for it to stop. Set `RESTORE` to the
   verified backup and `DB_PATH` to the app's exact configured path:

   ```sh
   RESTORE='/home/<account>/private/skoolsys-backups/skoolsys-backup.db'
   DB_PATH='/home/<account>/private/skoolsys/skoolsys.db'
   STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
   node -e '
   const { DatabaseSync } = require("node:sqlite");
   const db = new DatabaseSync(process.argv[1], { readOnly: true });
   const result = db.prepare("PRAGMA integrity_check").get();
   db.close();
   if (result.integrity_check !== "ok") throw new Error("Restore source integrity check failed");
   ' "$RESTORE"
   ```

2. Preserve the current database and sidecars, then atomically replace the
   database with the verified snapshot. Keep the original backup unchanged:

   ```sh
   cp -p "$DB_PATH" "$DB_PATH.pre-restore-$STAMP"
   for suffix in -wal -shm; do
     if [ -f "$DB_PATH$suffix" ]; then
       mv "$DB_PATH$suffix" "$DB_PATH.pre-restore-$STAMP$suffix"
     fi
   done
   cp -p "$RESTORE" "$DB_PATH.restore-$STAMP"
   mv "$DB_PATH.restore-$STAMP" "$DB_PATH"
   ```

3. Ensure the restored file and its parent directory have ownership/permissions
   for the Node.js app user. Do not place it in the repository or public web
   root.
4. Start the app in hPanel, check its logs and `/api/health`, then perform an
   authorized application-level data check before ending maintenance.
5. Keep the pre-restore files and the source backup until the restore has been
   independently verified. If startup or validation fails, stop the app and
   recover the preserved files; never overwrite the backup itself.

Do not copy a live SQLite `.db` file by itself as a backup while the app is
running. Use the snapshot procedure above, which includes committed WAL data.
