/** Canonical org suppressions. Public administration derives the workspace and requires an actual admin. */
import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { agentClientOf, requireUser } from "./lib";
import { can, refusal } from "./lib/capabilities";
import { rowsById } from "./associations";
import { desk, identifiersOf, inFull, leftAlone } from "./lib/contactRules";
import { splitExtension } from "./lib/dialer/telnyx";
import { publicIdentifierOf } from "./lib/linkedin/cadence";
import { hiddenFields, may } from "./lib/access";
import { countryOfWorkspace } from "./lib/region";
import { countryCalled, textNumber } from "./lib/textNumbers";
import { accessFor } from "./permissions";
import { callerClient, clientFor, requireCaller, type ActionCaller } from "./records";
import { finishReply, noticesFrom, saysStop } from "./lib/buyerReplies";
import { bareMessageId } from "./lib/email/messageIds";
import { channelOf, IDENTIFIER_KINDS, normalizeSuppression, SUPPRESSION_CHANNELS, SUPPRESSION_PURPOSES, SUPPRESSION_SOURCES, type SuppressionChannel, type SuppressionIdentifiers, type SuppressionSource } from "./lib/suppressions/domain";
import { callerOutreachPurpose, heldRows, liftHold, liftPerson, migrateDncRow, namesOf, recordPerson, rulesOn, setSuppression, suppressionFor, suppressionRow } from "./lib/suppressions/store";

const kindV = v.union(...IDENTIFIER_KINDS.map((x) => v.literal(x)));
const channelV = v.union(...SUPPRESSION_CHANNELS.map((x) => v.literal(x)));
const sourceV = v.union(...SUPPRESSION_SOURCES.map((x) => v.literal(x)));
export const purposeV = v.union(...SUPPRESSION_PURPOSES.map((x) => v.literal(x)));
export const identifiersV = v.object({ email: v.optional(v.string()), phone: v.optional(v.string()), linkedinUrl: v.optional(v.string()), contactId: v.optional(v.string()) });

async function admin(ctx: QueryCtx | MutationCtx) {
  const user = await requireUser(ctx);
  const access = await accessFor(ctx, user);
  if (!can(user, "suppressions.manage") || access.preview) throw new ConvexError(refusal("suppressions.manage"));
  return user;
}

export const list = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, a) => {
    const user = await admin(ctx);
    const { numItems } = a.paginationOpts;
    if (numItems < 1 || numItems > 100) throw new ConvexError("Read 1 to 100 suppressions per page.");
    const raw = a.paginationOpts.cursor;
    const legacy = raw?.startsWith("legacy:") ?? false;
    if (raw && !legacy && !raw.startsWith("canonical:")) throw new ConvexError("Invalid suppression page.");
    const cursor = raw ? raw.slice(raw.indexOf(":") + 1) || null : null;
    if (!legacy) {
      const page = await ctx.db.query("suppressions").withIndex("by_orgId_and_updatedAt", (q) => q.eq("orgId", user.orgId)).order("desc").paginate({ numItems, cursor });
      return { ...page, isDone: false, continueCursor: page.isDone ? "legacy:" : `canonical:${page.continueCursor}` };
    }
    // Compatibility rows appear in the same admin list, after canonical rows. At most one bounded legacy page per request.
    const page = await ctx.db.query("dialerDoNotCall").withIndex("by_orgId_and_number", (q) => q.eq("orgId", user.orgId)).paginate({ numItems, cursor });
    const rows = [];
    for (const row of page.page) {
      const value = normalizeSuppression("phone", row.number);
      if (!value || await suppressionRow(ctx, user.orgId, "phone", value, "dnc")) continue;
      rows.push({ ...row, kind: "phone" as const, value, source: "dnc" as const, state: "active" as const, updatedAt: row.addedAt });
    }
    return { ...page, page: rows, continueCursor: `legacy:${page.continueCursor}` };
  },
});

export const add = mutation({
  args: { kind: kindV, value: v.string(), source: sourceV, reason: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await admin(ctx);
    return setSuppression(ctx, { ...a, orgId: user.orgId, actor: user._id, state: "active" });
  },
});

export const lift = mutation({
  args: { id: v.union(v.id("suppressions"), v.id("dialerDoNotCall")), reason: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await admin(ctx);
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can lift a do-not-contact rule.");
    const row = await ctx.db.get(a.id);
    if (!row || row.orgId !== user.orgId) throw new ConvexError("Suppression not found in this workspace.");
    const identity = "number" in row ? { kind: "phone" as const, value: row.number, source: "dnc" as const } : { kind: row.kind, value: row.value, source: row.source };
    await setSuppression(ctx, { orgId: user.orgId, actor: user._id, ...identity, state: "lifted", reason: a.reason });
  },
});

