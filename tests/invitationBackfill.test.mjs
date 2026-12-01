import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "../node_modules/@prisma/adapter-better-sqlite3/dist/index.js";
import { PrismaClient } from "../generated/prisma/client.ts";
import { createHash } from "node:crypto";
import { backfillInvitationTokenHashes } from "../scripts/backfill-invitation-token-hashes.mjs";

function dbUrl(dbPath) { return `file:${dbPath.replace(/\\/g, "/")}`; }
function hash(token) { return createHash("sha256").update(token).digest("hex"); }

async function legacyColumnPresent(prisma) {
  const rows = await prisma.$queryRawUnsafe('PRAGMA table_info("Invitation")');
  return rows.some((row) => row.name === "token");
}
async function ensureLegacyColumn(prisma) {
  if (await legacyColumnPresent(prisma)) return;
  await prisma.$executeRawUnsafe('ALTER TABLE "Invitation" ADD COLUMN "token" TEXT');
}
async function setLegacyPlaintext(prisma, id, value) {
  await ensureLegacyColumn(prisma);
  await prisma.$executeRawUnsafe('UPDATE "Invitation" SET "token" = ? WHERE id = ?', value, id);
}

test("backfill dry-run reports without mutating and execute is idempotent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workdesk-backfill-"));
  const dbPath = path.join(root, "test.db");
  execFileSync(process.execPath, [path.join(process.cwd(), "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: dbUrl(dbPath) }, stdio: "pipe",
  });
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl(dbPath) }) });
  try {
    await prisma.user.create({ data: { id: "u1", email: "u1@example.invalid", passwordHash: "x" } });
    await prisma.workspace.create({ data: { id: "w1", name: "W", ownerId: "u1" } });
    const token = "a".repeat(64);
    await prisma.invitation.create({ data: { id: "i1", tokenHash: null, workspaceId: "w1", invitedById: "u1", expiresAt: new Date(Date.now()+60000) } });
    await setLegacyPlaintext(prisma, "i1", token);
    const dry = await backfillInvitationTokenHashes(prisma, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.backfilled, 1);
    const before = await prisma.invitation.findUnique({ where: { id: "i1" } });
    assert.equal(before.tokenHash, null);
    const exec1 = await backfillInvitationTokenHashes(prisma, { dryRun: false });
    assert.equal(exec1.ok, true);
    const after1 = await prisma.invitation.findUnique({ where: { id: "i1" } });
    assert.equal(after1.tokenHash, hash(token));
    const exec2 = await backfillInvitationTokenHashes(prisma, { dryRun: false });
    assert.equal(exec2.ok, true);
    assert.equal(exec2.backfilled, 0);
    assert.equal(exec2.alreadyHashed, 1);
  } finally {
    await prisma.$disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backfill CLI report contains no raw tokens or hashes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workdesk-backfill-"));
  const dbPath = path.join(root, "test.db");
  const reportPath = path.join(root, "report.json");
  execFileSync(process.execPath, [path.join(process.cwd(), "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: dbUrl(dbPath) }, stdio: "pipe",
  });
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl(dbPath) }) });
  const token = "d".repeat(64);
  try {
    await prisma.user.create({ data: { id: "u1", email: "u3@example.invalid", passwordHash: "x" } });
    await prisma.workspace.create({ data: { id: "w1", name: "W", ownerId: "u1" } });
    await prisma.invitation.create({ data: { id: "i1", tokenHash: null, workspaceId: "w1", invitedById: "u1", expiresAt: new Date(Date.now()+60000) } });
    await setLegacyPlaintext(prisma, "i1", token);
    await prisma.$disconnect();
    const stdout = execFileSync(process.execPath, [path.join(process.cwd(), "scripts/backfill-invitation-token-hashes.mjs")], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl(dbPath), BACKFILL_REPORT_PATH: reportPath },
      encoding: "utf8",
    });
    const fileReport = fs.readFileSync(reportPath, "utf8");
    for (const output of [stdout, fileReport]) {
      assert.equal(output.includes(token), false);
      assert.equal(output.includes(hash(token)), false);
    }
    assert.match(stdout, /"dryRun":true/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backfill detects conflicting hashes and missing hashes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workdesk-backfill-"));
  const dbPath = path.join(root, "test.db");
  execFileSync(process.execPath, [path.join(process.cwd(), "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: dbUrl(dbPath) }, stdio: "pipe",
  });
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl(dbPath) }) });
  try {
    await prisma.user.create({ data: { id: "u1", email: "u2@example.invalid", passwordHash: "x" } });
    await prisma.workspace.create({ data: { id: "w1", name: "W", ownerId: "u1" } });
    await prisma.invitation.create({ data: { id: "c1", tokenHash: "c".repeat(64), workspaceId: "w1", invitedById: "u1", expiresAt: new Date(Date.now()+60000) } });
    await prisma.invitation.create({ data: { id: "m1", tokenHash: null, workspaceId: "w1", invitedById: "u1", expiresAt: new Date(Date.now()+60000) } });
    await setLegacyPlaintext(prisma, "c1", "b".repeat(64));
    await setLegacyPlaintext(prisma, "m1", null);
    const report = await backfillInvitationTokenHashes(prisma, { dryRun: true });
    assert.equal(report.ok, false);
    assert.equal(report.conflicts, 1);
    assert.equal(report.missingHash, 1);
  } finally {
    await prisma.$disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});