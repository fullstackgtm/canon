import { integrationFetch } from "./lib/integrationHttp";
/**
 * The outbox's dispatcher (docs/modules.md, "Outbound"). A per-minute tick and a wake after each write that queues a
 * row run `dispatch`: it claims due rows in a mutation, which runs the send gate again on each, then sends each claimed
 * row in this action through its channel's adapter (lib/outbound/adapters.ts) and settles it. Mutations serialize, so
 * a row is claimed once however many dispatchers run.
 */
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { installedModule, isEnabled, manifestOf } from "./lib/modules/packages";
import { sendPostmark, sendSlack, sendWebhook, type Delivery } from "./lib/outbound/adapters";
import { judge, type Draft, type Verdict } from "./lib/outbound/gate";
import { digestAt, gateReads, noticeMode, wake } from "./lib/outbound/queue";
import { noticeRoute } from "./lib/outbound/noticeRoute";
import { decryptFromStorage } from "./lib/tokenHelpers";
import { isMailboxRow } from "./lib/outbound/mailboxBinding";
import { claimMailboxEmail, settleMailboxEmail, type P4MailboxJob } from "./lib/outbound/mailboxQueue";
import { sendMailboxEmail } from "./lib/outbound/mailboxAdapter";
import { readP4EmailAttempt } from "./lib/outbound/mailboxReceipts";
import { p4EmailAttemptRef } from "./lib/outbound/mailboxTypes";
import { queuedByAutomation } from "./lib/automationOutbound";
import { approvalEmailVerdict, isApprovalEmail } from "./approvalNotices";
import { enquiryEmailVerdict, isEnquiryEmail } from "./enquiryEmail";
import { isOvernightEmail, overnightEmailVerdict } from "./overnightEmail";
import { copyRef } from "./lib/calendar/ownCopy";
import { problemText } from "./lib/email/ownMailbox";
import { activeRoleIn } from "./lib/membership";

/** Rows claimed per mutation, and claim rounds per dispatch before it hands on to a fresh one. */
const CLAIM_BATCH = 10;
const ROUNDS = 5;
/** Email and webhooks are tried 5 times: the waits after attempts 1 to 4. */
const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
/** A row still sending this long after its claim died with its action. */
const LEASE_MS = 120_000;
/** A hold this close is woken for; a later one waits for the tick. */
const WAKE_WITHIN_MS = 60_000;

type Claimed = Job | { channel: "approval"; id: Id<"outboundMessages"> };

type Job =
  | P4MailboxJob
  | { ids: Id<"outboundMessages">[]; channel: "slack"; url: string; text: string }
  | { ids: Id<"outboundMessages">[]; channel: "webhook"; url: string; secret: string; id: string; body: string }
  | { ids: Id<"outboundMessages">[]; channel: "email"; to: string; subject: string; text: string } & Copy
  /** Through the recipient's own mailbox, which knows its own address. */
  | { ids: Id<"outboundMessages">[]; channel: "own"; accountId: string; key: string; subject: string; text: string } & Copy;

/** An email that brings a meeting to its member's own calendar: which entry, whose calendar part is written when it goes (convex/ownCalendar.ts). */
type Copy = { copy?: { copyId: string; sequence: number } };

/** The draft the gate judges a stored row by: its module as it is installed now, and whether a person approved it. */
async function draftOf(ctx: MutationCtx, row: Doc<"outboundMessages">): Promise<Draft | string> {
  let sender: Draft["module"] = null;
  if (row.module !== undefined) {
    const pkg = await installedModule(ctx, row.orgId, row.module);
    if (!pkg || !(await isEnabled(ctx, row.orgId, pkg.moduleId))) return "The module is off or uninstalled.";
    const m = manifestOf(pkg);
    sender = { id: pkg.moduleId, title: m.title, outbound: m.outbound };
  }
  if (queuedByAutomation(row)) {
    const as = row.fromUserId ? await ctx.db.get(row.fromUserId) : null;
    if (!(as && (await activeRoleIn(ctx, as, row.orgId)))) return "The admin this rule acts as is no longer a member";
  }
  const name = "slack" in row.to ? row.to.slack : "event" in row.to ? row.to.event : undefined;
  return {
    module: sender, channel: row.channel, kind: row.kind, from: "workspace", target: row.target, ...(name ? { name } : {}),
    rendered: { ok: true, rendered: row.rendered }, approval: row.approval, approved: row.decidedBy !== undefined,
    member: "member" in row.to ? row.to.member : undefined, digestAt: row.digest ? digestAt(row.at) : undefined, sendNow: row.sendNow,
  };
}

