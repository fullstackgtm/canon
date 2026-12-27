/**
 * Writing in-app notifications (convex/notifications.ts reads them). One row per member; members who aren't in the
 * workspace are skipped, so a stale id never reaches someone outside it.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { roleIn, workspaceMembers } from "../permissions";
import { safeInternalPath } from "./safeUrl.ts";

/** The most members one notification goes to, and the longest message. */
export const NOTIFY_MAX = 50;
export const MESSAGE_MAX = 300;
/** The longest subject line and badge. */
export const SUBJECT_MAX = 120;
export const BADGE_MAX = 30;

type Notice = Pick<Doc<"notifications">, "source" | "message" | "link" | "subject" | "badge" | "reply" | "firstEmail" | "handover">;

/** Check both inserts and updates to a member's existing notice. */
export async function noticeRecipient(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const user = await ctx.db.get(userId);
  return user && !user.isHidden && await roleIn(ctx, user, orgId) ? user : null;
}

export async function notifyMembers(
  ctx: MutationCtx, orgId: Id<"organizations">, userIds: readonly string[], n: Notice,
): Promise<number> {
  const members = new Set((await workspaceMembers(ctx, orgId)).map((u) => u.id as string));
  const to = [...new Set(userIds)].filter((id) => members.has(id)).slice(0, NOTIFY_MAX);
  for (const userId of to) await writeNotice(ctx, orgId, userId as Id<"users">, n);
  return to.length;
}

export function writeNotice(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">, n: Notice) {
  const link = safeInternalPath(n.link);
  return ctx.db.insert("notifications", {
    orgId, userId, source: n.source, message: n.message.slice(0, MESSAGE_MAX), ...(link ? { link } : {}), at: Date.now(),
    ...(n.subject?.trim() ? { subject: n.subject.trim().slice(0, SUBJECT_MAX) } : {}), ...(n.badge?.trim() ? { badge: n.badge.trim().slice(0, BADGE_MAX) } : {}), ...(n.reply ? { reply: n.reply } : {}), ...(n.firstEmail ? { firstEmail: n.firstEmail } : {}), ...(n.handover ? { handover: n.handover } : {}),
  });
}
