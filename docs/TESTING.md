# Testing

## Commands

```powershell
npm ci
npx prisma generate
npm test
npm run test:http
npm run lint
npm run build
npm audit --audit-level=low
```

`npm test` runs Node's built-in test runner over `tests/*.test.mjs`: password,
session token, role, validator, lifecycle, timeline, insights, invitation and
notification helpers, plus `tests/integrationDb.test.mjs`, which migrates a
**disposable SQLite database** in the OS temp directory and exercises session
hashing, reset-token handling, invitation hash acceptance/rejection/expiry,
pagination bounds, the seven-day window and database-level activity filtering.
`tests/invitationBackfill.test.mjs` verifies backfill dry-run/execute/idempotency
and conflict/missing detection on disposable databases. No test uses
`prisma/workdesk.db`.

`npm run test:http` builds on the production build: it migrates a disposable
database, starts `next start` on a random local port and exercises real HTTP
flows (registration, session, null body, duplicate task, bounded listing,
cross-workspace denial, member add, task hijack denial, unassigned comment,
last-admin guard, invitation accept, logout). It removes its temporary database
on exit. Run `npm run build` before it when source changed.

## Clean database verification

```powershell
$env:DATABASE_URL = 'file:C:/path/to/disposable.db'
npx prisma migrate deploy
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script
# Expected: "-- This is an empty migration."
```

## Invitation backfill checks

The backfill utility (`scripts/backfill-invitation-token-hashes.mjs`) is a
retired one-time Stage A migration helper. It is exercised only against
disposable databases in `tests/invitationBackfill.test.mjs`; it refuses to run
against the current schema because the legacy plaintext `token` column has been
removed. Reports include counts/flags only and must not include raw tokens or
hashes.

## Rate limiting tests

- `tests/rateLimit.test.mjs` covers memory counters (increment, expiry, reset,
  limit enforcement, concurrency, store errors), client IP handling (untrusted
  headers, trusted hops, malformed and multiple forwarded values, fallback),
  configuration resolution and production fail-closed behavior.
- `tests/rateLimitRedis.test.mjs` covers the shared Redis-compatible store adapter
  through a local fake Redis server: atomic increments, expiry, concurrency,
  shared counters, key-prefix isolation, authentication and connection failures.
- `scripts/http-integration.mjs` adds HTTP-level rate limit checks: login,
  registration, password-reset, invitation preview/accept/reject/resend/create
  limits, `Retry-After` and generic error responses.

## Stage C database verification

- `tests/databaseConfig.test.mjs` verifies explicit provider selection: SQLite default, PostgreSQL
  explicit URL requirement, and rejection of ambiguous/mismatched configuration.
- `npm run db:generate:all` generates both SQLite and PostgreSQL Prisma clients.
- PostgreSQL migrations live in `prisma/migrations-postgresql`; the baseline SQL was generated
  offline from `prisma/schema.postgresql.prisma`.
- CI includes a disposable PostgreSQL service job that applies the PostgreSQL migration history
  and checks schema drift.
- Live PostgreSQL integration was not executable locally because the Docker daemon was
  unavailable and no local PostgreSQL binaries were found; this remains pending.

## Known test gaps

- No browser/visual, accessibility or Lighthouse automation.
- No load/performance measurement; bounded queries are verified structurally,
  not by throughput tests.
- Live Redis infrastructure with real credentials remains unverified; the
  fake-server adapter tests use a local mock only.
- Multi-instance rate-limit sharing against a real shared store is not yet
  verified with production infrastructure.
- PostgreSQL migration is not performed or tested; SQLite remains local-only.
- Production email, webhook and OAuth flows are not exercised because no
  external credentials are configured.