/** Canon's own emails about what waits for someone, written and judged again right before each is sent. */
const isAboutWaiting = (row: Doc<"outboundMessages">) => isApprovalEmail(row) || isOvernightEmail(row) || isEnquiryEmail(row);

async function sendVerdict(ctx: MutationCtx, row: Doc<"outboundMessages">): Promise<Verdict> {
  if (isApprovalEmail(row)) {
    const decision = await approvalEmailVerdict(ctx, row);
    if (decision) return decision;
  }
  if (isOvernightEmail(row)) {
    const decision = await overnightEmailVerdict(ctx, row);
    if (decision) return decision;
  }
  if (isEnquiryEmail(row)) {
    const decision = await enquiryEmailVerdict(ctx, row);
    if (decision) return decision;
  }
  const draft = await draftOf(ctx, row);
  return typeof draft === "string" ? { state: "refused", reason: draft } : judge(draft, gateReads(ctx, row.orgId), Date.now());
}

/** What the action sends for a claimed row: the channel's URL and secret still encrypted, an email's address read now. */
async function jobOf(ctx: MutationCtx, row: Doc<"outboundMessages">, ids: Id<"outboundMessages">[], digest: Doc<"outboundMessages">[]): Promise<Job | string> {
  if ("slack" in row.to) {
    const name = row.to.slack;
    const t = await ctx.db.query("outboundTargets").withIndex("by_orgId_and_channel_and_name", (q) => q.eq("orgId", row.orgId).eq("channel", "slack").eq("name", name)).first();
    return t ? { ids, channel: "slack", url: t.url, text: row.rendered.text } : `No Slack channel is mapped to ${name}.`;
  }
  if ("event" in row.to) {
    const t = row.to.endpoint ? await ctx.db.get(row.to.endpoint) : null;
    if (!t || t.orgId !== row.orgId || !t.secret) return "The webhook endpoint was removed.";
    let data: unknown;
    try { data = JSON.parse(row.rendered.text || "{}"); }
    catch { return "The webhook body isn't JSON."; }
    const body = JSON.stringify({ id: row._id, event: row.to.event, module: row.module ?? null, at: row.at, data });
    return { ids, channel: "webhook", url: t.url, secret: t.secret, id: row._id, body };
  }
  const email = digest.length
    ? { subject: `Your Canon digest: ${digest.length} ${digest.length === 1 ? "notice" : "notices"}`, text: digest.map((r) => `${r.rendered.subject ?? ""}\n${r.rendered.text}`.trim()).join("\n\n---\n\n") }
    : { subject: row.rendered.subject ?? "A notice from Canon", text: row.rendered.text };
  const ref = row.module === undefined ? copyRef(row.cause) : null, copy = ref ? { copy: ref } : {};
  const route = "member" in row.to ? await noticeRoute(ctx, row.orgId, row.to.member) : null;
  if (route?.by === "mailbox") return { ids, channel: "own", accountId: route.account.unipileAccountId, key: row._id, ...email, ...copy };
  const address = "address" in row.to ? row.to.address : (await ctx.db.get(row.to.member))?.email;
  return address ? { ids, channel: "email", to: address, ...email, ...copy } : "The member has no email address.";
}

