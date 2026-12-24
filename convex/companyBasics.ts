"use node";
/**
 * Read the industry, country and employee count an ICP ranks accounts on from each company's public pages, on the
 * ChatGPT plan of the person who asked (lib/research/companyBasics.ts). It is what an install with no data provider
 * has instead of enrichment. Nothing starts it but a person's press, and it saves nothing: they see each value beside
 * the sentence it came from, and `save` writes the ones they keep, as their edit, into fields that are still empty.
 */
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, chatgptWebSearch, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { callerClient, editRecord, requireCaller, waitForProjector } from "./records";
import { fetchPage, withDeadline } from "./researchAgentActions";
import { may } from "./lib/access";
import { EditConflictError } from "./lib/canon/partyLedger";
import { resolveLlm } from "./lib/llmResolver";
import { normalizeDomain } from "./lib/recordClient";
import { ACCOUNT_MS, evidenceText, RESEARCH_CONCURRENCY, saveBatches } from "./lib/research/agentLoop";
import { checkedBasics, readCompanyBasics, type BasicFact } from "./lib/research/companyBasics";
import { makeWebSearch } from "./lib/research/webSearch";
import { twinFetch } from "./lib/twins";

export type BasicsRead = { id: string; name: string; facts: BasicFact[]; failed?: true };

/** Read a few companies at once (at most RESEARCH_CONCURRENCY); the page calls it again for the next ones. */
export const read = action({
  args: { accountIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<BasicsRead[]> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    if (!may(caller.access, "account", "edit")) throw new ConvexError("Your role cannot edit companies");
    if (args.accountIds.length > RESEARCH_CONCURRENCY) throw new ConvexError(`Read at most ${RESEARCH_CONCURRENCY} companies at a time`);
    const orgId = caller.orgId as Id<"organizations">;
    const llm = await resolveLlm(ctx, caller.userId as Id<"users">);
    if (!llm) throw new ConvexError("Connect your ChatGPT plan in Integrations → ChatGPT to read company websites.");
    const model = llm.model ?? DEFAULT_MODELS[llm.provider];
    const client = callerClient(ctx, caller);
    const checked = checkedBasics(await ctx.runQuery(internal.icps.specsForOrg, { orgId }));

    const one = async (id: string): Promise<BasicsRead> => {
      const row = (await client.get(caller.orgId, id))?.account;
      const wanted = row ? checked.filter((key) => row[key] === undefined || row[key] === null || row[key] === "") : [];
      if (!row?.domain || !wanted.length) return { id, name: row?.name ?? "", facts: [] };
      const { facts, pages } = await withDeadline(ACCOUNT_MS, (signal) => {
        const fetchImpl: typeof fetch = (input, init) => twinFetch(input, { ...init, signal });
        return readCompanyBasics({ name: row.name, domain: normalizeDomain(row.domain) }, wanted, {
          fetchPage: (url) => fetchPage(url, signal), signal,
          call: (prompt, tool, schema) => forcedToolCall(prompt, tool, schema, model, { ...llm, fetchImpl }),
          search: makeWebSearch({ fetchPage: (url) => fetchPage(url, signal), chatgpt: (q) => chatgptWebSearch(q, model, { ...llm, signal, fetchImpl }) }),
        });
      });
      for (const batch of saveBatches(pages)) await ctx.runMutation(internal.researchAgents.savePages, { orgId, pages: batch });
      return { id, name: row.name, facts };
    };
    return Promise.all(args.accountIds.map((id) => one(id).catch((error): BasicsRead => {
      console.warn(`basics: ${id} failed: ${error instanceof Error ? error.message.slice(0, 200) : error}`);
      return { id, name: "", facts: [], failed: true };
    })));
  },
});

/** Write the values the person (or their agent) checked and kept from `read`, each with its sentence. A field someone filled meanwhile keeps theirs. */
export const save = action({
  args: { accounts: v.array(v.object({
    id: v.string(),
    facts: v.array(v.object({
      attribute: v.union(v.literal("industry"), v.literal("country"), v.literal("employees")), value: v.union(v.string(), v.number()),
      quote: v.string(), sourceUrl: v.string(), snippet: v.optional(v.boolean()),
    })),
  })) },
  handler: async (ctx, args): Promise<{ saved: number; kept: number }> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    if (args.accounts.length > RESEARCH_CONCURRENCY) throw new ConvexError(`Save at most ${RESEARCH_CONCURRENCY} companies at a time`);
    let saved = 0, kept = 0;
    for (const { id, facts } of args.accounts) {
      for (const fact of facts) {
        try {
          await editRecord(ctx, caller, { object: "account", id, patch: { [fact.attribute]: fact.value }, evidence: evidenceText(fact), expect: { [fact.attribute]: null }, idempotencyKey: `basics:${crypto.randomUUID()}` }, "edit");
          saved += 1;
        } catch (error) {
          if (!(error instanceof EditConflictError)) throw error;
          kept += 1;
        }
      }
    }
    // Once for all of them, so the page's next read sees the accounts refitted. The writes stand if the wait fails.
    if (saved) await waitForProjector(ctx, callerClient(ctx, caller), caller.orgId).catch((error) => console.warn(`basics: projector wait failed: ${error instanceof Error ? error.message.slice(0, 200) : error}`));
    return { saved, kept };
  },
});
