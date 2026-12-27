/**
 * Add one person someone just met, from the Add box: a name is enough, with whatever else they gave. A person at a
 * known or given website goes through records.upsert, as they always did. Someone with no company, and a company known
 * only by its name, start on the ledger instead, as a file import's do: the register's own upsert needs a website.
 *
 * A person given here is a new record or one found and named beforehand, never one a write happened to join: an email any
 * record holds or held is refused, archived ones included, and so is a save the register put on someone else.
 *
 * A company's name is looked up in the whole workspace before one is made, so a second company never starts here. The
 * steps are not one transaction (the register is another store), so each is keyed by the caller's `idempotencyKey`: a
 * retry finds what the first try made.
 */
import { ConvexError, v, type ObjectType } from "convex/values";
import { action, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { peopleAt, profileUrls, registerRows } from "./addRecords";
import { settleAfterCommit } from "./associations";
import { saveParty } from "./canon";
import { canSeeRecord, hiddenFields, may, mayUpsertPeople, mayWriteField, refuseLockedWrite, requireRowAccess } from "./lib/access";
import { phoneHref, samePhone } from "./lib/dialer/telnyx";
import { normalizeDomain } from "./lib/recordClient";
import { contactExternalIds, ID } from "./lib/canon/identity";
import { sha256Hex } from "./lib/webCrypto";
import { nameKey } from "./lib/objects/duplicates";
import { IN_VALUES_MAX, type ListFilter } from "./lib/objects/listSpec";
import { allValuesOf } from "./lib/objects/registry";
import type { RecordClient } from "./lib/recordClient";
import { visibleIds } from "./lib/scopedRecordClient";
import { principalAccess } from "./permissions";
import { callerClient, clientFor, editRecord, requireCaller, upsertAs, type ActionCaller } from "./records";

/** How long a new record may take to reach the register, where its page and lists read it. */
const REGISTER_MS = 30_000;
const NAMESAKES = 200;
/** Longer than a new company takes to be found by its name: until then `start` gives the one just made to whoever adds it too. */
const JUST_MADE_MS = 2 * 60_000;
const NO_PEOPLE = "Your role can't add people directly. Ask an admin or manager to add them.";

const EMAIL_HELD = "That email is or was on another record in Canon, maybe an archived one. Leave the email out to add this person.";

const hash20 = async (value: string) => (await sha256Hex(value)).slice(0, 20);
/** The id the register gives a new person with this email (services/record-service/src/register.ts idFor). */
export const idOfEmail = async (email: string) => `con_${await hash20(`e:${email.toLowerCase()}`)}`;
const addedId = (userId: string, key: string) => `added:${userId}:${key}`;

/** Whether the ledger knows that email as someone's, now or before, other than the person `key` made. */
async function heldEmail(ctx: QueryCtx, orgId: Id<"organizations">, userId: string, email: string, key: string): Promise<boolean> {
  const link = (provider: string, externalId: string) => ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", provider).eq("externalId", externalId)).first();
  for (const { provider, externalId } of contactExternalIds({ email })) {
    const holder = await link(provider, externalId);
    if (holder && holder.entityId !== (await link("added", addedId(userId, key)))?.entityId) return true;
  }
  return false;
}

export const emailHeld = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), email: v.string(), key: v.string() },
  returns: v.boolean(),
  handler: (ctx, { orgId, userId, email, key }): Promise<boolean> => heldEmail(ctx, orgId, userId, email, key),
});

