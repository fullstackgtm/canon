"use node";

/**
 * After a meeting is logged (convex/granolaActions.ts), read what it changed:
 * the deal's next step and close date, and job titles people gave. Runs on the
 * ChatGPT plan of the person whose meeting it was; without one, nothing is
 * proposed. Only answers that quote the call word for word are proposed
 * (lib/conversations/facts.ts), through the write gate (convex/callFacts.ts).
 */
import { integrationEnabled } from "./lib/integrationsAvailable.ts";

import { v } from "convex/values";
import { internalAction, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { resolveLlm } from "./lib/llmResolver";
import { clientFor, principalClient } from "./records";
import { CONVERSATION_FACTS_SCHEMA, conversationFactsPrompt, conversationParts, groundedFacts, groundedThesisGrade, groundedSuggestionRead, mergeFacts, mergeSuggestionReads, type ConversationFactsContext } from "./lib/conversations/facts";
import { externalParticipants } from "./lib/calls/granola";
import { planSuggestions, planUpdates, suggestionReason } from "./lib/calls/suggestions";
import { WHO_IS_PER_MEETING, type Identity, type NamedPerson } from "./lib/calls/whoIs";
import { domainOfEmail } from "./lib/calls/granola";
import { FREE_EMAIL_DOMAINS } from "../engine/src/freeEmailDomains.ts";
import { foldText } from "../modules/kernel/evidence.ts";
import { fieldLevel } from "./lib/access";
import { mentionResearcher, whoIsResearcher } from "./callSuggestionActions";
import { classifyConversation, gateSuggestions, jevClassifier } from "./lib/conversations/classify";

/** People named in one meeting that are researched (each costs a couple of searches on the owner's plan). */
const NAMED_RESEARCH_MAX = 3;

/** People and companies one meeting is checked against the register for. */
const MATCH_MAX = 50;

type ProposeArgs = { orgId: Id<"organizations">; callId: Id<"callRecordings">; userId: Id<"users"> };
type Proposed = { proposed: number; suggested: number; skipped?: string };

/**
 * A call someone brought in waits on screen for this, so it says how the read ended. It is read on their plan alone,
 * and changes nothing itself: what it says of records Canon has waits for them beside what it suggests adding.
 */
export const propose = internalAction({
  args: { orgId: v.id("organizations"), callId: v.id("callRecordings"), userId: v.id("users") },
  handler: async (ctx, args): Promise<Proposed> => {
    try {
      return await read(ctx, args);
    } catch (cause) {
      await ctx.runMutation(internal.callImports.setReading, { ...args, status: "failed" });
      throw cause;
    }
  },
});

async function read(ctx: ActionCtx, args: ProposeArgs): Promise<Proposed> {
  const call = await ctx.runQuery(internal.callFacts.context, args);
  if (!call) return { proposed: 0, suggested: 0, skipped: "call or writer is gone" };

  // Who was on the call, with the job titles on record, read as the writer sees them (CP14).
  const access = await ctx.runQuery(internal.granola.writerAccess, { orgId: args.orgId, userId: args.userId });
  if (!access) return { proposed: 0, suggested: 0, skipped: "writer is no longer a member" };
  const client = principalClient(ctx, args.orgId, [access]);
  const contacts = (await Promise.all(call.contactIds.map((id) => client.getContact(args.orgId, id)))).flatMap((c) => (c ? [c] : []));
  const byEmail = new Map(contacts.flatMap((c) => (c.email ? [[c.email.toLowerCase(), c] as const] : [])));
  // Someone with no address goes by their name.
  if (call.broughtIn) for (const c of contacts) if (!c.email && c.fullName) byEmail.set(c.fullName.toLowerCase(), c);
  const people = call.broughtIn ? [...byEmail].map(([email, c]) => ({ email, name: c.fullName || null, title: c.title || null })) : call.attendees.flatMap((a) => {
    const contact = byEmail.get(a.email.toLowerCase());
    return contact ? [{ email: a.email, name: contact.fullName || a.name, title: contact.title || null }] : [];
  });

  // The other side's people and companies the register has no record of: what this meeting may suggest adding.
  // Existence is read across the whole register, so a record the writer's role hides is not suggested twice.
  const suggesting = !call.membersOnly || call.memberAttended;
  const { people: others, domains } = externalParticipants(
    { attendees: call.attendees, owner: call.ownerEmail ? { name: null, email: call.ownerEmail } : null }, call.teamAddresses,
  );
  const register = clientFor(ctx);
  const unknownEmails = others.map((p) => p.email.toLowerCase()).filter((e) => !byEmail.has(e));
  const [knownPeople, knownCompanies] = suggesting ? await Promise.all([
    unknownEmails.length ? register.listRegister(args.orgId, "contact", { filter: [{ field: "email", op: "in", value: unknownEmails }], limit: MATCH_MAX }) : { rows: [] },
    domains.length ? register.listRegister(args.orgId, "account", { filter: [{ field: "domain", op: "in", value: domains }], limit: MATCH_MAX }) : { rows: [] },
  ]) : [{ rows: [] }, { rows: [] }];
  const knownEmails = new Set([...byEmail.keys(), ...knownPeople.rows.flatMap((r) => (typeof r.values.email === "string" ? [r.values.email.toLowerCase()] : []))]);
  const knownDomains = new Set(knownCompanies.rows.flatMap((r) => (typeof r.values.domain === "string" ? [r.values.domain.toLowerCase()] : [])));
  const newPeople = suggesting ? others.filter((p) => !knownEmails.has(p.email.toLowerCase())) : [];
  const newDomains = suggesting ? domains.filter((d) => !knownDomains.has(d)) : [];

  const thesisCompanies = [...new Set([...call.accountIds, ...contacts.flatMap(c => c.accountId ? [c.accountId] : [])])];
  // As the writer sees them: a customer's meeting is not new business by default.
  const theirs = suggesting && thesisCompanies.length ? await client.listRegister(args.orgId, "account", { filter: [{ field: "id", op: "in", value: thesisCompanies.slice(0, MATCH_MAX) }], limit: MATCH_MAX }) : null;
  const customer = Boolean(theirs?.rows.some((x) => x.values.isCustomer === true));
  const thesisCompany = thesisCompanies.length === 1 ? thesisCompanies[0] : null;
  // A grade keeps the buyer's words where taking the call out would not reach them.
  const thesis = call.thesisEnabled && !call.broughtIn && thesisCompany && await client.get(args.orgId, thesisCompany) ? await ctx.runQuery(internal.accountThesis.current, { orgId: args.orgId, userId: args.userId, companyId: thesisCompany }) : null;
  const speakers = call.speakers.map((s) => ({ ...s, key: s.name.toLowerCase() }));
  const context: ConversationFactsContext = {
    thesis, ...(call.broughtIn ? { pasted: true } : {}),
    theirText: call.buyerText,
    source: { kind: "call", id: args.callId }, title: call.title, day: call.meetingDay, summary: call.summary, text: call.transcript,
    deal: call.recent && call.deal ? { name: call.deal.name, stage: call.deal.stage, nextStep: call.deal.nextStep, closeDate: call.deal.closeDate } : null,
    people: call.recent ? people : [],
    newPeople: [...newPeople, ...speakers.map((s) => ({ email: s.key, name: s.name }))], newDomains,
    // Every meeting in the lookback is read for what it suggests adding: the company and people it names, and a
    // new deal (Ryan, 2026-10-12: Granola often lists no attendees, and the Example Buyer demo was four weeks old).
    askOpportunity: suggesting && !call.deal,
    askMentions: suggesting,
  };

  // A recent meeting is read by the model (on the writer's ChatGPT plan); an old one only suggests who was on it.
  const llm = call.recent || suggesting ? await resolveLlm(ctx, args.userId) : null;
  const wantsModel = Boolean(context.deal || context.people.length || newPeople.length || newDomains.length || context.askOpportunity || context.askMentions);
  const model = llm ? llm.model ?? DEFAULT_MODELS[llm.provider] : "";
  // A long call is read in parts, each answer checked against the part it quotes.
  const parts = llm && wantsModel ? await Promise.all(conversationParts(call.transcript).map(async (text) => {
    const part = { ...context, text };
    return { context: part, raw: await forcedToolCall(conversationFactsPrompt(part, call.define), "crm_updates", CONVERSATION_FACTS_SCHEMA, model, llm) };
  })) : [];

  const grade = parts.reduce<ReturnType<typeof groundedThesisGrade>>((last, p) => groundedThesisGrade(p.raw, p.context) ?? last, null);
  if (grade && thesis) await ctx.runMutation(internal.accountThesis.suggest, { orgId: args.orgId, userId: args.userId, companyId: thesis.companyId, thesisVersion: thesis.version, sourceId: args.callId, sourceKind: "call", day: call.meetingDay, ...grade, buyerText: context.theirText ?? "" });

  // People on personal email: who they are professionally, researched for a recent meeting (a few per meeting,
  // on the same ChatGPT plan); the rest can be researched from the suggestions panel.
  const identities: Record<string, Identity> = {};
  const researched = new Set<string>();
  if (suggesting && llm && call.recent) {
    const whoIs = whoIsResearcher(ctx, llm, args.orgId, !call.broughtIn);
    for (const p of newPeople.filter((x) => x.name && FREE_EMAIL_DOMAINS.has(domainOfEmail(x.email))).slice(0, WHO_IS_PER_MEETING)) {
      const email = p.email.toLowerCase();
      researched.add(email);
      const found = await whoIs(p, {
        title: call.title, summary: call.summary, transcript: call.transcript,
        ownerLabel: call.ownerName, oneOnOne: call.attendees.length === 1, webUrl: call.webUrl,
      });
      if (found) identities[email] = found;
    }
  }
  // The company the meeting named and its people: placed through public sources, skipping anyone the company already has.
  const read = mergeSuggestionReads(parts.map((p) => groundedSuggestionRead(p.raw, p.context)));
  let mentions: Parameters<typeof planSuggestions>[0]["mentions"] = null;
  const named = read.mentioned?.company;
  let home: { name?: string; domain?: string } | null = null;
  let unplaced: Array<{ name: string; evidence?: string; title?: string }> = [];
  if (call.broughtIn) {
    // Who it was with is one company: the one they are on record at, else the one their addresses give, else the one the call names.
    const known = theirs?.rows.length === 1 ? theirs.rows[0]!.values : null;
    const domain = domains.length === 1 ? domains[0]! : null;
    if (known) home = { ...(typeof known.name === "string" ? { name: known.name } : {}), ...(typeof known.domain === "string" && known.domain ? { domain: known.domain } : {}) };
    else if (domain) home = { domain, name: read.companyNames[domain] ?? named?.name };
    else if (named) {
      const mine = (await client.listRegister(args.orgId, "account", { filter: [{ field: "name", op: "contains", value: named.name }], limit: MATCH_MAX })).rows
        .filter((r) => foldText(String(r.values.name ?? "")) === foldText(named.name) && typeof r.values.domain === "string" && r.values.domain);
      const found = mine.length === 1 ? { companyName: String(mine[0]!.values.name), companyDomain: String(mine[0]!.values.domain), quote: named.evidence, sourceUrl: "" }
        : llm ? await mentionResearcher(ctx, llm, args.orgId, false).company(named.name, named.searchHint, named.evidence) : null;
      if (found && (mine.length === 1 || (await register.listRegister(args.orgId, "account", { filter: [{ field: "domain", op: "eq", value: found.companyDomain }], limit: 1 })).rows.length)) knownDomains.add(found.companyDomain);
      home = { name: found?.companyName ?? named.name, ...(found ? { domain: found.companyDomain } : {}) };
      mentions = { name: named.name, company: found, evidence: named.evidence, people: [] };
    }
    // The same person may speak and be spoken of; our own side and the people it was matched to are on record.
    const first = (n: string) => foldText(n).split(" ")[0]!;
    const held = new Set([...people.flatMap((p) => (p.name ? [p.name] : [])), ...newPeople.flatMap((p) => (p.name ? [p.name] : [])), ...speakers.map((s) => s.name), ...call.ours, call.ownerName, ...call.memberNames].map(first));
    unplaced = [
      ...speakers.map((s) => ({ name: s.name, evidence: read.titles[s.key]?.evidence ?? s.said, title: read.titles[s.key]?.value })),
      ...(read.mentioned?.people ?? []).filter((p) => !held.has(first(p.name))),
    ];
  } else if (suggesting && llm && named) {
    const research = mentionResearcher(ctx, llm, args.orgId);
    const company = await research.company(named.name, named.searchHint, named.evidence);
    const account = company
      ? (await register.listRegister(args.orgId, "account", { filter: [{ field: "domain", op: "eq", value: company.companyDomain }], limit: 1 })).rows[0]
      : undefined;
    const existingNames = account ? new Set((await register.listContacts(args.orgId, { filter: { accountId: account.id }, limit: 200 })).rows.map((c) => c.fullName.toLowerCase())) : new Set<string>();
    // Never the note's owner or the workspace's members: the model sometimes lists the owner among the people named.
    const attendeeNames = new Set([...call.attendees.flatMap((a) => (a.name ? [a.name] : [])), call.ownerName, ...call.memberNames]
      .map((n) => n.toLowerCase().split(" ")[0]!).filter(Boolean));
    const people: Array<{ name: string; evidence: string; found?: NamedPerson | null }> = [];
    for (const pp of (read.mentioned?.people ?? []).filter((x) => !attendeeNames.has(x.name.toLowerCase().split(" ")[0]!)).slice(0, NAMED_RESEARCH_MAX)) {
      // Only a company research placed can place its people; an unidentified one keeps the names the meeting used.
      const found = company ? await research.person(pp.name, company, pp.evidence) : null;
      const fullName = (found?.fullName ?? pp.name).toLowerCase();
      if ([...existingNames].some((n) => n === fullName || (!found && n.startsWith(`${pp.name.toLowerCase()} `)))) continue;
      people.push({ ...pp, found });
    }
    if (account && company) knownDomains.add(company.companyDomain);
    mentions = { name: named.name, company, evidence: named.evidence, people };
  }
  // Only a sales meeting suggests a deal; a vendor's pitch, a customer check-in or an interview does not.
  const jevKey = integrationEnabled("jev") ? process.env.JEV_API_KEY : undefined;
  // The person who brought a call in chose it: nobody else's judgment, or model, comes between.
  const classification = suggesting && !call.broughtIn ? await classifyConversation({
    channel: "call", title: call.title, summary: call.summary, text: call.transcript, customer, openDeal: Boolean(call.deal),
  }, jevKey ? jevClassifier(jevKey) : null) : null;
  const suggestions = suggesting ? planSuggestions({
    callKey: args.callId, attendees: newPeople, knownEmails, knownDomains, meetingDomains: domains, identities, researched, now: Date.now(),
    hasDeal: Boolean(call.deal), recent: call.recent,
    read, mentions, ...(call.broughtIn ? { speakers: { home, people: unplaced } } : {}),
  }) : [];
  const facts = mergeFacts(parts.map((p) => groundedFacts(p.raw, p.context))).map((f) =>
    f.entityType === "opportunity" ? f : { entityType: f.entityType, contactId: byEmail.get(f.email.toLowerCase())!.id, attribute: f.attribute, value: f.value, evidence: f.evidence });
  const names = new Map(contacts.map((c) => [c.id, c.fullName]));
  const updates = !call.broughtIn ? [] : planUpdates(args.callId, facts.flatMap((f) => {
    const [object, recordId, recordName] = f.entityType === "opportunity" ? ["deal", call.deal?.streamId, call.deal?.name] : ["contact", f.contactId, names.get(f.contactId)];
    return recordId && fieldLevel(access, object!, f.attribute) === "editable" ? [{ recordId, recordName: recordName ?? "", attribute: f.attribute, value: f.value, evidence: f.evidence }] : [];
  }));
  const planned = [...(classification ? gateSuggestions(classification, suggestions) : suggestions), ...updates];
  // Recorded every time, with why, so the Granola page can say why a meeting suggested nothing.
  const suggested: number = await ctx.runMutation(internal.callSuggestions.record, {
    orgId: args.orgId, callId: args.callId, userId: args.userId, suggestions: planned,
    reason: suggestionReason({ ourMeeting: suggesting, others: others.length, planned: planned.length }),
  });
  if (call.broughtIn) {
    await ctx.runMutation(internal.callImports.setReading, { ...args, status: llm ? "read" : "no_plan" });
    if (call.deal && !call.deal.isClosed) await ctx.scheduler.runAfter(0, internal.dealState.onDeal, { dealId: call.deal.id as Id<"deals">, read: true });
    return { proposed: 0, suggested, ...(llm ? {} : { skipped: "no ChatGPT plan connected" }) };
  }

  const result = !facts.length ? null : await ctx.runMutation(internal.callFacts.submit, {
    orgId: args.orgId, userId: args.userId, callId: args.callId, model: `${llm!.provider}:${model}`, facts,
    ...(call.deal ? { dealId: call.deal.id as Id<"deals"> } : {}),
  });
  // What the meeting established is in: its open deal's state no longer waits the full quiet time logging it asked for.
  if (parts.length && call.recent && call.deal && !call.deal.isClosed) await ctx.scheduler.runAfter(0, internal.dealState.onDeal, { dealId: call.deal.id as Id<"deals">, read: true });
  if (!facts.length) return { proposed: 0, suggested, ...(llm ? {} : { skipped: call.recent ? "no ChatGPT plan connected" : "older meeting: suggestions only" }) };
  return { proposed: result?.proposed ?? 0, suggested };
}
