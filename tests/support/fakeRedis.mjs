import net from "node:net";

function parseCommand(buffer) {
  if (buffer.length === 0) return null;
  if (buffer[0] !== 42) return null;
  const lineEnd = buffer.indexOf("\r\n");
  if (lineEnd === -1) return null;
  const count = Number.parseInt(buffer.subarray(1, lineEnd).toString("utf8"), 10);
  if (!Number.isInteger(count) || count < 1) return null;

  const args = [];
  let offset = lineEnd + 2;
  for (let index = 0; index < count; index += 1) {
    if (offset >= buffer.length || buffer[offset] !== 36) return null;
    const argLineEnd = buffer.indexOf("\r\n", offset + 1);
    if (argLineEnd === -1) return null;
    const length = Number.parseInt(
      buffer.subarray(offset + 1, argLineEnd).toString("utf8"),
      10,
    );
    if (!Number.isInteger(length) || length < 0) return null;
    const start = argLineEnd + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    args.push(buffer.subarray(start, end).toString("utf8"));
    offset = end + 2;
  }

  return { args, next: offset };
}

function integer(value) {
  return `:${value}\r\n`;
}

function bulk(value) {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

export async function createFakeRedisServer({ password = "", username = "" } = {}) {
  const buckets = new Map();
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    let authenticated = password.length === 0;

    const send = (value) => {
      if (!socket.destroyed) socket.write(value);
    };

    socket.on("data", (chunk) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;

      while (true) {
        const parsed = parseCommand(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.next);
        const [command, ...args] = parsed.args;
        const name = String(command).toUpperCase();

        if (name === "AUTH") {
          const providedUser = args.length >= 2 ? args[0] : "";
          const providedPassword = args.length >= 2 ? args[1] : args[0];
          const userMatches = username.length === 0 || providedUser === username;
          if (providedPassword === password && userMatches) {
            authenticated = true;
            send("+OK\r\n");
          } else {
            send("-ERR invalid password\r\n");
          }
          continue;
        }

        if (!authenticated) {
          send("-NOAUTH Authentication required.\r\n");
          continue;
        }

        if (name === "PING") {
          send("+PONG\r\n");
          continue;
        }

        if (name === "SELECT") {
          send("+OK\r\n");
          continue;
        }

        if (name === "DEL") {
          let deleted = 0;
          for (const key of args) {
            if (buckets.delete(key)) deleted += 1;
          }
          send(integer(deleted));
          continue;
        }

        if (name === "EVAL") {
          const key = args[2];
          const windowMs = Number.parseInt(args[3] ?? "", 10);
          if (!key || !Number.isInteger(windowMs) || windowMs <= 0) {
            send("-ERR invalid eval arguments\r\n");
            continue;
          }
          const now = Date.now();
          let bucket = buckets.get(key);
          if (!bucket || bucket.expiresAt <= now) {
            bucket = { count: 0, expiresAt: now + windowMs };
            buckets.set(key, bucket);
          }
          bucket.count += 1;
          send(`*2\r\n${integer(bucket.count)}${integer(Math.max(bucket.expiresAt - now, 0))}`);
          continue;
        }

        send("-ERR unknown command\r\n");
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    port,
    buckets,
    url: password
      ? `redis://${username ? encodeURIComponent(username) : ""}:${encodeURIComponent(password)}@127.0.0.1:${port}/0`
      : `redis://127.0.0.1:${port}/0`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function bulkReply(value) {
  return bulk(value);
}
