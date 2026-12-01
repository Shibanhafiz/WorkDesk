import { prisma } from "@/app/lib/prisma";
import { errorResponse, logApiError } from "@/app/lib/taskApiResponse";
import { requireWorkspaceMember } from "@/app/lib/session";
import { recordActivity, ACTIVITY_TYPES } from "@/app/lib/activityLog";
import {
  isValidInvitationTokenFormat,
  normalizeInvitationToken,
} from "@/app/lib/invitationToken";
import { findInvitationByToken } from "@/app/lib/invitationAcceptance";
import {
  RATE_LIMIT_WINDOWS,
  enforceRateLimit,
  envRateLimit,
} from "@/app/lib/rateLimit";

async function resolveInvitation(id, tokenOrId) {
  const normalized = normalizeInvitationToken(tokenOrId);
  if (isValidInvitationTokenFormat(normalized)) {
    const invitation = await findInvitationByToken(prisma, normalized);
    if (invitation && invitation.workspaceId === id) return invitation;
  }
  if (typeof tokenOrId === "string" && tokenOrId.length > 0) {
    return prisma.invitation.findFirst({ where: { id: tokenOrId, workspaceId: id } });
  }
  return null;
}

/**
 * DELETE /api/workspaces/[id]/invitations/[token] — ADMIN only.
 */
export async function DELETE(request, { params }) {
  const { id, token } = await params;
  const access = await requireWorkspaceMember(prisma, id, "ADMIN");
  if (access.error) return errorResponse(access.error, access.status);

  const rate = await enforceRateLimit(
    request,
    [
      {
        name: "invite-revoke:user-workspace",
        identity: `${access.userId}:${id}`,
        limit: envRateLimit("RATE_LIMIT_INVITE_REVOKE_PER_HOUR", 30),
        windowMs: RATE_LIMIT_WINDOWS.hour,
      },
    ],
    { message: "Too many invitation revocation attempts. Please try again later." },
  );
  if (!rate.allowed) return rate.response;

  try {
    const invitation = await resolveInvitation(id, token);
    if (!invitation) return errorResponse("Invitation not found.", 404);
    if (invitation.acceptedAt) {
      return errorResponse("Cannot revoke an already-accepted invitation.", 400);
    }
    await prisma.invitation.delete({ where: { id: invitation.id } });
    await recordActivity(prisma, {
      workspaceId: id,
      actorId: access.userId,
      type: ACTIVITY_TYPES.INVITATION_REVOKED,
      targetId: invitation.id,
      targetType: "INVITATION",
      metadata: { email: invitation.email, role: invitation.role },
    });
    return Response.json({ revoked: true });
  } catch (error) {
    logApiError("Invitation", "revoke", error);
    return errorResponse("Unable to revoke invitation. Please try again.", 500);
  }
}
