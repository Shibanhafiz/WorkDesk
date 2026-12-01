import net from "node:net";
import tls from "node:tls";

export const DEFAULT_RATE_LIMIT_KEY_PREFIX = "workdesk:ratelimit:v1";
const DEFAULT_REDIS_TIMEOUT_MS = 2000;
const MAX_REDIS_TIMEOUT_MS = 60000;
const MIN_REDIS_TIMEOUT_MS = 100;
const INCREMENT_SCRIPT = [
  "local current = redis.call('INCR', KEYS[1])",
  "local ttl = redis.call('PTTL', KEYS[1])",
  "if current == 1 or ttl < 0 then",
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  "  ttl = redis.call('PTTL', KEYS[1])",
  "end",
  "return {current, ttl}",
].join("\n");

export class RateLimitStoreError extends Error {
  constructor(message = "Rate limit store unavailable.") {
    super(message);
    this.name = "RateLimitStoreError";
  }
}

class RedisErrorReply {
  constructor(message) {
    this.message = message;
  }
}

function decodePart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }
}

export function parseRedisUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }

  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }
  if (!parsed.hostname || parsed.search || parsed.hash) {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }

  let db = 0;
  if (parsed.pathname && parsed.pathname !== "/") {
    const match = /^\/(\d+)$/.exec(parsed.pathname);
    if (!match) {
      throw new RateLimitStoreError("Invalid rate limit store configuration.");
    }
    db = Number.parseInt(match[1], 10);
    if (!Number.isInteger(db) || db < 0) {
      throw new RateLimitStoreError("Invalid rate limit store configuration.");
    }
  }

  const username = parsed.username ? decodePart(parsed.username) : "";
  const password = parsed.password ? decodePart(parsed.password) : "";
  if (username && !password) {
    throw new RateLimitStoreError("Invalid rate limit store configuration.");
  }

  let host = parsed.hostname;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);

  return {
    host,
    port,
    db,
    username,
    password,
    useTls: parsed.protocol === "rediss:",
  };
}

function parseTimeout(value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < MIN_REDIS_TIMEOUT_MS || parsed > MAX_REDIS_TIMEOUT_MS) {
    return DEFAULT_REDIS_TIMEOUT_MS;
  }
  return parsed;
}

function parseKeyPrefix(value) {
  const prefix = typeof value === "string" ? value.trim() : "";
  if (!prefix) return DEFAULT_RATE_LIMIT_KEY_PREFIX;
  if (!/^[A-Za-z0-9:_.-]{1,120}$/.test(prefix)) return null;
  return prefix;
}

export function resolveRateLimitStoreConfig(env = process.env) {
  const keyPrefix = parseKeyPrefix(env.RATE_LIMIT_REDIS_KEY_PREFIX);
  if (!keyPrefix) return { type: "unavailable", reason: "invalid-key-prefix" };

  const redisUrl = typeof env.RATE_LIMIT_REDIS_URL === "string" ? env.RATE_LIMIT_REDIS_URL.trim() : "";

  if (redisUrl) {
    try {
      return {
        type: "redis",
        redis: parseRedisUrl(redisUrl),
        keyPrefix,
        timeoutMs: parseTimeout(env.RATE_LIMIT_REDIS_TIMEOUT_MS),
      };
    } catch {
      return { type: "unavailable", reason: "invalid-redis-config" };
    }
  }

  if (env.NODE_ENV === "production") {
    return { type: "unavailable", reason: "missing-redis-config" };
  }

  return { type: "memory" };
}

