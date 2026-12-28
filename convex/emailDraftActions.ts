"use node";
/**
 * Draft an email, a LinkedIn note or a text to a person, on the ChatGPT or Claude plan, or the own AI key, of whoever asks. What happened with them
 * decides which one (lib/email/history.ts): a first one, a recap of the call or meeting, a second one after silence, the
 * answer to their website enquiry, or the next one. `answer` writes the answer to a reply that waits. Each is written
 * from what Canon holds of them that the person asking may see, and says which entries it used. Nothing is saved or
 * sent: the text goes back to the page to edit, copy, send, open in the person's own mail program, paste on LinkedIn or open in their messages app.
 */
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { callerClient, requireCaller } from "./records";
import { withDeadline } from "./lib/deadline";
import { fetchPage } from "./researchAgentActions";
import { buyerHistory } from "./emailHistory";
import { ANSWER_SCHEMA, ANSWER_TOOL, answerPrompt, dayIn, MESSAGE_SCHEMA, MESSAGE_TOOL, messagePrompt } from "./lib/email/draft";
import { LANGUAGE_NAME, LANGUAGES } from "./lib/email/languageNames";
import { capHistory, draftKindOf, languageToWrite, sourceOf, sourcesOf, type DraftKind, type DraftSource, type HistoryEntry } from "./lib/email/history";
import { answerSubject, threadSubject } from "./lib/email/replies";
import { planName, pressProblem, requireClickLlm } from "./lib/llmResolver";
import { pressArgs, type Press } from "./lib/press";
import { locateQuote } from "./lib/research/agentLoop";
import type { WriteBy } from "./lib/contactRules";
import { cleanDraft } from "./lib/plays/drafts";
import { normalizeDomain } from "./lib/recordClient";
import { twinFetch } from "./lib/twins";

const DRAFT_MS = 120_000;

const args = {
  contactId: v.string(), ...pressArgs,
  /** The deal it is written on, whose calls, meetings and next step it then reads too. */
  dealId: v.optional(v.string()),
  /** The caller's time zone (IANA), for the days the draft names; UTC without it. */
  timeZone: v.optional(v.string()),
  /** The language to write in ("de"), where the caller chose one; else the one the buyer last wrote in. */
  language: v.optional(v.string()),
};
const asked = (language: string | undefined) => {
  if (language !== undefined && !Object.hasOwn(LANGUAGE_NAME, language)) throw new ConvexError(`Canon doesn’t know the language “${language}”. Use one of ${LANGUAGES.join(", ")}.`);
  return language;
};

/** Who writes to whom, and the caller's plan or key to write it on. */
async function draftFor(ctx: ActionCtx, { contactId, ...press }: { contactId: string } & Press, channel: WriteBy = "email") {
  await requireWritableAgent(ctx);
  const caller = await requireCaller(ctx);
  const userId = caller.userId as Id<"users">;
  const client = callerClient(ctx, caller);
  const contact = await client.getContact(caller.orgId, contactId);
  if (!contact) throw new ConvexError("Contact not found");
  const llm = await requireClickLlm(ctx, userId, press, { email: "draft an email", linkedin: "draft a LinkedIn note", text: "draft a text" }[channel]);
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
      }).catch((error) => { throw pressProblem(error) ?? error; });
      const draft = cleanDraft(channel, raw);
      if (!draft) throw new ConvexError(`${planName(llm)} returned no message. Try again.`);
      return { draft, raw };
    },
  };
}

export const home = (domain: string | null | undefined, signal: AbortSignal) => (domain ? fetchPage(`https://${normalizeDomain(domain)}/`, signal).catch(() => null) : null);

/** `language`: the one it was written in, null when Canon left matching the buyer's to the model. */
type Drafted = { subject: string; body: string; kind: DraftKind; language: string | null; sources: DraftSource[] };

