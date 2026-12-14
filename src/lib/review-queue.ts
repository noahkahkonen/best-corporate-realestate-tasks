import type { Prisma } from "@prisma/client";

/**
 * The manager's "Task requests" queue: what is waiting for review.
 *
 * An agent's own request, and every request the CRM files through
 * POST /api/requests (it carries an externalKey). The CRM files as the user in
 * CRM_API_USER_EMAIL, which is a manager's account, so "creator is an agent"
 * alone hid every CRM request while its "New request" email still went out.
 * The API route checks a new request against this same filter, so a request
 * can't be mailed and then missing from the queue.
 */
export const reviewQueueWhere: Prisma.TaskWhereInput = {
  reviewStatus: "PENDING_REVIEW",
  OR: [{ creator: { role: "AGENT" } }, { externalKey: { not: null } }],
};
