/**
 * Connections that need a person (lib/connectionStops.ts): telling whoever can fix one, what Home shows, and what a
 * mailbox missed while it was stopped.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { getCurrentUser, requireUser } from "./lib";
import { CONNECTION_SOURCE } from "./lib/approvalNotice";
import { can } from "./lib/capabilities";
import { ownStops, QUIET_MS, stopOf, stopped } from "./lib/connectionStops";
import { calendarFix, signedInStopText } from "./lib/calendar/problems";
import { fixFor, isOwnMailbox, type AdminFix } from "./lib/email/ownMailbox";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { NOTIFY_MAX, noticeRecipient, writeNotice } from "./lib/notifications";
import { zoneOf } from "./lib/timeZone";
import { accessFor, orgRolesOf, workspaceMembers } from "./permissions";

type Stop = Doc<"connectionStops">;
const PAGE = { mailbox: "gmail", calendar: "calendar", chatgpt: "chatgpt", hubspot: "hubspot", salesforce: "salesforce" } as const;

/** Everyone who can connect a CRM, or set up the workspace's app at Google or Microsoft, with the workspace's own roles read. */
export async function integrationManagers(ctx: QueryCtx, orgId: Id<"organizations">) {
  const own = new Map((await orgRolesOf(ctx, orgId)).map((r) => [r.key as string, r.capabilities]));
  return (await workspaceMembers(ctx, orgId)).filter((u) => can({ ...u, capabilities: own.get(u.role) }, "integrations.manage"));
}

/** What is wrong with a stopped mailbox linked directly, or a calendar signed in to, and what linking again can't mend. Null for the others: the hosted sign-in and a calendar's link have one answer for all. */
async function ownReason(ctx: QueryCtx, row: Stop): Promise<{ reason: string | null; adminFix?: AdminFix } | null> {
  if (row.kind === "calendar") {
    const feedId = ctx.db.normalizeId("calendarFeeds", row.ref), feed = feedId && await ctx.db.get(feedId);
    return feed && feed.refresh !== undefined && feed.provider !== "other" ? { reason: signedInStopText(feed.problem, feed.provider), adminFix: calendarFix(feed.problem) } : null;
  }
  const id = row.kind === "mailbox" ? ctx.db.normalizeId("emailAccounts", row.ref) : null;
  const account = id && await ctx.db.get(id);
  return account && isOwnMailbox(account.unipileAccountId) ? { reason: account.statusReason ?? null, adminFix: account.adminFix } : null;
}

const mailName = (row: Stop) => ({ google: "Gmail", microsoft: "Outlook", imap: "Your mailbox" })[row.provider ?? "google"];

/** What stopped, since when and what is missing because of it. */
function words(row: Stop, day: string, reason?: string | null): { subject: string; message: string } {
  if (row.kind === "mailbox" && reason) return { subject: `${mailName(row)} stopped`, message: `${reason} Canon has not read ${row.address} since ${day}. Replies that arrived since then are not here.` };
  if (row.kind === "mailbox") return row.passing
    ? { subject: `${mailName(row)} stopped`, message: `Canon has not read ${row.address} since ${day}, and it has not come back by itself. Replies that arrived since then are not here. Sign in again.` }
    : { subject: `${mailName(row)} needs you to sign in again`, message: `Canon has not read ${row.address} since ${day}. Replies that arrived since then are not here, and it can't send from it.` };
  if (row.kind === "calendar" && reason) return { subject: "Your calendar stopped", message: `${reason} Canon has not read it since ${day}. Meetings booked, moved or canceled since then are not right here.` };
  if (row.kind === "calendar") return { subject: "Your calendar link stopped working", message: `Canon has not read your calendar since ${day}. Meetings booked, moved or canceled since then are not right here. Paste a new link.` };
  if (row.kind === "chatgpt") return { subject: "ChatGPT needs you to sign in again", message: `Your ChatGPT plan stopped on ${day}. Until you sign in again Canon can't draft, research or read your conversations for you.` };
  const name = row.kind === "hubspot" ? "HubSpot" : "Salesforce";
  return { subject: `${name} needs a new sign-in`, message: `${name} no longer lets Canon in. Changes made there since ${day} may be missing here.` };
}

/** Tell whoever can fix it, once, when the stop has lasted; Home shows it from here on. */
export const tell = internalMutation({
  args: { id: v.id("connectionStops"), openedAt: v.number() },
  handler: async (ctx, { id, openedAt }) => {
    const row = await ctx.db.get(id);
    if (!row || row.endedAt !== undefined || row.openedAt !== openedAt) return;
    const now = Date.now();
    if (row.shownAt === undefined) await ctx.db.patch(id, { shownAt: now });
    if (row.toldAt !== undefined) {
      if (row.toldAt >= openedAt) return;
      const wait = row.toldAt + QUIET_MS - now;
      // It stops and starts: the bell spoke of it less than a day ago.
      if (wait > 0) return void await ctx.scheduler.runAfter(wait, internal.connectionStops.tell, { id, openedAt });
    }
    const org = await ctx.db.get(row.orgId);
    const day = new Intl.DateTimeFormat("en-US", { timeZone: zoneOf(org), weekday: "short", month: "short", day: "numeric" }).format(row.since);
    const said = words(row, day, (await ownReason(ctx, row))?.reason);
    const to = row.userId ? [row.userId] : (await integrationManagers(ctx, row.orgId)).slice(0, NOTIFY_MAX).map((u) => u.id);
    const noticeIds: Id<"notifications">[] = [];
    for (const userId of to) {
      if (!(await noticeRecipient(ctx, row.orgId, userId))) continue;
      noticeIds.push(await writeNotice(ctx, row.orgId, userId, { source: { kind: "module", moduleId: CONNECTION_SOURCE }, badge: "Connection", ...said, link: `/dashboard/integrations/${PAGE[row.kind]}` }));
    }
    await ctx.db.patch(id, { toldAt: now, noticeIds });
  },
});