/** Start a company or person on the ledger, in one transaction: all of its values or nothing. A retry finds the record its `key` made. */
export const start = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), object: v.union(v.literal("account"), v.literal("contact")), values: v.record(v.string(), v.string()), key: v.string() },
  returns: v.id("canonEntities"),
  handler: async (ctx, { orgId, userId, object, values, key }): Promise<Id<"canonEntities">> => {
    const access = (await principalAccess(ctx, orgId, [userId]))?.[0];
    if (!access) throw new ConvexError("You are no longer a member of this workspace");
    requireRowAccess(access, object, "create", null);
    refuseLockedWrite(access, object, Object.keys(values));
    if (object === "contact" && !mayUpsertPeople(access)) throw new ConvexError(NO_PEOPLE);
    const id = addedId(userId, key);
    if (object === "contact" && values.email && await heldEmail(ctx, orgId, userId, values.email, key)) throw new ConvexError(EMAIL_HELD);
    // Two people adding someone at the same new company at once start one company, not two.
    const named = object === "account" ? `name:${nameKey(values.name) || values.name.toLowerCase()}` : null;
    const marker = named ? await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", "added").eq("externalId", named)).first() : null;
    const made = marker && await ctx.db.get(marker.entityId);
    if (made && !made.mergedInto && made.createdAt > Date.now() - JUST_MADE_MS) return made._id;
    const out = await saveParty(ctx, {
      orgId, object, values, seed: null, source: { kind: "user", userId, key },
      identity: { projectionTable: object === "account" ? "recordAccounts" : "recordContacts", projectionId: id, externalIds: [{ provider: "added", externalId: id }, ...(object === "contact" ? contactExternalIds({ email: values.email }) : [])], label: object === "account" ? values.name : values.fullName },
    });
    const problems = out.result.status === "invalid" ? out.result.errors : out.rejected;
    if (problems.length) throw new ConvexError(problems.map((e) => e.message).join("; "));
    // The id its register row will have (services/record-service/src/register.ts idFor), so a webhook, a rule or a role
    // that sees only some records names it right from its first entry.
    const entity = await ctx.db.get(out.entityId);
    if (entity?.projectionId === id) {
      const recordId = object === "account" ? `acc_s_${await hash20(out.entityId)}` : values.email ? await idOfEmail(values.email) : `con_s_${await hash20(out.entityId)}`;
      await ctx.db.patch(entity._id, { projectionId: recordId });
      await ctx.db.insert("canonExternalIds", { orgId, entityId: entity._id, provider: object === "account" ? ID.recordAccount : ID.recordContact, externalId: recordId });
    }
    if (marker) await ctx.db.patch(marker._id, { entityId: out.entityId });
    else if (named) await ctx.db.insert("canonExternalIds", { orgId, entityId: out.entityId, provider: "added", externalId: named });
    return out.entityId;
  },
});

async function startRecord(ctx: ActionCtx, caller: ActionCaller, object: "account" | "contact", values: Record<string, string>, key: string): Promise<string> {
  const orgId = caller.orgId as Id<"organizations">;
  const stream: Id<"canonEntities"> = await ctx.runMutation(internal.addPerson.start, { orgId, userId: caller.userId as Id<"users">, object, values, key });
  const id: string | null = await ctx.runAction(internal.records.idOfStream, { orgId, object, stream, timeoutMs: REGISTER_MS });
  if (!id) throw new ConvexError(`${object === "account" ? values.name : values.fullName} is saved but not listed yet. Try again in a moment.`);
  return id;
}

/** The workspace's companies of this name, a legal ending aside ("Acme" and "Acme, Inc."). */
async function sameNameCompanies(client: RecordClient, orgId: string, name: string) {
  const key = nameKey(name);
  // The first word also finds the ones written with another ending or punctuation; the whole name, the ones a common first word would crowd out.
  const starts = [...new Set([name.trim(), key, name.trim().split(/[^\p{L}\p{N}]+/u).find(Boolean) ?? ""])].filter(Boolean);
  const pages = await Promise.all(starts.map((value) => client.listRegister(orgId, "account", { filter: [{ field: "name", op: "startsWith", value } satisfies ListFilter], limit: NAMESAKES })));
  return [...new Map(pages.flatMap((page) => page.rows).filter((row) => key ? nameKey(row.title) === key : row.title.trim().toLowerCase() === name.trim().toLowerCase()).map((row) => [row.id, row])).values()];
}

const sameName = (row: { title: string }, name: string) => row.title.trim().toLowerCase() === name.toLowerCase();

/**
 * Who has that email or profile already, or that name and number. An email or profile under another name is refused:
 * two people never share one, as they may a number.
 */
async function holderOf(ctx: ActionCtx, caller: ActionCaller, p: { fullName: string; email?: string; linkedinUrl?: string; phone?: string }, key: string): Promise<string | null> {
  const client = callerClient(ctx, caller);
  const { orgId } = caller;
  const [byEmail, byProfile, byPhone] = await Promise.all([
    p.email ? registerRows(client, orgId, "contact", "email", [p.email.toLowerCase()]) : [],
    p.linkedinUrl ? registerRows(client, orgId, "contact", "linkedinUrl", profileUrls(p.linkedinUrl), IN_VALUES_MAX) : [],
    p.phone ? peopleAt(client, orgId, p.phone, !hiddenFields(caller.access, "contact").includes("additionalPhones")) : [],
  ]);
  // Nobody listed has it, but a write would still join the record that does: an archived one, or one that had it before.
  if (p.email && !byEmail.length && (await clientFor(ctx).getContact(orgId, await idOfEmail(p.email))
    || await ctx.runQuery(internal.addPerson.emailHeld, { orgId: orgId as Id<"organizations">, userId: caller.userId as Id<"users">, email: p.email, key }))) throw new ConvexError(EMAIL_HELD);
  const row = byEmail[0] ?? byProfile[0] ?? byPhone.find((r) => sameName(r, p.fullName));
  if (!row) return null;
  if (!sameName(row, p.fullName)) throw new ConvexError(`${byEmail[0] ? "That email" : "That LinkedIn URL"} is ${row.title}'s, who is already in Canon.`);
  return row.id;
}

