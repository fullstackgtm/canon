"use node";
/**
 * Draft an email or a LinkedIn note to a person, on the ChatGPT or Claude plan of whoever asks: the first one, from their record, the ICP's
 * point of view and the two companies' homepages, or the answer to a reply of theirs, from that conversation. Nothing is
 * saved or sent: the text goes back to the page to edit, copy, send, open in the person's own mail program or paste
 * on LinkedIn.
 */
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { callerClient, requireCaller } from "./records";
import { fetchPage, withDeadline } from "./researchAgentActions";
import { ANSWER_SCHEMA, ANSWER_TOOL, answerPrompt, FIRST_EMAIL_SCHEMA, FIRST_EMAIL_TOOL, firstEmailPrompt } from "./lib/email/draft";
import { answerSubject } from "./lib/email/replies";
import { claudeProblem, planName, requireClickLlm } from "./lib/llmResolver";
import { locateQuote } from "./lib/research/agentLoop";
import { cleanDraft } from "./lib/plays/drafts";
import { normalizeDomain } from "./lib/recordClient";
import { twinFetch } from "./lib/twins";

const DRAFT_MS = 120_000;

const args = { contactId: v.string(), useClaude: v.optional(v.literal(true)) };

/** Who writes to whom, and the caller's plan to write it on. */
async function draftFor(ctx: ActionCtx, { contactId, useClaude }: { contactId: string; useClaude?: true }, channel: "email" | "linkedin" = "email") {
  await requireWritableAgent(ctx);
  const caller = await requireCaller(ctx);
  const userId = caller.userId as Id<"users">;
  const client = callerClient(ctx, caller);
  const contact = await client.getContact(caller.orgId, contactId);
  if (!contact) throw new ConvexError("Contact not found");
  const llm = await requireClickLlm(ctx, userId, useClaude, channel === "linkedin" ? "draft a LinkedIn note" : "draft an email");
  const [account, seller] = await Promise.all([
    contact.accountId ? client.get(caller.orgId, contact.accountId).then((r) => r?.account ?? null) : null,
    ctx.runQuery(internal.icpSuggestions.sellerOf, { userId, orgId: caller.orgId as Id<"organizations"> }),
  ]);
  return {
    caller, account,
    about: {
      sender: caller.name ?? null, seller: { name: seller?.name ?? "our company", domain: seller?.domain ?? null },
      person: { name: contact.fullName || "them", title: contact.title ?? null }, company: account?.name ?? null, customer: account?.isCustomer === true,
    },
    write: async (signal: AbortSignal, prompt: string, tool: string, schema: object) => {
      const raw = await forcedToolCall(prompt, tool, schema, llm.model ?? DEFAULT_MODELS[llm.provider], {
        ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal }),
      }).catch((error) => { throw claudeProblem(error) ?? error; });
      const draft = cleanDraft(channel, raw);
      if (!draft) throw new ConvexError(`${planName(llm)} returned no message. Try again.`);
      return { draft, raw };
    },
  };
}

const home = (domain: string | null | undefined, signal: AbortSignal) => (domain ? fetchPage(`https://${normalizeDomain(domain)}/`, signal).catch(() => null) : null);

export const firstEmail = action({
  args: { ...args, channel: v.optional(v.literal("linkedin")) },
  handler: async (ctx, { channel, ...args }): Promise<{ subject: string; body: string; read: string | null; quote: string | null }> => {
    const { caller, account, about, write } = await draftFor(ctx, args, channel);
    const icps = await ctx.runQuery(internal.icps.pointsOfView, { orgId: caller.orgId as Id<"organizations"> });
    const icp = icps.find((i) => i.isDefault) ?? null;
    return withDeadline(DRAFT_MS, async (signal) => {
      const [theirs, ours] = await Promise.all([home(account?.domain, signal), home(about.seller.domain, signal)]);
      const { draft, raw } = await write(signal, firstEmailPrompt({ ...about, pointOfView: icp?.pointOfView ?? null, offer: icp?.offer ?? null, theirs, ours }, channel), FIRST_EMAIL_TOOL, FIRST_EMAIL_SCHEMA);
      // Shown beside the draft, so its claim about them can be checked without opening their site.
      const quote = String((raw as { quote?: unknown } | null)?.quote ?? "").trim();
      return { subject: draft.subject ?? "", body: draft.body, quote: theirs && locateQuote(quote, [theirs]) ? quote : null, read: theirs ? normalizeDomain(account!.domain!) : null };
    });
  },
});

/** The answer to the reply from this person that waits for the caller, from the conversation in the caller's own inbox. */
export const answer = action({
  /** `theirs`: what they wrote, as the caller pasted it, for a mailbox whose messages Canon doesn't read. */
  args: { ...args, theirs: v.optional(v.string()) },
  handler: async (ctx, { theirs, ...args }): Promise<{ subject: string; body: string } | { needsTheirs: true }> => {
    const { about, write } = await draftFor(ctx, args);
    const reply = await ctx.runQuery(internal.buyerReplies.toAnswer, { contactId: args.contactId });
    if (!reply) throw new ConvexError("No reply from this person waits for your answer.");
    if (!reply.messages.some((m) => m.direction === "them" && m.text.trim())) {
      if (!theirs?.trim()) return { needsTheirs: true };
      reply.messages = [...reply.messages.filter((m) => m.text.trim()), { from: about.person.name, direction: "them", text: theirs.trim().slice(0, 3_000) }];
    }
    return withDeadline(DRAFT_MS, async (signal) => {
      const { draft } = await write(signal, answerPrompt({ ...about, ...reply, ours: await home(about.seller.domain, signal) }), ANSWER_TOOL, ANSWER_SCHEMA);
      return { subject: answerSubject(reply.subject), body: draft.body };
    });
  },
});
