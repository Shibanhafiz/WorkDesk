# WorkDesk V2 — Stage B Rate Limiting and API Abuse Protection Report

**Repository:** WorkDesk
**Stage:** B — Shared Rate Limiting & API Abuse Protection
**Date:** 2026-12-01
**Branch:** `main`
**Implementation HEAD:** `b8e0fdb`

---

## 1. Original rate-limiting weaknesses

- The limiter used a process-local in-memory `Map` (`app/lib/rateLimit.js`).
  Limits did not survive restarts and were not shared between application instances.
- Only authentication and invitation-acceptance flows were protected.
- Login limits were keyed per account but lacked a separate global client throttle;
  registration was per client only; reset flows were per account only for some buckets.
- No invitation preview, reject, create, resend, revoke, profile, workspace, member,
  project, task, comment, link, issue, attachment or notification write protections
  were present.
- When `TRUST_PROXY_HEADERS=true`, forwarded values were accepted from the leftmost
  `X-Forwarded-For` entry with a permissive character check; there was no trusted-hop
  model, normalized IP validation, or strict fail-safe fallback.
- Production gating relied on the manually set
  `RATE_LIMIT_SHARED_STORE_CONFIGURED` boolean rather than on a validated shared-store
  connection, and there was no explicit production fail-closed behavior.

## 2. Architecture implemented

- `app/lib/rateLimitStore.js` now provides:
  - local-only in-memory store (`createMemoryRateLimitStore`, `localOnly: true`);
  - shared Redis-compatible store adapter (`createRedisRateLimitStore`) using a minimal
    RESP client over `node:net`/`node:tls` with `AUTH`/`SELECT` and an atomic Lua
    `INCR` + `PEXPIRE` script;
  - store configuration resolution (`resolveRateLimitStoreConfig`);
  - typed store errors (`RateLimitStoreError`).
- `app/lib/rateLimit.js` now provides:
  - explicit time windows (`RATE_LIMIT_WINDOWS`);
  - `envRateLimit` overrides;
  - trusted-proxy-aware client IP resolution (`resolveClientIp`, `getClientKey`);
  - configured store selection with fail-closed behavior;
  - `checkRateLimit` (single bucket) and `enforceRateLimit` (ordered bucket list,
    returns `429` or `503`);
  - rate-limit responses with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`
    and `RateLimit-Reset` headers.

No database migration was required; counters live in the shared store / local store.

## 3. Store implementations

- Local development: in-memory store; clearly marked local-only; works without Redis
  credentials; spoofed forwarded headers are ignored by default.
- Production: shared Redis-compatible store selected through
  `RATE_LIMIT_REDIS_URL` (`redis://` or `rediss://`); counters use a configurable key
  prefix (default `workdesk:ratelimit:v1`) so all instances use consistent keys.
- Counters use fixed-window atomic operations; expiry is enforced with `PEXPIRE`
  semantics through the Lua script; reset behavior is supported by the store interface.
- Store failures are surfaced; application code fails closed with a generic 503 response.

## 4. Trusted proxy behavior

- Default: forwarded headers are ignored; client key resolves to `unknown`.
- `TRUST_PROXY_HEADERS=true` enables forwarded-header trust.
- `TRUSTED_PROXY_HOPS` configures trusted proxies (integer `1`–`10`, default `1`).
- With a hop count, the trusted client entry is selected from the right-hand side of
  `X-Forwarded-For`; `X-Real-IP` is used only when forwarded headers are absent.
- Values are trimmed and normalized (IPv4/IPv6, IPv4-mapped IPv6, bracketed IPv6) and
  must pass `isIP`; invalid values fall back safely.
- Invalid or missing hop configuration fails closed.

## 5. Protected endpoints and limits

