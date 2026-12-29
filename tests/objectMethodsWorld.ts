/**
 * A workspace for the object methods (convex/lib/objects/methods.ts), run in process: one deal a rep owns, one company
 * and one person in the register, and the members a test names. `as` signs in as one of them. The job methods run
 * their real actions; every provider and model call is a stub that records what it was asked (`providerCalls`).
 */
import { canSeeRecord, hiddenFields, may, type Access, type ObjectRule } from "../convex/lib/access.ts";
import { findDuplicates } from "../convex/lib/objects/duplicates.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

export const ORG = "organizations:o";
export const DEAL = "canonEntities:deal";
export const OWNER = "users:owner";
/** HubSpot's copy of the deal, once `crmTwin` has brought it. */
export const TWIN = "canonEntities:twin";
/**
 * A member: a built-in role, or a workspace role (based on rep) holding `capabilities`; `rules` are its role's record
 * rules, and `hides` the register ids their scoped client does not return.
 */
export type Member = { id: string; role: string; capabilities?: string[]; rules?: ObjectRule[]; hides?: string[] };

// Data search is on, with a key no call uses: a started search is only queued.
process.env.TREG_TOKEN ??= "fixture";

let signedIn: { user: Record<string, unknown> | null; agent: string | null; hides: readonly string[] } = { user: null, agent: null, hides: [] };
/**
 * The register: the companies and people the record service holds, unowned. A member sees those their role's rules
 * admit and they do not hide. acc_2 is a second Atlas at the same domain, so the two read as duplicates; acc_3 is another
 * company, which a merge can take.
 */
const ACCOUNT = { id: "acc_1", domain: "atlas.example", name: "Atlas", updatedAt: "2026-12-01T00:00:00Z" };
const ACCOUNT_2 = { id: "acc_2", domain: "atlas.example", name: "Atlas Inc", updatedAt: "2026-12-01T00:00:00Z" };
const CONTACT = { id: "con_1", accountId: "acc_1", fullName: "Ada Lovelace", title: "CFO", updatedAt: "2026-12-01T00:00:00Z" } as { id: string; accountId: string; fullName: string; title: string; updatedAt: string; email?: string };
/** A second Ada Lovelace at Atlas: the two people read as duplicates. */
const CONTACT_2 = { id: "con_2", accountId: "acc_1", fullName: "Ada Lovelace", title: "Finance", updatedAt: "2026-12-01T00:00:00Z" };
/** A company at another domain: a merge refuses two companies whose domain makes them one already. */
const ACCOUNT_3 = { id: "acc_3", domain: "babbage.example", name: "Babbage Engines", updatedAt: "2026-12-01T00:00:00Z" };
const ACCOUNTS = [ACCOUNT, ACCOUNT_2, ACCOUNT_3];
// Somebody else at another company, no copy of the two above.
const CONTACT_3 = { id: "con_3", accountId: "acc_3", fullName: "Grace Hopper", title: "CTO", updatedAt: "2026-12-01T00:00:00Z" };
const CONTACTS = [CONTACT, CONTACT_2, CONTACT_3];
const REGISTER = new Set([...ACCOUNTS, ...CONTACTS].map((r) => r.id));
const sees = (access: Access, id: string) => REGISTER.has(id) && !signedIn.hides.includes(id) && canSeeRecord(access, id.startsWith("acc_") ? "account" : "contact", true, null);
/** A register row as listRegister returns it. */
const registerRow = (id: string) => {
  const account = ACCOUNTS.find((a) => a.id === id);
  if (account) return { id, title: account.name, values: { name: account.name, domain: account.domain }, stream: null, updatedAt: account.updatedAt };
  const c = CONTACTS.find((r) => r.id === id)!;
  return { id, title: c.fullName, values: { fullName: c.fullName, title: c.title, accountId: c.accountId }, accountId: c.accountId, stream: null, updatedAt: c.updatedAt };
};

/**
 * Activities the record service holds, found by their lookups: a note about Atlas and Ada, one about the deal and Ada,
 * and one about Grace alone. None names a record a merge takes, so a merge moves none. Each row is the caller's: a role that cannot read
 * notes sees none, and a field its role hides comes back without its value, as the scoped client returns them.
 */
