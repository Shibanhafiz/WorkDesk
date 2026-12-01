import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Generate a cryptographically secure random token for invitations.
 * Returns a 64-character hex string (256 bits of entropy).
 */
export function generateInvitationToken() {
  return randomBytes(32).toString("hex");
}

// Only the hash is stored. The raw token is delivered once to the invitee.
export function hashInvitationToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizeInvitationToken(token) {
  if (typeof token !== "string") return "";
  return token.trim();
}

export function isValidInvitationTokenFormat(token) {
  return /^[a-f0-9]{64}$/i.test(token);
}

export function invitationTokenHashesMatch(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

/**
 * Check if an invitation has expired.
 */
export function isInvitationExpired(expiresAt) {
  if (!expiresAt) return true;
  return new Date() > new Date(expiresAt);
}

/**
 * Get default expiration time (7 days from now).
 */
export function getDefaultExpiryDate() {
  const expiry = new Date();
  expiry.setDate(expiry.getDate() + 7);
  return expiry;
}