"use node";
/**
 * Questions to ask in a meeting, on the ChatGPT or Claude plan, or the own AI key, of whoever presses for them. They come from what the
 * brief shows that person (meetingBrief.ts), the recorded words that may go to their plan, and their company's
 * homepage, and each says which. Nothing is saved: the person adds the ones they want to the meeting's notes.
 */
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { home } from "./emailDraftActions";
import { dayIn } from "./lib/email/draft";
import { pressProblem, requireClickLlm } from "./lib/llmResolver";
import { pressArgs } from "./lib/press";
import { QUESTIONS_SCHEMA, QUESTIONS_TOOL, questionsFrom, questionsPrompt, sourcesFor, type SuggestedQuestion } from "./lib/meetingQuestions";
import { twinFetch } from "./lib/twins";
import { gatherBrief, wordsOn } from "./meetingBrief";
import { requireCaller } from "./records";
import { withDeadline } from "./lib/deadline";

const SUGGEST_MS = 120_000;

export const questions = action({
  /** `timeZone`: the caller's (IANA), for the days the sources are dated by; UTC without it. */
  args: { meetingId: v.string(), ...pressArgs, timeZone: v.optional(v.string()) },
  handler: async (ctx, { meetingId, timeZone, ...press }): Promise<SuggestedQuestion[]> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    const userId = caller.userId as Id<"users">, orgId = caller.orgId as Id<"organizations">;
    const llm = await requireClickLlm(ctx, userId, press, "suggest questions");
    const [gathered, seller] = await Promise.all([gatherBrief(ctx, caller, meetingId), ctx.runQuery(internal.icpSuggestions.sellerOf, { userId, orgId })]);
    if (!gathered) throw new ConvexError("Meeting not found");
    const { brief: { meeting, person, company, deals }, entries } = gathered;
    const spoken = new Map((await wordsOn(ctx, caller, entries, true)).map((w) => [w.meetingId, w.text]));
    const facts = [
      ...deals.map((d) => ({ label: `Deal: ${d.name}`, words: [d.stage && `Stage: ${d.stage}.`, d.closeDate && `Expected to close: ${d.closeDate}.`, d.nextStep && `Next step: ${d.nextStep}`].filter(Boolean).join(" ") })),
      ...(company ? [{ label: `Company: ${company.name}`, words: [company.description, company.industry && `Industry: ${company.industry}.`, company.employees !== null && `Employees: ${company.employees}.`].filter(Boolean).join(" ") }] : []),
    ].filter((f) => f.words);
    return withDeadline(SUGGEST_MS, async (signal) => {
      const sources = sourcesFor(entries, spoken, facts, await home(company?.domain, signal));
      if (!sources.length) throw new ConvexError("Canon has nothing on them yet to suggest questions from.");
      const raw = await forcedToolCall(questionsPrompt({
        caller: caller.name ?? null, seller: seller?.name ?? "our company", person: person && [person.name, person.title].filter(Boolean).join(", "), company: company?.name ?? null, customer: company?.customer === true,
        now: Date.now(), toRaise: meeting.notes, sources, day: dayIn(timeZone),
      }), QUESTIONS_TOOL, QUESTIONS_SCHEMA, llm.model ?? DEFAULT_MODELS[llm.provider], { ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal }) })
        .catch((error) => { throw pressProblem(error) ?? error; });
      return questionsFrom(raw, sources);
    });
  },
});