const ACTIVITIES = [
  { object: "note", id: "note_1", title: "Kickoff", createdAt: 3, updatedAt: "2026-12-01T00:00:00Z", values: { body: "Kickoff with Ada", accountId: "acc_1", contactId: "con_1", ownerId: OWNER } },
  { object: "note", id: "note_2", title: "Pricing", createdAt: 2, updatedAt: "2026-12-01T00:00:00Z", values: { body: "Pricing call", dealId: DEAL, contactId: "con_1", ownerId: OWNER } },
  { object: "note", id: "note_3", title: "Call", createdAt: 1, updatedAt: "2026-12-01T00:00:00Z", values: { body: "Call with Grace", contactId: "con_3", ownerId: OWNER } },
];
/** The workspace a world() made last, for the record service's deal list. */
let worldDb: ReturnType<typeof memoryDb> | null = null;
type Filter = { field: string; op: string; value?: unknown };
const matches = (f: Filter | undefined, value: unknown) => !f || (f.op === "in" ? (f.value as unknown[]).includes(value) : f.value === value);
/** listObjects for the objects a timeline reads: the deal, as its row reads, and the activities above. */
function objectRows(access: Access, object: string, filter: Filter | undefined) {
  if (object === "deal") {
    const deal = worldDb?.rows("deals").find((d) => d._id === "deals:d");
    if (!deal || !may(access, "deal", "read") || !canSeeRecord(access, "deal", true, deal.primaryRepId)) return [];
    const row = { id: DEAL, title: String(deal.name), values: { name: deal.name, ...(deal.companyId ? { companyId: deal.companyId } : {}) }, createdAt: 1, updatedAt: "2026-12-01T00:00:00Z" };
    return matches(filter, filter?.field === "companyId" ? row.values.companyId : row.id) ? [row] : [];
  }
  if (!may(access, object, "read")) return [];
  const hidden = hiddenFields(access, object);
  return ACTIVITIES.filter((a) => a.object === object && canSeeRecord(access, object, true, a.values.ownerId) && matches(filter, filter?.field === "id" ? a.id : (a.values as Record<string, unknown>)[filter?.field ?? ""]))
    .map(({ object: _object, values, ...row }) => ({ ...row, values: Object.fromEntries(Object.entries(values).filter(([k]) => !hidden.includes(k))) }));
}

/** What a test sets for the stubs: the email or phone a lookup finds, and whether the caller has ChatGPT connected. */
export const stubs = { email: null as string | null, phone: null as string | null, llm: false };
/** Every provider or model call the stubs answered. */
export const providerCalls: string[] = [];
/** Every read the caller's scoped record client answered, by its method name. */
export const serviceReads: string[] = [];
const read = <T>(name: string, answer: T): T => (serviceReads.push(name), answer);

type ListBatchQuery = { kind: "register" | "projection"; object: string; body: never };
type SingleLists = { listRegister: (ws: string, object: string, body: never) => Promise<unknown>; listObjects: (ws: string, object: string, body: never) => Promise<unknown> };
/** listBatch as the record client's fallback answers it: each query as its single list, in order. */
function withListBatch<C extends SingleLists>(client: C) {
  return { ...client, listBatch: (ws: string, queries: ListBatchQuery[]) => Promise.all(queries.map((q) => q.kind === "register" ? client.listRegister(ws, q.object, q.body) : client.listObjects(ws, q.object, q.body))) };
}