const namesakeSaid = (name: string) => `Canon already has a ${name} at that company. Use their record, or add an email to tell the two apart.`;

/**
 * Someone of that name at that company, for a person given without an email. The register takes the two for one person,
 * so the new one's number and note would land on them: it is them when they have the number, and refused when not.
 */
async function namesakeAt(client: RecordClient, orgId: string, accountId: string, p: { fullName: string; linkedinUrl?: string; phone?: string }): Promise<string | null> {
  const { rows } = await client.listRegister(orgId, "contact", { filter: [{ field: "fullName", op: "startsWith", value: p.fullName }], limit: NAMESAKES });
  const same = rows.filter((row) => row.accountId === accountId && sameName(row, p.fullName));
  const them = same.find((row) => p.phone && allValuesOf(row.values.phone, row.values.additionalPhones).some((known) => samePhone(known, p.phone!)))
    ?? same.find((row) => p.linkedinUrl && profileUrls(p.linkedinUrl).includes(String(row.values.linkedinUrl ?? "")));
  if (them) return them.id;
  // Two profiles are two people, and the register keeps them apart too.
  if (same.some((row) => !p.linkedinUrl || !row.values.linkedinUrl)) throw new ConvexError(namesakeSaid(p.fullName));
  return null;
}

/**
 * The company of that name, made with the name alone when there is none. One the caller's role hides is never doubled:
 * it is refused, as records.upsert refuses a hidden company's website.
 */
async function companyByName(ctx: ActionCtx, caller: ActionCaller, name: string, key: string): Promise<string> {
  const [seen, all] = await Promise.all([sameNameCompanies(callerClient(ctx, caller), caller.orgId, name), sameNameCompanies(clientFor(ctx), caller.orgId, name)]);
  if (seen.length > 1) throw new ConvexError(`Canon has ${seen.length} companies called ${name}. Choose one, or enter its website.`);
  if (seen.length) return seen[0].id;
  // Nobody owns a new company, and a role that wouldn't see it can't put a person there.
  if (all.length || !may(caller.access, "account", "create") || !canSeeRecord(caller.access, "account", true, null)) {
    throw new ConvexError(`Your role can't add ${name} or doesn't see it. Leave the company empty, or ask an admin to add it.`);
  }
  const id = await startRecord(ctx, caller, "account", { name }, `${key}:company`);
  await ctx.runMutation(internal.onboarding.markStep, { orgId: caller.orgId, stepId: "add_records" })
    .catch(() => console.warn("Could not record onboarding progress after a company save"));
  return id;
}

function refuseNoNumber(phone: string | undefined) {
  if (phone && !phoneHref(phone)) throw new ConvexError(`"${phone.slice(0, 40)}" isn't a phone number Canon can call.`);
}

/** Keep a typed number on a person: their phone when they have none, else one more number. One they have already changes nothing. */
async function keepPhone(ctx: ActionCtx, caller: ActionCaller, id: string, phone: string, key: string) {
  refuseNoNumber(phone);
  const row = (await callerClient(ctx, caller).listRegister(caller.orgId, "contact", { filter: [{ field: "id", op: "eq", value: id }], limit: 1 })).rows[0];
  if (!row) throw new ConvexError("Contact not found");
  const others = Array.isArray(row.values.additionalPhones) ? row.values.additionalPhones.filter((x): x is string => typeof x === "string") : [];
  const has = allValuesOf(row.values.phone, others);
  if (has.some((known) => samePhone(known, phone))) return;
  if (row.values.phone && !mayWriteField(caller.access, "contact", "additionalPhones")) throw new ConvexError(`${row.title} has a number already, and your role can't add another. Clear the number to go on.`);
  await editRecord(ctx, caller, { object: "contact", id, patch: row.values.phone ? { additionalPhones: [...others, phone] } : { phone }, idempotencyKey: `${key}:phone`, expectedVersion: row.version }, "edit");
}

