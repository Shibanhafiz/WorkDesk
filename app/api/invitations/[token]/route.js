import { prisma } from "@/app/lib/prisma";
import { errorResponse, logApiError } from "@/app/lib/taskApiResponse";
import {
  isInvitationExpired,
  isValidInvitationTokenFormat,
  normalizeInvitationToken,
} from "@/app/lib/invitationToken";
import { findInvitationByToken } from "@/app/lib/invitationAcceptance";
import {
  RATE_LIMIT_WINDOWS,
  enforceRateLimit,
  envRateLimit,
  getClientKey,
} from "@/app/lib/rateLimit";

/**
 * GET /api/invitations/[token]
 * Preview invitation details by token (no auth required - used by invitee).
 */
export async function GET(request, { params }) {
  const { token } = await params;
  const normalized = normalizeInvitationToken(token);

  if (!isValidInvitationTokenFormat(normalized)) {
    return errorResponse("Token is required.", 400);
  }

  const rate = await enforceRateLimit(
    request,
    [
      {
        name: "invite-preview:ip",
        identity: getClientKey(request),
        limit: envRateLimit("RATE_LIMIT_INVITE_PREVIEW_PER_HOUR", 30),
        windowMs: RATE_LIMIT_WINDOWS.hour,
      },
    ],
    { message: "Too many invitation lookups. Please try again later." },
  );
  if (!rate.allowed) return rate.response;

  try {
    const invitation = await findInvitationByToken(prisma, normalized, {
      include: {
        workspace: {
          select: { id: true, name: true, description: true },
        },
      },
    });

    if (!invitation) {
      return errorResponse("Invitation not found.", 404);
    }

    const expired = isInvitationExpired(invitation.expiresAt);
    const used = Boolean(invitation.acceptedAt);
    const declined = Boolean(invitation.rejectedAt);

    return Response.json({
      workspace: invitation.workspace,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
      expired,
      used,
      declined,
      valid: !expired && !used && !declined,
    });
  } catch (error) {
    logApiError("Invitation", "preview", error);
    return errorResponse("Unable to load invitation. Please try again.", 500);
  }
}