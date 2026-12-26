import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { PAIRED_CLIENT_PREFIX, pairingIsLive } from "./lib/agents/attribution";
import { APPROVAL_SOURCE, COUNT_LIMIT } from "./lib/approvalNotice";
import { noticeRecipient, writeNotice } from "./lib/notifications";
import type { Verdict } from "./lib/outbound/gate";
import { digestAt, noticeMode } from "./lib/outbound/queue";
import { appUrl } from "./lib/runtimeConfig";

const LINK = "/dashboard/settings/approvals";
const EMAIL_WINDOW = 30 * 60_000;
const EMAIL_CAUSE = "approval:";
type Member = Pick<Doc<"pendingActions">, "orgId" | "userId">;
type Agent = Member & { clientId: string };

function callsFor(ctx: MutationCtx, { orgId, userId, clientId }: Agent, status: "pending" | "approved") {
  return ctx.db.query("pendingActions").withIndex("by_member_client_mode_status_expiry",
    q => q.eq("userId", userId).eq("orgId", orgId).eq("clientId", clientId).eq("mode", "browser").eq("status", status).gt("expiresAt", Date.now()));
}

async function liveUntil(ctx: MutationCtx, { orgId, userId, clientId }: Agent) {
  if (!clientId.startsWith(PAIRED_CLIENT_PREFIX)) return Infinity;
  const id = ctx.db.normalizeId("cliTokens", clientId.slice(PAIRED_CLIENT_PREFIX.length));
  const token = id && await ctx.db.get(id);
  if (!token || token.orgId !== orgId || token.userId !== userId || !pairingIsLive(token)) return 0;
  return token.expiresAt ?? Infinity;
}

/** Revocation and expiry both make these calls impossible to claim. Close a bounded page per transaction. */
async function closeCalls(ctx: MutationCtx, agent: Agent) {
  for (const status of ["pending", "approved"] as const) {
    const page = await callsFor(ctx, agent, status).take(COUNT_LIMIT);
    for (const row of page) await ctx.db.patch(row._id, { status: "expired" });
    if (page.length === COUNT_LIMIT) {
      await ctx.scheduler.runAfter(0, internal.approvalNotices.refresh, { id: page[0]!._id, held: false });
      return;
    }
  }
  await refreshMember(ctx, agent);
}

export const closePairing = internalMutation({
  args: { id: v.id("cliTokens") },
  handler: async (ctx, { id }): Promise<void> => {
    const token = await ctx.db.get(id);
    if (!token || pairingIsLive(token)) return;
    await closeCalls(ctx, { orgId: token.orgId, userId: token.userId, clientId: PAIRED_CLIENT_PREFIX + id });
    // A connected assistant left one row an hour it was used, a year of them at most.
    const grants = await ctx.db.query("cliTokenGrants").withIndex("by_cliTokenId", (q) => q.eq("cliTokenId", id)).take(500);
    for (const grant of grants) await ctx.db.delete(grant._id);
    if (grants.length === 500) await ctx.scheduler.runAfter(0, internal.approvalNotices.closePairing, { id });
  },
});

export const refresh = internalMutation({
  args: { id: v.id("pendingActions"), held: v.boolean() },
  handler: async (ctx, { id, held }) => {
    const call = await ctx.db.get(id);
    if (!call || call.mode !== "browser") return;
    if (!await liveUntil(ctx, call)) return closeCalls(ctx, call);
    const arrived = held && call.status === "pending" && call.expiresAt > Date.now();
    await refreshMember(ctx, call, arrived ? call : undefined);
  },
});

// Only the approvals page shows call details. Previews, agents and exports can read the bell row.
async function refreshMember(ctx: MutationCtx, { orgId, userId }: Member, arrived?: Doc<"pendingActions">) {
  const member = { orgId, userId };
  const state = await emailState(ctx, member);
  const notice = state?.noticeId && await ctx.db.get(state.noticeId);
  const first = arrived ?? await firstPending(ctx, member);
  if (!first || !await noticeRecipient(ctx, orgId, userId)) {
    if (notice) await ctx.db.patch(notice._id, {
      readAt: notice.readAt ?? Date.now(), subject: "No calls waiting", message: "No decision needed.",
    });
    if (state?.checkAt) await ctx.db.patch(state._id, { checkAt: undefined });
    return;
  }
  const until = await liveUntil(ctx, first);
  if (!until) {
    await waiting(ctx, member); // Drain the dead pairing and check again before clearing the bell.
    return;
  }
  const text = { subject: "Your agents need a decision", message: "One or more calls from your agents wait for your approval." };
  const noticeId = notice?._id ?? await writeNotice(ctx, orgId, userId, {
    source: { kind: "module", moduleId: APPROVAL_SOURCE }, link: LINK, ...text,
  });
  const now = Date.now();
  if (notice) await ctx.db.patch(noticeId, { ...text, ...(arrived ? { at: now, readAt: undefined } : {}) });
  const checkAt = Math.min(first.expiresAt, until);
  if (!notice || !state?.checkAt || state.checkAt <= now || checkAt < state.checkAt) {
    await ctx.scheduler.runAt(checkAt, internal.approvalNotices.refresh, { id: first._id, held: false });
    if (state) await ctx.db.patch(state._id, { noticeId, checkAt });
    else await ctx.db.insert("approvalEmails", { ...member, noticeId, checkAt });
  }
  if (arrived) await planEmail(ctx, member, arrived._id);
}

