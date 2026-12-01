# Stage C — Live PostgreSQL Verification Report

Date: 2026-12-01  
Repo: `C:\Users\shiba\Documents\workdesk` (branch `main`, HEAD `b8e0fdb`)  
Scope: Live PostgreSQL verification only. No public deployment, no real data migration, no Stage D.

## Phase 1 — Safety checks

- Git status inspected; existing Stage A/B/C modifications preserved (no reset/clean/stash/revert).
- Real SQLite DB not modified and no SQLite migrations run against PostgreSQL.
- Existing SQLite backup present: `C:\Users\shiba\AppData\Local\Temp\opencode\workdesk-stage-c-20261201-205043.db.backup` (278,528 bytes).
- SQLite pre-check: `integrity_check=ok`.
- Docker initially unavailable; verification paused and resumed only after user confirmed Docker running. `docker info` server version `29.8.0` (Docker Desktop/WSL2).

## Phase 2 — Disposable PostgreSQL

- Image: `postgres:16-alpine`
- PostgreSQL version: `PostgreSQL 16.15 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit`
- Container: `workdesk-stage-c-verify-ca514968` (isolated, no user-data volume, removed after verification)
- Port binding: `127.0.0.1:55510->5432/tcp` (localhost only)
- Temporary database/user: `workdesk_test` / `workdesk_test`; temporary password generated at runtime and not recorded in this report.
- No existing Docker containers/volumes/databases modified or removed.

## Phase 3 — Fresh PostgreSQL migration

- Adapter/client path used: app Prisma config/provider selection with `DATABASE_PROVIDER=postgresql`, `DATABASE_URL` pointing to disposable DB; migrations via Prisma CLI with `prisma.config.mjs` + `prisma/schema.postgresql.prisma`.
- Initial deploy attempt failed with exact error: `P3018 ... Database error: error encoding message to server: string contains embedded null` for `20261201000000_workdesk_postgresql_baseline`.
- Diagnosis: `prisma/migrations-postgresql/20261201000000_workdesk_postgresql_baseline/migration.sql` was UTF-16LE with NUL bytes (Stage C artifact encoding defect). Corrected by regenerating SQL from `prisma migrate diff --from-empty --to-schema prisma/schema.postgresql.prisma --script` and writing UTF-8 (no BOM). Disposable DB schema was dropped/recreated before retry; no historical SQLite migration edited.
- Retry result: migration applied successfully; `_prisma_migrations` records `20261201000000_workdesk_postgresql_baseline` applied, not rolled back.
- Drift check: `prisma migrate diff --from-config-datasource --to-schema prisma/schema.postgresql.prisma --script` returned `-- This is an empty migration.`

## Schema / constraints / indexes / foreign keys

Tables present (16): `_prisma_migrations`, `Activity`, `Attachment`, `Comment`, `Invitation`, `Issue`, `Notification`, `PasswordResetToken`, `Project`, `Session`, `Task`, `TaskHistory`, `TaskLink`, `User`, `Workspace`, `WorkspaceMember`.

Key checks observed:
- Primary keys present on all application tables and `_prisma_migrations`.
- Unique constraints/indexes include `User.email`, `User.workspaceId`, `Session.token`, `Invitation.tokenHash`, `PasswordResetToken.tokenHash`, `Notification.dedupeKey`, `Attachment.storagePath`, `WorkspaceMember(userId,workspaceId)`.
- Expected non-unique indexes present (workspace/activity/task/comment/issue/session/project/invitation/password reset/task history/task link/notification).
- Foreign keys present for all modeled relations, including cascade/restrict/set-null behaviors as defined in PostgreSQL schema (e.g., Task/Comment/Attachment/Issue cascade from Task; Invitation/WorkspaceMember cascade from Workspace/User; Project/Task workspace/project SET NULL where modeled).

## Phase 4 — Real PostgreSQL integration tests