/** Claim due rows: each judged again, then `sending` (a digest's rows together, as one email). */
export const claim = internalMutation({
  args: {},
  handler: async (ctx): Promise<Claimed[]> => {
    const now = Date.now();
    const due = [
      ...(await ctx.db.query("outboundMessages").withIndex("by_state_and_notBefore", (q) => q.eq("state", "queued").lte("notBefore", now)).take(CLAIM_BATCH)),
      ...(await ctx.db.query("outboundMessages").withIndex("by_state_and_notBefore", (q) => q.eq("state", "held").lte("notBefore", now)).take(CLAIM_BATCH)),
    ];
    const jobs: Claimed[] = [];
    let nextHold = Infinity;
    for (const stale of due) {
      const row = await ctx.db.get(stale._id);
      if (!row || (row.state !== "queued" && row.state !== "held") || row.notBefore > now) continue;
      if (isMailboxRow(row)) {
        const verdict = await claimMailboxEmail(ctx, row);
        if (verdict.state === "claimed") jobs.push(verdict.job);
        else if (verdict.state !== "reserve_refused" && verdict.state !== "queued") {
          await ctx.db.patch(row._id, { state: verdict.state, reason: verdict.text, ...(verdict.state === "held" ? { notBefore: verdict.notBefore } : {}) });
          if (verdict.state === "held") nextHold = Math.min(nextHold, verdict.notBefore);
        }
        continue;
      }
      const member = "member" in row.to ? row.to.member : undefined;
      const digest = Boolean(row.digest && !row.sendNow && row.module && member && await noticeMode(ctx, row.orgId, member, row.module) === "digest");
      const candidates = digest
        ? (await ctx.db.query("outboundMessages").withIndex("by_digest", (q) => q.eq("digest", row.digest!)).take(100)).filter((r) =>
          !isMailboxRow(r) && r.orgId === row.orgId && r.channel === "email" && "member" in r.to && r.to.member === member && r.target === row.target &&
          (r.state === "held" || r.state === "queued") && r.notBefore <= now)
        : [row];
      if (!candidates.some((r) => r._id === row._id)) candidates.push(row);
      const claimed: Doc<"outboundMessages">[] = [];
      for (const candidate of candidates) {
        const verdict = await sendVerdict(ctx, candidate);
        if (verdict.state !== "queued") {
          await ctx.db.patch(candidate._id, { state: verdict.state, reason: verdict.reason, ...(verdict.state === "held" ? { notBefore: verdict.notBefore } : {}) });
          if (verdict.state === "held") nextHold = Math.min(nextHold, verdict.notBefore);
          continue;
        }
        if (digest && (candidate.sendNow || !candidate.module || await noticeMode(ctx, candidate.orgId, member!, candidate.module) !== "digest")) continue;
        // Reserve this row before judging its siblings, so they see its claim in their rate limits.
        await ctx.db.patch(candidate._id, { state: "sending", claimedAt: now, notBefore: now, attempts: (candidate.attempts ?? 0) + 1 });
        claimed.push(candidate);
      }
      if (!claimed.length) continue;
      if (isAboutWaiting(claimed[0])) {
        jobs.push({ channel: "approval", id: claimed[0]._id });
        continue;
      }
      const job = await jobOf(ctx, claimed[0], claimed.map((r) => r._id), digest ? claimed : []);
      if (typeof job === "string") {
        for (const r of claimed) await ctx.db.patch(r._id, { state: "failed", error: job });
      } else jobs.push(job);
    }
    if (nextHold - now <= WAKE_WITHIN_MS) await wake(ctx, Math.max(0, nextHold - now));
    return jobs;
  },
});

/** For an approval, morning or enquiry email. A previous job can stall after claim. Read the current address and eligibility together at this job's turn. */
export const prepareApproval = internalMutation({
  args: { id: v.id("outboundMessages") },
  handler: async (ctx, { id }): Promise<Job | null> => {
    const row = await ctx.db.get(id);
    if (!row || row.state !== "sending" || !isAboutWaiting(row)) return null;
    const verdict = await sendVerdict(ctx, row);
    if (verdict.state !== "queued") {
      await ctx.db.patch(id, { ...verdict, attempts: (row.attempts ?? 1) - 1 });
      if (verdict.state === "held") await wake(ctx, verdict.notBefore - Date.now());
      return null;
    }
    const job = await jobOf(ctx, row, [id], []);
    if (typeof job !== "string") return job;
    await ctx.db.patch(id, { state: "refused", reason: job });
    return null;
  },
});

const deliveryResult = v.union(
  v.object({ ok: v.literal(true), providerId: v.string() }),
  v.object({ ok: v.literal(false), error: v.string(), retry: v.boolean(), unknown: v.optional(v.literal(true)) }),
);

/** Settle what an action sent: sent, unknown (never sent again), or queued again after a backoff, else failed. */
export const settle = internalMutation({
  args: { ids: v.array(v.id("outboundMessages")), result: deliveryResult },
  handler: async (ctx, { ids, result }) => {
    const now = Date.now();
    for (const id of ids) {
      const row = await ctx.db.get(id);
      if (!row || row.state !== "sending" || isMailboxRow(row)) continue;
      if (result.ok) { await ctx.db.patch(id, { state: "sent", providerId: result.providerId, error: undefined }); continue; }
      if (result.unknown) { await ctx.db.patch(id, { state: "unknown", error: result.error }); continue; }
      const attempts = row.attempts ?? 1;
      const wait = result.retry && row.channel !== "slack" && attempts < MAX_ATTEMPTS ? BACKOFF_MS[attempts - 1] : null;
      await ctx.db.patch(id, wait === null ? { state: "failed", error: result.error } : { state: "queued", notBefore: now + wait, error: result.error });
      if (wait !== null) await wake(ctx, wait);
    }
    return null;
  },
});

