/**
 * Invariant I1 (docs/object-contract.md): `describe` marks a method allowed exactly when admitMethod admits the
 * caller, and a call on a record that passes admitRecord then runs exactly when the method is allowed. The second half
 * runs the real handlers and the job methods' real actions (providers stubbed), so it also holds each declaration to
 * the checks of the function it wraps.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { accessOf, canSeeRecord, type ObjectRule } from "../convex/lib/access.ts";
import { describeObject } from "../convex/lib/objects/describe.ts";
import { admitMethod, admitRecord, CORE_METHODS, CUSTOM, methodsOf } from "../convex/lib/objects/methods.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { DEAL, OWNER, TWIN, world } from "./objectMethodsWorld.ts";

const settings = { profile: "ci", testCases: Number(process.env.CANONCRM_HEGEL_CASES ?? 400), seed: 7 };
/** The standard objects with methods; a custom object's are tested in objectMethods.test.ts, with an object made there. */
const OBJECTS = (Object.keys(CORE_METHODS) as Array<keyof typeof CORE_METHODS>).filter((o): o is Exclude<keyof typeof CORE_METHODS, typeof CUSTOM> => o !== CUSTOM);
const ME = "users:me";
/** An admin who sets a case up before ME calls (the merge an undoMerge undoes). */
const SETUP = "users:setup";

/** A member's role, its workspace capabilities when it is a workspace role, and its record rules on the method objects. */
function drawMember(tc: hegel.TestCase) {
  const role = tc.draw(gs.sampledFrom(["admin", "manager", "rep", "other", "role_custom"]));
  const capabilities = role === "role_custom" ? (tc.draw(gs.booleans()) ? ["deals.write"] : []) : undefined;
  const rules: ObjectRule[] = OBJECTS.flatMap((object) => tc.draw(gs.booleans())
    ? [{ object, read: tc.draw(gs.booleans()), edit: tc.draw(gs.booleans()), visibility: tc.draw(gs.sampledFrom(["all", "team", "own"] as const)) }]
    : []);
  return { role, capabilities, rules, agent: tc.draw(gs.sampledFrom([null, "claude"])) };
}

test("describe allows a method exactly when admitMethod admits the caller", () => {
  hegel.test((tc) => {
    const { role, capabilities, rules, agent } = drawMember(tc);
    const preview = tc.draw(gs.booleans()) ? { adminId: "users:admin", asUserId: ME, asName: "Me" } : undefined;
    const access = accessOf({ userId: ME, role, rules, ...(preview ? { preview } : {}) });
    const member = { role, ...(capabilities ? { capabilities } : {}) };
    for (const object of OBJECTS) {
      const described = describeObject({ object, def: resolveObjectDef(STANDARD_OBJECTS[object]), access, member, agent, dealsWrite: false, icpOptions: [], aiSlugs: new Set() });
      assert.deepEqual(described.methods.map((m) => [m.name, m.allowed]), methodsOf(object).map((m) => [m.name, admitMethod({ access, member, agent }, m) === null]));
    }
  }, settings);
});

