import { requireWritableAgent } from "./agentIdentityData";
import { relatedPorts } from "./lib/outbound/related";
import { relatedCondition, type RelatedCondition } from "./lib/objects/validators";
import { integrationFetch } from "./lib/integrationHttp";
/**
 * Audience actions (GT6): preview, CSV export and the push to a sequencer
 * campaign (Instantly, EmailBison or Smartlead: lib/outbound/sequencers.ts).
 * A push needs an admin or manager, and the caller names how many contacts it
 * expects to send (from the preview): if the audience has changed since, it
 * stops and asks for a new preview. The API key is read and decrypted here and
 * goes nowhere but the provider's request. `provider` defaults to Instantly,
 * the only one there was before.
 */
import { can, refusal } from "./lib/capabilities";
import { ConvexError, v } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { rehearseArg, rehearsed, trialCtx } from "./lib/rehearsal";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { callerClient, clientFor } from "./records";
import { hiddenFields, narrowsReads, type Access } from "./lib/access";
import { WRITE_CHUNK } from "./audiences";
import { accountNamesByList } from "./lib/recordClient";
import { decryptFromStorage } from "./lib/tokenHelpers";
import { listFilter } from "../modules/kernel/reportValidators";
import { AUDIENCE_MAX, csvOf, emailKey, readAll, type OutboundContact } from "./lib/outbound/audience";
import { countable, countAudience, type AudienceCount } from "./lib/outbound/count";
import { SequencerError, type SequencerCampaign, type SequencerClient } from "./lib/outbound/client";
import { previewPush, pushTo, type MemberRow, type PushPorts, type PushPreview, type PushResult } from "./lib/outbound/push";
import { normalizeInstanceUrl, SEQUENCERS, targetOf, type SequencerId } from "./lib/outbound/sequencers";
import { sequencerId } from "./audiences";
import { contactsById, customValuesOf, resolveContacts, type Resolved, type ResolvePorts } from "./lib/outbound/resolve";

export type Caller = { orgId: Id<"organizations">; userId: Id<"users">; role: string; capabilities?: readonly string[]; access: Access };

/** A person; during an admin's "view as" preview only reads (`read: true`) go through, as with records.requireCaller (CP14). */
async function requireMember(ctx: ActionCtx, opts: { read?: boolean } = {}): Promise<Caller> {
  const caller = await ctx.runQuery(internal.audiences.caller, {});
  if (!caller) throw new ConvexError("Not authenticated");
  if (caller.access.preview && !opts.read) throw new ConvexError(`You are viewing as ${caller.access.preview.asName}: changes are off until you exit the preview`);
  return caller;
}

async function requireIntegrations(ctx: ActionCtx): Promise<Caller> {
  const caller = await requireMember(ctx);
  if (!can(caller, "integrations.manage")) throw new ConvexError(refusal("integrations.manage"));
  return caller;
}

/** Whose eyes an audience is read through: a person's (CP14), or with no `access` the system's, which sees the whole workspace. */
type Reader = { orgId: Id<"organizations">; access?: Access };

const clientOf = (ctx: ActionCtx, who: Reader) => (who.access ? callerClient(ctx, { orgId: who.orgId as string, access: who.access }) : clientFor(ctx));

function peoplePorts(ctx: ActionCtx, who: Reader): ResolvePorts {
  const orgId = who.orgId;
  const client = clientOf(ctx, who);
  const ws = orgId as string;
  return {
    related: relatedPorts(client, ws, (companies, continuation) => ctx.runQuery(internal.deals.crmDealIdsOfCompanies, { orgId, access: who.access ?? null, companies, ...(continuation ? { continuation } : {}) })),
    listContacts: (req) => client.listRegister(ws, "contact", req),
    getContact: (id) => client.getContact(ws, id),
    accountNames: (ids) => accountNamesByList(client, ws, ids),
    customValues: (streamIds): Promise<Record<string, Record<string, string | number | boolean>>> => ctx.runQuery(internal.objects.customFieldValues, { orgId, streamIds, accesses: who.access ? [who.access] : [] }),
  };
}

/** The audience's people as `who` sees them. */
const contactsFor = (ctx: ActionCtx, who: Reader, filter: Parameters<typeof resolveContacts>[1], addedIds: string[] = [], related: RelatedCondition[] = []): Promise<Resolved> =>
  resolveContacts(peoplePorts(ctx, who), filter, addedIds, related);

const countOf = (contacts: readonly OutboundContact[]): AudienceCount => ({
  total: contacts.length,
  withEmail: contacts.filter((c) => emailKey(c.email)).length,
  customVariables: [...new Set(contacts.flatMap((c) => Object.keys(c.custom)))].sort(),
});