const PEOPLE_NAMED = 3;

/**
 * The caller's own stopped connections and the workspace's CRM's, and days of mail Canon could not read. `shown`: it has
 * lasted, so Home says it. `fixers`: who can fix one the caller can't.
 */
export const open = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const { userId } = await accessFor(ctx, user);
    const own = (await ownStops(ctx, userId as Id<"users">)).filter((r) => (r.kind === "chatgpt" ? integrationEnabled("chatgpt") : r.orgId === user.orgId));
    const crms = await Promise.all((["hubspot", "salesforce"] as const).map((kind) =>
      ctx.db.query("connectionStops").withIndex("by_orgId_and_kind", (q) => q.eq("orgId", user.orgId).eq("kind", kind)).order("desc").take(5)));
    const rows = [...own, ...crms.flat()];
    const stoppedCrm = rows.some((r) => !r.userId && r.endedAt === undefined);
    const managers = stoppedCrm ? await integrationManagers(ctx, user.orgId) : [];
    // An admin previewing a member sees what that member would.
    const manages = managers.some((u) => u.id === userId);
    const fixers = manages ? [] : managers.slice(0, PEOPLE_NAMED).map((u) => u.name || u.email);
    // Linked or signed in to directly, so it is mended on its page (convex/ownMailbox.ts, calendarFeeds.ts), which says why it stopped too.
    const direct = new Map(await Promise.all(own.map(async (r) => [r.ref, await ownReason(ctx, r)] as const)));
    return rows.flatMap((r) => {
      const own = direct.get(r.ref);
      const said = { ownMailbox: r.kind === "mailbox" && Boolean(own), fix: own ? fixFor(own, can(user, "integrations.manage")) : null, reason: own?.reason ?? null, id: r._id, kind: r.kind, address: r.address ?? null, provider: r.provider ?? null, since: r.since, canFix: r.userId ? true : manages, fixers: r.userId ? [] : fixers };
      return [
        ...(r.endedAt === undefined ? [{ ...said, shown: r.shownAt !== undefined, missed: null }] : []),
        ...(r.lost ?? []).filter((days) => !days.seen).map(({ from, to }) => ({ ...said, shown: true, missed: { from, to } })),
      ];
    });
  },
});

/** The owner has seen which days of mail are missing. */
export const dismissMissed = mutation({
  args: { id: v.id("connectionStops"), to: v.number() },
  handler: async (ctx, { id, to }): Promise<null> => {
    const user = await requireUser(ctx);
    const row = await ctx.db.get(id);
    if (!row || row.userId !== user._id) throw new ConvexError("That isn't your connection.");
    await ctx.db.patch(id, { lost: row.lost?.map((days) => (days.to === to ? { ...days, seen: true } : days)) });
    return null;
  },
});

/**
 * The CRM refused Canon's sign-in, or there is nothing to sign in with. `tokenExpiresAt`: the token the caller saw, so a
 * refusal that lost a race with a new sign-in says nothing.
 */
export const crmStopped = internalMutation({
  args: { integrationId: v.id("integrations"), tokenExpiresAt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.integrationId);
    if (!row?.isActive || row.tokenExpiresAt !== args.tokenExpiresAt || (row.provider !== "hubspot" && row.provider !== "salesforce")) return;
    const { orgId, provider } = row;
    // A full sync brings in what changed before it started; a partial one is read again by the next.
    const last = await ctx.db.query("integrationSyncRuns")
      .withIndex("by_orgId_provider_status_startedAt", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("status", "success")).order("desc").first();
    await stopped(ctx, { orgId, kind: provider, ref: row._id }, { since: last?.startedAt || row.connectedAt || row._creationTime });
  },
});

// ───────────────────────────── Mail that arrived in the gap ─────────────────────────────

/** What a mailbox that came back still has to catch up on; null when that is done, or it stopped again. */
export const gap = internalQuery({
  args: { ref: v.string(), endedAt: v.number() },
  handler: async (ctx, { ref, endedAt }) => {
    const row = await stopOf(ctx, ref);
    const accountId = ctx.db.normalizeId("emailAccounts", ref);
    const account = accountId && await ctx.db.get(accountId);
    if (!row?.missed || row.endedAt !== endedAt || account?.status !== "ok") return null;
    return { ...row.missed, unipileAccountId: account.unipileAccountId, address: account.address };
  },
});

/** Gaps kept that could not be read; older ones are past what any list brings up. */
const LOST_KEPT = 5;

/** The gap was read, or could not be: `missingUntil` says up to when mail is missing. */
export const gapDone = internalMutation({
  args: { ref: v.string(), endedAt: v.number(), missingUntil: v.optional(v.number()) },
  handler: async (ctx, { ref, endedAt, missingUntil }) => {
    const row = await stopOf(ctx, ref);
    if (!row?.missed || row.endedAt !== endedAt) return;
    await ctx.db.patch(row._id, {
      missed: undefined,
      ...(missingUntil === undefined ? {} : { lost: [...(row.lost ?? []), { from: row.missed.from, to: missingUntil }].slice(-LOST_KEPT) }),
    });
  },
});