/** `why`: what stands in the way, such as unsubscribe or reply. A barred address or number is left out. */
type Way = { to: string | null; may: "open" | "person" | "barred" | "none"; why?: SuppressionSource[] };
/**
 * A text or a WhatsApp message from the caller's own phone. `to`: their full number, with its country. Null with a
 * `problem`: `country`, when nothing says which country it is in, `line` for one that rings at a desk or takes calls
 * only, and `company` for their company's own.
 */
export type TextWay = Way & { problem?: "country" | "line" | "company" };
/**
 * Whether the caller may email, call, text or write on LinkedIn to a person they see, asked before anyone writes or dials. A send or a call from
 * Canon checks it again; one from their own mail program, phone or LinkedIn is checked nowhere else. `person`: they may decide
 * to, and an agent may not do it for them. Neither LinkedIn nor a text is a way round a list they are on under an address or number: whoever
 * asked not to be called is not texted either. `none`: there is no address, number or profile they can see.
 */
export const mayContact = action({
  args: { contactId: v.string(), /** Where a person says their number is, by its two letters, when Canon can't tell. */ country: v.optional(v.string()) },
  handler: async (ctx, { contactId, country }): Promise<{ email: Way; phone: Way; linkedin: Way; text: TextWay }> => {
    const caller = await requireCaller(ctx, { read: true });
    // Everything on file, also what the caller's role hides: it only decides, and is never returned.
    const [contact, onFile] = await Promise.all([callerClient(ctx, caller).getContact(caller.orgId, contactId), rowOnFile(ctx, caller.orgId, contactId)]);
    if (!contact) throw new ConvexError("Contact not found");
    const [email, phone, linkedin] = [contact.email?.trim() || null, contact.phone?.trim() || null, publicIdentifierOf(contact.linkedinUrl) ? contact.linkedinUrl!.trim() : null];
    const identifiers = [{ contactId, ...(email && { email }), ...(phone && { phone: splitExtension(phone).main }), ...(linkedin && { linkedinUrl: linkedin }) },
      ...(linkedin || phone ? [{ contactId, ...identifiersOf(onFile?.values) }] : [])];
    const check = (purpose: "manual_action" | "automated_outreach", identifiers: SuppressionIdentifiers[]) => ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId: caller.orgId as Id<"organizations">, purpose, identifiers });
    const both = (of: SuppressionIdentifiers[]) => Promise.all([check("manual_action", of), check("automated_outreach", of)]);
    const [[[byHand, allByHand], [byAgent, allByAgent]], number] = await Promise.all([both(identifiers), phone ? textedAt(ctx, caller, phone, { onFile: onFile?.accountId ?? null, seen: contact.accountId ?? null }, country) : null]);
    // A do-not-call list may hold the number in full, which the one on their record doesn't show.
    const full = number?.to && phone && inFull(phone, number.country) ? await both([{ phone: number.to }]) : null;
    const sources = (reasons: ReadonlyArray<{ code: string }>) => reasons.map((r) => r.code.slice("suppression.".length) as SuppressionSource);
    const way = (to: string | null, channel: "email" | "voice" | "linkedin"): Way => {
      if (!to) return { to, may: "none" };
      const reasons = byAgent![channel].reasons;
      if (!reasons.length) return { to, may: "open" };
      const barred = byHand![channel].blocked;
      return { to: barred ? null : to, may: barred ? "barred" : "person", why: sources(reasons) };
    };
    const elsewhere = !allByHand ? null : leftAlone(allByHand) ? "barred" : leftAlone(allByAgent!) ? "person" : null;
    const why = elsewhere ? [...new Set(sources(Object.values(allByAgent!).flatMap((c) => c.reasons)))].filter((source) => source !== "bounce") : [];
    const profile = way(linkedin, "linkedin");
    const [listed, listedForAgent] = full ? [full[0][0]!, full[1][0]!] : [null, null];
    const texts = elsewhere === "barred" || (listed && leftAlone(listed)) ? "barred" : elsewhere ?? (listedForAgent && leftAlone(listedForAgent) ? "person" : null);
    const textWhy = texts && [...new Set([...why, ...sources(Object.values(listedForAgent ?? {}).flatMap((c) => c.reasons))])];
    return {
      email: way(email, "email"), phone: way(phone, "voice"),
      linkedin: linkedin && profile.may !== "barred" && elsewhere ? { to: elsewhere === "barred" ? null : linkedin, may: elsewhere, why } : profile,
      text: !number ? { to: null, may: "none" } : texts === "barred" ? { to: null, may: "barred", why: textWhy! } : { to: number.to, ...(number.problem && { problem: number.problem }), ...(texts ? { may: texts, why: textWhy! } : { may: "open" }) },
    };
  },
});