/** How many people the audience holds as `who` sees them: counted by the record service, or person by person when a condition reads other records. */
async function countFor(ctx: ActionCtx, who: Reader, audience: Pick<Doc<"audiences">, "filter" | "related">, addedIds: string[]): Promise<AudienceCount> {
  const ports = peoplePorts(ctx, who);
  if (!countable(audience.filter, audience.related)) {
    // A size needs no company names.
    const resolved = await resolveContacts({ ...ports, accountNames: async () => ({}) }, audience.filter, addedIds, audience.related);
    if (resolved.tooLarge) throw tooLarge(resolved);
    return countOf(resolved.contacts);
  }
  const client = clientOf(ctx, who);
  const customFields: string[] = await ctx.runQuery(internal.objects.contactCustomFields, { orgId: who.orgId, accesses: who.access ? [who.access] : [] });
  return countAudience({
    lists: (requests) => client.listBatch(who.orgId as string, requests.map((body) => ({ kind: "register" as const, object: "contact" as const, body }))),
    seesEmail: !who.access || !hiddenFields(who.access, "contact").includes("email"),
    customFields,
    added: async (ids) => {
      const people = [...(await contactsById(ports, ids)).values()];
      const custom = await customValuesOf(ports, people);
      return people.map((c) => ({ email: c.email, customFields: Object.keys((c.stream && custom[c.stream]) || {}) }));
    },
  }, audience.filter, addedIds);
}

const tooLarge = (r: Resolved) => new ConvexError(`This audience has ${r.total.toLocaleString("en-US")} contacts; the limit is ${AUDIENCE_MAX.toLocaleString("en-US")}. Edit its filter to narrow it.`);

/** An audience and the people added to it one at a time. A person reads only audiences they can see; the system (`{ orgId }` alone) reads any in the org. */
async function audienceOf(ctx: ActionCtx, caller: Caller | Pick<Caller, "orgId">, audienceId: Id<"audiences">): Promise<{ audience: Doc<"audiences">; added: string[] }> {
  const viewer = "userId" in caller ? { userId: caller.userId, role: caller.role, access: caller.access, ...(caller.capabilities ? { capabilities: [...caller.capabilities] } : {}) } : undefined;
  const audience: Doc<"audiences"> | null = await ctx.runQuery(internal.audiences.get, { orgId: caller.orgId, audienceId, ...(viewer ? { viewer } : {}) });
  if (!audience) throw new ConvexError("Audience not found");
  return { audience, added: await ctx.runQuery(internal.audiences.addedContactIds, { audienceId: audience._id }) };
}

/** The audience's contacts now. */
export async function audienceContacts(ctx: ActionCtx, caller: Caller | Pick<Caller, "orgId">, audienceId: Id<"audiences">): Promise<{ audience: Doc<"audiences">; contacts: OutboundContact[] }> {
  const { audience, added } = await audienceOf(ctx, caller, audienceId);
  const resolved = await contactsFor(ctx, caller, audience.filter, added, audience.related);
  if (resolved.tooLarge) throw tooLarge(resolved);
  return { audience, contacts: resolved.contacts };
}

async function sequencerFor(ctx: ActionCtx, orgId: Id<"organizations">, provider: SequencerId): Promise<SequencerClient> {
  const def = SEQUENCERS[provider];
  const stored: { accessToken: string; instanceUrl: string | null } | null = await ctx.runQuery(internal.audiences.sequencerKey, { orgId, provider });
  if (!stored) throw new ConvexError(`${def.label} is not connected. Add your ${def.keyLabel} in Integrations.`);
  return def.create({ fetchImpl: integrationFetch(ctx), apiKey: await decryptFromStorage(stored.accessToken), ...(stored.instanceUrl ? { instanceUrl: stored.instanceUrl } : {}) });
}

const campaignOrThrow = (provider: SequencerId, id: string) => {
  if (!SEQUENCERS[provider].campaignId.test(id)) throw new ConvexError(`That is not a ${SEQUENCERS[provider].label} campaign id.`);
  return id;
};

/** The provider's refusal as a message for the user; anything else is ours to raise. */
async function viaSequencer<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof SequencerError) throw new ConvexError(cause.message);
    throw cause;
  }
}

