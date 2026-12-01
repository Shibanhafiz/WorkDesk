import { prisma } from "@/app/lib/prisma";
import { errorResponse, logApiError } from "@/app/lib/taskApiResponse";
import { getSessionUser } from "@/app/lib/session";
import { isJsonObjectBody } from "@/app/lib/requestBody";
import {
  RATE_LIMIT_WINDOWS,
  enforceRateLimit,
  envRateLimit,
} from "@/app/lib/rateLimit";

export async function GET() {
  const user = await getSessionUser(prisma);
  if (!user) return errorResponse("Authentication required.", 401);

  try {
    const memberships = await prisma.workspaceMember.findMany({
      where: { userId: user.id },
      include: { workspace: true },
    });
    return Response.json(
      memberships.map((membership) => ({
        ...membership.workspace,
        role: membership.role,
      })),
    );
  } catch (error) {
    logApiError("Workspace", "load", error);
    return errorResponse("Unable to load workspaces. Please try again.", 500);
  }
}

export async function POST(request) {
  const user = await getSessionUser(prisma);
  if (!user) return errorResponse("Authentication required.", 401);

  const rate = await enforceRateLimit(
    request,
    [
      {
        name: "workspace-create:user",
        identity: user.id,
        limit: envRateLimit("RATE_LIMIT_WORKSPACE_CREATE_PER_HOUR", 10),
        windowMs: RATE_LIMIT_WINDOWS.hour,
      },
    ],
    { message: "Too many workspace creation attempts. Please try again later." },
  );
  if (!rate.allowed) return rate.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  if (!isJsonObjectBody(body)) {
    return errorResponse("Request body must be a JSON object.", 400);
  }

  const { name, description } = body;
  if (!name || typeof name !== "string" || name.trim().length === 0) {
    return errorResponse("Workspace name is required.", 400);
  }

  try {
    const workspace = await prisma.workspace.create({
      data: {
        name: name.trim(),
        description: description || "",
        isPersonal: false,
        ownerId: user.id,
      },
    });
    await prisma.workspaceMember.create({
      data: { userId: user.id, workspaceId: workspace.id, role: "ADMIN" },
    });
    return Response.json(workspace, { status: 201 });
  } catch (error) {
    logApiError("Workspace", "create", error);
    return errorResponse("Unable to create workspace. Please try again.", 500);
  }
}
