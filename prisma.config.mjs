import { defineConfig } from "prisma/config";

const provider = process.env.DATABASE_PROVIDER === "postgresql" ? "postgresql" : "sqlite";

export default defineConfig({
  schema: provider === "postgresql" ? "prisma/schema.postgresql.prisma" : "prisma/schema.prisma",
  migrations: {
    path: provider === "postgresql" ? "prisma/migrations-postgresql" : "prisma/migrations",
  },
  datasource: {
    url:
      provider === "postgresql"
        ? process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/workdesk_stage_c"
        : process.env.DATABASE_URL || "file:./prisma/workdesk.db",
  },
});