export function createMemoryRateLimitStore({ now = Date.now } = {}) {
  const buckets = new Map();

  function cleanup(current) {
    if (buckets.size <= 5000) return;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= current) buckets.delete(key);
    }
  }

  return {
    kind: "memory",
    localOnly: true,
    async increment(key, windowMs, currentTime) {
      const current = typeof currentTime === "number" ? currentTime : now();
      cleanup(current);
      let bucket = buckets.get(key);
      if (!bucket || current >= bucket.resetAt) {
        bucket = { count: 0, resetAt: current + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      return { count: bucket.count, resetAt: bucket.resetAt };
    },
    async reset(key) {
      if (key === undefined) {
        buckets.clear();
        return;
      }
      buckets.delete(key);
    },
    async close() {},
  };
}

function encodeCommand(args) {
  let output = `*${args.length}\r\n`;
  for (const arg of args) {
    const value = String(arg);
    output += `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }
  return output;
}

function parseResp(buffer, offset) {
  if (offset >= buffer.length) return null;

  const type = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf("\r\n", offset + 1);
  if (lineEnd === -1) return null;

  const line = buffer.subarray(offset + 1, lineEnd).toString("utf8");
  const next = lineEnd + 2;

  if (type === "+") return { value: line, next };
  if (type === "-") return { value: new RedisErrorReply(line), next };
  if (type === ":") {
    const value = Number.parseInt(line, 10);
    if (!Number.isInteger(value)) throw new RateLimitStoreError();
    return { value, next };
  }
  if (type === "$") {
    const length = Number.parseInt(line, 10);
    if (length === -1) return { value: null, next };
    if (!Number.isInteger(length) || length < 0) throw new RateLimitStoreError();
    if (buffer.length < next + length + 2) return null;
    const value = buffer.subarray(next, next + length).toString("utf8");
    return { value, next: next + length + 2 };
  }
  if (type === "*") {
    const count = Number.parseInt(line, 10);
    if (count === -1) return { value: null, next };
    if (!Number.isInteger(count) || count < 0) throw new RateLimitStoreError();
    const values = [];
    let cursor = next;
    for (let index = 0; index < count; index += 1) {
      const parsed = parseResp(buffer, cursor);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.next;
    }
    return { value: values, next: cursor };
  }

  throw new RateLimitStoreError();
}

class RedisConnection {
  constructor({ host, port, db, username, password, useTls, timeoutMs }) {
    this.host = host;
    this.port = port;
    this.db = db;
    this.username = username;
    this.password = password;
    this.useTls = useTls;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.pending = [];
    this.buffer = Buffer.alloc(0);
    this.status = "closed";
    this.connectPromise = null;
  }

  ensureConnected() {
    if (this.status === "ready") return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.connect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host })
        : net.connect({ host: this.host, port: this.port });

      this.socket = socket;
      this.status = "connecting";
      this.buffer = Buffer.alloc(0);
      socket.setNoDelay(true);

      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!error) {
          this.status = "ready";
          resolve();
          return;
        }
        this.status = "closed";
        this.failAll(error);
        socket.destroy();
        reject(error);
      };

      const timer = setTimeout(() => finish(new RateLimitStoreError()), this.timeoutMs);
      const onConnectError = () => finish(new RateLimitStoreError());

      socket.once("error", onConnectError);
      socket.once(this.useTls ? "secureConnect" : "connect", () => {
        socket.removeListener("error", onConnectError);
        socket.on("error", () => this.failAll(new RateLimitStoreError()));
        socket.on("close", () => this.failAll(new RateLimitStoreError()));
        socket.on("data", (chunk) => this.onData(chunk));
        this.handshake().then(
          () => finish(null),
          () => finish(new RateLimitStoreError()),
        );
      });
    });
  }

  async handshake() {
    if (this.password) {
      const args = this.username
        ? ["AUTH", this.username, this.password]
        : ["AUTH", this.password];
      await this.sendNow(args);
    }
    if (this.db) {
      await this.sendNow(["SELECT", String(this.db)]);
    }
  }

  sendNow(args) {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new RateLimitStoreError());
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        this.failAll(new RateLimitStoreError());
        socket.destroy();
      }, this.timeoutMs);
      this.pending.push(entry);
      try {
        socket.write(encodeCommand(args));
      } catch {
        this.failAll(new RateLimitStoreError());
        socket.destroy();
      }
    });
  }

  onData(chunk) {
    this.buffer = this.buffer.length > 0
      ? Buffer.concat([this.buffer, chunk])
      : chunk;

    try {
      while (this.buffer.length > 0) {
        const parsed = parseResp(this.buffer, 0);
        if (!parsed) break;
        this.buffer = this.buffer.subarray(parsed.next);
        const entry = this.pending.shift();
        if (!entry) continue;
        clearTimeout(entry.timer);
        if (parsed.value instanceof RedisErrorReply) {
          entry.reject(new RateLimitStoreError());
        } else {
          entry.resolve(parsed.value);
        }
      }
    } catch {
      this.failAll(new RateLimitStoreError());
      this.socket?.destroy();
    }
  }

  failAll(error) {
    this.buffer = Buffer.alloc(0);
    const pending = this.pending;
    this.pending = [];
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  async command(args) {
    await this.ensureConnected();
    return this.sendNow(args);
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.status = "closed";
    this.failAll(new RateLimitStoreError());
    socket?.destroy();
  }
}

export function createRedisRateLimitStore({ redis, keyPrefix, timeoutMs }) {
  const connection = new RedisConnection({ ...redis, timeoutMs });

  return {
    kind: "redis",
    localOnly: false,
    async increment(key, windowMs) {
      const reply = await connection.command([
        "EVAL",
        INCREMENT_SCRIPT,
        "1",
        `${keyPrefix}:${key}`,
        String(windowMs),
      ]);
      if (!Array.isArray(reply) || reply.length < 2) {
        throw new RateLimitStoreError();
      }
      const count = Number(reply[0]);
      const ttlMs = Number(reply[1]);
      if (!Number.isInteger(count) || count < 1 || !Number.isFinite(ttlMs) || ttlMs < 0) {
        throw new RateLimitStoreError();
      }
      return { count, resetAt: Date.now() + ttlMs };
    },
    async reset(key) {
      if (key === undefined) throw new RateLimitStoreError();
      await connection.command(["DEL", `${keyPrefix}:${key}`]);
    },
    async close() {
      connection.close();
    },
  };
}

export function createRateLimitStore(config) {
  if (config?.type === "memory") return createMemoryRateLimitStore();
  if (config?.type === "redis") {
    return createRedisRateLimitStore({
      redis: config.redis,
      keyPrefix: config.keyPrefix,
      timeoutMs: config.timeoutMs,
    });
  }
  throw new RateLimitStoreError();
}