const M = loadConvex(["objects.ts", "automations.ts", "records.ts", "dealCommittee.ts", "activityTargets.ts", "observations.ts", "companyPeople.ts", "dealState.ts", "dealStateActions.ts", "marketActions.ts", "offerings.ts", "dealPlays.ts", "canon.ts", "dealLineItems.ts", "associations.ts", "duplicates.ts", "nightlyMerges.ts", "recordMerges.ts", "dealTwins.ts", "moduleActivities.ts", "addRecords.ts", "suppressions.ts", "populateActions.ts", "reach.ts", "failedEmails.ts", "chatgptAuth.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn.user, requireUser: async () => signedIn.user, currentMemberInOrg: async (_ctx: unknown, orgId: string) => signedIn.user?.orgId === orgId ? signedIn.user : null, agentClientOf: async () => signedIn.agent }),
  "records.ts": (real) => ({
    ...real,
    callerClient: (_ctx: unknown, caller: { access: Access }) => withListBatch({
      hidesField: async (object: string, field: string) => hiddenFields(caller.access, object).includes(field),
      listRegister: async (_ws: string, object: string, req: { filter: Array<{ value: string | string[] }>; deleted?: boolean }) => read("listRegister", {
        rows: req.deleted ? [] : [req.filter[0]!.value].flat().filter((id) => id.startsWith(object === "account" ? "acc_" : "con_") && sees(caller.access, id)).map(registerRow),
      }),
      listContacts: async (_ws: string, req: { filter: { accountId?: string; accountIds?: string[] } }) => {
        const rows = CONTACTS.filter((c) => (req.filter.accountIds ?? [req.filter.accountId]).includes(c.accountId) && sees(caller.access, c.id));
        return read("listContacts", { rows, nextCursor: null, total: rows.length });
      },
      listDuplicates: async (_ws: string, object: string, limit: number) => {
        serviceReads.push("listDuplicates");
        const rows = object === "account"
          ? ACCOUNTS.filter((a) => sees(caller.access, a.id)).map((a) => ({ id: a.id, name: a.name, domain: a.domain }))
          : CONTACTS.filter((c) => sees(caller.access, c.id)).map((c) => ({ id: c.id, name: c.fullName, accountId: c.accountId, detail: c.title }));
        const groups = findDuplicates(object as "account" | "contact", rows);
        return { groups: groups.slice(0, limit), total: groups.length };
      },
      // An activity logged here is not in this list: it is read from its edges.
      listObjects: async (_ws: string, object: string, req: { filter?: Filter[] }) => read("listObjects", { rows: objectRows(caller.access, object, req.filter?.[0]), nextCursor: null, total: 0, projectedThrough: {} }),
      get: async (_ws: string, id: string) => {
        serviceReads.push("get");
        const account = ACCOUNTS.find((a) => a.id === id);
        return account && sees(caller.access, id) ? { account: { ...account, stream: null }, contacts: CONTACTS.filter((c) => c.accountId === id && sees(caller.access, c.id)) } : null;
      },
    }),
  }),
  "lib/providers/emailFind.ts": (real) => ({ ...real, findWorkEmail: async () => { providerCalls.push("email"); return { email: stubs.email, emailStatus: stubs.email ? "valid" : "invalid", provider: "treg", call: "providerCalls:stub", paid: Boolean(stubs.email) }; } }),
  "lib/providers/phoneFind.ts": (real) => ({ ...real, findPhone: async () => { providerCalls.push("phone"); return { status: stubs.phone ? "found" : "not_found", phone: stubs.phone, provider: "treg", call: "providerCalls:stub" }; } }),
  "lib/providers/meter.ts": (real) => ({ ...real, resolveFor: async () => ({ chain: [{ provider: "treg" }] }) }),
  "lib/llmResolver.ts": (real) => ({ ...real, resolveLlm: async () => { providerCalls.push("llm"); return stubs.llm ? { provider: "openai", model: "stub" } : null; } }),
  "credits.ts": (real) => ({ ...real, holdCredits: async () => ({ ok: true }) }),
  // The deal's plane as its real load query reads it (the caller sees the deal, canEdit), without people or touches.
  "dealPlays.ts": (real) => ({
    ...real,
    buildPlane: async (ctx: unknown, caller: { orgId: string; userId: string; access: Access }, streamId: string) => {
      const loaded = await (real.load as { handler: (ctx: unknown, args: unknown) => Promise<{ canEdit: boolean; recipe: unknown } | null> }).handler(ctx, { orgId: caller.orgId, userId: caller.userId, streamId, access: caller.access });
      return loaded && { canEdit: loaded.canEdit, recipe: loaded.recipe, deal: { domain: null, stage: null }, brief: {}, items: [], people: [], state: null };
    },
  }),
  "dealState.ts": (real) => ({ ...real, inputs: { handler: async () => ({ sources: [], inventory: [], inventoryLimited: false }) } }),
});

