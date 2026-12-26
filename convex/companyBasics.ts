"use node";
/**
 * Read the industry, country and employee count an ICP ranks accounts on from each company's public pages, on the
 * ChatGPT or Claude plan, or the own AI key, of the person who asked (lib/research/companyBasics.ts). Only ChatGPT can also search the web. It is what an install with no data provider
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
import { withDeadline } from "./lib/deadline";
import { fetchPage } from "./researchAgentActions";
import { may, mayWriteField } from "./lib/access";
import { EditConflictError } from "./lib/canon/partyLedger";
import { pressStopped, requireClickLlm } from "./lib/llmResolver";
import { pressArgs } from "./lib/press";
import { moduleErrorMessage } from "./lib/modules/revision";
import { normalizeDomain } from "./lib/recordClient";
import { ACCOUNT_MS, evidenceText, RESEARCH_CONCURRENCY, saveBatches } from "./lib/research/agentLoop";
import { checkedBasics, factOf, readCompanyBasics, type Basic, type BasicFact } from "./lib/research/companyBasics";
import { makeWebSearch } from "./lib/research/webSearch";
import { twinFetch } from "./lib/twins";

export type RejectedFact = { id: string; name: string; attribute?: Basic; reason: string };
export type BasicsRead = { id: string; name: string; facts: BasicFact[]; failed?: true };

/** Read a few companies at once (at most RESEARCH_CONCURRENCY, or one on Claude, which answers a person one call at a time); the page calls it again for the next ones. */
export const read = action({
  args: { accountIds: v.array(v.string()), ...pressArgs },
  handler: async (ctx, args): Promise<BasicsRead[]> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    if (!may(caller.access, "account", "edit")) throw new ConvexError("Your role cannot edit companies");
    if (args.accountIds.length > (args.useClaude ? 1 : RESEARCH_CONCURRENCY)) throw new ConvexError(args.useClaude ? "Claude reads one company at a time" : `Read at most ${RESEARCH_CONCURRENCY} companies at a time`);
    const orgId = caller.orgId as Id<"organizations">;
    const llm = await requireClickLlm(ctx, caller.userId as Id<"users">, args, "read company websites");
    const model = llm.model ?? DEFAULT_MODELS[llm.provider];
    const client = callerClient(ctx, caller);
    const checked = checkedBasics(await ctx.runQuery(internal.icps.specsForOrg, { orgId })).filter((key) => mayWriteField(caller.access, "account", key));

    const one = async (id: string): Promise<BasicsRead> => {
      const row = (await client.get(caller.orgId, id))?.account;
      const wanted = row ? checked.filter((key) => row[key] === undefined || row[key] === null || row[key] === "") : [];
      if (!row?.domain || !wanted.length) return { id, name: row?.name ?? "", facts: [] };
      const { facts, pages } = await withDeadline(ACCOUNT_MS, (signal) => {
        const fetchImpl: typeof fetch = (input, init) => twinFetch(input, { ...init, signal });
        return readCompanyBasics({ name: row.name, domain: normalizeDomain(row.domain) }, wanted, {
          fetchPage: (url) => fetchPage(url, signal), signal,
          call: (prompt, tool, schema) => forcedToolCall(prompt, tool, schema, model, { ...llm, fetchImpl }),
          search: makeWebSearch({ fetchPage: (url) => fetchPage(url, signal), ...(llm.provider === "chatgpt" && { chatgpt: (q: string) => chatgptWebSearch(q, model, { ...llm, signal, fetchImpl }) }) }),
        });
      });
      for (const batch of saveBatches(pages)) await ctx.runMutation(internal.researchAgents.savePages, { orgId, pages: batch });
      return { id, name: row.name, facts };
    };
    return Promise.all(args.accountIds.map((id) => one(id).catch((error): BasicsRead => {
      const stopped = pressStopped(error);
      if (stopped) throw stopped;
      console.warn(`basics: ${id} failed: ${error instanceof Error ? error.message.slice(0, 200) : error}`);
      return { id, name: "", facts: [], failed: true };
    })));
  },
});

/**
 * Write the values the person (or their agent) checked and kept from `read`, each with its sentence. The sentence is
 * looked up again in the page `read` saved, so no other text can be passed off as what a website says; whether it means the
 * value stays theirs to judge. A field someone filled meanwhile keeps theirs, and one that can't be written comes back in
 * `rejected` without stopping the others.
 */
export const save = action({
  args: { accounts: v.array(v.object({
    id: v.string(),
    facts: v.array(v.object({
      attribute: v.union(v.literal("industry"), v.literal("country"), v.literal("employees")), value: v.union(v.string(), v.number()),
      quote: v.string(), sourceUrl: v.string(), snippet: v.optional(v.boolean()),
    })),
  })) },
  handler: async (ctx, args): Promise<{ saved: number; kept: number; rejected: RejectedFact[] }> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    if (!may(caller.access, "account", "edit")) throw new ConvexError("Your role cannot edit companies");
    if (args.accounts.length > RESEARCH_CONCURRENCY) throw new ConvexError(`Save at most ${RESEARCH_CONCURRENCY} companies at a time`);
    const orgId = caller.orgId as Id<"organizations">;
    const client = callerClient(ctx, caller);
    let saved = 0, kept = 0;
    const rejected: RejectedFact[] = [];
    for (const { id, facts } of args.accounts) {
      const row = await client.get(caller.orgId, id).then((r) => r?.account, moduleErrorMessage);
      if (typeof row === "string" || !row?.domain) {
        rejected.push({ id, name: typeof row === "string" ? "" : row?.name ?? "", reason: typeof row === "string" ? row : row ? "It has no website." : "Company not found." });
        continue;
      }
      const company = { name: row.name, domain: normalizeDomain(row.domain) };
      for (const given of facts) {
        try {
          const page = await ctx.runQuery(internal.researchAgents.savedPage, { orgId, url: given.sourceUrl });
          const fact = page && factOf(given.attribute, { answer: given.value, quote: given.quote, sourceUrl: page.url }, [{ url: page.url, text: page.text, links: [], ...(given.snippet ? { snippet: true } : {}) }], company);
          if (!fact) throw new ConvexError("The page Canon read doesn't have this sentence with this value. Read the website again.");
          await editRecord(ctx, caller, { object: "account", id, patch: { [fact.attribute]: fact.value }, evidence: evidenceText(fact), expect: { [fact.attribute]: null }, idempotencyKey: `basics:${crypto.randomUUID()}` }, "edit");
          saved += 1;
        } catch (error) {
          if (error instanceof EditConflictError) kept += 1;
          else rejected.push({ id, name: row.name, attribute: given.attribute, reason: moduleErrorMessage(error) });
        }
      }
    }
    // Once for all of them, so the page's next read sees the accounts refitted. The writes stand if the wait fails.
    if (saved) await waitForProjector(ctx, client, caller.orgId).catch((error) => console.warn(`basics: projector wait failed: ${error instanceof Error ? error.message.slice(0, 200) : error}`));
    return { saved, kept, rejected };
  },
});