const person = v.object({ fullName: v.string(), title: v.optional(v.string()), email: v.optional(v.string()), linkedinUrl: v.optional(v.string()), phone: v.optional(v.string()) });

const addArgs = {
  person,
  /** Where they work: a company of the workspace, one by its website, or one by its name alone. */
  company: v.optional(v.union(v.object({ id: v.string() }), v.object({ domain: v.string(), name: v.string() }), v.object({ name: v.string() }))),
  /** The same for every try at one save. */
  idempotencyKey: v.string(),
};

export const add = action({
  args: addArgs,
  /** `accountId`: the company they are at, where the caller sees one. */
  returns: v.object({ id: v.string(), accountId: v.optional(v.string()) }),
  handler: async (ctx, args): Promise<{ id: string; accountId?: string }> => addPersonAs(ctx, await requireCaller(ctx), args),
});

/** `add` for a caller already resolved, for a step that goes on with the person (colleagues.ts). */
export async function addPersonAs(ctx: ActionCtx, caller: ActionCaller, { person: given, company, idempotencyKey: key }: ObjectType<typeof addArgs>): Promise<{ id: string; accountId?: string }> {
  requireRowAccess(caller.access, "contact", "create", null);
  if (!mayUpsertPeople(caller.access)) throw new ConvexError(NO_PEOPLE);
  if (company && !Object.values(company).some((given) => given.trim())) company = undefined;
  const values = Object.fromEntries(Object.entries(given).flatMap(([field, value]) => value?.trim() ? [[field, value.trim()]] : [])) as typeof given;
  if (!values.fullName) throw new ConvexError("Add a name first.");
  // Everything the role may not fill in is refused before anything is written.
  refuseLockedWrite(caller.access, "contact", [...Object.keys(values), ...(company ? ["accountId"] : [])]);
  const { phone, ...rest } = values;
  refuseNoNumber(phone);

  let id: string;
  // Before a company is made. At a company, the register finds the holder itself.
  const known = await holderOf(ctx, caller, company ? rest : values, `${key}:person`);
  if (!company) {
    if (!known) id = await startRecord(ctx, caller, "contact", values, `${key}:person`);
    else { id = known; if (phone) await keepPhone(ctx, caller, id, phone, key); }
  } else {
    const site = "domain" in company ? company : undefined;
    const accountId = "id" in company ? company.id : site ? undefined : await companyByName(ctx, caller, company.name.trim(), key);
    const scoped = callerClient(ctx, caller);
    const accountAt = accountId ?? (await registerRows(scoped, caller.orgId, "account", "domain", [normalizeDomain(site!.domain)]))[0]?.id;
    const namesake = accountAt && !values.email && !await ctx.runQuery(internal.apiIdempotency.started, { key: `${key}:person`, member: { orgId: caller.orgId as Id<"organizations">, userId: caller.userId as Id<"users"> } }) ? await namesakeAt(scoped, caller.orgId, accountAt, values) : null;
    const saved = namesake ? { ids: [namesake], rejected: undefined, created: undefined } : await upsertAs(ctx, caller, {
      object: "contact", idempotencyKey: `${key}:person`, ...(site ? { company: site } : {}),
      contacts: [{ ...rest, ...(accountId ? { accountId } : { accountDomain: site!.domain }) }],
    });
    if (saved.rejected?.length || !saved.ids[0]) throw new ConvexError(saved.rejected?.[0]?.reason ?? "This person wasn't saved. Try again.");
    // Someone was saved there between the look and the write: their record is not this person's. A retry reads its first answer.
    if (!known && saved.created === 0) throw new ConvexError(values.email ? EMAIL_HELD : namesakeSaid(values.fullName));
    id = saved.ids[0];
    if (phone) await keepPhone(ctx, caller, id, phone, key);
  }
  await settleAfterCommit(ctx, clientFor(ctx), caller.orgId);
  const scoped = callerClient(ctx, caller);
  const employer = (await scoped.getContact(caller.orgId, id))?.accountId;
  return { id, ...(employer && (await visibleIds(scoped, caller.orgId, "account", [employer])).has(employer) ? { accountId: employer } : {}) };
}

/** Save a number typed for someone who is in Canon already. */
export const savePhone = action({
  args: { contactId: v.string(), phone: v.string(), idempotencyKey: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const caller = await requireCaller(ctx);
    const phone = args.phone.trim();
    if (!phone) return null;
    await keepPhone(ctx, caller, args.contactId, phone, args.idempotencyKey);
    await settleAfterCommit(ctx, clientFor(ctx), caller.orgId);
    return null;
  },
});
