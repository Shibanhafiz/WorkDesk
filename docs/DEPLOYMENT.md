# Deployment

## Local development (SQLite)

```powershell
npm ci
npx prisma generate
$env:DATABASE_URL = 'file:./prisma/workdesk.db'
npx prisma migrate deploy
npm run dev
```

`npm run dev` and `npm run build` also run `prisma generate`. The SQLite file is
Git-ignored; back it up before any migration or destructive operation.

## Environment variables

Copy `.env.example` to `.env`. Never commit `.env`, database files, credentials
or private keys.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Datasource for Prisma CLI and runtime adapter. Local default: `file:./prisma/workdesk.db`. |
| `PASSWORD_RESET_WEBHOOK_URL` | HTTPS endpoint that receives `{ email, token }`. Required in production. |
| `PASSWORD_RESET_WEBHOOK_SECRET` | Optional bearer secret sent to the reset webhook. |
| `INVITATION_WEBHOOK_URL` | Optional HTTPS endpoint for invitation delivery. |
| `INVITATION_WEBHOOK_SECRET` | Optional bearer secret sent to the invitation webhook. |
| `ALLOW_DEV_RESET_TOKEN` | Local-only escape hatch; must be `false` in production. |
| `TRUST_PROXY_HEADERS` | Set `true` only when a trusted reverse proxy overwrites `X-Forwarded-For`/`X-Real-IP`. |
| `TRUSTED_PROXY_HOPS` | Number of trusted proxies between client and app when forwarded headers are enabled; integer `1`–`10`, default `1`. |
| `RATE_LIMIT_REDIS_URL` | Shared Redis-compatible store URL (for example `rediss://USER:PASSWORD@HOST:6380/0`); required in production. |
| `RATE_LIMIT_REDIS_KEY_PREFIX` | Optional namespace for shared counters; must be identical across instances. |
| `RATE_LIMIT_REDIS_TIMEOUT_MS` | Optional shared-store connect/command timeout in milliseconds; default `2000`. |
| `NEXT_PUBLIC_GOOGLE_*` | Kept disabled until an OAuth callback is implemented and tested. |

Run `npm run config:check` before a production deployment. It fails when a
production prerequisite is missing and prints no secret values.

## Database setup and migration

See `docs/DATABASE.md` for the clean-install procedure, the four V2 baseline
migrations, and the verified reconciliation steps for pre-V2 databases. CI
verifies that a fresh SQLite database can be created from migrations and that
the resulting schema matches `prisma/schema.prisma`.

## Password reset delivery

The reset request returns a generic error when delivery is not configured. In
production the webhook must be HTTPS; a failed webhook returns 502 instead of a
false success. Local development can set `ALLOW_DEV_RESET_TOKEN=true` and leave
the webhook unset to receive a token in the API response. The webhook must be a
first-party, trusted service because it receives the raw token.

## Rate limiting

Rate limiting is enforced for authentication, invitation, membership and
collaborative workflow API routes. Defaults:

| Category | Default | Notes |
|---|---:|---|
| Registration | 10 per hour per client | `RATE_LIMIT_REGISTER_PER_HOUR` |
| Login | 8 per 15 minutes per account, 30 per 15 minutes per client | `RATE_LIMIT_LOGIN_PER_15MIN`, `RATE_LIMIT_LOGIN_IP_PER_15MIN` |
| Password reset request | 5 per hour per account, 10 per hour per client | `RATE_LIMIT_RESET_REQUEST_PER_HOUR`, `RATE_LIMIT_RESET_REQUEST_IP_PER_HOUR` |
| Password reset confirm | 10 per hour per client | `RATE_LIMIT_RESET_CONFIRM_PER_HOUR` |
| Invitation preview | 30 per hour per client | `RATE_LIMIT_INVITE_PREVIEW_PER_HOUR` |
| Invitation accept | 10 per hour | IP and user keys, `RATE_LIMIT_INVITE_ACCEPT_PER_HOUR` |
| Invitation reject | 20 per hour | IP and user keys, `RATE_LIMIT_INVITE_REJECT_PER_HOUR` |
| Invitation create | 20 per hour per user+workspace | `RATE_LIMIT_INVITE_CREATE_PER_HOUR` |
| Invitation resend | 10 per hour per user+workspace | `RATE_LIMIT_INVITE_RESEND_PER_HOUR` |
| Invitation revoke | 30 per hour per user+workspace | `RATE_LIMIT_INVITE_REVOKE_PER_HOUR` |
| Task/project/comment/link/issue/notification writes | category-specific per user+workspace | `RATE_LIMIT_*_PER_*` |

Client-supplied forwarded headers are ignored unless `TRUST_PROXY_HEADERS=true`
is configured. In that mode the app uses `TRUSTED_PROXY_HOPS` (default 1) to select
the trusted peer, validates the forwarded value and falls back safely when the
real client IP cannot be established.

The limiter uses an atomic store:

- Local development: process-local in-memory store; clearly local-only and no
  Redis credentials are required.
- Production: shared Redis-compatible store configured through
  `RATE_LIMIT_REDIS_URL`. Production must not silently fall back to in-memory
  storage; when the shared store is unavailable, rate-limited endpoints return
  HTTP 503 and the limiter fails closed.

No database migration is required for rate limiting; counters are kept in the
shared store.

## Public production prerequisites

1. Managed PostgreSQL database with a verified data migration; SQLite is local-only.
2. Shared rate-limit store and verified reverse-proxy contract.
3. HTTPS termination and production cookie `Secure` flag (derived from `NODE_ENV=production`).
4. Trusted HTTPS password-reset webhook; `ALLOW_DEV_RESET_TOKEN=false`.
5. `npm run config:check` passes.
6. Database backup and tested restore before each migration.
7. Full verification: `npm test`, `npm run test:http`, `npm run lint`, `npm run build`, migration diff check.

## Health check

`GET /api/health` returns `{ "status": "ok", "database": "connected" }` or 503
when the datasource cannot be reached. It exposes no secrets.

## CI

`.github/workflows/ci.yml` installs dependencies, generates the Prisma client,
deploys migrations to a disposable database, checks the schema diff, runs lint,
unit/isolated-DB tests, builds, and runs HTTP integration checks.

## Backup, restore and rollback

- Backup: copy `prisma/workdesk.db` plus any `-wal`/`-shm` files while the app is stopped.
- Restore: stop the app, replace the database from the verified backup, restart.
- Rollback of code: redeploy the previous application version; do not roll back schema
  by deleting migration folders. For schema rollback, restore the backed-up database
  and use `prisma migrate resolve` only after verifying actual schema state.

No public deployment is performed by this repository or this task.
