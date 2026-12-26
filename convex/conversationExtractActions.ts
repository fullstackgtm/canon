"use node";

/**
 * One extraction pass over an email thread or LinkedIn conversation (convex/conversationExtract.ts claims it). Runs
 * on the ChatGPT plan of the conversation's owner, as them, or on their Claude plan for as long as they press for it
 * (`readNext`): without a plan nothing is read. Only answers that quote
 * the thread word for word are proposed (lib/conversations/facts.ts), through the facts ledger with the thread's kind
 * as their source (callFacts.submitConversation), so the org's auto-accept rules per (source, attribute) apply. A
 * counterpart the CRM does not have is suggested, never created (lib/conversations/extract.ts).
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { DEFAULT_MODELS, forcedToolCall, type LlmCallOptions } from "../engine/src/llm.ts";
import { pressStopped, requireClickLlm, resolveLlm } from "./lib/llmResolver";
import { clientFor, principalClient, requireCaller } from "./records";
import { CONVERSATION_FACTS_SCHEMA, conversationFactsPrompt, groundedFacts, groundedOutcome, groundedThesisGrade, groundedSuggestionRead, threadText, type ConversationFactsContext } from "./lib/conversations/facts";
import { contactBySlug } from "./lib/conversations/intake";
import { mentionResearcher } from "./callSuggestionActions";
import { isUsageLimit } from "../engine/src/callGate.ts";
import { conversationSuggestions, personKey, SKIP, slugOfCounterpart, unknownCounterpart } from "./lib/conversations/extract";
import type { ContactRow } from "./lib/recordContract";
import { classifyConversation, gateSuggestions, jevClassifier } from "./lib/conversations/classify";
import { twinFetch } from "./lib/twins";

type Outcome = { proposed: number; suggested: number; skipped?: string };

type Pass = { conversationId: Id<"conversations">; lease: number };

export const extract = internalAction({
  args: { conversationId: v.id("conversations"), lease: v.number() },
  handler: (ctx, args): Promise<Outcome> => readThread(ctx, args),
});

/**
 * Look through the caller's next conversation on their Claude plan. The page calls it again for each one the button
 * named (convex/conversationExtract.ts claimNext says which): "failed" when Claude's answer couldn't be used, "none"
 * when no conversation is left.
 */
export const readNext = action({
  args: {},
  handler: async (ctx): Promise<{ came: "read" | "failed" | "none" }> => {
    const caller = await requireCaller(ctx);
    const llm = await requireClickLlm(ctx, caller.userId as Id<"users">, { useClaude: true }, "look through your conversations");
    const claim: (Pass & { was: string }) | null = await ctx.runMutation(internal.conversationExtract.claimNext, {});
    if (!claim) return { came: "none" };
    const { was, ...pass } = claim;
    let problem: ConvexError<string> | null = null;
    let failed = false;
    try {
      await readThread(ctx, pass, { llm, failed: async (cause) => {
        failed = true;
        // One late or malformed answer costs that thread a try. What the next call would meet too stops the press.
        problem = pressStopped(cause);
        await ctx.runMutation(internal.conversationExtract.giveBack, { ...pass, was, failed: problem === null });
      } });
    } catch (cause) {
      await ctx.runMutation(internal.conversationExtract.giveBack, { ...pass, was, failed: false });
      throw cause;
    }
    if (problem) throw problem;
    return { came: failed ? "failed" : "read" };
  },
});