function portsFor(ctx: ActionCtx, caller: Caller, audienceId: Id<"audiences">): PushPorts {
  // One time for the whole run, so its rows read as one send in the history.
  const at = Date.now();
  return {
    suppressed: async (contacts) => {
      const blocked = new Map<string, string>();
      for (let i = 0; i < contacts.length; i += 100) {
        const chunk = contacts.slice(i, i + 100);
        const statuses = await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId: caller.orgId, identifiers: chunk.map((c) => ({ contactId: c.id, ...(c.email ? { email: c.email } : {}) })), purpose: "automated_outreach" });
        statuses.forEach((status, j) => { if (status.email.blocked) blocked.set(chunk[j].id, status.email.text!); });
      }
      return blocked;
    },
    sentEmails: async (target) => new Set(await readAll((cursor) => ctx.runQuery(internal.audiences.sentEmails, { audienceId, target, cursor }))),
    record: async (target, rows) => {
      for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
        await ctx.runMutation(internal.audiences.recordMembers, { orgId: caller.orgId, audienceId, userId: caller.userId, target, at, rows: rows.slice(i, i + WRITE_CHUNK) });
      }
    },
  };
}

/** Connect a sequencer: the key (and EmailBison's host) is checked against the live API, then stored encrypted. */
export const connectSequencer = action({
  args: { provider: sequencerId, apiKey: v.string(), instanceUrl: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const caller = await requireIntegrations(ctx);
    const def = SEQUENCERS[args.provider];
    const apiKey = args.apiKey.trim();
    if (!apiKey) throw new ConvexError(`Paste your ${def.label} ${def.keyLabel}.`);
    let instanceUrl: string | undefined;
    if (def.instanceUrl) {
      instanceUrl = normalizeInstanceUrl(args.instanceUrl ?? "") ?? undefined;
      if (!instanceUrl) throw new ConvexError(`Enter your ${def.instanceUrl.label} as an https address, like ${def.instanceUrl.placeholder}.`);
    }
    await viaSequencer(() => def.create({ fetchImpl: integrationFetch(ctx), apiKey, instanceUrl }).validate());
    await ctx.runMutation(internal.audiences.storeSequencerKey, { orgId: caller.orgId, userId: caller.userId, provider: args.provider, apiKey, ...(instanceUrl ? { instanceUrl } : {}) });
    return { ok: true };
  },
});

export const campaigns = action({
  args: { provider: v.optional(sequencerId) },
  handler: async (ctx, args): Promise<SequencerCampaign[]> => {
    const caller = await requireMember(ctx);
    const provider = args.provider ?? "instantly";
    return viaSequencer(async () => (await sequencerFor(ctx, caller.orgId, provider)).listCampaigns());
  },
});

/** Only a count of the whole workspace is kept, and "view as" and a read-only agent write nothing. */
const keepsCount = (who: Caller | Pick<Caller, "orgId">) =>
  !("access" in who) || (who.access !== undefined && !narrowsReads(who.access) && !who.access.preview && !who.access.readOnly);

/** Count the audience as `who` sees it, and keep the count as the audience's summary, which others read, when it is one to keep. */
async function countAndKeep(ctx: ActionCtx, who: Caller | Pick<Caller, "orgId">, audienceId: Id<"audiences">): Promise<AudienceCount & { computedAt: number }> {
  const computedAt = Date.now();
  const { audience, added } = await audienceOf(ctx, who, audienceId);
  const summary = { ...await countFor(ctx, who, audience, added), computedAt };
  if (keepsCount(who)) {
    await ctx.runMutation(internal.audiences.storeSummary, { orgId: who.orgId, audienceId, filter: audience.filter, related: audience.related, summary });
  }
  return summary;
}

/** Count a new or edited audience. Opening it counts it again (`preview`). */
export const refreshSummary = internalAction({
  args: { orgId: v.id("organizations"), audienceId: v.id("audiences") },
  handler: async (ctx, args): Promise<void> => {
    await countAndKeep(ctx, { orgId: args.orgId }, args.audienceId);
  },
});

/**
 * What the audience holds now, as the caller sees it, and (with a campaign) what a push to it would do. Changes no
 * record; without a campaign, a caller who sees everyone also renews the audience's kept summary.
 */
export const preview = action({
  args: { audienceId: v.id("audiences"), campaignId: v.optional(v.string()), provider: v.optional(sequencerId) },
  handler: async (ctx, args): Promise<AudienceCount & { computedAt: number; push: PushPreview | null }> => {
    const caller = await requireMember(ctx, { read: true });
    if (!args.campaignId) return { ...await countAndKeep(ctx, caller, args.audienceId), push: null };
    const provider = args.provider ?? "instantly";
    const computedAt = Date.now();
    const { contacts } = await audienceContacts(ctx, caller, args.audienceId);
    return {
      ...countOf(contacts),
      computedAt,
      push: await previewPush(provider, contacts, campaignOrThrow(provider, args.campaignId), portsFor(ctx, caller, args.audienceId)),
    };
  },
});

