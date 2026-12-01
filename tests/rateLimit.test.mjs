import assert from "node:assert/strict";
import test from "node:test";
import {
  RATE_LIMIT_WINDOWS,
  checkRateLimit,
  enforceRateLimit,
  envRateLimit,
  getClientKey,
  normalizeIp,
  parseTrustedProxyHops,
  resetRateLimitStoreForTests,
  resolveClientIp,
} from "../app/lib/rateLimit.js";
import {
  createMemoryRateLimitStore,
  resolveRateLimitStoreConfig,
} from "../app/lib/rateLimitStore.js";

function requestWithHeaders(headers) {
  return {
    headers: {
      get(name) {
        return headers[name.toLowerCase()] ?? null;
      },
    },
  };
}

function uniqueKey(label) {
  return `${label}-${Math.random().toString(36).slice(2)}`;
}

test("rate limit allows requests up to the configured limit", async () => {
  const key = uniqueKey("limit");
  const options = { limit: 2, windowMs: 1000, now: 10000 };
  assert.equal((await checkRateLimit(key, options)).allowed, true);
  assert.equal((await checkRateLimit(key, options)).allowed, true);
  const third = await checkRateLimit(key, options);
  assert.equal(third.allowed, false);
  assert.equal(third.remaining, 0);
  assert.ok(third.retryAfter >= 1);
});

test("rate limit window resets after expiry", async () => {
  const key = uniqueKey("expiry");
  const first = { limit: 1, windowMs: 1000, now: 20000 };
  await checkRateLimit(key, first);
  assert.equal((await checkRateLimit(key, { ...first, now: 20500 })).allowed, false);
  assert.equal((await checkRateLimit(key, { ...first, now: 21500 })).allowed, true);
});

test("memory store increments, expires and resets counters", async () => {
  let now = 1000;
  const store = createMemoryRateLimitStore({ now: () => now });
  const key = uniqueKey("memory");

  assert.deepEqual(await store.increment(key, 500), { count: 1, resetAt: 1500 });
  assert.deepEqual(await store.increment(key, 500), { count: 2, resetAt: 1500 });
  now = 1499;
  assert.equal((await store.increment(key, 500)).count, 3);
  now = 1500;
  assert.deepEqual(await store.increment(key, 500), { count: 1, resetAt: 2000 });
  await store.reset(key);
  assert.deepEqual(await store.increment(key, 500), { count: 1, resetAt: 2000 });
});

test("memory store enforces limits under concurrent requests", async () => {
  const store = createMemoryRateLimitStore();
  const key = uniqueKey("concurrent");
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      checkRateLimit(key, { limit: 10, windowMs: 60000, store }),
    ),
  );
  assert.equal(results.filter((result) => result.allowed).length, 10);
  assert.equal(results.filter((result) => !result.allowed).length, 10);
});

test("rate limit returns 429 with retry and limit headers", async () => {
  const store = createMemoryRateLimitStore({ now: () => 1000 });
  const request = requestWithHeaders({});
  const first = await enforceRateLimit(
    request,
    [{ name: "test", identity: "one", limit: 1, windowMs: 60000 }],
    { store, now: 1000 },
  );
  assert.equal(first.allowed, true);

  const second = await enforceRateLimit(
    request,
    [{ name: "test", identity: "one", limit: 1, windowMs: 60000 }],
    { store, now: 1000, message: "Slow down." },
  );
  assert.equal(second.allowed, false);
  assert.equal(second.response.status, 429);
  assert.equal(second.response.headers.get("Retry-After"), "60");
  assert.equal(second.response.headers.get("RateLimit-Limit"), "1");
  assert.equal(second.response.headers.get("RateLimit-Remaining"), "0");
  assert.equal(second.response.headers.get("RateLimit-Reset"), "60");
  assert.deepEqual(await second.response.json(), { error: "Slow down." });
});

test("store failures fail closed with 503 and no internal detail", async () => {
  const request = requestWithHeaders({});
  const failingStore = {
    async increment() {
      throw new Error("redis://user:secret@example.invalid unavailable");
    },
  };
  const result = await enforceRateLimit(
    request,
    [{ name: "test", identity: "one", limit: 1, windowMs: 60000 }],
    { store: failingStore },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.unavailable, true);
  assert.equal(result.response.status, 503);
  assert.equal(result.response.headers.get("Retry-After"), "30");
  assert.deepEqual(await result.response.json(), {
    error: "Service temporarily unavailable. Please try again later.",
  });
});

test("production without a shared store configuration fails closed", async () => {
  resetRateLimitStoreForTests();
  const config = resolveRateLimitStoreConfig({ NODE_ENV: "production" });
  assert.equal(config.type, "unavailable");
  assert.equal(config.reason, "missing-redis-config");

  const result = await enforceRateLimit(
    requestWithHeaders({}),
    [{ name: "production", identity: "one", limit: 1, windowMs: 60000 }],
    { env: { NODE_ENV: "production" } },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.response.status, 503);
  resetRateLimitStoreForTests();
});

test("development without Redis uses a clearly local in-memory store", () => {
  const config = resolveRateLimitStoreConfig({ NODE_ENV: "development" });
  assert.equal(config.type, "memory");
  assert.equal(createMemoryRateLimitStore().localOnly, true);
  assert.equal(
    resolveRateLimitStoreConfig({
      NODE_ENV: "development",
      RATE_LIMIT_REDIS_URL: "http://not-redis.example",
    }).type,
    "unavailable",
  );
});

