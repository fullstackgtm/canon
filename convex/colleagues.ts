/**
 * The step from a buyer's answer to the colleague it leads to (docs/gmail-sending.md, "Someone else at the company"):
 * they are found in Canon or added at the same company and on the open deal, a note says who led there, and the answer
 * is settled. Nobody is added until someone asks for it here.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { logFor } from "./activityTargets";
import { addPersonAs } from "./addPerson";
import { peopleByEmail, rowsById, settleAfterCommit } from "./associations";
import { openDealsOf } from "./buyerReplies";
import { currentContact } from "./dealCommittee";
import { getCurrentUser, requireUser } from "./lib";
import { hiddenFields, may } from "./lib/access";
import { finishReply, waitingReplies } from "./lib/buyerReplies";
import { colleagueName, sameColleague, writerOf, type Colleague } from "./lib/email/colleagues";
import { holdPerson } from "./lib/suppressions/store";
import type { RecordClient } from "./lib/recordClient";
import { callerClient, clientFor, requireCaller } from "./records";

const GONE = "This was dealt with already. Reload to see what is left.";
const which = { id: v.id("notifications"), address: v.optional(v.string()), name: v.optional(v.string()) };
/** `name`: as the row names them, which for one with an address may only be what the address says. */
const isThem = (c: Colleague, asked: { address?: string; name?: string }) => sameColleague(c, asked.address ? { address: asked.address } : { name: asked.name });

/** The colleague asked for on the caller's own waiting notice, and whose reply or place it is. */
export const offered = internalQuery({
  args: which,
  handler: async (ctx, args): Promise<{ firstId: string; colleague: Colleague; subject: string; receivedAt: number } | null> => {
    const user = await getCurrentUser(ctx);
    const notice = user && await ctx.db.get(args.id);
    if (!notice?.reply || notice.orgId !== user!.orgId || notice.userId !== user!._id || notice.reply.state !== "waiting") return null;
    const { reply } = notice, colleague = reply.colleagues?.find((c) => isThem(c, args));
    return colleague ? { firstId: await currentContact(ctx, user!.orgId, reply.contactId) ?? reply.contactId, colleague, subject: reply.subject, receivedAt: reply.receivedAt } : null;
  },
});

/** Someone of that name at that company, as the caller sees them; null when more than one is. */
export async function namedAt(client: RecordClient, orgId: string, name: string, accountId: string): Promise<string | null> {
  const { rows } = await client.listRegister(orgId, "contact", { filter: [{ field: "fullName", op: "startsWith", value: name }], limit: 50 });
  const same = rows.filter((r) => r.accountId === accountId && r.title.trim().toLowerCase() === name.toLowerCase());
  return same.length === 1 ? same[0].id : null;
}

