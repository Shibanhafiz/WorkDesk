import assert from "node:assert/strict";
import test from "node:test";
import {
  checkRateLimit,
  enforceRateLimit,
} from "../app/lib/rateLimit.js";
import {
  RateLimitStoreError,
  createRateLimitStore,
  parseRedisUrl,
  resolveRateLimitStoreConfig,
} from "../app/lib/rateLimitStore.js";
import { createFakeRedisServer } from "./support/fakeRedis.mjs";

function storeFor(server, keyPrefix, timeoutMs = 1000) {
  return createRateLimitStore({
    type: "redis",
    redis: parseRedisUrl(server.url),
    keyPrefix,
    timeoutMs,
  });
}

test("Redis store increments atomically and applies expiry", async (t) => {
  const server = await createFakeRedisServer();
  t.after(() => server.close());
  const store = storeFor(server, "test:expiry");

  const key = `key-${Math.random()}`;
  const first = await store.increment(key, 100);
  assert.equal(first.count, 1);
  assert.equal(typeof first.resetAt, "number");
  const second = await store.increment(key, 100);
  assert.equal(second.count, 2);
  assert.ok(second.resetAt >= Date.now());
  await new Promise((resolve) => setTimeout(resolve, 130));
  const afterExpiry = await store.increment(key, 100);
  assert.equal(afterExpiry.count, 1);
});

test("Redis store enforces limits under concurrent requests", async (t) => {
  const server = await createFakeRedisServer();
  t.after(() => server.close());
  const store = storeFor(server, "test:concurrent");
  const key = `key-${Math.random()}`;
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      checkRateLimit(key, { limit: 10, windowMs: 60000, store }),
    ),
  );
  assert.equal(results.filter((result) => result.allowed).length, 10);
  assert.equal(results.filter((result) => !result.allowed).length, 10);
});

test("Redis stores with the same prefix share counters across instances", async (t) => {
  const server = await createFakeRedisServer();
  t.after(() => server.close());
  const first = storeFor(server, "test:shared");
  const second = storeFor(server, "test:shared");
  const key = `key-${Math.random()}`;

  assert.equal((await first.increment(key, 60000)).count, 1);
  assert.equal((await second.increment(key, 60000)).count, 2);
  assert.equal((await first.increment(key, 60000)).count, 3);
});

test("Redis stores with different prefixes are isolated and can reset", async (t) => {
  const server = await createFakeRedisServer();
  t.after(() => server.close());
  const first = storeFor(server, "test:prefix-a");
  const second = storeFor(server, "test:prefix-b");
  const key = `key-${Math.random()}`;

  assert.equal((await first.increment(key, 60000)).count, 1);
  assert.equal((await second.increment(key, 60000)).count, 1);
  await first.reset(key);
  assert.equal((await first.increment(key, 60000)).count, 1);
  assert.equal((await second.increment(key, 60000)).count, 2);
});

test("Redis store authenticates with credentials and rejects bad credentials", async (t) => {
  const server = await createFakeRedisServer({ username: "default", password: "test-secret" });
  t.after(() => server.close());

  const config = resolveRateLimitStoreConfig({
    NODE_ENV: "production",
    RATE_LIMIT_REDIS_URL: server.url,
  });
  assert.equal(config.type, "redis");
  const store = createRateLimitStore(config);
  t.after(() => store.close());
  assert.equal((await store.increment(`key-${Math.random()}`, 60000)).count, 1);

  const wrongUrl = `redis://default:wrong@127.0.0.1:${server.port}/0`;
  const wrongStore = storeFor(
    { url: wrongUrl, port: server.port },
    "test:wrong-auth",
    500,
  );
  t.after(() => wrongStore.close());
  await assert.rejects(
    () => wrongStore.increment(`key-${Math.random()}`, 60000),
    (error) => error instanceof RateLimitStoreError,
  );
});

test("Redis connection failures fail closed without leaking details", async () => {
  const closedServer = await createFakeRedisServer();
  const { port } = closedServer;
  await closedServer.close();

  const store = createRateLimitStore({
    type: "redis",
    redis: parseRedisUrl(`redis://user:super-secret@127.0.0.1:${port}/0`),
    keyPrefix: "test:closed",
    timeoutMs: 500,
  });

  await assert.rejects(
    () => store.increment(`key-${Math.random()}`, 60000),
    (error) => {
      assert.ok(error instanceof RateLimitStoreError);
      assert.ok(!error.message.includes("super-secret"));
      return true;
    },
  );

  const result = await enforceRateLimit(
    { headers: { get: () => null } },
    [{ name: "redis", identity: "one", limit: 1, windowMs: 60000 }],
    { store },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.response.status, 503);
  assert.deepEqual(await result.response.json(), {
    error: "Service temporarily unavailable. Please try again later.",
  });
  await store.close();
});