test("forwarded headers are ignored unless a trusted proxy is configured", () => {
  const request = requestWithHeaders({
    "x-forwarded-for": "203.0.113.5, 10.0.0.1",
  });

  assert.equal(getClientKey(request, {}), "unknown");
  assert.equal(
    getClientKey(request, { TRUST_PROXY_HEADERS: "true" }),
    "10.0.0.1",
  );
  assert.equal(
    getClientKey(request, { TRUST_PROXY_HEADERS: "true", TRUSTED_PROXY_HOPS: "2" }),
    "203.0.113.5",
  );
});

test("spoofed left-most forwarded values are not selected with one trusted hop", () => {
  const request = requestWithHeaders({
    "x-forwarded-for": "1.2.3.4, 198.51.100.7",
    "x-real-ip": "1.2.3.4",
  });
  assert.equal(
    getClientKey(request, { TRUST_PROXY_HEADERS: "true" }),
    "198.51.100.7",
  );
});

test("missing, malformed and too-short forwarded headers fall back safely", () => {
  assert.equal(resolveClientIp(requestWithHeaders({}), { TRUST_PROXY_HEADERS: "true" }), null);
  assert.equal(
    resolveClientIp(
      requestWithHeaders({ "x-forwarded-for": "not-an-ip" }),
      { TRUST_PROXY_HEADERS: "true" },
    ),
    null,
  );
  assert.equal(
    resolveClientIp(
      requestWithHeaders({ "x-forwarded-for": "198.51.100.7" }),
      { TRUST_PROXY_HEADERS: "true", TRUSTED_PROXY_HOPS: "2" },
    ),
    null,
  );
  assert.equal(
    getClientKey(
      requestWithHeaders({ "x-forwarded-for": "198.51.100.7" }),
      { TRUST_PROXY_HEADERS: "true", TRUSTED_PROXY_HOPS: "2" },
    ),
    "unknown",
  );
  assert.equal(
    getClientKey(
      requestWithHeaders({ "x-forwarded-for": "bad, 198.51.100.7" }),
      { TRUST_PROXY_HEADERS: "true" },
    ),
    "198.51.100.7",
  );
});

test("x-real-ip is used only when forwarded-for is absent and proxy trust is on", () => {
  const request = requestWithHeaders({ "x-real-ip": "198.51.100.9" });
  assert.equal(getClientKey(request, {}), "unknown");
  assert.equal(
    getClientKey(request, { TRUST_PROXY_HEADERS: "true" }),
    "198.51.100.9",
  );
  assert.equal(
    getClientKey(
      requestWithHeaders({
        "x-forwarded-for": "not-an-ip",
        "x-real-ip": "198.51.100.9",
      }),
      { TRUST_PROXY_HEADERS: "true" },
    ),
    "unknown",
  );
});

test("proxy hop configuration rejects invalid values", () => {
  assert.equal(parseTrustedProxyHops(undefined), 1);
  assert.equal(parseTrustedProxyHops("2"), 2);
  assert.equal(parseTrustedProxyHops("0"), null);
  assert.equal(parseTrustedProxyHops("11"), null);
  assert.equal(parseTrustedProxyHops("two"), null);
  assert.equal(
    getClientKey(
      requestWithHeaders({ "x-forwarded-for": "198.51.100.7" }),
      { TRUST_PROXY_HEADERS: "true", TRUSTED_PROXY_HOPS: "0" },
    ),
    "unknown",
  );
});

test("IP values are normalized and validated", () => {
  assert.equal(normalizeIp(" 203.0.113.5 "), "203.0.113.5");
  assert.equal(normalizeIp("[2001:DB8::1]"), "2001:db8::1");
  assert.equal(normalizeIp("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(normalizeIp("203.0.113.5:8080"), null);
  assert.equal(normalizeIp("not an ip"), null);
  assert.equal(normalizeIp(null), null);
});

test("rate limits can be overridden with positive environment integers", () => {
  const original = process.env.RATE_LIMIT_TEST_KEY;
  try {
    delete process.env.RATE_LIMIT_TEST_KEY;
    assert.equal(envRateLimit("RATE_LIMIT_TEST_KEY", 7), 7);
    process.env.RATE_LIMIT_TEST_KEY = "0";
    assert.equal(envRateLimit("RATE_LIMIT_TEST_KEY", 7), 7);
    process.env.RATE_LIMIT_TEST_KEY = "-4";
    assert.equal(envRateLimit("RATE_LIMIT_TEST_KEY", 7), 7);
    process.env.RATE_LIMIT_TEST_KEY = "not-a-number";
    assert.equal(envRateLimit("RATE_LIMIT_TEST_KEY", 7), 7);
    process.env.RATE_LIMIT_TEST_KEY = "25";
    assert.equal(envRateLimit("RATE_LIMIT_TEST_KEY", 7), 25);
  } finally {
    if (original === undefined) delete process.env.RATE_LIMIT_TEST_KEY;
    else process.env.RATE_LIMIT_TEST_KEY = original;
  }
});

test("rate limit windows are explicit constants", () => {
  assert.equal(RATE_LIMIT_WINDOWS.fifteenMinutes, 15 * 60 * 1000);
  assert.equal(RATE_LIMIT_WINDOWS.hour, 60 * 60 * 1000);
});
