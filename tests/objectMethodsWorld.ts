/**
 * A workspace for the object methods (convex/lib/objects/methods.ts), run in process: one deal a rep owns, one company
 * and one person in the register, and the members a test names. `as` signs in as one of them. The job methods run
 * their real actions; every provider and model call is a stub that records what it was asked (`providerCalls`).
 */
import { canSeeRecord, type Access, type ObjectRule } from "../convex/lib/access.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

export const ORG = "organizations:o";
export const DEAL = "canonEntities:deal";
export const OWNER = "users:owner";
/**
 * A member: a built-in role, or a workspace role (based on rep) holding `capabilities`; `rules` are its role's record
 * rules, and `hides` the register ids their scoped client does not return.
 */
export type Member = { id: string; role: string; capabilities?: string[]; rules?: ObjectRule[]; hides?: string[] };

let signedIn: { user: Record<string, unknown> | null; agent: string | null; hides: readonly string[] } = { user: null, agent: null, hides: [] };
/** The register: the companies and people the record service holds, unowned. A member sees those their role's rules admit and they do not hide. */
const REGISTER = new Set(["acc_1", "con_1"]);
const ACCOUNT = { id: "acc_1", domain: "atlas.example", name: "Atlas", updatedAt: "2026-12-01T00:00:00Z" };
const CONTACT = { id: "con_1", accountId: "acc_1", fullName: "Ada Lovelace", updatedAt: "2026-12-01T00:00:00Z" };
const sees = (access: Access, id: string) => REGISTER.has(id) && !signedIn.hides.includes(id) && canSeeRecord(access, id.startsWith("acc_") ? "account" : "contact", true, null);

/** What a test sets for the stubs: the email or phone a lookup finds, and whether the caller has ChatGPT connected. */
export const stubs = { email: null as string | null, phone: null as string | null, llm: false };
/** Every provider or model call the stubs answered. */
export const providerCalls: string[] = [];

const M = loadConvex(["objects.ts", "records.ts", "dealCommittee.ts", "activityTargets.ts", "companyPeople.ts", "dealState.ts", "dealStateActions.ts", "dealPlays.ts", "canon.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn.user, requireUser: async () => signedIn.user, agentClientOf: async () => signedIn.agent }),
  "records.ts": (real) => ({
    ...real,
    callerClient: (_ctx: unknown, caller: { access: Access }) => ({
      listRegister: async (_ws: string, _object: string, req: { filter: Array<{ value: string[] }> }) => ({ rows: req.filter[0]!.value.filter((id) => sees(caller.access, id)).map((id) => ({ id })) }),
      get: async (_ws: string, id: string) => (id === ACCOUNT.id && sees(caller.access, id) ? { account: ACCOUNT, contacts: sees(caller.access, CONTACT.id) ? [CONTACT] : [] } : null),
    }),
  }),
  "lib/providers/emailFind.ts": (real) => ({ ...real, findWorkEmail: async () => { providerCalls.push("email"); return { email: stubs.email, emailStatus: stubs.email ? "valid" : "invalid", provider: "treg", call: "providerCalls:stub", paid: Boolean(stubs.email) }; } }),
  "lib/providers/phoneFind.ts": (real) => ({ ...real, findPhone: async () => { providerCalls.push("phone"); return { status: stubs.phone ? "found" : "not_found", phone: stubs.phone, provider: "treg", call: "providerCalls:stub" }; } }),
  "lib/providers/meter.ts": (real) => ({ ...real, resolveFor: async () => ({ chain: [{ provider: "treg" }] }) }),
  "lib/canon/partyLedger.ts": (real) => ({ ...real, writeFoundEmail: async () => ({ status: "applied" }), editPartyRecord: async () => ({ status: "applied" }) }),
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
  const db = memoryDb({
    organizations: [{ _id: ORG }],
    fakeRecordAccounts: [{ _id: "fakeRecordAccounts:1", ws: ORG, recordId: ACCOUNT.id, row: ACCOUNT }],
    fakeRecordContacts: [{ _id: "fakeRecordContacts:1", ws: ORG, recordId: CONTACT.id, accountId: ACCOUNT.id, row: CONTACT }],
    users: [{ id: OWNER, role: "rep" }, ...members].map((m) => ({ _id: m.id, orgId: ORG, role: m.role, name: m.id, isActive: true })),
    orgRoles: members.filter((m) => m.capabilities).map((m) => ({ _id: `orgRoles:${m.id}`, orgId: ORG, key: m.role, name: m.role, base: "rep", capabilities: m.capabilities })),
    rolePermissions: members.filter((m) => m.rules).map((m) => ({ _id: `rolePermissions:${m.id}`, orgId: ORG, role: m.role, rules: m.rules })),
    canonEntities: [{ _id: DEAL, orgId: ORG, entityType: "opportunity", projectionTable: "deals", projectionId: "deals:d" }],
    deals: [{ _id: "deals:d", orgId: ORG, name: "Atlas renewal", primaryRepId: OWNER }],
  });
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
    callScoped: (args: Record<string, unknown>) => objects.callScoped!.handler(ctx, args),
    job: (args: Record<string, unknown>) => objects.job!.handler(ctx, args),
    describe: (object: string) => objects.describe!.handler(ctx, { object }),
    methodMember: (access: unknown) => (objects.methodMember as unknown as (...args: unknown[]) => Promise<{ role: string; capabilities?: readonly string[] }>)(ctx, signedIn.user, access),
    /** Every record written in the workspace beyond the seeded deal, and every activity edge. */
    written: () => [...db.rows("canonEntities").filter((e) => e._id !== DEAL).map((e) => e._id), ...db.rows("associations").filter((e) => e.association === "activity_target").map((e) => e._id)],
    /** The deal's people, as `contact:role`. */
    roles: () => db.rows("associations").filter((e) => e.association === "deal_contact" && e.active).map((e) => `${e.toId}:${e.label}`),
  };
}
