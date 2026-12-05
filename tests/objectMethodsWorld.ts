/**
 * A workspace for the object methods (convex/lib/objects/methods.ts), run in process: one deal a rep owns, one company
 * and one person in the register, and the members a test names. `as` signs in as one of them.
 */
import type { ObjectRule } from "../convex/lib/access.ts";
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
/** The register: the companies and people the record service holds. A member sees those they do not hide. */
const REGISTER = new Set(["acc_1", "con_1"]);

const M = loadConvex(["objects.ts", "records.ts", "dealCommittee.ts", "activityTargets.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => signedIn.user, requireUser: async () => signedIn.user, agentClientOf: async () => signedIn.agent }),
  "records.ts": (real) => ({
    ...real,
    callerClient: () => ({ listRegister: async (_ws: string, _object: string, req: { filter: Array<{ value: string[] }> }) => ({ rows: req.filter[0]!.value.filter((id) => REGISTER.has(id) && !signedIn.hides.includes(id)).map((id) => ({ id })) }) }),
  }),
});

export function world(members: readonly Member[]) {
  const db = memoryDb({
    organizations: [{ _id: ORG }],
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
    describe: (object: string) => objects.describe!.handler(ctx, { object }),
    methodMember: (access: unknown) => (objects.methodMember as unknown as (...args: unknown[]) => Promise<{ role: string; capabilities?: readonly string[] }>)(ctx, signedIn.user, access),
    /** Every record written in the workspace beyond the seeded deal, and every activity edge. */
    written: () => [...db.rows("canonEntities").filter((e) => e._id !== DEAL).map((e) => e._id), ...db.rows("associations").filter((e) => e.association === "activity_target").map((e) => e._id)],
    /** The deal's people, as `contact:role`. */
    roles: () => db.rows("associations").filter((e) => e.association === "deal_contact" && e.active).map((e) => `${e.toId}:${e.label}`),
  };
}