export function world(members: readonly Member[]) {
  Object.assign(stubs, { email: null, phone: null, llm: false });
  providerCalls.length = 0;
  serviceReads.length = 0;
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    fakeRecordAccounts: ACCOUNTS.map((a, i) => ({ _id: `fakeRecordAccounts:${i + 1}`, ws: ORG, recordId: a.id, row: a })),
    fakeRecordContacts: CONTACTS.map((c, i) => ({ _id: `fakeRecordContacts:${i + 1}`, ws: ORG, recordId: c.id, accountId: c.accountId, row: c })),
    users: [{ id: OWNER, role: "rep" }, ...members].map((m) => ({ _id: m.id, orgId: ORG, role: m.role, name: m.id, isActive: true })),
    orgRoles: members.filter((m) => m.capabilities).map((m) => ({ _id: `orgRoles:${m.id}`, orgId: ORG, key: m.role, name: m.role, base: "rep", capabilities: m.capabilities })),
    rolePermissions: members.filter((m) => m.rules).map((m) => ({ _id: `rolePermissions:${m.id}`, orgId: ORG, role: m.role, rules: m.rules })),
    canonEntities: [{ _id: DEAL, orgId: ORG, entityType: "opportunity", projectionTable: "deals", projectionId: "deals:d" }],
    deals: [{ _id: "deals:d", orgId: ORG, name: "Atlas renewal", primaryRepId: OWNER }],
    // The research the workspace's creator claimed at signup: offering.fillFromResearch starts from it.
    researchSessions: [{ _id: "researchSessions:r", token: "t", domain: "atlas.example", status: "ready", invitedEmail: "a@x", createdAt: 1, claimedByOrgId: ORG, companyFinding: { name: "Atlas", summary: "Renewals software", evidence: [] } }],
  });
  worldDb = db;
  const run = (ref: unknown, args: unknown): Promise<any> => {
    const parts = String(ref).split(".");
    return M[`${parts.slice(1, -1).join("/")}.ts`]![parts.at(-1)!]!.handler(ctx, args);
  };
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null }, runQuery: run, runMutation: run, runAction: run };
  const objects = M["objects.ts"]!;
  return {
    db,
    as(id: string, agent: string | null = null) {
      const user = db.rows("users").find((u) => u._id === id)!;
      const member = members.find((m) => m.id === id);
      signedIn = { user: { ...user, ...(member?.capabilities ? { capabilities: member.capabilities } : {}) }, agent, hides: member?.hides ?? [] };
    },
    call: (args: Record<string, unknown>) => objects.call!.handler(ctx, args),
    /** Start `admin`'s "view as" preview of `member`; `as(admin)` then signs in as the admin previewing. */
    preview: (admin: string, member: string) => db.insert("accessPreviews", { orgId: ORG, userId: admin, asUserId: member, expiresAt: Date.now() + 3_600_000 }),
    /** The workspace's people-to-company links and parents, as `from>to` (`*` when primary), and each record merged away. */
    links: () => [
      ...db.rows("associations").filter((e) => (e.association === "contact_account" || e.association === "account_parent") && e.active).map((e) => `${e.association}:${e.fromId}>${e.toId}${e.primary ? "*" : ""}`).sort(),
      ...db.rows("canonEntities").filter((e) => e.mergedInto).map((e) => `merged:${e.projectionId ?? e._id}`).sort(),
    ],
    /** A lead `owner` owns, made through objects.write as them; leaves them signed in. */
    async leadOf(owner: string) {
      this.as(owner);
      return (await run("api.objects.write", { object: "lead", values: { lastName: "Byron", company: "Analytical", ownerId: owner } })).streamId as string;
    },
    /** Connect HubSpot, which has the deal too, for `owner`. */
    async crmTwin(owner: string) {
      await db.insert("integrations", { orgId: ORG, provider: "hubspot", isActive: true });
      await db.insert("deals", { _id: "deals:twin", orgId: ORG, name: "Atlas renewal", primaryRepId: owner, crmId: "9001", crmProvider: "hubspot", currency: "USD" });
      await db.insert("canonEntities", { _id: TWIN, orgId: ORG, entityType: "opportunity", projectionTable: "deals", projectionId: "deals:twin" });
    },
    /** Run any Convex function as the signed-in member, by its name in the api: "dealLineItems.replace". */
    fn: (name: string, args: Record<string, unknown>) => run(`api.${name}`, args),
    callScoped: (args: Record<string, unknown>) => objects.callScoped!.handler(ctx, args),
    job: (args: Record<string, unknown>) => objects.job!.handler(ctx, args),
    describe: (object: string, args: Record<string, unknown> = {}) => objects.describe!.handler(ctx, { object, ...args }),
    methodMember: (access: unknown) => (objects.methodMember as unknown as (...args: unknown[]) => Promise<{ role: string; capabilities?: readonly string[] }>)(ctx, signedIn.user, access),
    /** Every record written in the workspace beyond the seeded deal, and every activity edge. */
    written: () => [...db.rows("canonEntities").filter((e) => e._id !== DEAL).map((e) => e._id), ...db.rows("associations").filter((e) => e.association === "activity_target").map((e) => e._id)],
    /** The deal's people, as `contact:role`. */
    roles: () => db.rows("associations").filter((e) => e.association === "deal_contact" && e.active).map((e) => `${e.toId}:${e.label}`),
  };
}
