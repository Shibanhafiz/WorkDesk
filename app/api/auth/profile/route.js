import { prisma } from "@/app/lib/prisma";
import { errorResponse, logApiError } from "@/app/lib/taskApiResponse";
import { getSessionUser } from "@/app/lib/session";
import { validateProfileInput } from "@/app/lib/onboardingValidation";
import {
  RATE_LIMIT_WINDOWS,
  enforceRateLimit,
  envRateLimit,
} from "@/app/lib/rateLimit";

export async function PATCH(request) {
  const caller = await getSessionUser(prisma);
  if (!caller) return errorResponse("Authentication required.", 401);

  const rate = await enforceRateLimit(
    request,
    [
      {
        name: "profile-update:user",
        identity: caller.id,
        limit: envRateLimit("RATE_LIMIT_PROFILE_UPDATE_PER_HOUR", 30),
        windowMs: RATE_LIMIT_WINDOWS.hour,
      },
    ],
    { message: "Too many profile updates. Please try again later." },
  );
  if (!rate.allowed) return rate.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  const validation = validateProfileInput(body);
  if (validation.error) return errorResponse(validation.error, 400);

  try {
    const user = await prisma.user.update({
      where: { id: caller.id },
      data: {
        name: validation.data.displayName || null,
        avatarUrl: validation.data.avatarUrl,
        specialization: validation.data.specialization ?? "OTHER",
      },
      select: { id: true, name: true, avatarUrl: true, specialization: true },
    });
    return Response.json(user);
  } catch (error) {
    logApiError("Profile", "update", error);
    return errorResponse("Unable to save your profile.", 500);
  }
}