test("a call on a record that passes admitRecord runs exactly when describe allows the method", async () => {
  await hegel.testAsync(async (tc) => {
    const { role, capabilities, rules, agent } = drawMember(tc);
    // applyLineItemsAmount needs lines on the deal first (a data precondition, not access): objectMethods.test.ts compares it role by role.
    const { object, of, name, key, decl } = tc.draw(gs.sampledFrom(OBJECTS.flatMap(methodsOf).filter((m) => m.key !== "deal.applyLineItemsAmount")));
    const ownsDeal = tc.draw(gs.booleans());
    {
      const w = world([{ id: ME, role, ...(capabilities ? { capabilities } : {}), rules }, { id: SETUP, role: "admin" }]);
      if (ownsDeal) await w.db.patch("deals:d", { primaryRepId: ME });
      const lead = object === "lead" ? await w.leadOf(OWNER) : null;
      let offering: string | undefined;
      if (key === "offering.refreshFromWebsite") {
        w.as(SETUP);
        offering = (await w.fn("objects.write", { object, values: { name: "Atlas", website: "https://atlas.example" } })).streamId;
      }
      // A deal is joined with the copy a connected CRM brought (a data precondition, not access).
      if (object === "deal" && ["dismissDuplicates", "merge", "undoMerge"].includes(name)) await w.crmTwin(ownsDeal ? ME : OWNER);
      // undoMerge undoes a merge into the record: one an admin made first (a data precondition, not access).
      let mergeId: string | undefined;
      if (name === "undoMerge") {
        w.as(SETUP);
        mergeId = object === "deal" ? (await w.fn("dealTwins.join", { pairs: [{ own: DEAL, twin: TWIN }] })).joined[0]!.mergeId
          : (await w.fn("recordMerges.merge", { object, survivorId: object === "account" ? "acc_1" : "con_1", loserIds: [object === "account" ? "acc_3" : "con_2"], picks: {} })).mergeId;
      }
      w.as(ME, agent);
      const caller = { access: accessOf({ userId: ME, role, rules }), member: { role, ...(capabilities ? { capabilities } : {}) }, agent };
      const owner = ownsDeal ? ME : OWNER;
      // The register's company and person are unowned, so a role sees them unless its rules hide the object.
      const record = object === "deal" ? { seen: canSeeRecord(caller.access, "deal", true, owner), ownerId: owner }
        : { seen: canSeeRecord(caller.access, object, true, object === "lead" ? OWNER : null), ownerId: null };
      // A method on the object runs on no record; the rest on the record, or on each of the records, drawn.
      if (decl.target !== "object" && admitRecord(caller, { object, of, name, key, decl }, record) !== null) return;
      // Arguments that name a company or person the role does not see are invalid, not a refused call.
      const named = ({ setRole: "contact", removeRole: "contact", findEmail: "account", findPhone: "account", linkAccount: "account", unlinkAccount: "account", makePrimaryAccount: "account" } as Record<string, string>)[name];
      if (named && !canSeeRecord(caller.access, named, true, null)) return;
      // A company with people the role does not see is not merged away: a fact of that company, not of the method.
      if (key === "account.merge" && !canSeeRecord(caller.access, "contact", true, null)) return;
      const allowed = (await w.describe(object)).methods.find((m: { name: string }) => m.name === name).allowed;
      const id = offering ?? (object === "deal" ? DEAL : object === "account" ? "acc_1" : object === "lead" ? lead! : "con_1");
      const target = decl.target === "record" ? { id } : decl.target === "records" ? { ids: object === "deal" ? [DEAL, TWIN] : object === "account" ? ["acc_1", "acc_2"] : ["con_1", "con_2"] } : {};
      const args = ({
        logActivity: { kind: "note", values: { body: "Called" } }, setRole: { contactId: "con_1", role: "champion" }, removeRole: { contactId: "con_1" },
        findPeople: { maxCredits: 1000 }, findBuyers: { levels: ["vp"] }, findEmail: { accountId: "acc_1" }, findPhone: { accountId: "acc_1" },
        setAutomaticMerges: { enabled: false }, replaceLineItems: { expected: [], lines: [] },
        linkAccount: { accountId: "acc_3" }, unlinkAccount: { accountId: "acc_1" }, makePrimaryAccount: { accountId: "acc_1" }, setParent: { parentId: "acc_3" },
        merge: object === "deal" ? { loserIds: [TWIN] } : { loserIds: [object === "account" ? "acc_3" : "con_2"], picks: {} }, undoMerge: { mergeId },
      } as Record<string, Record<string, unknown>>)[name];
      const ran = await w.callScoped({ object, ...target, method: name, ...(args ? { args } : {}) }).then((answer: { status: string }) => answer.status !== "invalid", () => false);
      assert.equal(ran, allowed, `${role} ${JSON.stringify(rules)} ${object}.${name} owns=${ownsDeal}`);
    }
  }, settings);
});
