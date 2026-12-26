/**
 * How to reach a buyer with no email address (docs/gmail-sending.md, "A person with no address"): what comes next, the
 * address they may have, and one press that looks for ways on the web on the presser's ChatGPT plan
 * (reachActions.ts). Only where no email lookup is set up: with treg or Deepline that lookup stays the way.
 * Whatever it says first here, the import's button, the person's page and Home say too (`nextWay`).
 */
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { peopleByEmail, peopleOfCompany, rowsById } from "./associations";
import { chatgptConnected } from "./chatgptAuth";
import { agentClientOf, getCurrentUser } from "./lib";
import { hiddenFields, may, mayWriteField, requireRowAccess, seesEveryRecord, type Access } from "./lib/access";
import { LOOK_MAX } from "./lib/addRecords";
import { callRules, contactRules, identifiersOf, leftAlone, waysToWrite } from "./lib/contactRules";
import type { EmailPattern } from "./lib/emailFinder";
import { integrationEnabled } from "./lib/integrationsAvailable";
import { publicIdentifierOf } from "./lib/linkedin/cadence";
import { resolveFor } from "./lib/providers/meter";
import type { ContactRow } from "./lib/recordContract";
import type { RecordClient } from "./lib/recordClient";
import { guessAddress, PATTERN_WORDS, type PagePattern, WAY_KINDS, type WayKind } from "./lib/research/reachPerson";
import { wayKind } from "./lib/research/validators";
import type { ChannelSuppressions } from "./lib/suppressions/domain";
import { accessFor } from "./permissions";
import { callerClient, clientFor, editRecord, lookupPreflight, requireCaller, type ActionCaller } from "./records";

/** A look that hasn't moved for this long broke off: one person takes at most three minutes, and those before them as long each. */
const BROKEN_MS = { looking: 10 * 60_000, waiting: 45 * 60_000 };
/** Colleagues whose addresses show how the company writes them. */
const COLLEAGUES_READ = 100;

const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
/** The field each thing found belongs in. The office number is the company's. */
const FIELD_OF = { email: "email", linkedin: "linkedinUrl", phone: "phone", office: "phone" } as const satisfies Record<WayKind, string>;
const objectOf = (kind: WayKind) => (kind === "office" ? "account" as const : "contact" as const);
const seesWay = (access: Access, kind: WayKind) => may(access, objectOf(kind), "read") && !hiddenFields(access, objectOf(kind)).includes(FIELD_OF[kind]) && (kind !== "office" || !hiddenFields(access, "contact").includes("accountId"));
export const mayFill = (access: Access, kind: WayKind) => mayWriteField(access, objectOf(kind), FIELD_OF[kind]) && (kind !== "email" || mayWriteField(access, "contact", "emailStatus"));

/** The ways that go on the person's own record. */
export const FILLED = ["email", "linkedin", "phone"] as const satisfies readonly WayKind[];

/** `lookup`: an email lookup is set up here and hasn't been tried on them. `ready` and `connect`: a look on the caller's ChatGPT plan, connected or not. */
export type CanLook = "lookup" | "ready" | "connect" | null;
export type NextWay = "email" | "linkedin" | "phone" | "text" | "lookup" | "office" | "look" | null;
/** The best way there is: write to them, else call them, else ask for them at their company, else look for a way. */
export function nextWay(has: { email: boolean; linkedin: boolean; phone: boolean; text: boolean; office: boolean; look: CanLook }): NextWay {
  return has.email ? "email" : has.linkedin ? "linkedin" : has.phone ? "phone" : has.text ? "text" : has.look === "lookup" ? "lookup" : has.office ? "office" : has.look ? "look" : null;
}

