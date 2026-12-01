import assert from "node:assert/strict";
import test from "node:test";
import {
  DATABASE_PROVIDERS,
  isPostgresUrl,
  isSqliteUrl,
  resolveDatabaseConfig,
} from "../app/lib/databaseConfig.js";

test("sqlite is the default provider with a local file URL", () => {
  assert.deepEqual(resolveDatabaseConfig({}), {
    provider: DATABASE_PROVIDERS.sqlite,
    url: "file:./prisma/workdesk.db",
  });
  assert.deepEqual(resolveDatabaseConfig({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "file:./tmp.db" }), {
    provider: DATABASE_PROVIDERS.sqlite,
    url: "file:./tmp.db",
  });
});

test("postgresql requires an explicit PostgreSQL URL", () => {
  assert.deepEqual(
    resolveDatabaseConfig({
      DATABASE_PROVIDER: "postgresql",
      DATABASE_URL: "postgresql://user:pass@db.example.invalid:5432/workdesk",
    }),
    {
      provider: DATABASE_PROVIDERS.postgresql,
      url: "postgresql://user:pass@db.example.invalid:5432/workdesk",
    },
  );
  assert.throws(
    () => resolveDatabaseConfig({ DATABASE_PROVIDER: "postgresql" }),
    /PostgreSQL URL/,
  );
  assert.throws(
    () => resolveDatabaseConfig({ DATABASE_PROVIDER: "postgresql", DATABASE_URL: "file:./local.db" }),
    /PostgreSQL URL/,
  );
});

test("ambiguous or mismatched provider and URL fail clearly", () => {
  assert.throws(() => resolveDatabaseConfig({ DATABASE_PROVIDER: "mysql" }), /sqlite or postgresql/);
  assert.throws(
    () => resolveDatabaseConfig({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "postgresql://u:p@h/db" }),
    /SQLite file URL/,
  );
});

test("URL helpers reject malformed values", () => {
  assert.equal(isPostgresUrl("postgres://localhost/db"), true);
  assert.equal(isPostgresUrl("postgresql://localhost/db"), true);
  assert.equal(isPostgresUrl("file:./db"), false);
  assert.equal(isSqliteUrl("file:./db"), true);
  assert.equal(isSqliteUrl("postgresql://localhost/db"), false);
});
