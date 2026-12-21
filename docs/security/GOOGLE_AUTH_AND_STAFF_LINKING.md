# Google Sign-In & Staff Account Linking Operations Guide

This document covers the architecture, schema compatibility notes, cutover configuration, operator bootstrap CLI, and rollback steps introduced in schema migration **011** (`mvp/v2.0.3`).

## 1. Separated Identity Architecture

SkoolSys separates **school staff records** from **login accounts**:

- `staff`: Authoritative school directory record (name, role, `is_active`, `contact_email`, `is_quarantined`). Contains **no** passwords, usernames, or authentication tokens. Staff can be created individually or imported via CSV without credentials and immediately assigned to classes or sections.
- `user_accounts`: Login identity (`provider = 'google' | 'legacy'`, immutable `provider_subject` such as Google `sub`, `email_snapshot`, `token_version`, `status`).
- `staff_account_links`: Explicit link ledger (`staff_id`, `account_id`, `linked_at`, `ended_at`, `ended_reason`).
  - One staff record can have **multiple concurrent active links** (`1:N`, e.g., phone + laptop Google accounts).
  - One login account can have **at most one open link** (`ended_at IS NULL`, enforced by a unique partial index `idx_unique_open_link_per_account`).
- `access_requests`: Pending, approved, or rejected Google sign-in requests (`submitted` / `pending` / `approved` / `rejected`). Never exposes `internal_notes` to non-admins.
- `google_auth_challenges`: Single-use cryptographic nonces bound to an HttpOnly cookie (`skoolsys_g_challenge`).
- `quarantined_legacy_registrations`: Historical `pending_verification` / `rejected` pre-V11 self-registrations isolated during Migration 011 without login privileges.

### Preserved Legacy Foreign Key Column Names

Migration 011 renames `users` to `staff` preserving all existing `staff.id` primary keys (`ALTER TABLE users RENAME TO staff` rewrites SQLite foreign key constraints automatically). For strict backward compatibility with historical attendance, reports, and audit records, several columns keep their historical `user_id` / `teacher_id` naming while referencing `staff(id)`:

| Table | Preserved Column(s) | Semantic Target |
|---|---|---|
| `staff_profiles` | `user_id` | `staff(id)` |
| `assignment_history` | `staff_user_id`, `changed_by_user_id` | `staff(id)` |
| `section_head_assignments` | `user_id` | `staff(id)` |
| `classes` | `class_teacher_id` | `staff(id)` |
| `teacher_assignments` | `teacher_id` | `staff(id)` |
| `attendance_sessions` | `taken_by_user_id` | `staff(id)` (+ `taken_by_account_id` -> `user_accounts(id)`) |
| `attendance_sync_receipts` | `user_id` | `staff(id)` (+ `account_id` -> `user_accounts(id)`) |
| `classroom_period_statuses` | `substitute_teacher_id`, `recorded_by_user_id` | `staff(id)` (+ `recorded_by_account_id` -> `user_accounts(id)`) |
| `academic_staff_authorizations` | `user_id`, `granted_by_user_id`, `revoked_by_user_id` | `staff(id)` |
| `school_calendar_overrides` | `created_by_user_id`, `updated_by_user_id` | `staff(id)` |
| `audit_logs` | `user_id` | `staff(id)` (+ additive `acting_account_id`, `acting_staff_id`, `target_account_id`, `target_staff_id`, `request_id`, `link_id`, `prev_state`, `new_state`, `reason`) |

## 2. Environment Configuration

Configure `server/.env` (see [server/.env.example](file:///d:/INDEX/Skool%20Sys/Skool%20Sys%20Host/SkoolSys/server/.env.example)) and `client/.env` (see [client/.env.example](file:///d:/INDEX/Skool%20Sys/Skool%20Sys%20Host/SkoolSys/client/.env.example)):

```env
# Server
APP_ORIGIN=https://your-school-domain.example
GOOGLE_LOGIN_ENABLED=true
GOOGLE_CLIENT_ID=<YOUR_GOOGLE_WEB_CLIENT_ID>.apps.googleusercontent.com
LEGACY_PASSWORD_LOGIN_ENABLED=false
LEGACY_ADMIN_RECOVERY_ENABLED=false
OFFLINE_SESSION_MAX_AGE_HOURS=24
```

### Security Invariants
- Never commit real Google OAuth client IDs or `JWT_SECRET` values into the repository.
- Server startup validates that `GOOGLE_CLIENT_ID` is non-empty, not a placeholder, and ends with `.apps.googleusercontent.com` whenever `GOOGLE_LOGIN_ENABLED=true`.
- Every `/api/auth/*` mutation endpoint checks `Origin` / `Sec-Fetch-Site` against `APP_ORIGIN` / `CLIENT_URL`.
- No automatic linking by email or display name ever occurs; staff links require explicit admin review in **User Management** or the operator CLI below.

## 3. Initial Administrator Bootstrap CLI

To link the first Google administrator login without temporary passwords or automatic email matching:

1. Ensure the administrator's `staff` record exists (`role = 'admin'` or `'super_admin'`, `is_active = 1`).
2. Have the administrator sign in with Google in the browser and submit an access request; note its Request ID (`access_requests.id`).
3. Verify the Google identity out-of-band, then run on the server host:

```bash
cd server
npx tsx src/scripts/bootstrap_google_admin.ts --request-id <REQUEST_ID> --staff-id <STAFF_ID> --confirm-identity
```

- Once a Google admin link exists, repeat execution refuses unless `--allow-additional` is explicitly passed.
- Set `GOOGLE_ADMIN_BOOTSTRAP_DISABLED=true` in production `.env` after initial provisioning.

## 4. Cutover & Break-Glass Recovery

1. **Dual-mode transition**: Keep `LEGACY_PASSWORD_LOGIN_ENABLED=true` while staff link their Google accounts.
2. **Cutover**: Set `LEGACY_PASSWORD_LOGIN_ENABLED=false`. Ordinary `/api/auth/login` password requests fail with `410`.
3. **Optional Break-Glass Admin Recovery**: Setting `LEGACY_ADMIN_RECOVERY_ENABLED=true` permits `admin`/`super_admin` legacy credentials only (all teachers remain blocked) and emits a `LEGACY_ADMIN_RECOVERY_LOGIN` audit log. Disable again immediately after emergency access.

## 5. Offline Client Partitioning (IndexedDB v3)

- `skoolsys_offline_db` v3 partitions cached rosters and pending attendance mutations by `schoolId`, `accountId`, `staffId`, `linkId`, `academicYearId`, `classId`, and `date`.
- Upgrading from v2 automatically quarantines any pending offline mutations lacking `accountId` or `linkId` into `quarantined_attendance` (`source: 'indexeddb_v2_unlinked'`).
- On logout, session expiration, link revocation, or cross-tab account switching, cached rosters for the prior account/link are purged while unsynced offline mutations remain safely partitioned under their owning `accountId`/`linkId`.

## 6. Database Backup & Rollback Procedure

- On startup before applying Migration 011 to a file-backed database, `initDatabase()` automatically creates a verified WAL snapshot in `backups/`.
- To roll back a migration before accepting live post-V11 writes:
  1. Stop the backend server process.
  2. Restore the pre-migration snapshot via `restoreFromBackup` or copy the verified `.db` backup back over `DB_PATH` (removing stale `-wal` and `-shm` files).
  3. Deploy the prior server build and restart.
