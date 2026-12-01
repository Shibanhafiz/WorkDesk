import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { PrismaPg } from "../node_modules/@prisma/adapter-pg/dist/index.js";
import { PrismaClient } from "../generated/prisma-postgres/client.ts";
import { generateInvitationToken, hashInvitationToken } from "../app/lib/invitationToken.js";
import { acceptWorkspaceInvitation } from "../app/lib/invitationAcceptance.js";

const enabled =
  process.env.DATABASE_PROVIDER === "postgresql" &&
  typeof process.env.DATABASE_URL === "string" &&
  process.env.DATABASE_URL.startsWith("postgres");

const suite = enabled ? describe : describe.skip;

suite("postgresql integration (disposable db)", () => {
  let prisma;
  const tag = `pgtest-${randomUUID().slice(0, 8)}`;
  const ids = { users: [], workspaces: [], projects: [], tasks: [] };

  before(() => {
    prisma = new PrismaClient({
      adapter: new PrismaPg(process.env.DATABASE_URL),
    });
  });

  after(async () => {
    if (!prisma) return;
    // cleanup in dependency-safe order
    await prisma.notification.deleteMany({ where: { user: { email: { contains: tag } } } });
    await prisma.taskHistory.deleteMany({ where: { task: { title: { contains: tag } } } });
    await prisma.comment.deleteMany({ where: { task: { title: { contains: tag } } } });
    await prisma.issue.deleteMany({ where: { task: { title: { contains: tag } } } });
    await prisma.taskLink.deleteMany({ where: { task: { title: { contains: tag } } } });
    await prisma.attachment.deleteMany({ where: { task: { title: { contains: tag } } } });
    await prisma.invitation.deleteMany({ where: { email: { contains: tag } } });
    await prisma.task.deleteMany({ where: { title: { contains: tag } } });
    await prisma.project.deleteMany({ where: { name: { contains: tag } } });
    await prisma.workspaceMember.deleteMany({ where: { workspace: { name: { contains: tag } } } });
    await prisma.activity.deleteMany({ where: { workspace: { name: { contains: tag } } } });
    await prisma.session.deleteMany({ where: { user: { email: { contains: tag } } } });
    await prisma.workspace.deleteMany({ where: { name: { contains: tag } } });
    await prisma.user.deleteMany({ where: { email: { contains: tag } } });
    await prisma.$disconnect();
  });

  test("connects and health query works", async () => {
    const rows = await prisma.$queryRaw`SELECT 1 AS ok`;
    assert.equal(Number(rows[0].ok), 1);
  });

  test("creates and retrieves user", async () => {
    const user = await prisma.user.create({
      data: { email: `${tag}-u1@example.com`, name: "PG User", passwordHash: "hash" },
    });
    ids.users.push(user.id);
    const found = await prisma.user.findUnique({ where: { email: user.email } });
    assert.equal(found?.id, user.id);
  });

  test("workspace, membership, roles, isolation", async () => {
    const owner = await prisma.user.create({
      data: { email: `${tag}-owner@example.com`, name: "Owner", passwordHash: "hash" },
    });
    const other = await prisma.user.create({
      data: { email: `${tag}-other@example.com`, name: "Other", passwordHash: "hash" },
    });
    const ws1 = await prisma.workspace.create({
      data: { name: `${tag}-ws1`, members: { create: { userId: owner.id, role: "OWNER" } } },
    });
    const ws2 = await prisma.workspace.create({
      data: { name: `${tag}-ws2`, members: { create: { userId: other.id, role: "OWNER" } } },
    });
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: ws1.id, userId: owner.id } });
    assert.equal(member?.role, "OWNER");
    const cross = await prisma.workspaceMember.findFirst({ where: { workspaceId: ws1.id, userId: other.id } });
    assert.equal(cross, null);
    const visible = await prisma.workspace.findMany({ where: { id: { in: [ws1.id, ws2.id] }, members: { some: { userId: owner.id } } } });
    assert.deepEqual(visible.map((w) => w.id), [ws1.id]);
  });

  test("project/task CRUD, transitions, comments, notifications", async () => {
    const user = await prisma.user.create({ data: { email: `${tag}-task@example.com`, name: "T", passwordHash: "hash" } });
    const ws = await prisma.workspace.create({ data: { name: `${tag}-ws-task`, members: { create: { userId: user.id, role: "ADMIN" } } } });
    const project = await prisma.project.create({ data: { name: `${tag}-project`, workspaceId: ws.id } });
    const task = await prisma.task.create({
      data: { title: `${tag}-task1`, workspaceId: ws.id, projectId: project.id, createdById: user.id, status: "TODO" },
    });
    const updated = await prisma.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS" } });
    assert.equal(updated.status, "IN_PROGRESS");
    await prisma.comment.create({ data: { taskId: task.id, authorId: user.id, content: "hello" } });
    await prisma.notification.create({ data: { userId: user.id, type: "TASK", title: "t", body: "m", dedupeKey: `${tag}-n1` } });
    await prisma.issue.create({ data: { taskId: task.id, createdById: user.id, description: `${tag}-issue`, resolution: "OPEN" } });
    const comments = await prisma.comment.count({ where: { taskId: task.id } });
    const notifs = await prisma.notification.count({ where: { userId: user.id, dedupeKey: `${tag}-n1` } });
    const issues = await prisma.issue.count({ where: { taskId: task.id } });
    assert.equal(comments, 1);
    assert.equal(notifs, 1);
    assert.equal(issues, 1);
  });

  test("invitation hash-only storage, accept, token rotation", async () => {
    const owner = await prisma.user.create({ data: { email: `${tag}-inv-owner@example.com`, name: "O", passwordHash: "hash" } });
    const invitee = await prisma.user.create({ data: { email: `${tag}-invitee@example.com`, name: "I", passwordHash: "hash" } });
    const ws = await prisma.workspace.create({ data: { name: `${tag}-ws-inv`, members: { create: { userId: owner.id, role: "OWNER" } } } });
    const rawToken = generateInvitationToken();
    const tokenHash = hashInvitationToken(rawToken);
    const inv = await prisma.invitation.create({
      data: { email: invitee.email, workspaceId: ws.id, role: "MEMBER", invitedById: owner.id, tokenHash, expiresAt: new Date(Date.now() + 86400000) },
    });
    const stored = await prisma.invitation.findUnique({ where: { id: inv.id } });
    assert.equal(stored.tokenHash, tokenHash);
    assert.equal(Object.hasOwn(stored, "token"), false);
    const result = await acceptWorkspaceInvitation(prisma, { id: invitee.id, email: invitee.email, name: invitee.name }, rawToken);
    assert.equal(result.error, undefined);
    assert.equal(result.workspace?.id, ws.id);
    const afterAccept = await prisma.invitation.findUnique({ where: { id: inv.id } });
    assert.ok(afterAccept.acceptedAt instanceof Date);
    assert.equal(afterAccept.tokenHash, tokenHash);
    const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: ws.id, userId: invitee.id } });
    assert.ok(member);
  });

  test("unique constraints, FK enforcement, rollback", async () => {
    const email = `${tag}-uniq@example.com`;
    await prisma.user.create({ data: { email, name: "U", passwordHash: "hash" } });
    await assert.rejects(() => prisma.user.create({ data: { email, name: "U2", passwordHash: "hash" } }));
    await assert.rejects(() => prisma.workspaceMember.create({ data: { userId: "missing-user", workspaceId: "missing-ws", role: "MEMBER" } }));
    const beforeCount = await prisma.user.count({ where: { email: { contains: `${tag}-rollback` } } });
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        await tx.user.create({ data: { email: `${tag}-rollback@example.com`, name: "R", passwordHash: "hash" } });
        throw new Error("boom");
      }),
    );
    const afterCount = await prisma.user.count({ where: { email: { contains: `${tag}-rollback` } } });
    assert.equal(afterCount, beforeCount);
  });

  test("concurrent task updates and timestamp handling", async () => {
    const user = await prisma.user.create({ data: { email: `${tag}-conc@example.com`, name: "C", passwordHash: "hash" } });
    const ws = await prisma.workspace.create({ data: { name: `${tag}-ws-conc`, members: { create: { userId: user.id, role: "ADMIN" } } } });
    const task = await prisma.task.create({ data: { title: `${tag}-conc-task`, workspaceId: ws.id, createdById: user.id } });
    await Promise.all([
      prisma.task.update({ where: { id: task.id }, data: { description: "a" } }),
      prisma.task.update({ where: { id: task.id }, data: { priority: "HIGH" } }),
    ]);
    const final = await prisma.task.findUnique({ where: { id: task.id } });
    assert.ok(final.updatedAt instanceof Date);
    assert.ok(final.createdAt instanceof Date);
    assert.equal(final.title, `${tag}-conc-task`);
  });
});