/**
 * The number a text to this one goes to. Its country is what the caller says, else their company's, else, where they
 * have none on record, the workspace's. `employer`: their company as it is on file, and as the caller's role shows it.
 */
async function textedAt(ctx: ActionCtx, caller: ActionCaller, phone: string, employer: { onFile: string | null; seen: string | null }, told?: string): Promise<Pick<TextWay, "to" | "problem"> & { country: string | null }> {
  const accountId = employer.onFile;
  const orgId = caller.orgId as Id<"organizations">;
  // The company's number also where the role hides it: it only says that this one is no person's.
  const [seen, onFile, here] = await Promise.all([
    accountId && employer.seen === accountId ? rowsById(callerClient(ctx, caller), orgId, "account", [accountId]) : null,
    accountId ? rowsById(clientFor(ctx), orgId, "account", [accountId]) : null,
    ctx.runQuery(internal.suppressions.workspaceCountry, { orgId }),
  ]);
  const office = onFile?.get(accountId!)?.values.phone, company = seen?.get(accountId!)?.values, country = company?.country;
  const hides = (field: string) => !company || hiddenFields(caller.access, "account").includes(field);
  const problem = desk(phone, typeof office === "string" ? office : "");
  // Nor is a role told which number is the company's, where it can't see that one.
  if (problem) return { to: null, problem: hides("phone") ? "line" : problem, country: null };
  // One Canon can't see, or can't read, may be anywhere.
  const said = told ?? (typeof country === "string" && country.trim() ? countryCalled(country) : accountId && hides("country") ? null : here);
  const number = textNumber(phone, said);
  return "to" in number ? { ...number, country: said } : { to: null, problem: number.problem, country: said };
}

export const workspaceCountry = internalQuery({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }): Promise<string | null> => countryOfWorkspace(await ctx.db.get(orgId)),
});

const rowOnFile = async (ctx: ActionCtx, orgId: string, contactId: string) => (await rowsById(clientFor(ctx), orgId, "contact", [contactId])).get(contactId);
const valuesOf = async (ctx: ActionCtx, orgId: string, contactId: string) => (await rowOnFile(ctx, orgId, contactId))?.values;
const onFileOf = async (ctx: ActionCtx, orgId: string, contactId: string): Promise<SuppressionIdentifiers> => identifiersOf(await valuesOf(ctx, orgId, contactId));
/** Their other addresses and numbers. An email in copy to one names only the address. */
const listOf = (value: unknown) => (Array.isArray(value) ? value : [value]).flatMap((x) => (typeof x === "string" && x.trim() ? [x.trim()] : [])).slice(0, 20);

/** The caller, who may work this person: they see them, their role may change people, and they are themselves rather than previewing somebody. */
async function workingOn(ctx: ActionCtx, contactId: string) {
  const caller = await requireCaller(ctx);
  if (!may(caller.access, "contact", "edit")) throw new ConvexError("Your role can't change people. Ask someone who works with them.");
  if (!await callerClient(ctx, caller).getContact(caller.orgId, contactId)) throw new ConvexError("Contact not found");
  return { orgId: caller.orgId as Id<"organizations">, actor: caller.userId as Id<"users">, onFile: await onFileOf(ctx, caller.orgId, contactId) };
}

/**
 * Someone asked not to be contacted: hold everyone here to it, on these channels, whatever address or number they have
 * now or later. Anyone who sees the person records it, and so may their agent: not contacting someone is always allowed.
 */
