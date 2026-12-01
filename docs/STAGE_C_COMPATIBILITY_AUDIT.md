# WorkDesk V2 — Stage C PostgreSQL Compatibility Audit and Architecture

## Purpose

This document records the pre-implementation audit for Stage C and the chosen dual-database architecture.

## Compatibility findings

- `prisma/schema.prisma` declares `provider = "sqlite"`; datasource URL comes from `prisma.config.mjs`.
- `app/lib/prisma.js` hardcodes `PrismaBetterSqlite3` and the SQLite-generated client.
- Only raw SQL in application code is `prisma.$queryRaw`SELECT 1`` in the health route; provider-neutral.
- SQLite migrations contain SQLite-only `PRAGMA`, `DATETIME`, `IF NOT EXISTS`, and table-rebuild patterns; must not be reused for PostgreSQL.
- Historical SQLite migrations and `migration_lock.toml` must remain untouched.
- Prisma models use enums, string IDs, `DateTime`, and serialized string metadata; no Prisma `Json` fields found.
- Conditional updates and transactions use Prisma Client APIs and remain portable.
- PostgreSQL needs native enums, `TIMESTAMP(3)`, PostgreSQL indexes/FKs, and its own migration history.

## Chosen architecture

1. SQLite remains default via `DATABASE_PROVIDER` unset/`sqlite`, existing schema/migrations, and existing adapter.
2. PostgreSQL is explicit via `DATABASE_PROVIDER=postgresql` and a PostgreSQL `DATABASE_URL`.
3. Provider-specific schema: `prisma/schema.postgresql.prisma`; separate migrations: `prisma/migrations-postgresql`.
4. Prisma 7 config selects schema/migrations/datasource from `DATABASE_PROVIDER`.
5. Generate a separate PostgreSQL client into `generated/prisma-postgres`.
6. `app/lib/prisma.js` selects adapter/client from validated provider config; no silent fallback from PostgreSQL to SQLite.
7. CI can verify SQLite everywhere and PostgreSQL when a disposable service is available.

## Effect and limitations

- Local SQLite development is unchanged; no PostgreSQL credentials required locally.
- Existing Stage A/B work remains uncommitted and untouched.
- No real SQLite schema/data is modified or migrated.
- PostgreSQL driver adapter dependency is required and must be justified/tested.
- Docker CLI exists but daemon is unavailable; no local PostgreSQL binaries found, so live PostgreSQL verification is pending.
