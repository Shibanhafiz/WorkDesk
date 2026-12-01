import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createFakeRedisServer } from "../tests/support/fakeRedis.mjs";

const repoRoot = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "workdesk-http-test-"));
const dbPath = path.join(tempRoot, "http.db");
const databaseUrl = `file:${dbPath.replace(/\\/g, "/")}`;
const port = 34000 + Math.floor(Math.random() * 1000);
const baseUrl = `http://127.0.0.1:${port}`;
let server;
let webhookServer;
let redisServer;
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function cookiesFrom(response, previous = {}) {
  const values = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
  const jar = { ...previous };
  for (const value of values) {
    const pair = value.split(";")[0];
    const idx = pair.indexOf("=");
    if (idx > 0) jar[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function request(method, endpoint, { body, cookie, jar } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const cookieValue = jar ? cookieHeader(jar) : cookie;
  if (cookieValue) headers.Cookie = cookieValue;
  if (jar?.workdesk_csrf && ["POST", "PATCH", "PUT", "DELETE"].includes(method)) {
    headers["x-csrf-token"] = jar.workdesk_csrf;
  }
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, headers: response.headers };
}

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Server did not become ready");
}

try {
  redisServer = await createFakeRedisServer();

  execFileSync(
    process.execPath,
    [path.join(repoRoot, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"],
    {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    },
  );

  webhookServer = http.createServer((_req, res) => {
    res.statusCode = 500;
    res.end("failure");
  });
  await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  const webhookPort = webhookServer.address().port;

  server = spawn(
    process.execPath,
    [path.join(repoRoot, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(port)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        INVITATION_WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/invite`,
        RATE_LIMIT_REDIS_URL: redisServer.url,
        RATE_LIMIT_REDIS_KEY_PREFIX: "workdesk:http-integration-test",
        RATE_LIMIT_REGISTER_PER_HOUR: "3",
        RATE_LIMIT_LOGIN_PER_15MIN: "3",
        RATE_LIMIT_LOGIN_IP_PER_15MIN: "100",
        RATE_LIMIT_RESET_REQUEST_PER_HOUR: "2",
        RATE_LIMIT_RESET_REQUEST_IP_PER_HOUR: "100",
        RATE_LIMIT_INVITE_PREVIEW_PER_HOUR: "4",
        RATE_LIMIT_INVITE_ACCEPT_PER_HOUR: "2",
        RATE_LIMIT_INVITE_REJECT_PER_HOUR: "2",
        RATE_LIMIT_INVITE_CREATE_PER_HOUR: "3",
        RATE_LIMIT_INVITE_RESEND_PER_HOUR: "2",
      },
      stdio: "ignore",
    },
  );

  await waitForServer();

  const suffix = Date.now();
  const emailA = `v2-user-a-${suffix}@example.invalid`;
  const emailB = `v2-user-b-${suffix}@example.invalid`;
  const emailC = `v2-user-c-${suffix}@example.invalid`;

  const registerA = await request("POST", "/api/auth/register", {
    body: { name: "User A", email: emailA, password: "Testpass123!" },
  });
  check("registration succeeds", registerA.status === 201, `status ${registerA.status}`);
  const jarA = cookiesFrom(registerA);
  const workspaceA = registerA.json?.workspaceId;
  const userA = registerA.json?.user?.id;

  const meA = await request("GET", "/api/auth/me", { jar: jarA });
  check("session authenticates", meA.status === 200 && meA.json?.user?.id === userA);

  let badLogin;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    badLogin = await request("POST", "/api/auth/login", {
      body: { email: emailA, password: "Wrongpass123!" },
    });
  }
  check("login attempts before the limit return 401", badLogin.status === 401, `status ${badLogin.status}`);
  const limitedLogin = await request("POST", "/api/auth/login", {
    body: { email: emailA, password: "Wrongpass123!" },
  });
  check("login rate limit returns 429", limitedLogin.status === 429, `status ${limitedLogin.status}`);
  check(
    "login rate-limit response includes Retry-After and no account data",
    Number(limitedLogin.headers.get("retry-after")) > 0 &&
      JSON.stringify(Object.keys(limitedLogin.json ?? {})) === '["error"]' &&
      !JSON.stringify(limitedLogin.json).includes(emailA),
    JSON.stringify(limitedLogin.json),
  );

  const missingResetEmail = `missing-reset-${suffix}@example.invalid`;
  const resetOne = await request("POST", "/api/auth/password-reset/request", {
    body: { email: missingResetEmail },
  });
  const resetTwo = await request("POST", "/api/auth/password-reset/request", {
    body: { email: missingResetEmail },
  });
  check(
    "password reset requests before the limit succeed",
    resetOne.status === 200 && resetTwo.status === 200,
    JSON.stringify({ one: resetOne.status, two: resetTwo.status }),
  );
  const resetLimited = await request("POST", "/api/auth/password-reset/request", {
    body: { email: missingResetEmail },
  });
  check("password reset rate limit returns 429", resetLimited.status === 429, `status ${resetLimited.status}`);

  const nullBody = await request("POST", `/api/tasks?workspaceId=${workspaceA}`, {
    body: null,
    jar: jarA,
  });
  check("null task body returns 400", nullBody.status === 400, `status ${nullBody.status}`);

  const githubUrl = `https://github.com/example/repo-${suffix}`;
  const taskBody = {
    title: `HTTP task ${suffix}`,
    priority: "MEDIUM",
    assigneeId: userA,
    links: [githubUrl],
  };
  const createTask = await request("POST", `/api/tasks?workspaceId=${workspaceA}`, {
    body: taskBody,
    jar: jarA,
  });
  check("task creation succeeds", createTask.status === 201, JSON.stringify(createTask.json));
  const taskId = createTask.json?.id;

  const createdLinks = await request("GET", `/api/tasks/${taskId}/links`, {
    jar: jarA,
  });
  check(
    "task created with a link lists it",
    createdLinks.status === 200 &&
      Array.isArray(createdLinks.json) &&
      createdLinks.json.some((link) => link.url === githubUrl),
    JSON.stringify(createdLinks.json),
  );

  const badLink = await request("POST", `/api/tasks/${taskId}/links`, {
    body: { url: "javascript:alert(1)" },
    jar: jarA,
  });
  check("non-http link returns 400", badLink.status === 400, `status ${badLink.status}`);

  const duplicate = await request("POST", `/api/tasks?workspaceId=${workspaceA}`, {
    body: taskBody,
    jar: jarA,
  });
  check("duplicate task returns 409", duplicate.status === 409, `status ${duplicate.status}`);

  const list = await request("GET", "/api/tasks", { jar: jarA });
  check(
    "task list is bounded and reports totals",
    Array.isArray(list.json) && list.headers.get("x-total-count") !== null,
  );

  const registerB = await request("POST", "/api/auth/register", {
    body: { name: "User B", email: emailB, password: "Testpass123!" },
  });
  check("second registration succeeds", registerB.status === 201);
  const jarB = cookiesFrom(registerB);

  const outsiderLinks = await request("GET", `/api/tasks/${taskId}/links`, {
    jar: jarB,
  });
  check(
    "non-member cannot read task links",
    outsiderLinks.status === 403,
    `status ${outsiderLinks.status}`,
  );

  const crossWorkspace = await request("PATCH", `/api/tasks/${taskId}`, {
    body: { title: "Hijacked title" },
    jar: jarB,
  });
  check("cross-workspace task edit is denied", crossWorkspace.status === 403, `status ${crossWorkspace.status}`);

  const addMember = await request("POST", `/api/workspaces/${workspaceA}/members/add`, {
    body: { email: emailB, role: "MEMBER" },
    jar: jarA,
  });
  check("admin can add existing user to workspace", addMember.status === 201, JSON.stringify(addMember.json));

  const memberLink = await request("POST", `/api/tasks/${taskId}/links`, {
    body: { url: `https://example.com/spec-${suffix}`, title: "Spec" },
    jar: jarB,
  });
  check(
    "workspace member can add a link",
    memberLink.status === 201,
    JSON.stringify(memberLink.json),
  );

  const creatorsLink = createdLinks.json?.find((link) => link.createdBy?.id === userA);
  const deleteOthers = await request(
    "DELETE",
    `/api/tasks/${taskId}/links/${creatorsLink?.id}`,
    { jar: jarB },
  );
  check(
    "member cannot delete another member's link",
    deleteOthers.status === 403,
    `status ${deleteOthers.status}`,
  );

  const deleteOwn = await request(
    "DELETE",
    `/api/tasks/${taskId}/links/${memberLink.json?.id}`,
    { jar: jarB },
  );
  check(
    "link creator can delete their link",
    deleteOwn.status === 200,
    `status ${deleteOwn.status}`,
  );

  const hijack = await request("PATCH", `/api/tasks/${taskId}`, {
    body: { assigneeId: registerB.json?.user?.id },
    jar: jarB,
  });
  check("member cannot take an assigned task", hijack.status === 403, `status ${hijack.status}`);

  const unassigned = await request("POST", `/api/tasks?workspaceId=${workspaceA}`, {
    body: { title: `Unassigned ${suffix}` },
    jar: jarA,
  });
  check("unassigned task creation succeeds", unassigned.status === 201);

  const comment = await request("POST", `/api/tasks/${unassigned.json?.id}/comments`, {
    body: { content: "Regression comment" },
    jar: jarB,
  });
  check("comment on unassigned task returns 201", comment.status === 201, JSON.stringify(comment.json));

  const selfRole = await request("PATCH", `/api/workspaces/${workspaceA}/members/${userA}`, {
    body: { role: "MEMBER" },
    jar: jarA,
  });
  check("last admin cannot self-demote", selfRole.status === 400, `status ${selfRole.status}`);

  const invite = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: emailC, role: "MEMBER" },
    jar: jarA,
  });
  check("invitation creation succeeds", invite.status === 201, JSON.stringify(invite.json));
  check(
    "webhook failure is not reported as successful delivery",
    invite.json?.delivered === false,
    JSON.stringify({ delivered: invite.json?.delivered }),
  );

  const inviteList = await request("GET", `/api/workspaces/${workspaceA}/invitations`, { jar: jarA });
  check(
    "invitation list contains neither token nor tokenHash",
    inviteList.status === 200 &&
      Array.isArray(inviteList.json) &&
      inviteList.json.every((item) => !Object.hasOwn(item, "token") && !Object.hasOwn(item, "tokenHash")),
    JSON.stringify(inviteList.json),
  );

  const malformedPreview = await request("GET", "/api/invitations/not-a-valid-token");
  check(
    "malformed invitation token is rejected",
    malformedPreview.status === 400 || malformedPreview.status === 404,
    `status ${malformedPreview.status}`,
  );

  const outsiderInviteList = await request("GET", `/api/workspaces/${workspaceA}/invitations`, { jar: jarB });
  check(
    "cross-workspace user cannot list invitations",
    outsiderInviteList.status === 403,
    `status ${outsiderInviteList.status}`,
  );
  const outsiderInviteCreate = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: `outsider-${suffix}@example.invalid`, role: "MEMBER" },
    jar: jarB,
  });
  check(
    "cross-workspace user cannot create invitations",
    outsiderInviteCreate.status === 403,
    `status ${outsiderInviteCreate.status}`,
  );
  const outsiderResend = await request(
    "POST",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}/resend`,
    { jar: jarB },
  );
  check(
    "cross-workspace user cannot resend invitations",
    outsiderResend.status === 403,
    `status ${outsiderResend.status}`,
  );
  const outsiderRevoke = await request(
    "DELETE",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}`,
    { jar: jarB },
  );
  check(
    "cross-workspace user cannot revoke invitations",
    outsiderRevoke.status === 403,
    `status ${outsiderRevoke.status}`,
  );

  const memberInviteCreate = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: `member-invite-${suffix}@example.invalid`, role: "MEMBER" },
    jar: jarB,
  });
  check(
    "workspace member cannot create invitations",
    memberInviteCreate.status === 403,
    `status ${memberInviteCreate.status}`,
  );
  const memberResend = await request(
    "POST",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}/resend`,
    { jar: jarB },
  );
  check(
    "workspace member cannot resend invitations",
    memberResend.status === 403,
    `status ${memberResend.status}`,
  );
  const memberRevoke = await request(
    "DELETE",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}`,
    { jar: jarB },
  );
  check(
    "workspace member cannot revoke invitations",
    memberRevoke.status === 403,
    `status ${memberRevoke.status}`,
  );

  const oldTokenPreview = await request("GET", `/api/invitations/${invite.json?.token}`);
  check("original token previews before resend", oldTokenPreview.status === 200, `status ${oldTokenPreview.status}`);
  const resent = await request(
    "POST",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}/resend`,
    { jar: jarA },
  );
  check("uuid-based resend fallback succeeds for authorized admin", resent.status === 200, JSON.stringify(resent.json));
  check("resend returns a new token", resent.json?.token && resent.json.token !== invite.json?.token);
  const oldTokenAfterResend = await request("GET", `/api/invitations/${invite.json?.token}`);
  check(
    "resending invalidates the previous token",
    oldTokenAfterResend.status === 404,
    `status ${oldTokenAfterResend.status}`,
  );
  const newTokenPreview = await request("GET", `/api/invitations/${resent.json?.token}`);
  check("new token previews after resend", newTokenPreview.status === 200, `status ${newTokenPreview.status}`);

  const finalPreviewSlot = await request("GET", `/api/invitations/${resent.json?.token}`);
  check(
    "invitation preview allows the configured number of lookups",
    finalPreviewSlot.status === 200,
    `status ${finalPreviewSlot.status}`,
  );
  const limitedPreview = await request("GET", `/api/invitations/${resent.json?.token}`);
  check("invitation preview rate limit returns 429", limitedPreview.status === 429, `status ${limitedPreview.status}`);

  const registerC = await request("POST", "/api/auth/register", {
    body: { name: "User C", email: emailC, password: "Testpass123!" },
  });
  const jarC = cookiesFrom(registerC);
  const accept = await request("POST", "/api/invitations/accept", {
    body: { token: resent.json?.token },
    jar: jarC,
  });
  check("new token accepts after resend", accept.status === 200, JSON.stringify(accept.json));

  const revokedAfterAccept = await request(
    "DELETE",
    `/api/workspaces/${workspaceA}/invitations/${invite.json?.id}`,
    { jar: jarA },
  );
  check(
    "accepted invitation cannot be revoked",
    revokedAfterAccept.status === 400,
    `status ${revokedAfterAccept.status}`,
  );

  const repeatAccept = await request("POST", "/api/invitations/accept", {
    body: { token: resent.json?.token },
    jar: jarC,
  });
  check("used invitation is rejected before the limit", repeatAccept.status === 410, `status ${repeatAccept.status}`);
  const limitedAccept = await request("POST", "/api/invitations/accept", {
    body: { token: resent.json?.token },
    jar: jarC,
  });
  check("invitation acceptance rate limit returns 429", limitedAccept.status === 429, `status ${limitedAccept.status}`);

  const secondInvite = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: emailC, role: "MEMBER" },
    jar: jarA,
  });
  check("second invitation creation succeeds", secondInvite.status === 201, JSON.stringify(secondInvite.json));

  const secondResend = await request(
    "POST",
    `/api/workspaces/${workspaceA}/invitations/${secondInvite.json?.id}/resend`,
    { jar: jarA },
  );
  check("second invitation resend succeeds within the limit", secondResend.status === 200, JSON.stringify(secondResend.json));
  const limitedResend = await request(
    "POST",
    `/api/workspaces/${workspaceA}/invitations/${secondInvite.json?.id}/resend`,
    { jar: jarA },
  );
  check("invitation resend rate limit returns 429", limitedResend.status === 429, `status ${limitedResend.status}`);
  check(
    "invitation resend rate-limit response includes Retry-After",
    Number(limitedResend.headers.get("retry-after")) > 0,
  );

  const rejectInvite = await request("POST", "/api/invitations/reject", {
    body: { token: secondResend.json?.token },
    jar: jarC,
  });
  check("invitation rejection succeeds", rejectInvite.status === 200, JSON.stringify(rejectInvite.json));
  const repeatReject = await request("POST", "/api/invitations/reject", {
    body: { token: secondResend.json?.token },
    jar: jarC,
  });
  check("used invitation rejection is rejected before the limit", repeatReject.status === 410, `status ${repeatReject.status}`);
  const limitedReject = await request("POST", "/api/invitations/reject", {
    body: { token: secondResend.json?.token },
    jar: jarC,
  });
  check("invitation rejection rate limit returns 429", limitedReject.status === 429, `status ${limitedReject.status}`);

  const revokableInvite = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: `revoke-${suffix}@example.invalid`, role: "MEMBER" },
    jar: jarA,
  });
  check("third invitation creation reaches the configured limit", revokableInvite.status === 201, JSON.stringify(revokableInvite.json));
  const revokedInvite = await request(
    "DELETE",
    `/api/workspaces/${workspaceA}/invitations/${revokableInvite.json?.id}`,
    { jar: jarA },
  );
  check("invitation revocation succeeds", revokedInvite.status === 200, `status ${revokedInvite.status}`);
  const limitedCreate = await request("POST", `/api/workspaces/${workspaceA}/invitations`, {
    body: { email: `overflow-${suffix}@example.invalid`, role: "MEMBER" },
    jar: jarA,
  });
  check("invitation creation rate limit returns 429", limitedCreate.status === 429, `status ${limitedCreate.status}`);

  const overflowRegister = await request("POST", "/api/auth/register", {
    body: {
      name: "Overflow User",
      email: `overflow-${suffix}@example.invalid`,
      password: "Testpass123!",
    },
  });
  check("registration rate limit returns 429", overflowRegister.status === 429, `status ${overflowRegister.status}`);
  check(
    "registration rate-limit response exposes no submitted data",
    Number(overflowRegister.headers.get("retry-after")) > 0 &&
      JSON.stringify(Object.keys(overflowRegister.json ?? {})) === '["error"]' &&
      !JSON.stringify(overflowRegister.json).includes("overflow-"),
    JSON.stringify(overflowRegister.json),
  );

  const csrfBypass = await request("POST", "/api/notifications", {
    cookie: cookieHeader(jarA),
  });
  check("CSRF protection still rejects session requests without a token", csrfBypass.status === 403, `status ${csrfBypass.status}`);

  const logout = await request("POST", "/api/auth/logout", { jar: jarA });
  const meAfterLogout = await request("GET", "/api/auth/me", { jar: jarA });
  check(
    "logout invalidates the session",
    logout.status === 200 && meAfterLogout.json?.user === null,
  );
} catch (error) {
  failures += 1;
  console.error(`FAIL harness: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (server && !server.killed) {
    server.kill("SIGTERM");
    await Promise.race([
      once(server, "exit"),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }
  if (webhookServer) await new Promise((resolve) => webhookServer.close(resolve));
  if (redisServer) await redisServer.close();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

if (failures > 0) {
  console.error(`${failures} HTTP integration check(s) failed`);
  process.exit(1);
}
console.log("HTTP integration checks passed");
