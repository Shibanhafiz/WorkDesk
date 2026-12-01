import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "../node_modules/@prisma/adapter-better-sqlite3/dist/index.js";
import { PrismaClient } from "../generated/prisma/client.ts";
import { findInvitationByToken } from "../app/lib/invitationAcceptance.js";

function dbUrl(dbPath) {
  return `file:${dbPath.replace(/\\/g, "/")}`;
}
function hash(token) {
  return createHash("sha256").update(token).digest("hex");
}
function token() {
  return randomBytes(32).toString("hex");
}

async function legacyColumnPresent(prisma) {
  const rows = await prisma.$queryRawUnsafe('PRAGMA table_info("Invitation")');
  return rows.some((row) => row.name === "token");
}

async function ensureLegacyColumn(prisma) {
  if (await legacyColumnPresent(prisma)) return false;
  await prisma.$executeRawUnsafe('ALTER TABLE "Invitation" ADD COLUMN "token" TEXT');
  return true;
}

async function setLegacyPlaintext(prisma, id, value) {
  await ensureLegacyColumn(prisma);
  await prisma.$executeRawUnsafe('UPDATE "Invitation" SET "token" = ? WHERE id = ?', value, id);
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workdesk-hash-only-"));
  const dbPath = path.join(root, "test.db");
  execFileSync(
    process.execPath,
    [path.join(process.cwd(), "node_modules/prisma/build/index.js"), "migrate", "deploy"],
    { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: dbUrl(dbPath) }, stdio: "pipe" },
  );
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl(dbPath) }) });
  await prisma.user.create({ data: { id: "u1", email: "u1@example.invalid", passwordHash: "x" } });
  await prisma.workspace.create({ data: { id: "w1", name: "W", ownerId: "u1" } });
  return { root, prisma };
}

test("hash-only lookup resolves an invitation whose legacy token is NULL", async () => {
  const { root, prisma } = await setup();
  try {
    const value = token();
    await prisma.invitation.create({
      data: {
        id: "i1",
        tokenHash: hash(value),
        workspaceId: "w1",
        invitedById: "u1",
        expiresAt: new Date(Date.now() + 60000),
      },
    });

    const found = await findInvitationByToken(prisma, value);
    assert.equal(found?.id, "i1");

    const spaced = await findInvitationByToken(prisma, `  ${value}  `);
    assert.equal(spaced?.id, "i1");

    assert.equal(await findInvitationByToken(prisma, token()), null);
    assert.equal(await findInvitationByToken(prisma, "not-a-valid-token"), null);
    assert.equal(await findInvitationByToken(prisma, "g".repeat(64)), null);
    assert.equal(await findInvitationByToken(prisma, undefined), null);
  } finally {
    await prisma.$disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lookup never reads the legacy plaintext token column", async () => {
  const { root, prisma } = await setup();
  try {
    const hashedValue = token();
    const plaintextValue = token();
    await prisma.invitation.create({
      data: {
        id: "i1",
        tokenHash: hash(hashedValue),
        workspaceId: "w1",
        invitedById: "u1",
        expiresAt: new Date(Date.now() + 60000),
      },
    });

    // Simulate a pre-cleanup row: legacy plaintext present but no hash.
    await prisma.invitation.create({
      data: {
        id: "i2",
        tokenHash: null,
        workspaceId: "w1",
        invitedById: "u1",
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await setLegacyPlaintext(prisma, "i2", plaintextValue);

    const byHash = await findInvitationByToken(prisma, hashedValue);
    assert.equal(byHash?.id, "i1", "hash lookup must resolve");

    const byLegacyPlaintext = await findInvitationByToken(prisma, plaintextValue);
    assert.equal(
      byLegacyPlaintext,
      null,
      "legacy plaintext values must never resolve to an invitation",
    );
  } finally {
    await prisma.$disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("findInvitationByToken only queries by tokenHash", async () => {
  const calls = [];
  const prisma = {
    invitation: {
      findUnique: async (args) => {
        calls.push({ method: "findUnique", args });
        return { id: "i1" };
      },
      findFirst: async (args) => {
        calls.push({ method: "findFirst", args });
        return { id: "legacy" };
      },
    },
  };
  const value = token();
  const found = await findInvitationByToken(prisma, value);
  assert.equal(found.id, "i1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "findUnique");
  assert.deepEqual(calls[0].args.where, { tokenHash: hash(value) });
});
