import { createHash, timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { clampPriority, PRIORITY_DEFAULT } from "@/lib/priority";
import { notifyManagersOfRequest } from "@/lib/notifications";
import { reviewQueueWhere } from "@/lib/review-queue";

/**
 * POST /api/requests: the CRM files a task request without a browser session.
 *
 * Auth is a shared Bearer token (env CRM_API_TOKEN). The request is created
 * exactly as an agent's own "New request" form would create it
 * (createTaskRequest): PENDING_REVIEW, NOT_STARTED, and the managers are
 * mailed. The creator is the user whose email is in env CRM_API_USER_EMAIL.
 *
 * Body (JSON): { title, notes?, priority? (1-10), dueAt? (ISO), projectId?,
 * externalKey? }. A repeated externalKey returns the request already filed
 * (200, duplicate: true) instead of filing another.
 */

const paths = ["/agent", "/agent/help", "/manager", "/admin"];

function tokenMatches(given: string, expected: string): boolean {
  // Hash both so the comparison is constant-time whatever their lengths.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function fail(status: number, error: string) {
  return Response.json({ ok: false, error }, { status });
}

function summary(task: {
  id: string;
  title: string;
  dueAt: Date | null;
  priority: number;
  reviewStatus: string;
  externalKey: string | null;
  createdAt: Date;
}) {
  return {
    id: task.id,
    title: task.title,
    dueAt: task.dueAt?.toISOString() ?? null,
    priority: task.priority,
    reviewStatus: task.reviewStatus,
    externalKey: task.externalKey,
    createdAt: task.createdAt.toISOString(),
  };
}

export async function POST(request: Request) {
  const expected = process.env.CRM_API_TOKEN?.trim();
  const creatorEmail = process.env.CRM_API_USER_EMAIL?.trim();
  if (!expected || !creatorEmail) {
    return fail(503, "The CRM request API is not configured on this server.");
  }

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !tokenMatches(match[1].trim(), expected)) {
    return fail(401, "Unauthorized.");
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail(400, "The body must be a JSON object.");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return fail(400, "The body must be JSON.");
  }

  const title = String(body.title ?? "").trim();
  if (!title) return fail(400, "title is required.");
  if (title.length > 300) return fail(400, "title is longer than 300 characters.");

  const notes = String(body.notes ?? "").trim() || null;

  const priority =
    body.priority == null || body.priority === ""
      ? PRIORITY_DEFAULT
      : clampPriority(Number(body.priority));

  let dueAt: Date | null = null;
  if (body.dueAt != null && String(body.dueAt).trim() !== "") {
    dueAt = new Date(String(body.dueAt));
    if (Number.isNaN(dueAt.getTime())) return fail(400, "dueAt is not a date.");
  }

  const externalKey = String(body.externalKey ?? "").trim() || null;
  if (externalKey && externalKey.length > 200) {
    return fail(400, "externalKey is longer than 200 characters.");
  }

  // Exact email first: two accounts can differ only by letter case.
  const creator =
    (await prisma.user.findUnique({
      where: { email: creatorEmail },
      select: { id: true },
    })) ??
    (await prisma.user.findFirst({
      where: { email: { equals: creatorEmail, mode: "insensitive" } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    }));
  if (!creator) {
    return fail(503, "CRM_API_USER_EMAIL does not match a user on this server.");
  }

  let projectId: string | null = null;
  if (body.projectId != null && String(body.projectId).trim() !== "") {
    const project = await prisma.project.findUnique({
      where: { id: String(body.projectId).trim() },
      select: { id: true },
    });
    if (!project) return fail(400, "projectId does not match a project.");
    projectId = project.id;
  }

  if (externalKey) {
    const existing = await prisma.task.findUnique({ where: { externalKey } });
    if (existing) {
      return Response.json({ ok: true, duplicate: true, task: summary(existing) });
    }
  }

  let task;
  try {
    task = await prisma.task.create({
      data: {
        title,
        notes,
        priority,
        dueAt,
        creatorId: creator.id,
        reviewStatus: "PENDING_REVIEW",
        executionStatus: "NOT_STARTED",
        projectId,
        externalKey,
      },
    });
  } catch (e) {
    // Two calls with the same key at once: the loser reads the winner's row.
    if (
      externalKey &&
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      const existing = await prisma.task.findUnique({ where: { externalKey } });
      if (existing) {
        return Response.json({ ok: true, duplicate: true, task: summary(existing) });
      }
    }
    throw e;
  }

  const taskId = task.id;
  // Mail only what the manager's queue will show: read the new request back
  // through the queue's own filter, so the email and the site can't diverge.
  const inQueue = await prisma.task.count({
    where: { AND: [{ id: taskId }, reviewQueueWhere] },
  });
  if (!inQueue) {
    console.error(`[api/requests] ${taskId} is not in the review queue; no email sent`);
    return fail(500, "The request was saved but is not in the review queue; no email was sent.");
  }
  after(() => notifyManagersOfRequest(taskId, "new"));
  for (const p of paths) revalidatePath(p, "layout");

  return Response.json({ ok: true, duplicate: false, task: summary(task) }, { status: 201 });
}