export const settleMailbox = internalMutation({
  args: { expected: p4EmailAttemptRef, result: deliveryResult },
  handler: async (ctx, { expected, result }): Promise<{ state: "recorded" | "duplicate" | "refused" }> => settleMailboxEmail(ctx, expected, result),
});

async function deliver(ctx: ActionCtx, job: Job): Promise<Delivery> {
  let calendar: { method: "REQUEST" | "CANCEL"; text: string } | undefined;
  if ("copy" in job && job.copy) {
    // Nothing went yet, so it is tried again when the meeting can't be read just now.
    const part = await ctx.runAction(internal.ownCalendar.part, job.copy).catch(() => undefined);
    if (!part) return { ok: false, error: part === null ? "The meeting or its member is gone." : "Canon couldn't read the meeting.", retry: part === undefined };
    calendar = part;
  }
  try {
    if (job.channel === "mailbox") return await sendMailboxEmail(job.delivery);
    if (job.channel === "slack") return await sendSlack(await decryptFromStorage(job.url), job.text, integrationFetch(ctx, 8000));
    if (job.channel === "webhook") {
      return await sendWebhook(
        { url: await decryptFromStorage(job.url), secret: await decryptFromStorage(job.secret), id: job.id, body: job.body },
        (req) => ctx.runAction(internal.moduleWebActions.postWebhook, req),
      );
    }
    if (job.channel === "own") {
      const sent = await ctx.runAction(internal.ownMailboxActions.sendNotice, { accountId: job.accountId, key: job.key, subject: job.subject, text: job.text, ...(calendar ? { calendar } : {}) });
      if (sent.ok) return { ok: true, providerId: sent.value.providerId };
      const error = problemText(sent.problem, sent.host);
      return sent.problem === "unconfirmed" ? { ok: false, error, retry: false, unknown: true } : { ok: false, error, retry: sent.problem === "unreachable" || sent.problem === "busy" || sent.problem === "limit" };
    }
    return await sendPostmark({ to: job.to, subject: job.subject, text: job.text, calendar });
  } catch {
    return { ok: false, error: "Sending failed.", retry: job.channel === "webhook", ...(job.channel !== "webhook" ? { unknown: true as const } : {}) };
  }
}

/** Claim and send until nothing is due, then stop; a long queue hands on to a fresh run. */
export const dispatch = internalAction({
  args: {},
  handler: async (ctx): Promise<null> => {
    for (let round = 0; round < ROUNDS; round++) {
      const jobs: Claimed[] = await ctx.runMutation(internal.outboundDispatch.claim, {});
      if (!jobs.length) return null;
      const settled = async (job: Job) => {
        const result = await deliver(ctx, job);
        if (job.channel === "mailbox") await ctx.runMutation(internal.outboundDispatch.settleMailbox, { expected: job.expected, result });
        else await ctx.runMutation(internal.outboundDispatch.settle, { ids: job.ids, result });
      };
      const own: Promise<void>[] = [];
      for (const claimed of jobs) {
        const job: Job | null = claimed.channel === "approval"
          ? await ctx.runMutation(internal.outboundDispatch.prepareApproval, { id: claimed.id })
          : claimed;
        if (!job) continue;
        // Each person's mail server at once, so a slow one keeps no other message waiting.
        if (job.channel === "own") own.push(settled(job));
        else await settled(job);
      }
      await Promise.all(own);
    }
    await ctx.scheduler.runAfter(0, internal.outboundDispatch.dispatch, {});
    return null;
  },
});

/**
 * Every minute: a row still sending past its lease died with its action (a webhook, which the receiver dedupes, is
 * queued again; anything else may have gone and is unknown), and a dispatch runs when anything is due.
 */
export const tick = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const row of await ctx.db.query("outboundMessages").withIndex("by_state_and_notBefore", (q) => q.eq("state", "sending").lt("notBefore", now - LEASE_MS)).take(50)) {
      if (isMailboxRow(row)) {
        const expected = await readP4EmailAttempt(ctx, row._id);
        if (expected) await settleMailboxEmail(ctx, expected, { ok: false, retry: false, unknown: true, error: "Its send didn't finish, so it may have gone." });
        continue;
      }
      await ctx.db.patch(row._id, row.channel === "webhook" && (row.attempts ?? 1) < MAX_ATTEMPTS ? { state: "queued", notBefore: now } : { state: "unknown", error: "Its send didn't finish, so it may have gone." });
    }
    for (const state of ["queued", "held"] as const) {
      if (await ctx.db.query("outboundMessages").withIndex("by_state_and_notBefore", (q) => q.eq("state", state).lte("notBefore", now)).first()) return void (await wake(ctx));
    }
    return null;
  },
});