/** One look, for whoever may see what it found. */
export type Look = {
  contactId: string; state: "waiting" | "looking" | "done"; at: number; searches: number; pages: number;
  found: Array<{ kind: WayKind; value: string; url: string; unsaved?: string }>;
  /** Looked for and not found. */
  missed: WayKind[];
  /** What it could not look for or finish: plan_limit, plan_signed_out, web_slow, web_search, stopped, changed, no_access. */
  error: string | null;
};
function lookFor(access: Access, userId: string, row: Doc<"contactLooks"> | null, /** They see this person's company, whose number and website it may show. */ seesCompany: boolean): Look | null {
  // Who else is in the CRM is not this caller's to learn from a look on them.
  if (!row || (row.byUserId !== userId && !seesEveryRecord(access, "contact"))) return null;
  const sees = (kind: WayKind) => seesWay(access, kind) && (kind !== "office" || seesCompany);
  const broke = row.state !== "done" && Date.now() - row.at > BROKEN_MS[row.state];
  return {
    contactId: row.contactId, state: broke ? "done" : row.state, at: row.at, searches: row.searches, pages: row.pages,
    found: row.found.filter((way) => sees(way.kind)), missed: row.wanted.filter((kind) => sees(kind) && !row.found.some((way) => way.kind === kind)), error: broke ? "stopped" : row.error ?? null,
  };
}
const latest = (ctx: QueryCtx, orgId: Id<"organizations">, contactId: string) =>
  ctx.db.query("contactLooks").withIndex("by_orgId_and_contactId", (q) => q.eq("orgId", orgId).eq("contactId", contactId)).order("desc").first();

/** Whether the caller could press for a look at the people of a list, and has a plan to look on. */
export const mayLook = query({
  args: {},
  handler: async (ctx): Promise<{ connected: boolean } | null> => {
    const user = await getCurrentUser(ctx);
    if (!user || !integrationEnabled("chatgpt")) return null;
    const access = await accessFor(ctx, user);
    return may(access, "contact", "edit") && !hiddenFields(access, "contact").includes("email") && FILLED.some((kind) => mayFill(access, kind)) ? { connected: await chatgptConnected(ctx, user._id) } : null;
  },
});

/** The latest look for each of these people, as it goes. */
export const looks = query({
  args: { contactIds: v.array(v.string()) },
  handler: async (ctx, { contactIds }): Promise<Look[]> => {
    if (contactIds.length > LOOK_MAX) throw new ConvexError(`Read at most ${LOOK_MAX} people at a time.`);
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const access = await accessFor(ctx, user);
    if (!may(access, "contact", "read")) return [];
    return (await Promise.all([...new Set(contactIds)].map(async (id) => lookFor(access, user._id, await latest(ctx, user.orgId, id), seesEveryRecord(access, "account")) ?? []))).flat();
  },
});

/** Whether the caller's own plan can look, and the last look at this person: what an action needs of the database. */
export const planAndLook = internalQuery({
  args: { orgId: v.id("organizations"), userId: v.id("users"), contactId: v.optional(v.string()) },
  handler: async (ctx, { orgId, userId, contactId }): Promise<{ connected: boolean; row: Doc<"contactLooks"> | null }> =>
    ({ connected: await chatgptConnected(ctx, userId), row: contactId ? await latest(ctx, orgId, contactId) : null }),
});

/** Whom of these someone looked for already, to the end: looking again is a press on their page. */
export const looked = internalQuery({
  args: { orgId: v.id("organizations"), contactIds: v.array(v.string()) },
  handler: async (ctx, { orgId, contactIds }): Promise<string[]> =>
    (await Promise.all(contactIds.map((id) => latest(ctx, orgId, id)))).flatMap((row) => (row && (row.state !== "done" || !row.error) ? [row.contactId] : [])),
});

/** What looks for an address here: the email lookup where one is set up, else a member's own ChatGPT plan, else nothing. */
export async function looksWith(ctx: ActionCtx, orgId: string): Promise<"lookup" | "plan" | null> {
  return (await resolveFor(ctx, orgId, "email.find")).chain.length ? "lookup" : integrationEnabled("chatgpt") ? "plan" : null;
}

export type Reach = {
  /** What to offer first; null when nobody may reach them, or there is nothing to try. */
  next: NextWay;
  /** On the do-not-contact list under anything of theirs. */
  alone: boolean;
  linkedinUrl: string | null; phone: string | null; text: boolean;
  /** Their company's main number, to ask for them. */
  office: { number: string; company: string } | null;
  /** The caller is an agent, and a number here is only its person's to call. */
  personMayCall?: true;
  /** The address they would have if theirs is written as the others at the company are. Nobody checked it. */
  guess: { address: string; why: string; url: string | null } | null;
  look: CanLook;
  last: Look | null;
  mayEdit: boolean;
};

