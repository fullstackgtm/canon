"use node";
/**
 * What the notes a person typed about a call would change: the deal's next step and close date, and the job title of who
 * they spoke to. Read on that person's ChatGPT plan by the reader meetings use (lib/conversations/facts.ts), so each
 * value quotes their words. Nothing is saved here: the page shows each change, and the person's own save makes it.
 */
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { requireCaller } from "./records";
import { withDeadline } from "./researchAgentActions";
import { fieldLevel, may } from "./lib/access";
import { can } from "./lib/capabilities";
import { CONVERSATION_FACTS_SCHEMA, conversationFactsPrompt, groundedFacts, type ConversationFactsContext } from "./lib/conversations/facts";
import { resolveLlm } from "./lib/llmResolver";
import { twinFetch } from "./lib/twins";

const READ_MS = 60_000;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);

export type NotedChange = {
  object: "deal" | "contact"; id: string; name: string; version: number;
  field: "nextStep" | "closeDate" | "title";
  /** What the record says now. */
  from: string | null;
  to: string;
  /** The notes' own words. */
  quote: string;
};

/** The changes a saved call's notes call for that the caller may make. `day`: the caller's day of the call, YYYY-MM-DD. */
export const read = action({
  args: { callId: v.id("canonEntities"), day: v.string() },
  handler: async (ctx, { callId, day }): Promise<NotedChange[]> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    const { access } = caller;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("day must be YYYY-MM-DD");
    // Read as the caller: a call, deal or field their role doesn't see is absent.
    const call = await ctx.runQuery(api.objects.get, { streamId: callId });
    const notes = call?.object === "call" ? text(call.values.notes) : null;
    if (!call || !notes) return [];
    // As objects.writeScoped decides it: editing a deal also needs deals.write.
    const mayChange = (object: "deal" | "contact", field: string) => (object !== "deal" || can(caller, "deals.write")) && may(access, object, "edit") && fieldLevel(access, object, field) === "editable";

    const dealId = text(call.values.dealId);
    const contactId = text(call.values.contactId);
    const [linked, people] = await Promise.all([
      dealId ? ctx.runQuery(api.objects.get, { streamId: dealId as Id<"canonEntities"> }) : null,
      contactId && mayChange("contact", "title") ? ctx.runAction(api.objects.list, { object: "contact", filter: [{ field: "id", op: "eq", value: contactId }] }) : null,
    ]);
    const deal = linked?.object === "deal" && (mayChange("deal", "nextStep") || mayChange("deal", "closeDate")) ? linked : null;
    const person = people?.rows[0] ?? null;
    if (!deal && !person) return [];

    const llm = await resolveLlm(ctx, caller.userId as Id<"users">);
    if (!llm) return [];
    const dealName = deal?.title || "This deal";
    const personName = person?.title || "This person";
    const context: ConversationFactsContext = {
      source: { kind: "call", id: callId }, title: person ? `Call with ${personName}` : "Sales call", day, summary: null, text: notes,
      deal: deal ? { name: dealName, stage: text(deal.values.stage), nextStep: text(deal.values.nextStep), closeDate: text(deal.values.closeDate) } : null,
      // The reader names people by address; one with none goes by their record's id.
      people: person ? [{ email: text(person.values.email) ?? person.id, name: personName, title: text(person.values.title) }] : [],
    };
    const define = await ctx.runQuery(internal.callFacts.definitions, { orgId: caller.orgId as Id<"organizations"> });
    const raw = await withDeadline(READ_MS, (signal) => forcedToolCall(conversationFactsPrompt(context, define), "crm_updates", CONVERSATION_FACTS_SCHEMA, llm.model ?? DEFAULT_MODELS[llm.provider], {
      ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal }),
    }));
    const changes = groundedFacts(raw, context).flatMap((f): NotedChange[] => {
      const to = { field: f.attribute, to: f.value, quote: f.evidence };
      if (f.entityType === "contact") return person ? [{ object: "contact", id: person.id, name: personName, version: person.version, from: text(person.values.title), ...to }] : [];
      return deal && mayChange("deal", f.attribute) ? [{ object: "deal", id: deal.streamId, name: dealName, version: deal.version, from: text(deal.values[f.attribute]), ...to }] : [];
    });
    // One change to a field: an answer that names it twice offers its first.
    return changes.filter((c, i) => changes.findIndex((x) => x.id === c.id && x.field === c.field) === i);
  },
});
