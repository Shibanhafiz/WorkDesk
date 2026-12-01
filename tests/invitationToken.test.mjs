import assert from "node:assert/strict";
import test from "node:test";

import {
  generateInvitationToken,
  hashInvitationToken,
  isInvitationExpired,
  getDefaultExpiryDate,
  isValidInvitationTokenFormat,
  normalizeInvitationToken,
} from "../app/lib/invitationToken.js";

test("generates cryptographically secure random tokens", () => {
  const token1 = generateInvitationToken();
  const token2 = generateInvitationToken();

  assert.equal(token1.length, 64);
  assert.equal(token2.length, 64);
  assert.match(token1, /^[0-9a-f]{64}$/);
  assert.match(token2, /^[0-9a-f]{64}$/);
  assert.notEqual(token1, token2);
});

test("hashes invitation tokens deterministically and never returns raw token", () => {
  const token = generateInvitationToken();
  const hash = hashInvitationToken(token);
  assert.equal(hash.length, 64);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hashInvitationToken(token), hash);
  assert.notEqual(hash, token);
});

test("normalizes and validates invitation token format", () => {
  const token = generateInvitationToken();
  assert.equal(normalizeInvitationToken(`  ${token}  `), token);
  assert.equal(isValidInvitationTokenFormat(token), true);
  assert.equal(isValidInvitationTokenFormat("short"), false);
  assert.equal(isValidInvitationTokenFormat("g".repeat(64)), false);
});

test("token generation produces unique values across many calls", () => {
  const tokens = new Set();
  for (let i = 0; i < 100; i++) {
    tokens.add(generateInvitationToken());
  }
  assert.equal(tokens.size, 100);
});

test("detects expired invitations", () => {
  const pastDate = new Date(Date.now() - 1000 * 60 * 60); // 1 hour ago
  const futureDate = new Date(Date.now() + 1000 * 60 * 60); // 1 hour from now
  const nullDate = null;

  assert.equal(isInvitationExpired(pastDate), true);
  assert.equal(isInvitationExpired(futureDate), false);
  assert.equal(isInvitationExpired(nullDate), true);
});

test("default expiry is 7 days from now", () => {
  const expiry = getDefaultExpiryDate();
  const now = new Date();
  const diffMs = expiry.getTime() - now.getTime();
  const diffDays = diffMs / (1000 * 60 * 60 * 24);

  // Should be approximately 7 days (allow small tolerance)
  assert.ok(diffDays > 6.9 && diffDays < 7.1, `Expected ~7 days, got ${diffDays}`);
});