- Added focused test: `tests/postgresql.integration.test.mjs` (skips unless `DATABASE_PROVIDER=postgresql` and PostgreSQL `DATABASE_URL` are set, so SQLite `npm test` is unaffected).
- Execution: `node --test --experimental-strip-types tests/postgresql.integration.test.mjs` against disposable PostgreSQL using real `PrismaPg` adapter + generated PostgreSQL Prisma client.
- Result: **7/7 passed, 0 failed**.

Covered:
- Connection/health query (`SELECT 1`).
- User creation/retrieval.
- Workspace creation, membership/roles, workspace isolation.
- Project/task creation/updates, task status transition, comments/notifications/issues.
- Invitation hash-only token storage, invitation acceptance via `acceptWorkspaceInvitation`, acceptedAt/member creation.
- Unique constraint enforcement, foreign-key enforcement, transaction rollback.
- Concurrent task updates and Date/timestamp handling.

Not covered by live app E2E: full registration/login HTTP flows, attachment upload, full invitation email/webhook flow, Redis-backed rate limiting. DB-level operations for core entities were verified.

## Phase 5 — Application compatibility

- Started app with `DATABASE_PROVIDER=postgresql` against disposable DB (`next start -p 3102`, production mode). No SQLite env config files modified.
- Health: `GET /api/health` -> `200 {"status":"ok","database":"connected"}`.
- Pages/endpoints smoke: `/login` 200, `/register` 200, `/projects` 200, `/team` 200, `/dashboard` 404 (route not present in this app build; not treated as PostgreSQL failure), `/api/workspaces` 401, `/api/projects` 401, `/api/tasks` 401.
- Switched back to SQLite (`DATABASE_PROVIDER=sqlite`, `DATABASE_URL=file:./prisma/workdesk.db`, `next start -p 3103`): `GET /api/health` -> `200 {"status":"ok","database":"connected"}`.
- Both temporary app processes stopped.

## Phase 6 — CI verification

Inspected `.github/workflows/ci.yml` `postgres-verify` job:
- Uses `postgres:16-alpine` service with health check (`pg_isready`), interval/timeout/retries.
- Correct env: `DATABASE_PROVIDER=postgresql`, `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/workdesk_stage_c` (ephemeral CI credentials, not production).
- Runs `npm ci`, `npm run db:generate:all`, `prisma migrate deploy`, and `prisma migrate diff --from-config-datasource --to-schema prisma/schema.postgresql.prisma --script` expecting empty diff.
- Uses PostgreSQL migration config/schema; no accidental SQLite migration usage in this job.
- No production credentials exposed. Job does not currently run PostgreSQL integration tests; equivalent local migration/drift/integration checks were run against disposable container.

## Phase 7 — Cleanup

- Stopped WorkDesk test processes (ports 3102/3103).
- Removed only disposable container `workdesk-stage-c-verify-ca514968` (`docker rm -f`). No unrelated containers/volumes/databases touched.
- Removed temporary local launcher scripts containing disposable credentials.
- SQLite post-check: `integrity_check=ok`; table counts unchanged from Stage C baseline: Activity 20, Attachment 0, Comment 0, Invitation 1, Issue 0, Notification 3, PasswordResetToken 1, Project 5, Session 9, Task 7, TaskHistory 6, TaskLink 1, User 5, Workspace 6, WorkspaceMember 7, _prisma_migrations 19.
- No production database or real user data touched.

## Remaining issues

- PostgreSQL baseline migration file encoding defect was corrected during live verification; change is limited to Stage C PostgreSQL artifact and should be reviewed before commit.
- CI `postgres-verify` does not execute PostgreSQL integration tests.
- Full HTTP auth/invitation/email workflows were not exercised end-to-end against PostgreSQL in this run (DB-level coverage added).
- Live Redis verification remains pending (Stage B carryover).

## Completion

**Live PostgreSQL verification is complete** for the required disposable PostgreSQL initialize/migrate/test/cleanup scope. Stage C remains pending final review/commit decision; do not begin Stage D.