/** The message that fits now. It is named for the first one, which it began with; `kind` says which it wrote. */
export const firstEmail = action({
  /** `about`: the call or meeting to follow up on. Without it the message is about what happened last. */
  args: { ...args, channel: v.optional(v.union(v.literal("linkedin"), v.literal("text"))), about: v.optional(v.string()) },
  handler: async (ctx, { channel, about: written, dealId, timeZone, language: chosen, ...args }): Promise<Drafted & { read: string | null; quote: string | null }> => {
    const want = asked(chosen);
    const { caller, account, about, write } = await draftFor(ctx, args, channel);
    const now = Date.now();
    const [icps, history] = await Promise.all([
      ctx.runQuery(internal.icps.pointsOfView, { orgId: caller.orgId as Id<"organizations"> }),
      buyerHistory(ctx, caller, { contactId: args.contactId, dealId, about: written }, now),
    ]);
    const icp = icps.find((i) => i.isDefault) ?? null;
    const { kind, anchor } = draftKindOf(history.entries, now, written);
    const language = want ?? languageToWrite(history.entries);
    const { entries, anchorAt } = capHistory(history.entries, anchor);
    return withDeadline(DRAFT_MS, async (signal) => {
      // Their site helps where the message has to bring something of its own.
      const [theirs, ours] = await Promise.all([kind === "first" || kind === "again" ? home(account?.domain, signal) : null, home(about.seller.domain, signal)]);
      const { draft, raw } = await write(signal, messagePrompt({
        ...about, language, kind, anchor: anchorAt, held: { entries, deals: history.deals, now, day: dayIn(timeZone) }, pointOfView: icp?.pointOfView ?? null, offer: icp?.offer ?? null, theirs, ours,
      }, channel), MESSAGE_TOOL, MESSAGE_SCHEMA);
      // Shown beside the draft, so its claim about them can be checked without opening their site.
      const quote = String((raw as { quote?: unknown } | null)?.quote ?? "").trim();
      return {
        // The caller's second email stays in the first one's thread, and an answer under what it answers.
        subject: channel ? "" : ((kind === "again" && anchor?.mine) || kind === "enquiry") && anchor?.subject ? answerSubject(anchor.subject) : draft.subject ?? "",
        body: draft.body, kind, language, sources: sourcesOf(raw, entries, anchorAt),
        quote: theirs && locateQuote(quote, [theirs]) ? quote : null, read: theirs ? normalizeDomain(account!.domain!) : null,
      };
    });
  },
});

/** The email of the caller's that a reply answers, where the mailbox's own messages aren't read: the last one under that subject from that mailbox before the reply came. One that names no mailbox (sent by hand elsewhere) counts only when none does. */
const answered = (entries: readonly HistoryEntry[], reply: { subject: string; receivedAt: number; inbox: string }) => {
  const sent = entries.filter((e) => e.kind === "email" && e.mine && e.at <= reply.receivedAt && e.subject !== undefined && threadSubject(e.subject) === threadSubject(reply.subject)).sort((a, b) => b.at - a.at);
  const email = sent.find((e) => e.from === reply.inbox.toLowerCase()) ?? sent.find((e) => !e.from);
  return email?.words ? email : undefined;
};

/** The answer to the reply from this person that waits for the caller, from the conversation in the caller's own inbox. */
export const answer = action({
  /** `theirs`: what they wrote, as the caller pasted it, for a mailbox whose messages Canon doesn't read. */
  args: { ...args, theirs: v.optional(v.string()), /** The email `theirs` is from, for one in a thread the caller picked (emailThreads.ts) and not the reply that waits. */ to: v.optional(v.object({ subject: v.string(), inbox: v.string(), receivedAt: v.number() })) },
  handler: async (ctx, { theirs, to, dealId, timeZone, language: chosen, ...args }): Promise<Drafted | { needsTheirs: true }> => {
    const want = asked(chosen);
    const { caller, about, write } = await draftFor(ctx, args);
    const reply = to ? { ...to, messages: [] as Array<{ from: string; direction: "us" | "them"; text: string }> } : await ctx.runQuery(internal.buyerReplies.toAnswer, { contactId: args.contactId });
    if (!reply) throw new ConvexError("No reply from this person waits for your answer.");
    const read = reply.messages.some((m) => m.direction === "them" && m.text.trim());
    if (!read && !theirs?.trim()) return { needsTheirs: true };
    const now = Date.now();
    const history = await buyerHistory(ctx, caller, { contactId: args.contactId, dealId }, now);
    let ours: HistoryEntry | undefined;
    if (!read) {
      const kept = reply.messages.filter((m) => m.text.trim());
      ours = kept.length ? undefined : answered(history.entries, reply);
      reply.messages = [...(ours ? [{ from: about.sender ?? "", direction: "us" as const, text: ours.words }] : kept), { from: about.person.name, direction: "them", text: theirs!.trim().slice(0, 3_000) }];
    }
    const said = reply.messages.filter((m) => m.direction === "them" && m.text.trim()).at(-1)!.text.trim();
    const language = want ?? languageToWrite(history.entries, { words: said });
    const conversation = [sourceOf({ kind: "email", at: reply.receivedAt, label: `Their reply: ${reply.subject}`, words: said, direction: "in" }), ...(ours ? [sourceOf(ours)] : [])];
    // The emails are the conversation itself.
    const { entries, anchorAt } = capHistory(history.entries.filter((e) => e.kind !== "email"), null);
    return withDeadline(DRAFT_MS, async (signal) => {
      const { draft, raw } = await write(signal, answerPrompt({ ...about, ...reply, language, held: { entries, deals: history.deals, now, day: dayIn(timeZone) }, ours: await home(about.seller.domain, signal) }), ANSWER_TOOL, ANSWER_SCHEMA);
      return { subject: answerSubject(reply.subject), body: draft.body, kind: "answer", language, sources: [...conversation, ...sourcesOf(raw, entries, anchorAt)] };
    });
  },
});
