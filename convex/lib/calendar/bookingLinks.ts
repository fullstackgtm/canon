/** Finding a member's booking link, by whose it is and by its public address (convex/bookings.ts). */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { memberInOrg } from "../../lib";
import { fieldLevel, may, type Access } from "../access";
import { formsEnabled } from "../publicIntake";
import { PUBLIC_ID } from "./bookings";
import { feedOf } from "./feeds";

type Member = NonNullable<Awaited<ReturnType<typeof memberInOrg>>>;
export const linkOf = (ctx: QueryCtx, user: { _id: Id<"users">; orgId: Id<"organizations"> }) =>
  ctx.db.query("bookingLinks").withIndex("by_userId_and_orgId", (q) => q.eq("userId", user._id).eq("orgId", user.orgId)).unique();

/** Whether a role may have meetings booked with it: Canon plans the whole time, writes down who booked, and then puts them on it. */
export const mayBeBooked = (access: Access) =>
  may(access, "meeting", "create") && may(access, "meeting", "edit") && ["title", "startAt", "endAt", "notes", "contactId", "accountId"].every((field) => fieldLevel(access, "meeting", field) === "editable");

/** The link behind a public address and whose it is, while it takes bookings. Off, unknown and without a calendar all read the same. */
export async function openLink(ctx: QueryCtx, publicId: string): Promise<{ link: Doc<"bookingLinks">; user: Member } | null> {
  if (!formsEnabled() || !PUBLIC_ID.test(publicId)) return null;
  const link = await ctx.db.query("bookingLinks").withIndex("by_publicId", (q) => q.eq("publicId", publicId)).unique();
  if (!link?.on) return null;
  const [user, org] = await Promise.all([memberInOrg(ctx, link.userId, link.orgId), ctx.db.get(link.orgId)]);
  return user && !user.isHidden && org && !org.clerkDeletedAt && await feedOf(ctx, link.orgId, link.userId) ? { link, user } : null;
}

/** The link that follows this member's website forms, if they want one to. */
export async function linkAfterForm(ctx: QueryCtx, user: { _id: Id<"users">; orgId: Id<"organizations"> }): Promise<string | null> {
  const link = await linkOf(ctx, user);
  return link?.afterForms && await openLink(ctx, link.publicId) ? link.publicId : null;
}