export const record = action({
  args: { contactId: v.string(), channels: v.array(channelV) },
  handler: async (ctx, { contactId, channels }): Promise<null> => {
    if (!channels.length) throw new ConvexError("Say how they don't want to be contacted: email, calls and texts (voice), LinkedIn, or all three.");
    const work = await workingOn(ctx, contactId);
    const values = await valuesOf(ctx, work.orgId, contactId);
    await ctx.runMutation(internal.suppressions.saveRecord, { ...work, others: { emails: listOf(values?.additionalEmails), phones: listOf(values?.additionalPhones) }, contactId, channels: [...new Set(channels)] });
    return null;
  },
});
const personArgs = { orgId: v.id("organizations"), actor: v.id("users"), contactId: v.string(), onFile: identifiersV };
export const saveRecord = internalMutation({
  args: { ...personArgs, others: v.optional(v.object({ emails: v.array(v.string()), phones: v.array(v.string()) })), channels: v.array(channelV) },
  handler: async (ctx, a): Promise<void> => {
    await recordPerson(ctx, a);
    // Someone to be left alone altogether waits for no answer. One left alone in some ways still does, on the others too if they are held.
    if (a.channels.length < SUPPRESSION_CHANNELS.length) return;
    for (const notice of await noticesFrom(ctx, a.orgId, await namesOf(ctx, a.orgId, a.contactId) ?? [a.contactId])) await finishReply(ctx, notice, Date.now());
  },
});

/**
 * The person never asked to be left alone: Canon misread their reply. Only an unconfirmed stop goes, and only a person
 * says so. `seen`: the time of the latest stop they were shown (PersonRule.at, WaitingReply.toldAt), so one they
 * have not read yet is never cleared with it.
 */
export const release = action({
  args: { contactId: v.string(), seen: v.number() },
  handler: async (ctx, { contactId, seen }): Promise<null> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can say someone didn't ask to be left alone.");
    await ctx.runMutation(internal.suppressions.saveRelease, { ...await workingOn(ctx, contactId), contactId, seen });
    return null;
  },
});
export const saveRelease = internalMutation({
  args: { ...personArgs, seen: v.number() },
  handler: async (ctx, a): Promise<void> => {
    const held = await heldRows(ctx, { ...a, channels: SUPPRESSION_CHANNELS });
    if (held.some((r) => r.updatedAt > a.seen)) throw new ConvexError("They have asked again since. Open their page to read what holds them back now.");
    const misread = new Set(held.flatMap((r) => r.messages ?? []));
    // One from before Canon held anybody for it is on Home alone.
    const notices = (await noticesFrom(ctx, a.orgId, await namesOf(ctx, a.orgId, a.contactId) ?? [a.contactId]))
      .filter((n) => saysStop(n) && (misread.has(bareMessageId(n.reply!.messageId)) || (n.at === a.seen && n.reply!.state === "waiting")));
    if (!await liftHold(ctx, { ...a, channels: SUPPRESSION_CHANNELS }) && !notices.length) throw new ConvexError("There is no unconfirmed stop on this person. Reload to see what is recorded.");
    // Home reads their reply as any other from now on, so it can be answered.
    for (const { _id, reply } of notices) {
      const { class: _misread, ...rest } = reply!;
      await ctx.db.patch(_id, { reply: rest });
    }
  },
});

/** Let someone be contacted again after it was recorded that they may not: an admin's decision, and a person's. */
export const liftFor = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<null> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can let someone be contacted again.");
    await ctx.runMutation(internal.suppressions.saveLift, { ...await workingOn(ctx, contactId), contactId });
    return null;
  },
});
export const saveLift = internalMutation({
  args: personArgs,
  handler: async (ctx, a): Promise<void> => {
    const user = await admin(ctx);
    if (user._id !== a.actor || user.orgId !== a.orgId) throw new ConvexError(refusal("suppressions.manage"));
    if (!await liftPerson(ctx, a)) throw new ConvexError("Nothing here can be lifted from this page. Look under Do not contact in Settings.");
  },
});

/** `held`: Canon read a stop in a reply and nobody confirmed it. `recorded`: someone here said so. Both keep everyone from writing or calling. */
export type PersonRule = { state: "held" | "recorded" | "unsubscribed" | "failed"; /** Who recorded it, when that is known. */ by: string | null; /** For one held, the latest stop read. */ at: number; /** It is on their company's whole domain. */ domain?: true };
export type PersonRules = { rules: Partial<Record<SuppressionChannel, PersonRule>>; /** The caller is an admin who may let them be contacted again. */ mayLift: boolean };
const STRENGTH = ["failed", "unsubscribed", "held", "recorded"] as const;

