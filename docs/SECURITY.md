# Security notes

## Implemented controls

- Passwords use scrypt with a random salt and constant-time comparison
  (`app/lib/password.js`). Login runs the same scrypt path for unknown emails
  using a dummy hash; errors are generic. Passwords are limited to 8–200
  characters.
- Sessions use 256-bit opaque tokens; only SHA-256 hashes are stored in the
  database (`app/lib/session.js`, `app/lib/sessionToken.js`). Cookies are
  HttpOnly, SameSite=Lax and Secure in production. Logout and password reset
  delete session rows.
- Password reset tokens are 256-bit, stored only as SHA-256 hashes, expire
  after one hour, are single-use via an atomic claim, invalidate prior unused
  tokens on a new request and invalidate all sessions on success. Production
  requires an HTTPS webhook and fails loudly when delivery is unavailable.
- Invitation tokens are 256-bit random values. New and resent invitations store
  only a SHA-256 `tokenHash` in the database; raw tokens are not written to
  invitation list responses and are returned only as one-time values to the
  authorized creator/resender for link delivery. Incoming raw tokens are
  normalized, format-validated, hashed, and looked up by hash. Tokens expire
  after seven days, are single-use, are email-scoped when an email is set,
  declined invitations cannot be resent, and acceptance is transactional. Resend
  rotates the token hash and invalidates the previous token. The legacy plaintext
  `Invitation.token` column has been removed (migration
  `20261129000001_remove_legacy_invitation_token`); invitations are looked up
  exclusively by `tokenHash`.
- Every sensitive route resolves the caller from the session cookie and
  re-checks membership/role in the database. URL IDs, body IDs and roles are
  never trusted as authorization inputs. Task sub-resources are scoped by both
  entity id and task id.
- Request bodies are type-checked and allow-listed. Optional notification
  creation is guarded and cannot fail the primary write. Multi-step workflows
  are transactional with P2002/P2025 handling.
- Lifecycle transitions use conditional updates inside a transaction; a
  concurrent transition receives 409 and history/notifications remain consistent.
- Rate limiting covers authentication, invitations, workspace membership and
  collaborative workflow mutations. Default limits: registration 10/hour per
  client, login 8 per 15 minutes per account and 30 per 15 minutes per client,
  password-reset request 5/hour per account and 10/hour per client,
  reset-confirm 10/hour, invitation preview 30/hour per client, invitation
  accept 10/hour, reject 20/hour, create 20/hour, resend 10/hour, revoke 30/hour.
  Collaborative writes use higher, category-specific limits (task and project
  updates, comments, links, issues, notifications, etc.).
- Forwarded IP headers are ignored unless `TRUST_PROXY_HEADERS=true` is set
  behind a proxy that overwrites or appends trusted forwarding data; the number of
  trusted hops is configurable via `TRUSTED_PROXY_HOPS` (default 1). Forwarded and
  malformed values are validated before use, and safe fallbacks apply.
- Limits are enforced with an atomic store. The local process uses a clearly
  local-only in-memory store; production requires a configured Redis-compatible
  shared store and fails closed with HTTP 503 when it is unavailable.
- `proxy.js` sets security headers and rejects mismatching `Origin` headers on
  cross-origin writes. `npm run config:check` validates production prerequisites,
  including `DATABASE_PROVIDER=postgresql` and a managed PostgreSQL `DATABASE_URL`.
  Production never silently uses SQLite or an in-memory rate limiter.

## Remaining risks / manual setup

- The local development limiter is process-local in-memory storage. Public
  multi-instance deployment requires a shared Redis-compatible store configured
  through `RATE_LIMIT_REDIS_URL`; production never falls back to in-memory
  storage silently. If the shared store is unavailable, rate-limited sensitive
  endpoints return HTTP 503 and the limiter fails closed.
- SQLite is local-only. A managed PostgreSQL database and verified data
  migration are required before internet-facing multi-user deployment.
- `User.specialization` remains a global profile attribute. Workspace-scoped
  specialization would require a schema change and a controlled migration.
- Invitation and reset webhooks receive raw tokens; only first-party HTTPS
  endpoints with the optional shared secret should be configured. Webhook
  failures must not be reported as successful delivery.
- No email verification or OAuth provider is active. Content Security Policy is
  intentionally unset pending validation of framework inline scripts.
- No browser automation or Lighthouse audit is included.