/** The audience as CSV, custom fields as extra columns. Records the snapshot. */
export const exportCsv = action({
  args: { audienceId: v.id("audiences") },
  handler: async (ctx, args): Promise<{ csv: string; count: number }> => {
    await requireWritableAgent(ctx);
    const caller = await requireMember(ctx, { read: true });
    const { contacts } = await audienceContacts(ctx, caller, args.audienceId);
    const rows: MemberRow[] = contacts.map((c) => ({ contactId: c.id, ...(emailKey(c.email) ? { email: emailKey(c.email) } : {}), outcome: "exported" }));
    await portsFor(ctx, caller, args.audienceId).record("csv", rows);
    return { csv: csvOf(contacts), count: contacts.length };
  },
});

export const PREVIEW_SAMPLE = 5;

/**
 * What an unsaved audience definition holds, as the caller sees it: its size, how many have an email, and a few
 * people. Two bounded reads (a page of PREVIEW_SAMPLE, and the email-filtered count), never the whole membership:
 * the Audiences page asks for one per suggestion card.
 */
export const previewDefinition = action({
  args: { filter: v.array(listFilter) },
  handler: async (ctx, args): Promise<{ total: number; withEmail: number; limit: number; sample: Array<{ id: string; fullName: string; title: string | null; company: string | null }> }> => {
    const caller = await requireMember(ctx, { read: true });
    // Always as the person: a preview never reads past what their role shows them.
    if (!caller.access) throw new ConvexError("Not authenticated");
    const client = callerClient(ctx, { orgId: caller.orgId as string, access: caller.access });
    const ws = caller.orgId as string;
    const [page, emails] = await Promise.all([
      client.listRegister(ws, "contact", { filter: args.filter, limit: PREVIEW_SAMPLE }),
      client.listRegister(ws, "contact", { filter: [...args.filter, { field: "email", op: "notEmpty" }], limit: 1 }),
    ]);
    const names = await accountNamesByList(client, ws, [...new Set(page.rows.map((r) => r.accountId).filter((id): id is string => typeof id === "string"))]);
    return {
      total: page.total,
      withEmail: emails.total,
      limit: AUDIENCE_MAX,
      sample: page.rows.map((r) => ({
        id: r.id, fullName: r.title,
        title: typeof r.values.title === "string" && r.values.title ? r.values.title : null,
        company: (r.accountId && names[r.accountId]) || null,
      })),
    };
  },
});

/** The contacts a list view's filter matches, as CSV. Nothing is recorded: an audience is what keeps a history. */
export const exportViewCsv = action({
  args: { filter: v.array(listFilter), related: v.optional(v.array(relatedCondition)) },
  handler: async (ctx, args): Promise<{ csv: string; count: number }> => {
    const caller = await requireMember(ctx, { read: true });
    const resolved = await contactsFor(ctx, caller, args.filter, [], args.related);
    if (resolved.tooLarge) throw tooLarge(resolved);
    return { csv: csvOf(resolved.contacts), count: resolved.contacts.length };
  },
});

/** Add the audience's new contacts to a sequencer campaign. Repeating it adds only contacts not yet sent there. */
export const push = action({
  args: { audienceId: v.id("audiences"), campaignId: v.string(), expectToSend: v.number(), provider: v.optional(sequencerId), ...rehearseArg },
  handler: async (real, { rehearse, ...args }): Promise<PushResult & { target: string }> => {
    const ctx = trialCtx(real, rehearse);
    await requireWritableAgent(ctx);
    const caller = await requireIntegrations(ctx);
    const provider = args.provider ?? "instantly";
    campaignOrThrow(provider, args.campaignId);
    const { contacts } = await audienceContacts(ctx, caller, args.audienceId);
    const ports = portsFor(ctx, caller, args.audienceId);
    const now = await previewPush(provider, contacts, args.campaignId, ports);
    if (now.toSend !== args.expectToSend) throw new ConvexError(`The audience changed: ${now.toSend} contacts would be sent, not ${args.expectToSend}. Preview again.`);
    const client = await sequencerFor(ctx, caller.orgId, provider);
    // The next step reaches the sequencer.
    if (rehearse) throw rehearsed();
    const result = await viaSequencer(() => pushTo({ provider, contacts, campaignId: args.campaignId, client, ports }));
    return { ...result, target: targetOf(provider, args.campaignId) };
  },
});