/** What keeps the workspace from contacting this person, by channel, for the top of their page. Never the private note or the address itself. */
export const forPerson = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<PersonRules> => {
    const caller = await requireCaller(ctx, { read: true });
    if (!await callerClient(ctx, caller).getContact(caller.orgId, contactId)) throw new ConvexError("Contact not found");
    return ctx.runQuery(internal.suppressions.readFor, { orgId: caller.orgId as Id<"organizations">, contactId, onFile: await onFileOf(ctx, caller.orgId, contactId) });
  },
});
export const readFor = internalQuery({
  args: { orgId: v.id("organizations"), contactId: v.string(), onFile: identifiersV },
  handler: async (ctx, a): Promise<PersonRules> => {
    const { rows, legacy } = await rulesOn(ctx, a.orgId, a.contactId, a.onFile);
    const rules: PersonRules["rules"] = {};
    for (const row of [...rows, ...legacy.map((l) => ({ kind: "phone" as const, source: "dnc" as const, addedBy: l.addedBy, addedAt: l.addedAt }))]) {
      const channel = channelOf(row.kind);
      const state = row.source === "bounce" ? "failed" : row.source === "unsubscribe" ? "unsubscribed" : row.source === "reply" ? "held" : "recorded";
      const at = "updatedAt" in row && state === "held" ? row.updatedAt : row.addedAt;
      const had = rules[channel];
      if (had && (STRENGTH.indexOf(had.state) > STRENGTH.indexOf(state) || (had.state === state && (state === "held" ? had.at >= at : had.at <= at)))) continue;
      const by = row.addedBy ? (await ctx.db.get(row.addedBy))?.name ?? null : null;
      rules[channel] = { state, by, at, ...(row.kind === "domain" ? { domain: true } : {}) };
    }
    const user = await requireUser(ctx);
    return { rules, mayLift: can(user, "suppressions.manage") && !(await accessFor(ctx, user)).preview };
  },
});

/** Changes whenever something is recorded on this person or taken off, by anyone or by a stop in their reply, so an open page asks again. It says nothing else. */
export const changed = query({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<number> => {
    const { orgId } = await requireUser(ctx);
    const rows = await ctx.db.query("suppressions").withIndex("by_orgId_and_contactId_and_state", (q) => q.eq("orgId", orgId).eq("contactId", contactId)).take(200);
    return Math.max(0, ...rows.map((r) => r.updatedAt));
  },
});

/** The addresses among these the caller may not put in copy, as a send refuses them, for an email that leaves from their own mail program. */
export const barredCopies = query({
  args: { addresses: v.array(v.string()) },
  handler: async (ctx, { addresses }): Promise<string[]> => {
    const user = await requireUser(ctx);
    if (addresses.length > 50) throw new ConvexError("Check at most 50 addresses at once.");
    const purpose = await callerOutreachPurpose(ctx);
    const verdicts = await Promise.all(addresses.map((email) => suppressionFor(ctx, user.orgId, { email }, purpose)));
    return addresses.filter((_, i) => verdicts[i]!.email.blocked);
  },
});

/** Private identifiers only, resolved by a trusted send path or a caller-scoped record read. Never exposed as an address lookup. */
export const checkIdentifiers = internalQuery({
  args: { orgId: v.id("organizations"), identifiers: v.array(identifiersV), purpose: purposeV },
  handler: async (ctx, a) => {
    if (a.identifiers.length > 100) throw new ConvexError("Check at most 100 recipients at once.");
    return Promise.all(a.identifiers.map((ids) => suppressionFor(ctx, a.orgId, ids, a.purpose)));
  },
});

/** Operator-invoked only, one org and at most 100 legacy rows per transaction. No scheduling or cloud mutation on deploy. */
export const migrateDncPage = internalMutation({
  args: { orgId: v.id("organizations") },
  handler: async (ctx, { orgId }) => {
    if (!await ctx.db.get(orgId)) throw new ConvexError("Workspace not found.");
    const state = await ctx.db.query("suppressionMigrations").withIndex("by_orgId", (q) => q.eq("orgId", orgId)).unique();
    if (state?.complete) return { complete: true, migrated: state.migrated };
    const page = await ctx.db.query("dialerDoNotCall").withIndex("by_orgId_and_number", (q) => q.eq("orgId", orgId)).paginate({ cursor: state?.cursor ?? null, numItems: 100 });
    for (const row of page.page) await migrateDncRow(ctx, row);
    const values = { cursor: page.isDone ? null : page.continueCursor, complete: page.isDone, migrated: (state?.migrated ?? 0) + page.page.length, updatedAt: Date.now() };
    if (state) await ctx.db.patch(state._id, values);
    else await ctx.db.insert("suppressionMigrations", { orgId, ...values });
    return { complete: values.complete, migrated: values.migrated };
  },
});