/** One pass over a thread. `press`: the owner's Claude plan, and what a failed call does then; else their ChatGPT plan. */
async function readThread(ctx: ActionCtx, args: Pass, press?: { llm: LlmCallOptions; failed: (cause: unknown) => Promise<void> }): Promise<Outcome> {
  // A counterpart intake matched to no one and this pass found.
  let matched: string | undefined;
  const skip = async (skipped: string): Promise<Outcome> => {
    await ctx.runMutation(internal.conversationExtract.finish, { ...args, skipped, ...(matched ? { contactId: matched } : {}) });
    return { proposed: 0, suggested: 0, skipped };
  };
  const c = await ctx.runQuery(internal.conversationExtract.context, { conversationId: args.conversationId });
  if ("skip" in c) return skip(c.skip);
  // The plan's limit was reached by another thread since this one was claimed.
  if (c.held && !press) {
    await ctx.runMutation(internal.conversationExtract.failed, { ...args, limited: true, held: true });
    return { proposed: 0, suggested: 0, skipped: SKIP.modelFailed };
  }
  const failed = async (cause: unknown): Promise<Outcome> => {
    console.error("conversation extraction failed", args.conversationId, cause);
    if (press) {
      await press.failed(cause);
      return { proposed: 0, suggested: 0, skipped: SKIP.modelFailed };
    }
    await ctx.runMutation(internal.conversationExtract.failed, { ...args, limited: isUsageLimit(cause), ...(matched ? { contactId: matched } : {}) });
    return { proposed: 0, suggested: 0, skipped: SKIP.modelFailed };
  };
  let llm: Awaited<ReturnType<typeof resolveLlm>>;
  try {
    llm = press?.llm ?? await resolveLlm(ctx, c.ownerUserId);
  } catch (cause) {
    return failed(cause); // the plan's session could not be refreshed just now
  }
  if (!llm) return skip(SKIP.noPlan);

  // The people the conversation was matched to, as its owner sees them (CP14).
  const client = principalClient(ctx, c.orgId, [c.access]);
  const register = clientFor(ctx);
  const contacts = (await Promise.all(c.contactIds.map((id) => client.getContact(c.orgId, id)))).flatMap((x) => (x ? [x] : []));

  // An unmatched counterpart is checked against the whole register (a record the owner's role hides is not
  // suggested twice); one added since intake matched nothing is read as matched when the owner sees it, with the
  // open deal they are on, and matches the conversation from now on.
  let deal = c.deal;
  let unknown = contacts.length || c.contactIds.length ? null : unknownCounterpart(c.channel, c.counterpart);
  let domainAccount: { id: string; domain: string } | null = null;
  if (unknown) {
    let found: string | null = null;
    if (c.channel === "email") {
      found = (await register.listRegister(c.orgId, "contact", { filter: [{ field: "email", op: "eq", value: unknown.key }], limit: 1 })).rows[0]?.id ?? null;
    } else {
      const slug = slugOfCounterpart(c.counterpart)!;
      found = contactBySlug(slug, (await register.listRegister(c.orgId, "contact", { filter: [{ field: "linkedinUrl", op: "contains", value: `/in/${slug}` }], limit: 5 })).rows);
    }
    if (unknown.domain) {
      const row = (await register.listRegister(c.orgId, "account", { filter: [{ field: "domain", op: "eq", value: unknown.domain }], limit: 1 })).rows[0];
      if (row) domainAccount = { id: row.id, domain: unknown.domain };
    }
    if (found) {
      const seen = await client.getContact(c.orgId, found);
      if (seen) {
        contacts.push(seen);
        matched = seen.id;
      }
      unknown = null;
    }
  }
  const domainKnown = Boolean(domainAccount);
  // The deal the conversation is about: its people's open deal, else their company's (an email from someone new at
  // a company with an open deal joins that deal).
  const companies = [
    ...(domainAccount ? [domainAccount] : []),
    ...[...new Set(contacts.map((x) => x.accountId).filter((id): id is string => Boolean(id)))].map((id) => ({ id })),
  ];
  const [related, theirs] = await Promise.all([
    ctx.runQuery(internal.conversationExtract.dealOf, { conversationId: args.conversationId, contactIds: contacts.map((x) => x.id), companies }),
    // As the owner sees them: a customer's conversations are not new business by default.
    companies.length ? client.listRegister(c.orgId, "account", { filter: [{ field: "id", op: "in", value: companies.map((x) => x.id) }], limit: companies.length }) : null,
  ]);
  const customer = Boolean(theirs?.rows.some((x) => x.values.isCustomer === true));
  deal = deal ?? related;
  const byKey = new Map<string, ContactRow>(contacts.flatMap((x) => {
    const key = personKey(x);
    return key ? [[key, x] as const] : [];
  }));

  const thesisCompany = deal?.companyId ?? (companies.length === 1 ? companies[0].id : null);
  const thesis = c.thesisEnabled && thesisCompany && await client.get(c.orgId, thesisCompany) ? await ctx.runQuery(internal.accountThesis.current, { orgId: c.orgId, userId: c.ownerUserId, companyId: thesisCompany }) : null;
  const context: ConversationFactsContext = {
    thesis,
    source: { kind: c.channel, id: args.conversationId }, title: c.title, day: c.day, summary: null,
    text: threadText(c.messages), owner: c.owner,
    deal: deal ? { name: deal.name, stage: deal.stage, nextStep: deal.nextStep, closeDate: deal.closeDate } : null,
    people: [...byKey].map(([key, x]) => ({ email: key, name: x.fullName || null, title: x.title || null })),
    newPeople: unknown ? [{ email: unknown.key, name: unknown.name }] : [],
    newDomains: unknown?.domain && !domainKnown ? [unknown.domain] : [],
    askOpportunity: !deal,
    askMentions: false,
    askEmployer: c.channel === "linkedin" && unknown?.name ? { name: unknown.name } : null,
    askOutcome: Boolean(deal),
    theirText: threadText(c.messages.filter((m) => m.direction === "them")),
  };
  const model = llm.model ?? DEFAULT_MODELS[llm.provider];
  let raw: unknown;
  try {
    raw = await forcedToolCall(conversationFactsPrompt(context, c.define), "crm_updates", CONVERSATION_FACTS_SCHEMA, model, { ...llm, fetchImpl: twinFetch });
  } catch (cause) {
    return failed(cause);
  }

  // Only a sales conversation suggests a deal; vendors, newsletters and cold outreach to us suggest nothing.
  // A press sends the conversation to the person's own Claude plan only, so the rules alone sort it. A quote from it
  // can still go to Jev for an update that may apply by itself (canonGate.verifyProposals).
  const jevKey = !press && integrationEnabled("jev") ? process.env.JEV_API_KEY : undefined;
  const classification = await classifyConversation({
    channel: c.channel, title: c.title, email: c.channel === "email" ? c.counterpart.email ?? null : null, text: context.text,
    // Only the whole thread shows nobody answered; a later pass reads a window that may leave our replies out.
    ...(c.firstPass ? { fromUs: c.messages.filter((m) => m.direction === "us").length, fromThem: c.messages.filter((m) => m.direction === "them").length } : {}),
    customer, openDeal: Boolean(deal),
  }, jevKey ? jevClassifier(jevKey, { fetch: twinFetch }) : null);
  const grade = groundedThesisGrade(raw, context);
  const read = groundedSuggestionRead(raw, context);
  // A LinkedIn person has no work address: the company they say they work at, placed through public sources, is
  // their company, so accepting them needs nothing more. On their plan only: reading messages never pays for a search,
  // and a Claude plan has none.
  const named = context.askEmployer && !press ? read.mentioned?.company : null;
  const company = named ? await mentionResearcher(ctx, llm, c.orgId, false).company(named.name, named.searchHint, named.evidence) : null;
  const planned = gateSuggestions(classification, conversationSuggestions({
    conversationId: args.conversationId, channel: c.channel, unknown,
    email: c.channel === "email" ? c.counterpart.email?.toLowerCase() ?? null : null,
    domainKnown, hasDeal: Boolean(deal), read,
    employer: company ? { ...company, at: Date.now() } : null,
  }));
  // The model and the research are done: nothing quoted is kept from a thread whose owner has since said no.
  const closed = await ctx.runQuery(internal.conversationExtract.closed, { conversationId: args.conversationId });
  if (closed) return skip(closed);
  if (grade && thesis) await ctx.runMutation(internal.accountThesis.suggest, { orgId: c.orgId, userId: c.ownerUserId, companyId: thesis.companyId, thesisVersion: thesis.version, sourceId: args.conversationId, sourceKind: c.channel, day: c.day, ...grade, buyerText: context.theirText ?? "" });
  const suggested = planned.length ? await ctx.runMutation(internal.callSuggestions.record, {
    orgId: c.orgId, userId: c.ownerUserId, conversationId: args.conversationId, suggestions: planned, reason: "suggested", fromInbox: true,
  }) : 0;

  const facts = groundedFacts(raw, context).map((f) =>
    f.entityType === "opportunity" ? f : { entityType: f.entityType, contactId: byKey.get(f.email.toLowerCase())!.id, attribute: f.attribute, value: f.value, evidence: f.evidence });
  const result = facts.length ? await ctx.runMutation(internal.callFacts.submitConversation, {
    orgId: c.orgId, userId: c.ownerUserId, kind: c.channel, conversationId: args.conversationId, title: c.title, facts, model: `${llm.provider}:${model}`,
    ...(deal ? { dealId: deal.id } : {}),
  }) : null;
  // The other company said the deal is won or lost: proposed to the deal's editors, never applied by Canon.
  const outcome = groundedOutcome(raw, context);
  const staged = outcome && deal ? await ctx.runMutation(internal.stageSuggestions.record, {
    orgId: c.orgId, userId: c.ownerUserId, conversationId: args.conversationId, channel: c.channel, dealId: deal.id, outcome: outcome.value, evidence: outcome.evidence,
  }) : 0;
  await ctx.runMutation(internal.conversationExtract.finish, {
    ...args, readAt: c.readAt, ...(result?.patchPlanId ? { patchPlanId: result.patchPlanId } : {}), ...(matched ? { contactId: matched } : {}),
  });
  return { proposed: result?.proposed ?? 0, suggested: suggested + staged };
}