function firstPending(ctx: MutationCtx, { orgId, userId }: Member) {
  return ctx.db.query("pendingActions").withIndex("by_userId_and_orgId_and_mode_and_status_and_expiresAt",
    q => q.eq("userId", userId).eq("orgId", orgId).eq("mode", "browser").eq("status", "pending").gt("expiresAt", Date.now())).first();
}

// Never treat a page of dead calls as an empty inbox. Drain that pairing, then check again for other agents.
async function waiting(ctx: MutationCtx, member: Member) {
  const first = await firstPending(ctx, member);
  if (!first) return "empty";
  if (await liveUntil(ctx, first)) return "live";
  await ctx.scheduler.runAfter(0, internal.approvalNotices.refresh, { id: first._id, held: false });
  return "closing";
}

async function emailState(ctx: MutationCtx, { orgId, userId }: Member) {
  return ctx.db.query("approvalEmails").withIndex("by_orgId_and_userId", q => q.eq("orgId", orgId).eq("userId", userId)).first();
}

// One wake per member and workspace. A preference change replaces the deadline, invalidating any older wake.
export async function planEmail(ctx: MutationCtx, { orgId, userId }: Member, trigger: Id<"pendingActions"> | "preference") {
  const state = await emailState(ctx, { orgId, userId });
  if (trigger !== "preference" && state?.batch) return;
  const mode = await noticeMode(ctx, orgId, userId, APPROVAL_SOURCE);
  const firstId = trigger === "preference" ? (await firstPending(ctx, { orgId, userId }))?._id : trigger;
  if (mode === "off" || !firstId) {
    if (state?.batch) await ctx.db.patch(state._id, { batch: undefined });
    return;
  }
  const now = Date.now();
  const dueAt = Math.max(mode === "digest" ? digestAt(now) : now, (state?.lastQueuedAt ?? 0) + EMAIL_WINDOW);
  if (state?.batch?.dueAt === dueAt) return;
  const batch = { firstId, dueAt };
  await ctx.scheduler.runAt(dueAt, internal.approvalNotices.email, { orgId, userId, dueAt });
  if (state) await ctx.db.patch(state._id, { batch });
  else await ctx.db.insert("approvalEmails", { orgId, userId, batch });
}

export const email = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), dueAt: v.number() },
  handler: async (ctx, { orgId, userId, dueAt }) => {
    const state = await emailState(ctx, { orgId, userId });
    if (!state?.batch || state.batch.dueAt !== dueAt) return;
    const pending = await waiting(ctx, { orgId, userId });
    if (pending === "closing") {
      await ctx.scheduler.runAfter(1000, internal.approvalNotices.email, { orgId, userId, dueAt });
      return;
    }
    await ctx.db.patch(state._id, { batch: undefined });
    const mode = await noticeMode(ctx, orgId, userId, APPROVAL_SOURCE);
    if (mode === "off" || pending === "empty" || !await noticeRecipient(ctx, orgId, userId)) return;
    const workspace = await ctx.db.get(orgId);
    if (!workspace) return;
    // Workspace admins can read the outbox. Keep all call details in the member's live bell.
    const name = workspace.name.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
    const subject = `Your agents need a decision in ${name}`;
    const url = appUrl();
    const body = `One or more calls from your agents need a decision in ${name}.\n\nSwitch to ${name} in Canon and open Settings > Agent approvals.${url ? "\n" + url + LINK : ""}`;
    const cause = `${EMAIL_CAUSE}${mode}:${dueAt}`;
    try {
      await ctx.runMutation(internal.outbound.sendWorkspaceEmail, { orgId, to: { member: userId }, subject, body, cause });
      await ctx.db.patch(state._id, { lastQueuedAt: Date.now() });
    } catch {
      console.warn("Could not queue an approval email.");
    }
  },
});

export function isApprovalEmail(row: Doc<"outboundMessages">) {
  return row.module === undefined && row.channel === "email" && row.cause.startsWith(EMAIL_CAUSE);
}

/** Called at claim and again immediately before sending, including after provider backoff. */
export async function approvalEmailVerdict(ctx: MutationCtx, row: Doc<"outboundMessages">): Promise<Verdict | null> {
  if (!("member" in row.to)) return { state: "refused", reason: "Approval notices require a workspace member." };
  const orgId = row.orgId, userId = row.to.member;
  const mode = await noticeMode(ctx, orgId, userId, APPROVAL_SOURCE);
  if (mode === "off" || !row.cause.startsWith(`${EMAIL_CAUSE}${mode}:`)) return { state: "refused", reason: "Approval email settings changed." };
  const pending = await waiting(ctx, { orgId, userId });
  if (pending === "closing") return { state: "held", notBefore: Date.now() + 1000, reason: "Checking remaining approvals." };
  return pending === "live" ? null : { state: "refused", reason: "No calls need approval." };
}
