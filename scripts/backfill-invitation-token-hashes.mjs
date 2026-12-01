import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client.ts";

/**
 * Historical one-time migration utility (retired).
 *
 * Backfilled SHA-256 tokenHash values from the legacy plaintext Invitation.token
 * column during Stage A. The legacy plaintext column was removed by migration
 * 20261129000001_remove_legacy_invitation_token, so this utility no longer
 * applies to the current schema. It is retained solely for audit/replay against
 * databases that still carry the legacy column. Running it against the current
 * schema is a no-op that exits without touching data.
 */
function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function dbUrl() {
  const raw = process.env.DATABASE_URL || "file:./prisma/workdesk.db";
  if (!raw.startsWith("file:")) return raw;
  const filePath = raw.slice("file:".length);
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  return `file:${absolute.replace(/\\/g, "/")}`;
}

function isHex64(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

export async function backfillInvitationTokenHashes(prisma, { dryRun = true } = {}) {
  const report = {
    dryRun,
    scanned: 0,
    backfilled: 0,
    alreadyHashed: 0,
    missingHash: 0,
    conflicts: 0,
    duplicateHashes: 0,
    invalidTokens: 0,
  };

  const rows = await prisma.$queryRawUnsafe(
    'SELECT id, token, tokenHash FROM "Invitation" ORDER BY "createdAt" ASC, id ASC'
  );
  report.scanned = rows.length;
  const hashOwners = new Map();

  for (const row of rows) {
    const id = String(row.id);
    const token = typeof row.token === "string" ? row.token : null;
    const tokenHash = typeof row.tokenHash === "string" && row.tokenHash ? row.tokenHash : null;

    if (tokenHash && !isHex64(tokenHash)) {
      report.conflicts += 1;
      continue;
    }
    if (token && !isHex64(token)) {
      report.invalidTokens += 1;
      continue;
    }

    const expectedHash = token ? hashToken(token) : null;
    if (tokenHash && expectedHash && tokenHash !== expectedHash) {
      report.conflicts += 1;
      continue;
    }

    const finalHash = tokenHash || expectedHash;
    if (!finalHash) {
      report.missingHash += 1;
      continue;
    }

    const owner = hashOwners.get(finalHash);
    if (owner && owner !== id) {
      report.duplicateHashes += 1;
      continue;
    }
    hashOwners.set(finalHash, id);

    if (tokenHash && tokenHash === finalHash) {
      report.alreadyHashed += 1;
      continue;
    }

    if (!dryRun) {
      await prisma.$executeRawUnsafe(
        'UPDATE "Invitation" SET "tokenHash" = ? WHERE id = ? AND ("tokenHash" IS NULL OR "tokenHash" = ?)',
        finalHash,
        id,
        "",
      );
    }
    report.backfilled += 1;
  }

  report.ok =
    report.conflicts === 0 &&
    report.duplicateHashes === 0 &&
    report.invalidTokens === 0 &&
    report.missingHash === 0;
  return report;
}

async function main() {
  const dryRun = !process.argv.includes("--execute");
  const reportPath = process.env.BACKFILL_REPORT_PATH;
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl() }) });
  try {
    // Guard: this utility requires the legacy plaintext "token" column. The
    // column was removed by migration 20261129000001_remove_legacy_invitation_token,
    // so refuse to run against the current schema.
    const columns = await prisma.$queryRawUnsafe('PRAGMA table_info("Invitation")');
    const hasTokenColumn = Array.isArray(columns) && columns.some((c) => String(c.name) === "token");
    if (!hasTokenColumn) {
      const message = "Backfill is a retired legacy utility: the plaintext 'token' column has been removed. It no longer applies to the current schema.";
      console.error(JSON.stringify({ ok: false, error: message }));
      if (reportPath) fs.writeFileSync(reportPath, JSON.stringify({ ok: false, error: message }, null, 2));
      process.exit(2);
    }
    const report = await backfillInvitationTokenHashes(prisma, { dryRun });
    if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    if (!report.ok) process.exit(2);
  } finally {
    await prisma.$disconnect();
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: "Backfill failed." }));
    process.exit(1);
  });
}