export const DATABASE_PROVIDERS = Object.freeze({
  sqlite: "sqlite",
  postgresql: "postgresql",
});

export function isPostgresUrl(url) {
  return typeof url === "string" && /^postgres(?:ql)?:\/\//i.test(url.trim());
}

export function isSqliteUrl(url) {
  return typeof url === "string" && /^file:/i.test(url.trim());
}

export function resolveDatabaseConfig(env = process.env) {
  const rawProvider = env.DATABASE_PROVIDER ?? "sqlite";
  const provider = String(rawProvider).trim().toLowerCase();

  if (!Object.values(DATABASE_PROVIDERS).includes(provider)) {
    throw new Error("DATABASE_PROVIDER must be sqlite or postgresql.");
  }

  if (provider === DATABASE_PROVIDERS.postgresql) {
    const url = typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";
    if (!isPostgresUrl(url)) {
      throw new Error("DATABASE_URL must be a PostgreSQL URL when DATABASE_PROVIDER=postgresql.");
    }
    return { provider, url };
  }

  const url = typeof env.DATABASE_URL === "string" && env.DATABASE_URL.trim()
    ? env.DATABASE_URL.trim()
    : "file:./prisma/workdesk.db";
  if (!isSqliteUrl(url)) {
    throw new Error("DATABASE_URL must be a SQLite file URL when DATABASE_PROVIDER=sqlite.");
  }
  return { provider, url };
}
