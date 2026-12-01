import { isIP } from "node:net";
import {
  RateLimitStoreError,
  createMemoryRateLimitStore,
  createRateLimitStore,
  resolveRateLimitStoreConfig,
} from "./rateLimitStore.js";

export const RATE_LIMIT_WINDOWS = {
  fifteenMinutes: 15 * 60 * 1000,
  hour: 60 * 60 * 1000,
};

const STORE_STATE_KEY = Symbol.for("workdesk.rateLimitStoreState");
let fallbackMemoryStore = null;
let storeFailureLogged = false;

export function envRateLimit(name, fallback) {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function normalizeIp(value) {
  if (typeof value !== "string") return null;
  let candidate = value.trim();
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(candidate);
  if (mapped) candidate = mapped[1];
  if (isIP(candidate) === 0) return null;
  return candidate.toLowerCase();
}

export function parseTrustedProxyHops(value) {
  if (value === undefined || value === null || String(value).trim() === "") return 1;
  const normalized = String(value).trim();
  if (!/^\d+$/.test(normalized)) return null;
  const hops = Number.parseInt(normalized, 10);
  return hops >= 1 && hops <= 10 ? hops : null;
}

export function resolveClientIp(request, env = process.env) {
  if (env.TRUST_PROXY_HEADERS !== "true") return null;

  const hops = parseTrustedProxyHops(env.TRUSTED_PROXY_HOPS);
  if (!hops) return null;

  const forwarded = request?.headers?.get?.("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((part) => part.trim());
    if (parts.length < hops) return null;
    return normalizeIp(parts[parts.length - hops]);
  }

  return normalizeIp(request?.headers?.get?.("x-real-ip"));
}

export function getClientKey(request, env = process.env) {
  return resolveClientIp(request, env) ?? "unknown";
}

function storeSignature(config) {
  if (config.type === "memory") return "memory";
  if (config.type !== "redis") return "unavailable";
  return [
    "redis",
    config.redis.host,
    config.redis.port,
    config.redis.db,
    config.redis.useTls ? "tls" : "tcp",
    config.redis.username ? "user" : "",
    config.redis.password ? "auth" : "",
    config.keyPrefix,
    config.timeoutMs,
  ].join("|");
}

function logStoreFailureOnce() {
  if (storeFailureLogged) return;
  storeFailureLogged = true;
  console.error("[RateLimit] Shared rate-limit store is unavailable; failing closed.");
}

export function getRateLimitStore({ env = process.env } = {}) {
  const config = resolveRateLimitStoreConfig(env);
  if (config.type === "unavailable") {
    logStoreFailureOnce();
    throw new RateLimitStoreError();
  }

  const signature = storeSignature(config);
  const state = globalThis[STORE_STATE_KEY] ?? { signature: null, store: null };
  globalThis[STORE_STATE_KEY] = state;

  if (state.signature !== signature || !state.store) {
    state.store?.close?.().catch?.(() => {});
    state.store = createRateLimitStore(config);
    state.signature = signature;
  }

  return state.store;
}

export function resetRateLimitStoreForTests() {
  const state = globalThis[STORE_STATE_KEY];
  if (state?.store?.close) {
    try {
      state.store.close();
    } catch {}
  }
  delete globalThis[STORE_STATE_KEY];
  fallbackMemoryStore = null;
  storeFailureLogged = false;
}

export async function checkRateLimit(
  key,
  { limit, windowMs, store, now = Date.now() } = {},
) {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    !Number.isInteger(windowMs) ||
    windowMs <= 0
  ) {
    throw new RateLimitStoreError("Invalid rate limit configuration.");
  }

  if (!store) {
    fallbackMemoryStore ??= createMemoryRateLimitStore();
    store = fallbackMemoryStore;
  }

  const result = await store.increment(key, windowMs, now);
  const retryAfter = Math.max(Math.ceil((result.resetAt - now) / 1000), 1);

  return {
    allowed: result.count <= limit,
    limit,
    remaining: Math.max(limit - result.count, 0),
    retryAfter,
  };
}

function rateLimitResponse(result, message) {
  return Response.json(
    { error: message },
    {
      status: 429,
      headers: {
        "Retry-After": String(result.retryAfter),
        "RateLimit-Limit": String(result.limit),
        "RateLimit-Remaining": String(result.remaining),
        "RateLimit-Reset": String(result.retryAfter),
      },
    },
  );
}

function storeUnavailableResponse() {
  return Response.json(
    { error: "Service temporarily unavailable. Please try again later." },
    { status: 503, headers: { "Retry-After": "30" } },
  );
}

export async function enforceRateLimit(
  request,
  checks,
  {
    message = "Too many requests. Please try again later.",
    store,
    env = process.env,
    now = Date.now(),
  } = {},
) {
  if (!Array.isArray(checks) || checks.length === 0) {
    return { allowed: true };
  }

  let activeStore;
  try {
    activeStore = store ?? getRateLimitStore({ env });
  } catch {
    logStoreFailureOnce();
    return { allowed: false, unavailable: true, response: storeUnavailableResponse() };
  }

  try {
    for (const check of checks) {
      const identity = check.identity ?? getClientKey(request, env);
      const result = await checkRateLimit(`${check.name}:${identity}`, {
        limit: check.limit,
        windowMs: check.windowMs,
        store: activeStore,
        now,
      });
      if (!result.allowed) {
        return {
          allowed: false,
          unavailable: false,
          ...result,
          response: rateLimitResponse(result, message),
        };
      }
    }
  } catch {
    logStoreFailureOnce();
    return { allowed: false, unavailable: true, response: storeUnavailableResponse() };
  }

  return { allowed: true };
}
