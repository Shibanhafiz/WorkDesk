import { prisma } from "@/app/lib/prisma";
import { errorResponse, logApiError } from "@/app/lib/taskApiResponse";
import { validateCommentInput } from "@/app/lib/commentValidation";
import { requireTaskMember } from "@/app/lib/session";
import { recordActivity, ACTIVITY_TYPES } from "@/app/lib/activityLog";
import { createNotificationOnce, commentNotification } from "@/app/lib/notifications";
import {
  RATE_LIMIT_WINDOWS,
  enforceRateLimit,
  envRateLimit,
} from "@/app/lib/rateLimit";

function serializeComment(comment) {
  return {
    id: comment.id,
    content: comment.content,
    taskId: comment.taskId,
    author: comment.author,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    isEdited: comment.createdAt.getTime() !== comment.updatedAt.getTime(),
  };
}

const includeAuthor = { author: { select: { id: true, name: true, email: true } } };

export async function GET(_request, { params }) {
  const { id } = await params;
  const access = await requireTaskMember(prisma, id, "MEMBER");
  if (access.error) return errorResponse(access.error, access.status);

  try {
    const comments = await prisma.comment.findMany({
      where: { taskId: id },
      orderBy: { createdAt: "asc" },
      include: includeAuthor,
    });
    return Response.json(comments.map(serializeComment));
  } catch (error) {
    logApiError("Comment", "load", error);
    return errorResponse("Unable to load comments. Please try again.", 500);
  }
}

export async function POST(request, { params }) {
  const { id } = await params;
  const access = await requireTaskMember(prisma, id, "MEMBER");
  if (access.error) return errorResponse(access.error, access.status);

  const rate = await enforceRateLimit(
    request,
    [
      {
        name: "comment-write:user-workspace",
        identity: `${access.userId}:${access.workspaceId}`,
        limit: envRateLimit("RATE_LIMIT_COMMENT_WRITE_PER_HOUR", 60),
        windowMs: RATE_LIMIT_WINDOWS.hour,
      },
    ],
    { message: "Too many comment changes. Please try again later." },
  );
  if (!rate.allowed) return rate.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  const validation = validateCommentInput(body);
  if (validation.error) return errorResponse(validation.error, 400);

  try {
    const comment = await prisma.$transaction(async (tx) => {
      const created = await tx.comment.create({
        data: {
          content: validation.data.content,
          taskId: id,
          authorId: access.userId,
        },
        include: includeAuthor,
      });

      await recordActivity(tx, {
        workspaceId: access.workspaceId,
        actorId: access.userId,
        type: ACTIVITY_TYPES.COMMENT_ADDED,
        targetId: created.id,
        targetType: "COMMENT",
        metadata: { taskId: id, taskTitle: access.task.title },
      });

      return created;
    });

    const notification = commentNotification({
      recipientId: access.task.assigneeId,
      actorId: access.userId,
      taskTitle: access.task.title,
      taskId: id,
      commentId: comment.id,
    });
    if (notification) {
      await createNotificationOnce(prisma, notification);
    }

    return Response.json(serializeComment(comment), { status: 201 });
  } catch (error) {
    logApiError("Comment", "create", error);
    return errorResponse("Unable to add comment. Please try again.", 500);
  }
}