export type Person = { caller: ActionCaller; client: RecordClient; contact: ContactRow; /** The address they have, unless an email failed at it. */ email: string | null; dead: string | null };
export async function readPerson(ctx: ActionCtx, caller: ActionCaller, contactId: string): Promise<Person> {
  const client = callerClient(ctx, caller);
  const contact = await client.getContact(caller.orgId, contactId);
  if (!contact) throw new ConvexError("Contact not found");
  const email = text(contact.email);
  const dead = email && await ctx.runQuery(internal.failedEmails.failed, { orgId: caller.orgId as Id<"organizations">, email }) ? email : null;
  return { caller, client, contact, email: dead ? null : email, dead };
}
/** The ways nobody is to reach this person, judged under all that is on file for them, also what the caller's role hides. */
async function closedWays(ctx: ActionCtx, orgId: Id<"organizations">, contact: ContactRow): Promise<ReadonlySet<WayKind>> {
  const onFile = (await rowsById(clientFor(ctx), orgId, "contact", [contact.id])).get(contact.id)?.values;
  const [rules] = await ctx.runQuery(internal.suppressions.checkIdentifiers, { orgId, purpose: "manual_action", identifiers: [{ contactId: contact.id, ...identifiersOf(onFile ?? { email: contact.email, phone: contact.phone, linkedinUrl: contact.linkedinUrl }) }] });
  return new Set(WAY_KINDS.filter((kind) => closed(kind, rules!)));
}
/** A failed address closes only itself. LinkedIn is no way round any other wish (contactRules.ts waysToWrite), and no company's number one round not being called. */
export const closed = (kind: WayKind, rules: ChannelSuppressions) => (kind === "email" ? leftAlone({ email: rules.email }) : kind === "linkedin" ? leftAlone(rules) : rules.voice.blocked);
/** The name Canon looks for: a first and a last one, at a company it knows. */
const lookable = (contact: ContactRow, company: { title: string } | null) => Boolean(company?.title) && contact.fullName.trim().split(/\s+/).length > 1;
export const mayEditPerson = (access: Access, contact: Pick<ContactRow, "ownerId">) => { try { requireRowAccess(access, "contact", "edit", contact); return true; } catch { return false; } };

/** The address this person would have, from their colleagues' the caller sees and what a look read. Never one that failed, is not to be written to, or is someone else's. */
async function guessFor(ctx: ActionCtx, { caller, client, contact, dead }: Person, company: { id: string; name: string; domain: string | null }, page: PagePattern | null): Promise<Reach["guess"]> {
  const orgId = caller.orgId as Id<"organizations">;
  const colleagues = (await peopleOfCompany(ctx, client, orgId, company.id)).filter((p) => p.id !== contact.id && p.email && [null, "", "valid", "found"].includes(p.emailStatus ?? null)).slice(0, COLLEAGUES_READ);
  const usable = colleagues.length ? await contactRules(ctx, orgId, "email", colleagues.map((p) => p.email)) : [];
  const guess = guessAddress(contact.fullName, company.domain, colleagues.flatMap((p, i) => (usable[i] === "barred" ? [] : [{ name: p.name, email: p.email! }])), page);
  if (!guess || guess.address === dead?.toLowerCase()) return null;
  const [[rule], holders] = await Promise.all([
    contactRules(ctx, orgId, "email", [guess.address], [contact.id]),
    peopleByEmail(clientFor(ctx), orgId, [guess.address]),
  ]);
  if (rule === "barred" || (holders.get(guess.address) ?? []).some((row) => row.id !== contact.id)) return null;
  const one = guess.count === 1;
  return { address: guess.address, url: guess.url, why: `${guess.count} ${one ? "other" : "others"} at ${company.name} ${one ? "uses" : "use"} ${PATTERN_WORDS[guess.pattern]}${guess.url ? ", on a page Canon read" : ""}` };
}
const patternOf = (row: Doc<"contactLooks"> | null): PagePattern | null => (row?.pattern ? { ...row.pattern, pattern: row.pattern.pattern as EmailPattern } : null);

