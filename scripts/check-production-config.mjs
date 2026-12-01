import { resolveDatabaseConfig } from "../app/lib/databaseConfig.js";
import { resolveRateLimitStoreConfig } from "../app/lib/rateLimitStore.js";

const problems = [];

if (process.env.NODE_ENV !== "production") {
  console.log("Local/development environment: production checks skipped.");
  process.exit(0);
}

try {
  const databaseConfig = resolveDatabaseConfig(process.env);
  if (databaseConfig.provider !== "postgresql") {
    problems.push("DATABASE_PROVIDER must be postgresql in production.");
  }
} catch (error) {
  problems.push(error instanceof Error ? error.message : "Database configuration is invalid.");
}
if (
  !process.env.PASSWORD_RESET_WEBHOOK_URL ||
  !process.env.PASSWORD_RESET_WEBHOOK_URL.startsWith("https://")
) {
  problems.push("PASSWORD_RESET_WEBHOOK_URL must be configured with HTTPS.");
}
if (process.env.ALLOW_DEV_RESET_TOKEN === "true") {
  problems.push("ALLOW_DEV_RESET_TOKEN must be false in production.");
}
if (!["true", "false"].includes(process.env.TRUST_PROXY_HEADERS ?? "false")) {
  problems.push("TRUST_PROXY_HEADERS must be \"true\" or \"false\".");
}
if (process.env.TRUST_PROXY_HEADERS === "true") {
  const hops = process.env.TRUSTED_PROXY_HOPS ?? "1";
  if (!/^\d+$/.test(hops) || Number.parseInt(hops, 10) < 1 || Number.parseInt(hops, 10) > 10) {
    problems.push("TRUSTED_PROXY_HOPS must be an integer between 1 and 10.");
  }
  console.error("WARNING: TRUST_PROXY_HEADERS=true requires a reverse proxy that overwrites or appends X-Forwarded-For/X-Real-IP from the trusted edge.");
}

const rateLimitStore = resolveRateLimitStoreConfig(process.env);
if (rateLimitStore.type !== "redis") {
  problems.push("RATE_LIMIT_REDIS_URL must be configured with a valid redis:// or rediss:// URL.");
} else {
  if (!rateLimitStore.redis.useTls) {
    console.error("WARNING: RATE_LIMIT_REDIS_URL does not use TLS; use rediss:// for cross-network shared-store traffic.");
  }
  if (!rateLimitStore.redis.password) {
    console.error("WARNING: RATE_LIMIT_REDIS_URL has no credentials; ensure the store is isolated to trusted networks.");
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`BLOCKER: ${problem}`);
  process.exit(1);
}

console.log("Production configuration prerequisites satisfied.");
