# WorkDesk V2 — SQLite to PostgreSQL Data Migration Plan (Stage C)

No real data is migrated during Stage C. This document defines the future controlled procedure.

## Preconditions

- Take a fresh SQLite online backup and verify `PRAGMA integrity_check = ok`.
- Record table counts and migration history from the source SQLite database.
- Provision an empty PostgreSQL database and apply `prisma/migrations-postgresql` with
  `DATABASE_PROVIDER=postgresql` and a managed `DATABASE_URL`.
- Keep `RATE_LIMIT_REDIS_URL` fail-closed behavior unchanged during cutover.

## Dependency-safe table order

1. `User`, `Workspace`
2. `WorkspaceMember`, `Session`, `PasswordResetToken`, `Invitation`
3. `Project`
4. `Task`, `TaskHistory`
5. `Comment`, `Notification`, `Issue`, `Attachment`, `TaskLink`, `Activity`

Insert parent rows before child rows; preserve all ID values exactly. `_prisma_migrations` is
PostgreSQL-specific after applying its own history and is not copied from SQLite.

## Data conversion rules

- IDs (`uuid`/`cuid` strings) are copied as-is into PostgreSQL `TEXT` primary-key columns.
- `DateTime` values are converted to JavaScript `Date`/ISO values and inserted into
  `TIMESTAMP(3)` columns; no epoch reinterpretation.
- Booleans and integers are mapped directly; nullable fields remain nullable.
- `metadata`, `onboardingData`, and other JSON-like values remain serialized strings.
- Invitation `tokenHash` values are copied exactly; raw tokens never exist in the database.
- Session and password-reset hashes are copied exactly; no secrets are printed.

## Validation before cutover

- Row counts match per table.
- All foreign keys validate on PostgreSQL (`ON DELETE`/`ON UPDATE` behavior already defined in
  the PostgreSQL schema).
- Unique constraints/indexes match: user email, active session token hash, invitation tokenHash,
  workspace membership pair, reset token hash, notification dedupe key, attachment storage path.
- Confirm no duplicate/missing/nullable violations before cutover.
- Verify invitation preview/accept/reject still work with hash-only lookup.
- Run login/registration, workspace role, task/project, comment/notification smoke tests.
- Verify PostgreSQL migration diff against the schema is empty.

## Rollback and cutover

- Rollback: stop the application, point `DATABASE_URL` back to the verified SQLite backup,
  restart; do not delete PostgreSQL records until sign-off.
- Cutover: set `DATABASE_PROVIDER=postgresql` and managed `DATABASE_URL`; do not set a SQLite URL.
- Keep production fail-closed rate limiting: production requires a shared store and must return
  503 when unavailable.

## Utility policy

No migration utility is implemented in Stage C. If one is added later, it must default to
dry-run and require an explicit execution flag. It must never print passwords, session tokens,
invitation tokens, or token hashes.