async function reachOfPerson(ctx: ActionCtx, person: Person): Promise<Reach> {
  const { caller, client, contact, email } = person;
  const orgId = caller.orgId as Id<"organizations">, { access } = caller;
  const mayEdit = mayEditPerson(access, contact);
  const [companies, here, { connected, row }] = await Promise.all([
    contact.accountId ? rowsById(client, orgId, "account", [contact.accountId]) : null,
    looksWith(ctx, caller.orgId),
    ctx.runQuery(internal.reach.planAndLook, { orgId, userId: caller.userId as Id<"users">, contactId: contact.id }),
  ]);
  const company = companies?.get(contact.accountId ?? "") ?? null;
  // What was found for them at another company says nothing about this one.
  const last = row?.state === "done" && row.accountId && row.accountId !== company?.id ? null : lookFor(access, caller.userId, row, company !== null);
  const unsaved = (kind: WayKind) => last?.found.find((way) => way.kind === kind && way.unsaved)?.value ?? null;
  const number = text(contact.phone), office = text(company?.values.phone) ?? (company ? unsaved("office") : null);
  const [[ways], rules, shut] = await Promise.all([
    waysToWrite(ctx, orgId, [{ id: contact.id, values: { ...(email ? { email } : {}), phone: number, linkedinUrl: contact.linkedinUrl } }], false),
    callRules(ctx, orgId, [contact.id], () => number, [office]),
    closedWays(ctx, orgId, contact),
  ]);
  const alone = rules.alone.has(contact.id);
  // Someone who asked not to be called is not to be called through their company either.
  const mine = rules.person.get(contact.id), theirs = office ? rules.office.get(office) : undefined;
  const calls = !alone && mine === "open";
  const missing = mayEdit && !alone ? missingWays(person, company, access).filter((kind) => !shut.has(kind)) : [];
  const look: CanLook = here === "lookup" ? (company && missing.includes("email") && !contact.emailStatus ? "lookup" : null) : here && missing.length && lookable(contact, company) ? connected ? "ready" : "connect" : null;
  const linkedinUrl = ways!.write === "linkedin" && publicIdentifierOf(contact.linkedinUrl) ? contact.linkedinUrl! : null;
  const out = {
    alone, mayEdit, linkedinUrl, text: ways!.text, phone: calls ? number : null,
    office: calls && theirs === "open" ? { number: office!, company: company!.title || "their company" } : null,
    ...(!alone && ((number && mine === "person") || (office && mine !== "barred" && theirs === "person")) ? { personMayCall: true as const } : {}),
    guess: here !== "lookup" && !email && !alone && !shut.has("email") && company && mayEdit && mayFill(access, "email")
      ? await guessFor(ctx, person, { id: company.id, name: company.title || "their company", domain: text(company.values.domain) }, last ? patternOf(row) : null) : null,
    look, last,
  };
  return { ...out, next: nextWay({ email: ways!.write === "email", linkedin: linkedinUrl !== null, phone: out.phone !== null, text: out.text, office: out.office !== null, look }) };
}

/** What a look could still find for this person that the caller may fill in. */
function missingWays({ contact, email }: Pick<Person, "contact" | "email">, company: { values: Readonly<Record<string, unknown>> } | null, access: Access): WayKind[] {
  return [
    ...(!email && mayFill(access, "email") ? ["email" as const] : []),
    ...(!publicIdentifierOf(contact.linkedinUrl) && mayFill(access, "linkedin") ? ["linkedin" as const] : []),
    ...(!text(contact.phone) && mayFill(access, "phone") ? ["phone" as const] : []),
    ...(company && !text(company.values.phone) && seesWay(access, "office") ? ["office" as const] : []),
  ];
}

/** How to reach this person: the way to offer first, the others there are, and the address they may have. */
export const forPerson = action({
  args: { contactId: v.string() },
  handler: async (ctx, { contactId }): Promise<Reach> => reachOfPerson(ctx, await readPerson(ctx, await requireCaller(ctx, { read: true }), contactId)),
});