| Area | Endpoint / scope | Limit |
|---|---|---|
| Auth register | `POST /api/auth/register` per client | 10/hour |
| Auth login | `POST /api/auth/login` per client / per account | 30/15min client, 8/15min account |
| Auth reset request | per client / per account | 10/hour client, 5/hour account |
| Auth reset confirm | per client | 10/hour |
| Invitation preview | `GET /api/invitations/[token]` per client | 30/hour |
| Invitation accept | IP and user | 10/hour |
| Invitation reject | IP and user | 20/hour |
| Invitation create | user + workspace | 20/hour |
| Invitation resend | user + workspace | 10/hour |
| Invitation revoke | user + workspace | 30/hour |
| Workspace create | user | 10/hour |
| Workspace update/delete | user + workspace | 30/hour |
| Member add | user + workspace | 20/hour |
| Member update/remove | user + workspace | 30/hour |
| Profile update | user | 30/hour |
| Onboarding update | user | 120/hour |
| Onboarding workspace | user | 10/hour |
| Notification update | user | 120/hour |
| Project create/update | user + workspace | 30/60 per hour |
| Task create/update/delete/transitions | user + workspace | 60/120/30/120 per hour |
| Comment write | user + workspace | 60/hour |
| Link write | user + workspace | 60/hour |
| Issue write | user + workspace | 60/hour |
| Attachment upload/delete | user + workspace | 20/30 per hour |

Limits remain configurable through the documented `RATE_LIMIT_*` environment variables
with positive-integer validation and safe defaults.

## 6. Production configuration requirements

Required for production:

- `RATE_LIMIT_REDIS_URL` set to a valid `redis://` or `rediss://` Redis-compatible URL.
- Shared store key prefix must be stable (`RATE_LIMIT_REDIS_KEY_PREFIX`, default
  `workdesk:ratelimit:v1`).
- Shared-store timeout optional (`RATE_LIMIT_REDIS_TIMEOUT_MS`, default `2000`).

Optional:

- `TRUST_PROXY_HEADERS=true` and `TRUSTED_PROXY_HOPS` for proxy deployments.
- `RATE_LIMIT_*` overrides for category limits.

The production configuration check (`npm run config:check`) now validates the shared
store configuration through the application resolver, validates trusted-proxy settings
and no longer relies on the removed manual shared-store boolean.

## 7. Failure behavior

- Local development without a shared store: in-memory limiter.
- Production without a shared store configuration: rate-limited endpoints return generic
  HTTP 503 and the limiter fails closed.
- Shared store connection/command failure: generic HTTP 503 and no silent memory fallback.
- 429 responses include `Retry-After` and standard rate-limit headers; bodies remain
  generic and do not disclose account/token/internals.

## 8. Tests and actual pass/fail counts

| Check | Baseline | Final |
|---|---|---|
| `npm test` | 127 passed, 0 failed | 145 passed, 0 failed |
| New rate-limit unit suites | — | 22 passed, 0 failed |
| HTTP integration checks | 38 passed, 0 failed | 60 passed, 0 failed |

## 9. Build, lint, HTTP integration and audit results

- Build, lint and full test suite completed successfully.
- HTTP integration exercised the new rate-limit paths through the local fake Redis
  server, including 429 `Retry-After`, generic responses and CSRF protection.
- `npm audit --audit-level=low`: reported 4 known vulnerabilities (1 critical via
  `cross-spawn`; 3 high via Prisma/effect). Fix options were not applied; no dependency
  changes were made during Stage B.

## 10. Dependency changes, if any

- No new dependencies were added during Stage B; `package.json` remained unchanged.
- Pre-existing `package-lock.json` modifications from Stage A were preserved untouched.

## 11. Remaining limitations

- Live production shared-store verification is not completed (no real Redis credentials
  or deployed shared-store service were configured during Stage B).
- The shared-store adapter was tested against a local fake Redis-compatible server, not
  a live Redis instance.
- Production must still be configured with real infrastructure before multi-instance
  deployment.
- Local SQLite remains local-only; PostgreSQL migration is out of scope.

## 12. Final status of Stage B completion criteria

- Real shared-store adapter implemented: yes (local fake-server tested; live infra pending).
- Local in-memory behavior remains functional: yes.
- Production cannot silently fall back to in-memory rate limiting: yes (503 fail-closed).
- Client IP handling is safe under documented proxy configuration: yes.
- Sensitive endpoints have appropriate limits: yes (broad coverage added).
- Automated tests verify enforcement and failure behavior: yes (145 unit tests, 60 HTTP checks).
- Existing application functionality remains intact: verified by full suites.
- Documentation and final report are complete: yes (this report).

**Live shared-store verification status:** NOT COMPLETED. Stage B is implemented and locally
verified; production shared-store validation remains pending until real Redis-compatible
infrastructure is configured.

Stage B is considered complete from an implementation and verification standpoint. No public
deployment was performed, Stage C was not started, and no commit or push was performed.
