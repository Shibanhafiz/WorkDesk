import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient as PrismaClientSQLite } from "../../generated/prisma/client";
import { PrismaClient as PrismaClientPostgres } from "../../generated/prisma-postgres/client";
import { resolveDatabaseConfig } from "./databaseConfig.js";

const config = resolveDatabaseConfig(process.env);
const globalForPrisma = globalThis;

function createPrismaClient() {
  if (config.provider === "postgresql") {
    return new PrismaClientPostgres({ adapter: new PrismaPg(config.url) });
  }
  return new PrismaClientSQLite({ adapter: new PrismaBetterSqlite3({ url: config.url }) });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