/** `problem`: why nobody at all is looked for. */
export type LookStarted = { started: string[]; skipped: Array<{ contactId: string; why: string }>; problem: string | null };
/** Look for ways to reach these people on the caller's ChatGPT plan, one after another. `looks` says how it goes. */
export const look = action({
  args: { contactIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<LookStarted> => {
    const caller = await requireCaller(ctx);
    const orgId = caller.orgId as Id<"organizations">, userId = caller.userId as Id<"users">;
    const ids = [...new Set(args.contactIds)];
    if (!ids.length || ids.length > LOOK_MAX) throw new ConvexError(`Pick 1 to ${LOOK_MAX} people: each takes a few searches of your ChatGPT plan.`);
    const here = await looksWith(ctx, orgId);
    const problem = here === "lookup" ? "This workspace has an email lookup. Use Find email." : !here ? "ChatGPT isn't set up here, so Canon can't search the web."
      : (await ctx.runQuery(internal.reach.planAndLook, { orgId, userId })).connected ? null : "Connect your ChatGPT plan first: the searches run on it.";
    if (problem) return { started: [], skipped: [], problem };
    const skipped: LookStarted["skipped"] = [], people: Array<{ contactId: string; wanted: WayKind[] }> = [];
    for (const contactId of ids) {
      const refused = (why: string) => { skipped.push({ contactId, why }); };
      try {
        const person = await readPerson(ctx, caller, contactId);
        requireRowAccess(caller.access, "contact", "edit", person.contact);
        const { wanted, why } = await wantedOf(ctx, person);
        if (why) refused(why); else people.push({ contactId, wanted });
      } catch (cause) { refused(cause instanceof ConvexError && typeof cause.data === "string" ? cause.data : "Couldn't be read."); }
    }
    if (!people.length) return { started: [], skipped, problem };
    const { started, theirs } = await ctx.runMutation(internal.reach.start, { orgId, userId, people });
    return { started, skipped: [...skipped, ...theirs.map((contactId) => ({ contactId, why: "A colleague is looking for them already." }))], problem };
  },
});

/** What to look for at a person, or why not to: read again when the look begins, as they may have changed since the press. */
export async function wantedOf(ctx: ActionCtx, person: Person): Promise<{ wanted: WayKind[]; why: string | null; company: { id: string; name: string; domain: string | null; country: string | null } | null }> {
  const { caller, client, contact } = person;
  const orgId = caller.orgId as Id<"organizations">;
  const company = contact.accountId ? (await rowsById(client, orgId, "account", [contact.accountId])).get(contact.accountId) ?? null : null;
  const at = company && { id: company.id, name: company.title, domain: text(company.values.domain), country: text(company.values.country) };
  const none = (why: string) => ({ wanted: [], why, company: at });
  if (!company?.title) return none("Add their company first, so Canon can tell them from someone of the same name.");
  if (!lookable(contact, company)) return none("Add their full name first, so Canon can tell them from someone else.");
  if ((await callRules(ctx, orgId, [contact.id], () => null, [])).alone.has(contact.id)) return none("On your workspace's do-not-contact list.");
  if (await ctx.runQuery(internal.companyPeople.suppressed, { domain: at!.domain ?? "", name: contact.fullName })) return none("They asked not to be looked up.");
  const shut = await closedWays(ctx, orgId, contact);
  const live = await lookupPreflight(ctx, contact, ["email", "emailStatus", "linkedinUrl", "phone"], { orgId, userId: caller.userId as Id<"users"> });
  const wanted = missingWays(person, company, caller.access).filter((kind) => !shut.has(kind) && (kind === "office" || !(live.denied.includes(FIELD_OF[kind]) || (kind === "email" && live.denied.includes("emailStatus")))));
  return wanted.length ? { wanted, why: null, company: at } : none("Canon has every way it could look for.");
}

const lookArgs = { lookId: v.id("contactLooks") };

async function waitingOf(ctx: MutationCtx, orgId: Id<"organizations">, userId: Id<"users">) {
  const of = (state: "waiting" | "looking") => ctx.db.query("contactLooks").withIndex("by_orgId_and_byUserId_and_state", (q) => q.eq("orgId", orgId).eq("byUserId", userId).eq("state", state)).take(LOOK_MAX + 1);
  return (await Promise.all([of("waiting"), of("looking")])).flat().filter((row) => row.state !== "done" && Date.now() - row.at <= BROKEN_MS[row.state]);
}

export const start = internalMutation({
  args: { orgId: v.id("organizations"), userId: v.id("users"), people: v.array(v.object({ contactId: v.string(), wanted: v.array(wayKind) })) },
  handler: async (ctx, { orgId, userId, people }): Promise<{ started: string[]; /** Whom a colleague's look is on now. */ theirs: string[] }> => {
    const busy = await waitingOf(ctx, orgId, userId);
    const fresh: typeof people = [], theirs: string[] = [];
    for (const person of people) {
      const row = await latest(ctx, orgId, person.contactId);
      // A look at them is going: this press follows the caller's own.
      if (row && row.state !== "done" && Date.now() - row.at <= BROKEN_MS[row.state]) { if (row.byUserId !== userId) theirs.push(person.contactId); continue; }
      if (row) await ctx.db.delete(row._id);
      fresh.push(person);
    }
    if (busy.length + fresh.length > LOOK_MAX) throw new ConvexError(`Canon is still looking for ${busy.length} people for you. Wait for those, then pick up to ${LOOK_MAX} more.`);
    const ids: Id<"contactLooks">[] = [];
    for (const person of fresh) ids.push(await ctx.db.insert("contactLooks", { orgId, byUserId: userId, ...person, state: "waiting", at: Date.now(), searches: 0, pages: 0, found: [] }));
    if (ids.length) await ctx.scheduler.runAfter(0, internal.reachActions.run, { lookIds: ids });
    return { started: people.flatMap(({ contactId }) => (theirs.includes(contactId) ? [] : [contactId])), theirs };
  },
});

/** Begin one look: null when it is gone, or was begun already. */
export const claim = internalMutation({
  args: lookArgs,
  handler: async (ctx, { lookId }): Promise<Doc<"contactLooks"> | null> => {
    const row = await ctx.db.get(lookId);
    if (row?.state !== "waiting") return null;
    await ctx.db.patch(lookId, { state: "looking", at: Date.now() });
    return row;
  },
});

/** Whether a look may go on: not once its person was erased, its member left or their plan was taken off. */
export const goesOn = internalQuery({
  args: lookArgs,
  handler: async (ctx, { lookId }): Promise<boolean> => {
    const row = await ctx.db.get(lookId);
    return row?.state === "looking" && chatgptConnected(ctx, row.byUserId);
  },
});

/** What one look came to; the next one of the press begins. */
export const finish = internalMutation({
  args: {
    ...lookArgs, rest: v.array(v.id("contactLooks")), searches: v.number(), pages: v.number(), error: v.optional(v.string()), accountId: v.optional(v.string()),
    found: v.array(v.object({ kind: wayKind, value: v.string(), url: v.string(), unsaved: v.optional(v.string()) })),
    pattern: v.optional(v.object({ pattern: v.string(), host: v.string(), count: v.number(), url: v.string() })),
  },
  handler: async (ctx, { lookId, rest, ...out }): Promise<null> => {
    if (await ctx.db.get(lookId)) await ctx.db.patch(lookId, { state: "done", at: Date.now(), ...out });
    // Every search after it would meet the same limit.
    const over = out.error === "plan_limit" || out.error === "plan_signed_out";
    if (over) for (const id of rest) if (await ctx.db.get(id)) await ctx.db.patch(id, { state: "done", at: Date.now(), error: out.error });
    if (!over && rest.length) await ctx.scheduler.runAfter(0, internal.reachActions.run, { lookIds: rest });
    return null;
  },
});

/**
 * A person takes the address Canon worked out: their own edit, marked as not checked, so nothing that sends by itself
 * uses it (lib/sequences/variables.ts). It is worked out again here, so only a guess Canon would offer now is saved.
 */
export const takeGuess = action({
  args: { contactId: v.string(), address: v.string() },
  handler: async (ctx, { contactId, address }): Promise<{ address: string }> => {
    if (await agentClientOf(ctx)) throw new ConvexError("Only a person can take a guessed address: nobody checked it. Ask them to do it on this person's page.");
    const caller = await requireCaller(ctx);
    const person = await readPerson(ctx, caller, contactId);
    const { guess } = await reachOfPerson(ctx, person);
    if (!guess || guess.address !== address.trim().toLowerCase()) throw new ConvexError("Canon wouldn't guess this address any more, so nothing was saved. Reload the page to see what it has now.");
    const { contact, dead } = person;
    const edit = (patch: Record<string, string | null>, settle: boolean) => editRecord(ctx, caller, {
      object: "contact", id: contact.id, patch, idempotencyKey: `guess:${contact.id}:${crypto.randomUUID()}`, expect: { email: contact.email ?? null },
      evidence: `A guess nobody checked: ${guess.why}${dead ? `. An email to ${dead} was not delivered` : ""}`,
    }, "edit", { settle });
    // A status that repeats the old address's is dropped as that one's (lib/objects/write.ts ownVerdict).
    if (contact.emailStatus === "not_checked") await edit({ emailStatus: null }, false);
    await edit({ email: guess.address, emailStatus: "not_checked" }, true);
    return { address: guess.address };
  },
});
