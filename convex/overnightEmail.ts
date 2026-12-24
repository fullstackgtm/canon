/**
 * The daily email about imports that wait for a person (docs/icp-auto-import.md, "The morning after"). On until a
 * member turns it off (noticeMode in lib/outbound/queue.ts). It goes through the outbox and its gate, at most once per
 * workspace day, and only when something needs them: a review, a search held up by one, or a paused import.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { IMPORT_SOURCE } from "./lib/approvalNotice";
import type { Verdict } from "./lib/outbound/gate";
import { noticeMode, queueWorkspaceEmail } from "./lib/outbound/queue";
import { NOTIFY_MAX } from "./lib/notifications";
import { importsDaily, mayReview, needsPerson, overnightItems, type OvernightItem } from "./lib/overnight";
import { appUrl } from "./lib/runtimeConfig";
import { localTime, zoneOf } from "./lib/timeZone";
import { workspaceMembers } from "./permissions";

const HOUR = 3_600_000;
const CAUSE = "overnight:";
const RECHECK_MS = HOUR / 2;
/** With something to send, searches still running are waited for this long; with nothing yet, this long. */
const WAIT_MS = 3 * HOUR;
const GIVE_UP_MS = 12 * HOUR;

const wants = async (ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) =>
  await noticeMode(ctx, orgId, userId, IMPORT_SOURCE) !== "off" && mayReview(ctx, orgId, userId);

export function composeOvernightEmail(workspace: string, items: OvernightItem[], url: string | null) {
  const name = workspace.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const subject = items[0]?.kind === "review" ? `New matches to review in ${name}`
    : items[0]?.kind === "blocked" ? `Finish a review to restart your daily import in ${name}` : `Your daily import is paused in ${name}`;
  const body = [
    ...items.map((i) => `${i.notice ?? ""}${url ? `\n${i.action}: ${url}${i.href}` : ""}`),
    `These are in ${name}. If a link doesn't open, switch to that workspace first.`,
    `Canon sends this at most once a day, and only when an import waits for you. Turn it off under Daily imports on Home${url ? `: ${url}/dashboard/home#daily-imports` : "."}`,
  ].join("\n\n");
  return { subject, body };
}

/** The workspace day an email belongs to: one cause, so one email, per member and day. */
const today = (org: Doc<"organizations">, now: number) => localTime(now, zoneOf(org)).date;

/** Scheduled by each ICP slot (automations.icpSlot). */
export const check = internalMutation({
  args: { orgId: v.id("organizations"), slot: v.number() },
  handler: async (ctx, { orgId, slot }): Promise<null> => {
    const org = await ctx.db.get(orgId);
    if (!org || !await importsDaily(ctx, orgId)) return null;
    const to: Id<"users">[] = [];
    for (const { id } of await workspaceMembers(ctx, orgId)) if (to.length < NOTIFY_MAX && await wants(ctx, orgId, id)) to.push(id);
    if (!to.length) return null;
    const now = Date.now();
    const items = await overnightItems(ctx, orgId, now);
    const waiting = items.filter(needsPerson);
    if (items.some((i) => i.kind === "searching") && now < slot + (waiting.length ? WAIT_MS : GIVE_UP_MS)) {
      await ctx.scheduler.runAfter(RECHECK_MS, internal.overnightEmail.check, { orgId, slot });
      return null;
    }
    if (!waiting.length) return null;
    const { subject, body } = composeOvernightEmail(org.name, waiting, appUrl());
    for (const member of to) await queueWorkspaceEmail(ctx, { orgId, to: { member }, subject, body, cause: CAUSE + today(org, now) });
    return null;
  },
});

export function isOvernightEmail(row: Doc<"outboundMessages">) {
  return row.module === undefined && row.channel === "email" && row.cause.startsWith(CAUSE);
}

/** Asked again at each send: a choice, a role, a review or the day can change while it waits. The next day sends its own. */
export async function overnightEmailVerdict(ctx: MutationCtx, row: Doc<"outboundMessages">): Promise<Verdict | null> {
  if (!("member" in row.to) || !await wants(ctx, row.orgId, row.to.member)) return { state: "refused", reason: "The member doesn't get this email." };
  if (!await importsDaily(ctx, row.orgId)) return { state: "refused", reason: "The workspace has no daily import any more." };
  const now = Date.now();
  const org = await ctx.db.get(row.orgId);
  if (!org || row.cause !== CAUSE + today(org, now)) return { state: "refused", reason: "The day it was for is over." };
  const waiting = (await overnightItems(ctx, row.orgId, now)).filter(needsPerson);
  if (!waiting.length) return { state: "refused", reason: "Nothing waits for review any more." };
  // What waited when it was queued can be done by now, so it says what waits at this attempt.
  const { subject, body: text } = composeOvernightEmail(org.name, waiting, appUrl());
  row.rendered = { subject, text };
  await ctx.db.patch(row._id, { rendered: row.rendered });
  return null;
}
