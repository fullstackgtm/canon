"use node";
/**
 * Draft the first email to a person, on the ChatGPT plan of whoever asks, from their record, the ICP's point of view and
 * the two companies' homepages. Nothing is saved or sent: the text goes back to the page to edit, copy or open in the
 * person's own mail program.
 */
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DEFAULT_MODELS, forcedToolCall } from "../engine/src/llm.ts";
import { requireWritableAgent } from "./agentIdentityData";
import { callerClient, requireCaller } from "./records";
import { fetchPage, withDeadline } from "./researchAgentActions";
import { FIRST_EMAIL_SCHEMA, FIRST_EMAIL_TOOL, firstEmailPrompt } from "./lib/email/draft";
import { resolveLlm } from "./lib/llmResolver";
import { locateQuote } from "./lib/research/agentLoop";
import { cleanDraft } from "./lib/plays/drafts";
import { normalizeDomain } from "./lib/recordClient";
import { twinFetch } from "./lib/twins";

const DRAFT_MS = 120_000;

export const firstEmail = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<{ subject: string; body: string; read: string | null; quote: string | null }> => {
    await requireWritableAgent(ctx);
    const caller = await requireCaller(ctx);
    const client = callerClient(ctx, caller);
    const contact = await client.getContact(caller.orgId, contactId);
    if (!contact) throw new ConvexError("Contact not found");
    const llm = await resolveLlm(ctx, caller.userId as Id<"users">);
    if (!llm) throw new ConvexError("Connect your ChatGPT plan in Integrations → ChatGPT to draft an email.");
    const [account, seller, icps] = await Promise.all([
      contact.accountId ? client.get(caller.orgId, contact.accountId).then((r) => r?.account ?? null) : null,
      ctx.runQuery(internal.icpSuggestions.sellerOf, { userId: caller.userId as Id<"users">, orgId: caller.orgId as Id<"organizations"> }),
      ctx.runQuery(internal.icps.pointsOfView, { orgId: caller.orgId as Id<"organizations"> }),
    ]);
    const icp = icps.find((i) => i.isDefault) ?? null;
    return withDeadline(DRAFT_MS, async (signal) => {
      const home = (domain: string | null | undefined) => (domain ? fetchPage(`https://${normalizeDomain(domain)}/`, signal).catch(() => null) : null);
      const [theirs, ours] = await Promise.all([home(account?.domain), home(seller?.domain)]);
      const raw = await forcedToolCall(firstEmailPrompt({
        sender: caller.name ?? null, seller: { name: seller?.name ?? "our company", domain: seller?.domain ?? null },
        person: { name: contact.fullName || "them", title: contact.title ?? null }, company: account?.name ?? null,
        pointOfView: icp?.pointOfView ?? null, offer: icp?.offer ?? null, theirs, ours,
      }), FIRST_EMAIL_TOOL, FIRST_EMAIL_SCHEMA, llm.model ?? DEFAULT_MODELS[llm.provider], {
        ...llm, fetchImpl: (input, init) => twinFetch(input, { ...init, signal }),
      });
      const draft = cleanDraft("email", raw);
      if (!draft) throw new ConvexError("ChatGPT returned no email. Try again.");
      // Shown beside the draft, so its claim about them can be checked without opening their site.
      const quote = String((raw as { quote?: unknown } | null)?.quote ?? "").trim();
      return { subject: draft.subject ?? "", body: draft.body, quote: theirs && locateQuote(quote, [theirs]) ? quote : null, read: theirs ? normalizeDomain(account!.domain!) : null };
    });
  },
});