export const add = action({
  args: which,
  /** `deal`: the open deal they are on now. `added` false: they were in Canon already. `left`: what could not be done, in words. */
  returns: v.object({ contactId: v.string(), name: v.string(), added: v.boolean(), deal: v.union(v.string(), v.null()), left: v.array(v.string()) }),
  handler: async (ctx, args): Promise<{ contactId: string; name: string; added: boolean; deal: string | null; left: string[] }> => {
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">, client = callerClient(ctx, caller);
    const asked: { firstId: string; colleague: Colleague; subject: string; receivedAt: number } | null = await ctx.runQuery(internal.colleagues.offered, args);
    if (!asked) throw new ConvexError(GONE);
    const { firstId, colleague, subject, receivedAt } = asked, { address } = colleague;
    const first = (await rowsById(client, orgId, "contact", [firstId])).get(firstId);
    if (!first) throw new ConvexError("The person this answer is about is not in the workspace, or your role cannot see them");
    const company = first.accountId && may(caller.access, "account", "read") ? (await rowsById(client, orgId, "account", [first.accountId])).get(first.accountId) : undefined;
    const name = colleagueName(colleague), key = `colleague:${args.id}:${address ?? name}`;

    const holders = address && !hiddenFields(caller.access, "contact").includes("email") ? (await peopleByEmail(client, orgId, [address])).get(address) ?? [] : [];
    const known = (holders.find((r) => r.accountId === first.accountId) ?? holders[0])?.id ?? (!address && company ? await namedAt(client, orgId, name, company.id) : null);
    if (known === firstId) throw new ConvexError(`${name} is the person you wrote to.`);
    if (!known && address && (await peopleByEmail(clientFor(ctx), orgId, [address])).size) throw new ConvexError(`${address} is already in the workspace, on someone your role cannot see`);
    const contactId = known ?? (await addPersonAs(ctx, caller, { person: { fullName: name, ...(address ? { email: address } : {}) }, ...(company ? { company: { id: company.id } } : {}), idempotencyKey: key })).id;

    // They are in Canon from here on: what their role may not do beside that is said, and undoes nothing.
    const left: string[] = [];
    const why = (cause: unknown, what: string) => { if (!(cause instanceof ConvexError)) throw cause; left.push(`${what}: ${String(cause.data)}`); };
    const { deals } = await openDealsOf(ctx, caller, firstId, company);
    let deal = deals.length === 1 ? deals[0] : null;
    if (deals.length > 1) left.push(`${first.title} is on ${deals.length} open deals: add ${name} to the right one`);
    if (deal && !(await ctx.runQuery(internal.dealCommittee.dealsOfContact, { orgId, contactId, access: caller.access })).some((d) => d.streamId === deal!.id)) {
      try {
        const put = await ctx.runMutation(internal.dealCommittee.apply, { orgId, userId: caller.userId as Id<"users">, streamId: deal.id, command: { op: "setRole", contactId, role: "involved" } });
        if (put.status === "invalid") throw new ConvexError(put.message);
      } catch (cause) { why(cause, `Not on ${deal.name}`); deal = null; }
    }
    const day = new Date(receivedAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    const about = subject ? ` ("${subject}")` : "";
    const body = colleague.how === "wrote" ? `${name} answered your email to ${first.title} on ${day}${about}.`
      : `${first.title} ${colleague.how === "copied" ? "copied in" : "pointed to"} ${name} when answering your email on ${day}${about}.`;
    try {
      await logFor(ctx, caller, { object: "note", values: { body }, targets: [{ object: "contact", id: contactId }, { object: "contact", id: firstId }], idempotencyKey: key });
    } catch (cause) { why(cause, "No note of where they came from"); }
    await ctx.runMutation(internal.colleagues.settle, { ...args, contactId, firstId });
    await settleAfterCommit(ctx, clientFor(ctx), orgId);
    return { contactId, name, added: !known, deal: deal?.name ?? null, left };
  },
});

/**
 * The colleague is `contactId` in Canon now. An answer they wrote becomes their own reply, which waits until the member
 * writes to them; one that copied them in or named them is done with once it leads to nobody else.
 */
export const settle = internalMutation({
  args: { ...which, contactId: v.string(), firstId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const user = await requireUser(ctx), now = Date.now();
    const of = { orgId: user.orgId, userId: user._id, contactId: args.contactId };
    const waiting = await waitingReplies(ctx, user.orgId, user._id);
    for (const { notice, reply, contactId } of waiting) {
      const them = contactId === args.firstId ? reply.colleagues?.find((c) => isThem(c, args)) : undefined;
      if (!them) continue;
      if (writerOf(reply) !== them) {
        const colleagues = reply.colleagues!.filter((c) => c !== them);
        if (colleagues.length) await ctx.db.patch(notice._id, { reply: { ...reply, colleagues } });
        else {
          // With what they wrote before it: one row on Home, settled in one step.
          for (const r of waiting) if (r.contactId === contactId && !r.reply.colleagues?.length && r.reply.receivedAt <= reply.receivedAt) await finishReply(ctx, r.notice, now);
          await finishReply(ctx, notice, now);
        }
        continue;
      }
      const { colleagues: _, ...rest } = reply, from = them.address ?? "";
      const said = { ...(them.class ? { class: them.class } : {}), ...(them.backOn ? { backOn: them.backOn } : {}) };
      // A stop is held on them from now, so the notice that asks about it is from now too (suppressions.release `seen`).
      await ctx.db.patch(notice._id, { ...(them.class === "unsubscribe" ? { at: now } : {}), reply: { ...rest, ...said, contactId: args.contactId } });
      if (them.class === "unsubscribe") await holdPerson(ctx, { ...of, from, messageId: reply.messageId });
      await ctx.runMutation(internal.emailAccounts.logReceived, { ...of, ...said, from, to: reply.inbox, subject: reply.subject, messageId: reply.messageId, at: reply.receivedAt, reply: "reply" });
    }
    // What conversation intake read of theirs, where its owner turned it on, is theirs too.
    if (args.address) await ctx.scheduler.runAfter(0, internal.conversations.matchPerson, { ownerUserId: user._id, orgId: user.orgId, email: args.address, contactId: args.contactId });
  },
});
