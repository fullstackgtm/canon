/**
 * M5b (docs/object-contract.md): a person's companies, a company's parent, merges and their undo, and a record's
 * activities, by method. Each method runs the function the record page runs, through objects.callScoped, so these
 * tests compare the two as the same member: what each answers, and what each leaves in the workspace.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { CORE_METHODS, methodOf } from "../convex/lib/objects/methods.ts";
import { BUCKET_MAX, GROUP_IDS_MAX } from "../convex/lib/objects/duplicates.ts";
import { MERGE_RECORDS_MAX } from "../convex/lib/canon/partyMerge.ts";
import { METHOD_COVERS, methodCoverGaps } from "../src/app/mcp/_canonCallTool.ts";
import { newObject } from "../convex/lib/objects/customObjects.ts";
import { DEAL, ORG, OWNER, serviceReads, world, type Member } from "./objectMethodsWorld.ts";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
type World = ReturnType<typeof world>;
const ADMIN = "users:admin";

/** What a call came to: the status it answered, or denied when it threw or answered invalid. */
const outcome = (p: Promise<unknown>) => p.then((r) => {
  const status = (r as { status?: string } | null)?.status;
  return status === "invalid" ? "denied" : status ?? "applied";
}, () => "denied");
/** What a refused call answered, for comparing refusals: its thrown message, or its answer. */
const answer = (p: Promise<unknown>) => p.then((r) => JSON.stringify(plain(r)), (e: Error) => `error:${e.message}`);

const MEMBERS: Member[] = [
  { id: ADMIN, role: "admin" },
  { id: "users:manager", role: "manager" },
  { id: "users:rep", role: "rep" },
  { id: "users:cleaner", role: "role_cleaner", capabilities: ["cleanup.run"] },
  // Rules belong to a role, so each member with rules has a role of its own (a workspace role, here holding cleanup.run).
  { id: "users:ownAccounts", role: "role_own", capabilities: ["cleanup.run"], rules: [{ object: "account", visibility: "own", unowned: false }] },
  { id: "users:teamContacts", role: "role_team", capabilities: ["cleanup.run"], rules: [{ object: "contact", visibility: "team", unowned: false }] },
  { id: "users:noEdit", role: "role_noedit", capabilities: ["cleanup.run"], rules: [{ object: "contact", edit: false }, { object: "account", edit: false }] },
  { id: "users:noDelete", role: "role_nodelete", capabilities: ["cleanup.run"], rules: [{ object: "contact", delete: false }, { object: "account", delete: false }] },
  { id: "users:locked", role: "role_locked", capabilities: ["cleanup.run"], rules: [{ object: "account", fields: [{ apiName: "industry", level: "readOnly" }] }, { object: "contact", fields: [{ apiName: "title", level: "hidden" }] }] },
  { id: "users:noCompanyWrite", role: "role_nocompanywrite", capabilities: ["cleanup.run"], rules: [{ object: "contact", fields: [{ apiName: "accountId", level: "readOnly" }] }] },
  { id: "users:noReadEdit", role: "role_noreadedit", capabilities: ["cleanup.run"], rules: [{ object: "contact", read: false, edit: true }, { object: "account", read: false, edit: true }] },
  // An admin whose scoped client hides the record a call runs on, or the one it names.
  { id: "users:hidesTarget", role: "admin", hides: ["acc_1", "con_1"] },
  { id: "users:hidesArg", role: "admin", hides: ["acc_3", "con_2"] },
  // An admin viewing as a rep: reads as the rep, and writes nothing.
  { id: "users:previewer", role: "admin" },
];

const SEES_TOO_FEW = new Set(["users:ownAccounts", "users:teamContacts", "users:hidesTarget", "users:hidesArg"]);

/** The new write methods, each beside the function it wraps, with what a case needs done first (as the admin). */
type Case = { call: Record<string, unknown>; fn: [string, Record<string, unknown>]; before?: (w: World) => Promise<Record<string, unknown>> };
const merged = (object: "account" | "contact") => async (w: World) => {
  const [survivorId, loser] = object === "account" ? ["acc_1", "acc_3"] : ["con_1", "con_2"];
  return { mergeId: (await w.fn("recordMerges.merge", { object, survivorId, loserIds: [loser], picks: {} })).mergeId as string };
};
const CASES: Record<string, (extra: Record<string, unknown>) => Case> = {
  "contact.linkAccount": () => ({ call: { object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3", primary: true } }, fn: ["associations.link", { contactId: "con_1", accountId: "acc_3", primary: true }] }),
  "contact.unlinkAccount": () => ({ call: { object: "contact", id: "con_1", method: "unlinkAccount", args: { accountId: "acc_1" } }, fn: ["associations.unlink", { contactId: "con_1", accountId: "acc_1" }] }),
  "contact.makePrimaryAccount": () => ({
    before: async (w) => (await w.fn("associations.link", { contactId: "con_1", accountId: "acc_3" }), {}),
    call: { object: "contact", id: "con_1", method: "makePrimaryAccount", args: { accountId: "acc_3" } }, fn: ["associations.makePrimary", { contactId: "con_1", accountId: "acc_3" }],
  }),
  "account.setParent": () => ({ call: { object: "account", id: "acc_1", method: "setParent", args: { parentId: "acc_3" } }, fn: ["associations.setParent", { accountId: "acc_1", parentId: "acc_3" }] }),
  "account.merge": () => ({ call: { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } }, fn: ["recordMerges.merge", { object: "account", survivorId: "acc_1", loserIds: ["acc_3"], picks: {} }] }),
  "contact.merge": () => ({ call: { object: "contact", id: "con_1", method: "merge", args: { loserIds: ["con_2"], picks: {} } }, fn: ["recordMerges.merge", { object: "contact", survivorId: "con_1", loserIds: ["con_2"], picks: {} }] }),
  "account.undoMerge": ({ mergeId }) => ({ before: merged("account"), call: { object: "account", id: "acc_1", method: "undoMerge", args: { mergeId } }, fn: ["recordMerges.undo", { mergeId }] }),
  "contact.undoMerge": ({ mergeId }) => ({ before: merged("contact"), call: { object: "contact", id: "con_1", method: "undoMerge", args: { mergeId } }, fn: ["recordMerges.undo", { mergeId }] }),
};

/** In a fresh workspace, as `member` (or as an agent connection of the admin): the method, or the function it wraps. */
async function attempt(key: string, member: string, way: "method" | "function", agent: string | null = null) {
  const w = world(MEMBERS);
  w.as(ADMIN);
  const extra = (await CASES[key]!({}).before?.(w)) ?? {};
  const c = CASES[key]!(extra);
  if (member === "users:previewer") await w.preview("users:previewer", "users:rep");
  w.as(member, agent);
  const allowed = (await w.describe(String(c.call.object))).methods.find((m: { name: string }) => m.name === c.call.method).allowed as boolean;
  const reads = serviceReads.length;
  const status = await outcome(way === "method" ? w.callScoped(c.call) : w.fn(c.fn[0], c.fn[1]));
  return { status, links: w.links(), allowed, read: serviceReads.length > reads };
}

test("each new method answers as the function it wraps, and leaves the same links and merges, member by member", async () => {
  for (const key of Object.keys(CASES)) {
    for (const { id } of MEMBERS) {
      const byMethod = await attempt(key, id, "method");
      const byFunction = await attempt(key, id, "function");
      assert.deepEqual([byMethod.status, byMethod.links], [byFunction.status, byFunction.links], `${key} as ${id}`);
      // describe never allows what the function refuses for the role, and the method never runs what describe refuses.
      if (!byMethod.allowed) assert.equal(byMethod.status, "denied", `${key} not allowed for ${id}`);
      // describe judges the role; a member who sees too few records to run it is refused by the record, not the role.
      if (!SEES_TOO_FEW.has(id)) assert.equal(byMethod.allowed, byFunction.status !== "denied", `describe ${key} as ${id}`);
      // A role the method refuses is refused before the record service is read.
      if (!byMethod.allowed) assert.equal(byMethod.read, false, `${key} as ${id} read the record service before refusing the role`);
    }
    const asAgent = await attempt(key, ADMIN, "method", "claude");
    assert.deepEqual([asAgent.status, asAgent.links], [(await attempt(key, ADMIN, "function", "claude")).status, (await attempt(key, ADMIN, "function", "claude")).links], `${key} as an agent`);
  }
});

test("one case per method through objects.callScoped: each answers at commit, a repeat lands once or is refused", async () => {
  const w = world([{ id: ADMIN, role: "admin" }]);
  w.as(ADMIN);
  const call = (call: Record<string, unknown>) => w.callScoped(call).then(plain);
  assert.deepEqual(await call({ object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3" } }), { status: "applied", id: "con_1" });
  assert.deepEqual(await call({ object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3" } }), { status: "unchanged", id: "con_1" });
  assert.deepEqual(await call({ object: "contact", id: "con_1", method: "makePrimaryAccount", args: { accountId: "acc_3" } }), { status: "applied", id: "con_1" });
  assert.deepEqual(await call({ object: "contact", id: "con_1", method: "unlinkAccount", args: { accountId: "acc_1" } }), { status: "applied", id: "con_1" });
  assert.deepEqual(await call({ object: "account", id: "acc_1", method: "setParent", args: { parentId: "acc_3" } }), { status: "applied", id: "acc_1" });
  assert.deepEqual(w.links(), ["account_parent:acc_1>acc_3", "contact_account:con_1>acc_3*"]);
  assert.deepEqual(await call({ object: "account", id: "acc_1", method: "setParent", args: { parentId: null } }), { status: "applied", id: "acc_1" });
  // A company its own parent is refused by the edge writer, answered invalid as setRole answers its refusals.
  assert.equal((await call({ object: "account", id: "acc_1", method: "setParent", args: { parentId: "acc_1" } })).status, "invalid");

  const merge = await call({ object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } });
  assert.deepEqual([merge.status, merge.id, merge.value.survivorId, typeof merge.value.mergeId], ["applied", "acc_1", "acc_1", "string"]);
  assert.ok(w.links().includes("merged:acc_3"));
  // The loser still lists in the register until the projector hides it: merging it again is refused, and changes nothing.
  const after = w.links();
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } }), /already merged/);
  await assert.rejects(w.callScoped({ object: "account", id: "acc_3", method: "setParent", args: { parentId: null } }), /merged into another record/);
  assert.deepEqual(w.links(), after);
  // undoMerge runs on the record the merge kept: on another, the merge reads as missing.
  await assert.rejects(w.callScoped({ object: "account", id: "acc_2", method: "undoMerge", args: { mergeId: merge.value.mergeId } }), /Merge not found/);
  await assert.rejects(w.callScoped({ object: "contact", id: "con_1", method: "undoMerge", args: { mergeId: merge.value.mergeId } }), /Merge not found/);
  assert.deepEqual(await call({ object: "account", id: "acc_1", method: "undoMerge", args: { mergeId: merge.value.mergeId } }), { status: "applied", id: "acc_1", value: { kept: [] } });
  assert.ok(!w.links().includes("merged:acc_3"));
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "undoMerge", args: { mergeId: merge.value.mergeId } }), /already undone/);

  const people = await call({ object: "contact", id: "con_1", method: "merge", args: { loserIds: ["con_2"], picks: { title: "con_2" } } });
  assert.equal(people.status, "applied");
  assert.deepEqual(await call({ object: "contact", id: "con_1", method: "undoMerge", args: { mergeId: people.value.mergeId } }), { status: "applied", id: "con_1", value: { kept: [] } });

  // A method that makes no record takes no idempotency key, and says so only once the call is admitted.
  await assert.rejects(w.callScoped({ object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3" }, idempotencyKey: "k" }), /takes no idempotencyKey/);
  for (const [object, id] of [["account", "acc_1"], ["contact", "con_1"], ["deal", DEAL]] as const) {
    assert.deepEqual(await call({ object, id, method: "activities" }), { status: "done", id, value: plain(await w.fn("activityTargets.forRecord", { object, id })) });
  }
  const lead = await w.leadOf(OWNER);
  w.as(ADMIN);
  assert.equal((await call({ object: "lead", id: lead, method: "activities" })).status, "done");
});

test("activities reads what forRecord reads, to members who see the record, and refuses one they do not see as not found", async () => {
  const w = world(MEMBERS);
  for (const { id } of MEMBERS.filter((m) => m.id !== "users:previewer")) {
    w.as(id);
    for (const [object, record] of [["account", "acc_1"], ["contact", "con_1"], ["deal", DEAL]] as const) {
      const direct = plain(await w.fn("activityTargets.forRecord", { object, id: record }));
      const byMethod = await w.callScoped({ object, id: record, method: "activities" }).then((r: { value: unknown }) => plain(r.value), (e: Error) => `error:${e.message}`);
      // forRecord answers a record the caller does not see, or an object its role cannot read, with no activities; the
      // method refuses both (D4).
      assert.ok(typeof byMethod === "string" ? direct.activities.length === 0 : JSON.stringify(byMethod) === JSON.stringify(direct), `${object}.activities as ${id}`);
    }
  }
  w.as("users:hidesTarget");
  await assert.rejects(w.callScoped({ object: "account", id: "acc_1", method: "activities" }), /Record not found/);
});

test("activities show a non-empty timeline as forRecord does: each activity names only the records the caller sees, without the fields their role hides (#1569)", async () => {
  const w = world([
    { id: ADMIN, role: "admin" },
    { id: "users:hidesAda", role: "admin", hides: ["con_1"] },
    { id: "users:noBody", role: "role_nobody", rules: [{ object: "note", fields: [{ apiName: "body", level: "hidden" }] }] },
    { id: "users:noNotes", role: "role_nonotes", rules: [{ object: "note", read: false }] },
    { id: "users:ownDeals", role: "role_owndeals", rules: [{ object: "deal", visibility: "own", unowned: false }] },
    { id: "users:hidesGrace", role: "admin", hides: ["con_3"] },
    { id: "users:noCompany", role: "role_nocompany", rules: [{ object: "contact", fields: [{ apiName: "accountId", level: "hidden" }] }] },
  ]);
  w.as(ADMIN);
  await w.db.patch("deals:d", { companyId: "acc_1" });
  /** The timeline by method, checked against forRecord's, as `who id body [targets]` lines. */
  const timeline = async (member: string, object: string, id: string) => {
    w.as(member);
    const byMethod = plain((await w.callScoped({ object, id, method: "activities" })).value);
    assert.deepEqual(byMethod, plain(await w.fn("activityTargets.forRecord", { object, id })), `${object} ${id} as ${member}`);
    return byMethod.activities.map((a: { id: string; body: string; targets: Array<{ name: string }> }) => `${a.id} ${a.body} [${a.targets.map((t) => t.name).join(", ")}]`);
  };
  assert.deepEqual(await timeline(ADMIN, "account", "acc_1"), ["note_1 Kickoff with Ada [Atlas, Ada Lovelace]", "note_2 Pricing call [Ada Lovelace, Atlas renewal]"]);
  assert.deepEqual(await timeline(ADMIN, "contact", "con_1"), ["note_1 Kickoff with Ada [Atlas, Ada Lovelace]", "note_2 Pricing call [Ada Lovelace, Atlas renewal]"]);
  assert.deepEqual(await timeline(ADMIN, "deal", DEAL), ["note_2 Pricing call [Ada Lovelace, Atlas renewal]"]);
  // A person the caller does not see is left out of every activity's records.
  assert.deepEqual(await timeline("users:hidesAda", "account", "acc_1"), ["note_1 Kickoff with Ada [Atlas]", "note_2 Pricing call [Atlas renewal]"]);
  assert.deepEqual(await timeline("users:hidesAda", "deal", DEAL), ["note_2 Pricing call [Atlas renewal]"]);
  // A hidden field comes back without its value: the note reads as its title.
  assert.deepEqual(await timeline("users:noBody", "account", "acc_1"), ["note_1 Kickoff [Atlas, Ada Lovelace]", "note_2 Pricing [Ada Lovelace, Atlas renewal]"]);
  assert.deepEqual(await timeline("users:noNotes", "account", "acc_1"), []);
  // Grace works at another company and is linked to Atlas by an edge alone. A note about her is on Atlas's timeline
  // only for a role that sees her and which company a person is at, also when the address asks for that note (#2219).
  await w.db.insert("associations", { orgId: ORG, association: "contact_account", fromId: "con_3", toId: "acc_1", active: true, primary: false, createdAt: 1 });
  assert.ok((await timeline(ADMIN, "account", "acc_1")).includes("note_3 Call with Grace [Grace Hopper]"));
  for (const member of ["users:hidesGrace", "users:noCompany"]) {
    assert.ok(!(await timeline(member, "account", "acc_1")).some((a: string) => a.startsWith("note_3")), member);
    assert.ok(!(await w.fn("activityTargets.forRecord", { object: "account", id: "acc_1", entry: "note_3" })).activities.some((a: { id: string }) => a.id === "note_3"), member);
  }
  // A deal the caller does not see reads as a deal that does not exist.
  w.as("users:hidesAda");
  const missing = await answer(w.callScoped({ object: "deal", id: "canonEntities:nothing", method: "activities" }));
  await w.db.patch("deals:d", { primaryRepId: "users:someoneElse" });
  w.as("users:ownDeals");
  assert.equal(await answer(w.callScoped({ object: "deal", id: DEAL, method: "activities" })), await answer(w.callScoped({ object: "deal", id: "canonEntities:nothing", method: "activities" })));
  assert.equal(missing, "error:Record not found");
});

/**
 * A caller who may not see a record learns nothing from naming it: missing, hidden, and hidden after a merge answer
 * alike, by register id and by stream id, as the record a method runs on and as the one it names.
 */
test("missing, hidden and hidden-and-merged records answer the same, for every new method, in either place", async () => {
  /** Each method: its call with `target` and `arg` in their places, and which kind of record each place takes. */
  const shapes: Array<{ key: string; target: "account" | "contact"; arg?: "account" | "contact"; call: (target: string, arg: string) => Record<string, unknown> }> = [
    { key: "linkAccount", target: "contact", arg: "account", call: (t, a) => ({ object: "contact", id: t, method: "linkAccount", args: { accountId: a } }) },
    { key: "unlinkAccount", target: "contact", arg: "account", call: (t, a) => ({ object: "contact", id: t, method: "unlinkAccount", args: { accountId: a } }) },
    { key: "makePrimaryAccount", target: "contact", arg: "account", call: (t, a) => ({ object: "contact", id: t, method: "makePrimaryAccount", args: { accountId: a } }) },
    { key: "setParent", target: "account", arg: "account", call: (t, a) => ({ object: "account", id: t, method: "setParent", args: { parentId: a } }) },
    { key: "account.merge", target: "account", arg: "account", call: (t, a) => ({ object: "account", id: t, method: "merge", args: { loserIds: [a], picks: {} } }) },
    { key: "contact.merge", target: "contact", arg: "contact", call: (t, a) => ({ object: "contact", id: t, method: "merge", args: { loserIds: [a], picks: {} } }) },
    { key: "account.undoMerge", target: "account", call: (t) => ({ object: "account", id: t, method: "undoMerge", args: { mergeId: "m" } }) },
    { key: "contact.undoMerge", target: "contact", call: (t) => ({ object: "contact", id: t, method: "undoMerge", args: { mergeId: "m" } }) },
    { key: "account.activities", target: "account", call: (t) => ({ object: "account", id: t, method: "activities" }) },
    { key: "contact.activities", target: "contact", call: (t) => ({ object: "contact", id: t, method: "activities" }) },
    { key: "account.findPeopleStatus", target: "account", call: (t) => ({ object: "account", id: t, method: "findPeopleStatus" }) },
  ];
  const kinds = { account: { visible: "acc_1", other: "acc_3", merged: "acc_3", into: "acc_1" }, contact: { visible: "con_1", other: "con_2", merged: "con_2", into: "con_1" } } as const;
  /**
   * The id a caller cannot see, in a fresh workspace: missing, a register row their client hides, or one merged into
   * another record and hidden; each by register id, and the merged one also by its stream id.
   */
  async function unseen(kind: "account" | "contact", variant: "missing" | "hidden" | "merged" | "mergedStream" | "missingStream", hide: string) {
    const w = world([{ id: ADMIN, role: "admin" }, { id: "users:narrow", role: "admin", hides: [hide] }]);
    w.as(ADMIN);
    const k = kinds[kind];
    let id = variant === "missing" ? `${kind === "account" ? "acc" : "con"}_404` : variant === "missingStream" ? "canonEntities:nothing" : k.merged;
    if (variant === "merged" || variant === "mergedStream") {
      await w.fn("recordMerges.merge", { object: kind, survivorId: k.into, loserIds: [k.merged], picks: {} });
      if (variant === "mergedStream") id = w.db.rows("canonEntities").find((e) => e.mergedInto && e.projectionId === k.merged)!._id;
    }
    w.as("users:narrow");
    return { w, id };
  }
  for (const shape of shapes) {
    for (const place of ["target", "arg"] as const) {
      if (place === "arg" && !shape.arg) continue;
      const kind = place === "target" ? shape.target : shape.arg!;
      const seen = (k: "account" | "contact") => kinds[k].visible;
      const answers = new Map<string, string>();
      for (const variant of ["missing", "hidden", "merged", "mergedStream", "missingStream"] as const) {
        const { w, id } = await unseen(kind, variant, kinds[kind].merged);
        // The other place holds a record the caller sees (a merge's survivor is the one it sees, so the loser is hidden).
        const call = place === "target" ? shape.call(id, shape.arg ? seen(shape.arg) : "") : shape.call(seen(shape.target), id);
        const before = w.links();
        const reads = serviceReads.length;
        answers.set(variant, await answer(w.callScoped(call)));
        assert.deepEqual(w.links(), before, `${shape.key} ${place} ${variant} changed nothing`);
        assert.ok(serviceReads.length >= reads);
      }
      assert.equal(new Set(answers.values()).size, 1, `${shape.key} with an unseen ${place}: ${JSON.stringify([...answers])}`);
      assert.match([...answers.values()][0]!, place === "target" ? /^error:Record not found$/ : /"status":"invalid"/, `${shape.key} ${place}`);
    }
  }
});

test("a records method's ids and a merge's losers are counted and named once before anything is read", async () => {
  const w = world([{ id: ADMIN, role: "admin" }, { id: "users:narrow", role: "admin", hides: ["acc_2"] }]);
  w.as(ADMIN);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `acc_${i + 1}`);
  const refused = async (call: Record<string, unknown>, field: string) => {
    const reads = serviceReads.length;
    const r = plain(await w.callScoped(call));
    assert.equal(r.status, "invalid", JSON.stringify(call));
    assert.equal(r.errors[0].field, field);
    assert.equal(serviceReads.length, reads, `${JSON.stringify(call)} read the record service`);
  };
  for (const method of ["previewMerge", "dismissDuplicates"]) {
    await refused({ object: "account", ids: ["acc_1"], method }, "ids");
    await refused({ object: "account", ids: ids((method === "previewMerge" ? GROUP_IDS_MAX : BUCKET_MAX) + 1), method }, "ids");
    await refused({ object: "account", ids: ids(150), method }, "ids");
    await refused({ object: "account", ids: ["acc_1", "acc_1"], method }, "ids");
    await refused({ object: "account", ids: ["acc_1", " acc_1 "], method }, "ids");
    // A person's ids on the company object name no company: not found, and nothing dismissed.
    await assert.rejects(w.callScoped({ object: "account", ids: ["con_1", "con_2"], method }), /Record not found/);
  }
  await refused({ object: "account", id: "acc_1", method: "merge", args: { loserIds: [], picks: {} } }, "loserIds");
  await refused({ object: "account", id: "acc_1", method: "merge", args: { loserIds: ids(MERGE_RECORDS_MAX).slice(1).concat("acc_99"), picks: {} } }, "loserIds");
  await refused({ object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3", "acc_3"], picks: {} } }, "loserIds");
  await refused({ object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_1"], picks: {} } }, "loserIds");
  // One hidden record among visible ones: refused as not found, and no dismissal is kept.
  w.as("users:narrow");
  await assert.rejects(w.callScoped({ object: "account", ids: ["acc_1", "acc_2"], method: "dismissDuplicates" }), /Record not found/);
  await assert.rejects(w.fn("duplicates.dismiss", { object: "account", ids: ["acc_1", "acc_2"] }), /Record not found/);
  assert.deepEqual(w.db.rows("duplicateDismissals"), []);
  // The merge dialog's limit is one number on both sides.
  assert.equal(GROUP_IDS_MAX, MERGE_RECORDS_MAX);
});

test("an agent can read and change nightly merges only for an admin", async () => {
  const w = world([{ id: ADMIN, role: "admin" }, { id: "users:manager", role: "manager" }]);
  const setting = async () => (await w.callScoped({ object: "contact", method: "duplicates" })).value.automaticMerges;
  const turnOff = () => w.callScoped({ object: "contact", method: "setAutomaticMerges", args: { enabled: false } });
  w.as("users:manager", "agent");
  assert.equal(await setting(), undefined);
  assert.equal(await outcome(turnOff()), "denied");
  w.as(ADMIN, "agent");
  assert.equal(await setting(), true);
  assert.equal(await outcome(turnOff()), "applied");
  assert.equal(await setting(), false);
});

test("contact duplicates, previewMerge and dismissDuplicates answer as the duplicates view does, to the same members", async () => {
  const w = world([
    { id: ADMIN, role: "admin" },
    { id: "users:narrow", role: "admin", hides: ["con_2"] },
    { id: "users:cleaner", role: "role_cleaner", capabilities: ["cleanup.run"], rules: [{ object: "contact", fields: [{ apiName: "title", level: "readOnly" }] }] },
  ]);
  const pair = ["con_1", "con_2"];
  for (const member of [ADMIN, "users:narrow", "users:cleaner", OWNER]) {
    w.as(member);
    const same = async (call: Record<string, unknown>, fn: string, args: Record<string, unknown>) => {
      const direct = await w.fn(fn, args).then(plain, () => "denied");
      assert.deepEqual(await w.callScoped(call).then((r: { value: unknown }) => plain(r.value), () => "denied"), direct, `${String(call.method)} as ${member}`);
    };
    await same({ object: "contact", method: "duplicates" }, "duplicates.list", { object: "contact" });
    if (member !== "users:narrow") await same({ object: "contact", ids: pair, method: "previewMerge" }, "recordMerges.preview", { object: "contact", ids: pair });
  }
  w.as("users:narrow");
  await assert.rejects(w.callScoped({ object: "contact", ids: pair, method: "previewMerge" }), /Record not found/);
  await assert.rejects(w.callScoped({ object: "contact", ids: pair, method: "dismissDuplicates" }), /Record not found/);
  w.as("users:cleaner");
  await assert.rejects(w.callScoped({ object: "contact", ids: pair, method: "previewMerge" }), /title is hidden or read-only/);
  w.as(OWNER);
  await assert.rejects(w.callScoped({ object: "contact", ids: pair, method: "dismissDuplicates" }));
  assert.deepEqual(w.db.rows("duplicateDismissals"), []);
  w.as(ADMIN);
  assert.deepEqual(plain(await w.callScoped({ object: "contact", ids: pair, method: "dismissDuplicates" })), { status: "applied" });
  assert.deepEqual((await w.callScoped({ object: "contact", method: "duplicates" })).value.cards, []);
});

test("an admin viewing as a member reads as that member through callScoped, and every write method is refused", async () => {
  const w = world([{ id: ADMIN, role: "admin" }, { id: "users:narrow", role: "rep", rules: [{ object: "contact", visibility: "own", unowned: false }] }]);
  w.as(ADMIN);
  await w.db.patch("deals:d", { companyId: "acc_1" });
  await w.preview(ADMIN, "users:narrow");
  const reads: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
    [{ object: "account", id: "acc_1", method: "related" }, "associations.related", { object: "account", id: "acc_1" }],
    [{ object: "account", method: "duplicates" }, "duplicates.list", { object: "account" }],
    [{ object: "contact", method: "duplicates" }, "duplicates.list", { object: "contact" }],
    [{ object: "deal", id: DEAL, method: "roles" }, "dealCommittee.forDeal", { streamId: DEAL }],
    [{ object: "account", id: "acc_1", method: "dealRoles" }, "dealCommittee.forCompany", { companyId: "acc_1" }],
    [{ object: "account", id: "acc_1", method: "activities" }, "activityTargets.forRecord", { object: "account", id: "acc_1" }],
    [{ object: "account", id: "acc_1", method: "findPeopleStatus" }, "companyPeople.read", { accountId: "acc_1" }],
  ];
  for (const [call, fn, args] of reads) {
    const direct = await w.fn(fn, args).then(plain, () => "denied");
    assert.deepEqual(await w.callScoped(call).then((r: { value: unknown }) => plain(r.value), () => "denied"), direct, `${String(call.object)}.${String(call.method)} in a preview`);
  }
  // The previewed rep sees no people: a person reads as missing, as the rep would find it.
  await assert.rejects(w.callScoped({ object: "contact", id: "con_1", method: "related" }), /Record not found/);
  // previewMerge needs cleanup.run, which the previewed rep does not hold.
  await assert.rejects(w.callScoped({ object: "account", ids: ["acc_1", "acc_2"], method: "previewMerge" }));
  const writes = [
    { object: "account", ids: ["acc_1", "acc_2"], method: "dismissDuplicates" },
    { object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [], lines: [] } },
    { object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: 0, expected: [] } },
    { object: "deal", id: DEAL, method: "setRole", args: { contactId: "con_1", role: "champion" } },
    { object: "contact", id: "con_1", method: "linkAccount", args: { accountId: "acc_3" } },
    { object: "account", id: "acc_1", method: "setParent", args: { parentId: "acc_3" } },
    { object: "account", id: "acc_1", method: "merge", args: { loserIds: ["acc_3"], picks: {} } },
    { object: "account", id: "acc_1", method: "undoMerge", args: { mergeId: "m" } },
  ];
  const before = [w.links(), w.written()];
  for (const call of writes) await assert.rejects(w.callScoped(call), /viewing as/, `${call.object}.${call.method} in a preview`);
  assert.deepEqual([w.links(), w.written()], before);
});

test("describe refuses a method on an object the role cannot read, even where it may edit (#1569)", async () => {
  const w = world([{ id: "users:blind", role: "role_blind", capabilities: ["deals.write", "cleanup.run"], rules: [{ object: "deal", read: false, edit: true }, { object: "contact", read: false, edit: true }] }]);
  w.as("users:blind");
  const allowed = async (object: string) => Object.fromEntries((await w.describe(object)).methods.map((m: { name: string; allowed: boolean }) => [m.name, m.allowed]));
  assert.ok(Object.values(await allowed("deal")).every((a) => a === false), JSON.stringify(await allowed("deal")));
  assert.ok(Object.values(await allowed("contact")).every((a) => a === false), JSON.stringify(await allowed("contact")));
  await assert.rejects(w.callScoped({ object: "deal", id: DEAL, method: "setRole", args: { contactId: "con_1", role: "champion" } }), /cannot read deal/);
});

test("describe lists the new methods with their risk, and only replaceLineItems names an older approval key (M6)", async () => {
  const w = world([{ id: ADMIN, role: "admin" }]);
  w.as(ADMIN);
  const listed = async (object: string) => Object.fromEntries((await w.describe(object)).methods.map((m: { name: string; risk: string; heldAs?: string; allowed: boolean }) => [m.name, [m.risk, m.heldAs ?? null, m.allowed]]));
  const contact = await listed("contact");
  assert.deepEqual([contact.linkAccount, contact.unlinkAccount, contact.makePrimaryAccount, contact.merge, contact.undoMerge, contact.activities], [
    ["write", null, true], ["dangerous", null, true], ["write", null, true], ["dangerous", null, true], ["dangerous", null, true], ["read", null, true],
  ]);
  const account = await listed("account");
  assert.deepEqual([account.setParent, account.merge, account.undoMerge, account.activities, account.findPeopleStatus], [["write", null, true], ["dangerous", null, true], ["dangerous", null, true], ["read", null, true], ["read", null, true]]);
  assert.deepEqual((await listed("deal")).replaceLineItems, ["dangerous", "canon_delete_record", true]);
  assert.equal(methodOf("deal", "activities")?.decl.risk, "read");
  assert.ok(Object.hasOwn(CORE_METHODS.lead, "activities") && Object.hasOwn(CORE_METHODS.custom, "activities"));
});

test("the parity list counts merges, links and activities covered only where a method reaches them on every object", () => {
  assert.deepEqual(methodCoverGaps(), []);
  const without = (...keys: string[]) => Object.fromEntries(Object.entries(METHOD_COVERS).filter(([key]) => !keys.includes(key)));
  assert.deepEqual(methodCoverGaps(without("account.merge")), ["recordMerges:merge on account"]);
  assert.deepEqual(methodCoverGaps(without("contact.undoMerge")), ["recordMerges:undo on contact"]);
  assert.deepEqual(methodCoverGaps(without("custom.activities", "lead.activities")), ["activityTargets:forRecord on lead", "activityTargets:forRecord on custom"]);
});

test("a stale line list naming a line the deal does not have answers conflict, with or without its version (#1569)", async () => {
  const w = world([{ id: ADMIN, role: "admin" }]);
  w.as(ADMIN);
  const product = await w.fn("objects.write", { object: "product", values: { name: "Seat", unitPrice: 500, active: true } });
  const stranger = (await w.fn("objects.write", { object: "product", values: { name: "Other", unitPrice: 1, active: true } })).streamId as string;
  const line = { productId: product.streamId, quantity: 1, unitPrice: 500, totalPrice: 500 };
  const before = w.written();
  for (const unknown of [{ id: stranger }, { id: stranger, version: 1 }]) {
    const r = plain(await w.callScoped({ object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [], lines: [{ ...line, ...unknown }] } }));
    assert.deepEqual([r.status, r.value], ["conflict", { expected: [] }], JSON.stringify(unknown));
  }
  assert.deepEqual(w.written(), before);
});

test("applyLineItemsAmount checks expectedVersion on a deal with no hot row (#1569)", async () => {
  const w = world([{ id: ADMIN, role: "admin" }]);
  w.as(ADMIN);
  const product = await w.fn("objects.write", { object: "product", values: { name: "Seat", unitPrice: 500, active: true } });
  await w.callScoped({ object: "deal", id: DEAL, method: "replaceLineItems", args: { expected: [], lines: [{ productId: product.streamId, quantity: 2, unitPrice: 500, totalPrice: 1000 }] } });
  const expected = (await w.fn("dealLineItems.forDeal", { deal: DEAL })).lines.map((l: { id: string; version: number }) => ({ id: l.id, version: l.version }));
  assert.equal(w.db.rows("recordRows").some((r) => r.streamId === DEAL), false);
  const stale = plain(await w.callScoped({ object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: 5, expected } }));
  assert.deepEqual([stale.status, stale.version], ["conflict", 0]);
  assert.equal((await w.fn("objects.get", { streamId: DEAL }))?.values.amount, undefined);
  assert.equal((await w.callScoped({ object: "deal", id: DEAL, method: "applyLineItemsAmount", args: { expectedVersion: 0, expected } })).status, "applied");
});

test("a custom object's methods reach only its own records, and none of an archived object (#1569)", async () => {
  const w = world([]);
  const make = async (label: string) => {
    const { apiName, ext } = newObject({ label, pluralLabel: `${label}s`, icon: "briefcase", titleLabel: "Name" }, []);
    const defId = await w.db.insert("objectDefs", { orgId: ORG, apiName, ...ext });
    w.as(OWNER);
    return { apiName, defId, record: (await w.fn("objects.write", { object: apiName, values: { "custom.name": `${label} one` } })).streamId as string };
  };
  const project = await make("Project");
  const venue = await make("Venue");
  const note = (object: string, id: string) => ({ object, id, method: "logActivity", args: { kind: "note", values: { body: "Kickoff" } } });
  assert.equal((await w.callScoped(note(project.apiName, project.record))).status, "applied");
  const before = w.written();
  await assert.rejects(w.callScoped(note(project.apiName, venue.record)), /Record not found/);
  await assert.rejects(w.callScoped({ object: project.apiName, id: venue.record, method: "activities" }), /Record not found/);
  const def = (await w.db.get(venue.defId))!;
  await w.db.patch(venue.defId, { object: { ...(def.object as object), archivedAt: 1 } });
  await assert.rejects(w.callScoped(note(venue.apiName, venue.record)), /Record not found/);
  await assert.rejects(w.callScoped({ object: venue.apiName, id: venue.record, method: "activities" }), /Record not found/);
  assert.deepEqual(w.written(), before);
});

test("undo dismisses the pair even when the restored company is later absorbed by a third", async () => {
  const w = world(MEMBERS);
  w.as(ADMIN);
  const join = (survivorId: string, loser: string) => w.fn("recordMerges.merge", { object: "account", survivorId, loserIds: [loser], picks: {} });
  await w.fn("recordMerges.undo", { mergeId: (await join("acc_1", "acc_3")).mergeId });
  assert.deepEqual(w.db.rows("duplicateDismissals").map((d) => [d.a, d.b]), [["acc_1", "acc_3"]]);
  await join("acc_2", "acc_3");
  await assert.rejects(join("acc_1", "acc_2"), { name: "ConvexError" });
});

test("an archived deal follows its company through a merge and its undo and stays archived", async () => {
  const w = world(MEMBERS);
  w.as(ADMIN);
  const deal = () => w.db.rows("deals").find((d) => d._id === "deals:d")!;
  await w.db.patch("deals:d", { companyId: "acc_3" });
  await w.fn("objects.remove", { object: "deal", streamId: DEAL });
  assert.ok(deal().archivedAt);
  const { mergeId } = await merged("account")(w);
  assert.equal(deal().companyId, "acc_1");
  assert.ok(deal().archivedAt);
  assert.equal((await w.fn("recordMerges.undo", { mergeId })).kept.length, 0);
  assert.equal(deal().companyId, "acc_3");
  assert.ok(deal().archivedAt);
  // The ledger agrees with the row: a restore brings it back at its own company.
  await w.fn("objects.restore", { object: "deal", streamId: DEAL });
  assert.deepEqual([deal().companyId, deal().archivedAt], ["acc_3", undefined]);
});

test("a company with more deals than a merge can read stays visible", async () => {
  const w = world(MEMBERS);
  w.as(ADMIN);
  for (let i = 0; i < 201; i++) await w.db.insert("deals", { orgId: ORG, companyId: "acc_3", name: "Renewal" });
  await assert.rejects(merged("account")(w), { name: "ConvexError" });
  assert.equal(w.db.rows("deals").filter((d) => d.companyId === "acc_3").length, 201);
});

test("two live sequence enrollments cannot collapse onto the same person", async () => {
  const w = world(MEMBERS);
  w.as(ADMIN);
  for (const contactId of ["con_1", "con_2"]) await w.db.insert("sequenceEnrollments", { orgId: ORG, contactId, state: "active" });
  await assert.rejects(merged("contact")(w), { name: "ConvexError" });
  assert.equal(w.db.rows("recordMerges").length, 0);
});

async function plannedStep(target: { role: string } | { contactId: string }) {
  const w = world(MEMBERS);
  w.as(ADMIN);
  const play = { orgId: ORG, streamId: DEAL };
  const playId = await w.db.insert("dealPlays", play);
  const stepId = await w.db.insert("dealPlaySteps", { orgId: ORG, playId, ...target, state: "planned", channel: "linkedin" });
  const save = (contactId: string) => w.fn("dealPlays.saveDrafts", { ...play, drafts: [{ stepId, contactId, body: "automatic" }] });
  // Each new link gets its own time: roles go to the earliest holder, and two calls can land in one millisecond.
  let at = 0;
  const role = async (contactId: string, role = "user") => {
    const linked = new Set(w.db.rows("associations").map((e) => e._id));
    await w.fn("dealCommittee.apply", { ...play, userId: ADMIN, command: { op: "setRole", contactId, role } });
    for (const e of w.db.rows("associations")) if (!linked.has(e._id)) await w.db.patch(e._id, { createdAt: ++at });
  };
  const legacy = (contactId: string, slot = "user") => w.db.insert("dealContacts", {
    orgId: ORG, dealId: "deals:d", contactId, contactName: contactId, slot, updatedAt: 1, setBy: ADMIN,
  });
  const edit = (contactId: string, body: string, at?: number) => w.fn("dealPlays.setDraft", { streamId: DEAL, stepId, contactId, body, at });
  const read = async () => (await w.fn("dealPlays.get", { streamId: DEAL })).steps[0];
  const give = (contactId: string) => w.fn("dealPlays.saveStep", { streamId: DEAL, stepId, title: "Reach out", channel: "linkedin", contactId });
  /** Who the step is for, the message shown for them, and the messages listed beside it. */
  const shown = async () => {
    const step = await read();
    return plain([step.targetId, step.draft?.body ?? null, step.aside.map((m: { contactId: string; body: string }) => [m.contactId, m.body])]);
  };
  return { w, stepId, save, role, legacy, edit, read, give, shown };
}

test("a role step keeps its first holder through a merge and undo", async (t) => {
  for (const legacyDeal of [false, true]) {
    const { w, role, legacy, save } = await plannedStep({ role: "champion" });
    await (legacyDeal ? legacy : role)("con_2", "champion");
    const merge = await merged("contact")(w);
    const during = [await save("con_1"), await save("con_2")];
    await w.fn("recordMerges.undo", merge);
    assert.deepEqual([during, await save("con_2")], [[1, 0], 1]);
  }

  await t.test("a later holder cannot displace the survivor or replace the first holder's note", async () => {
    const { w, save, role, edit, read } = await plannedStep({ role: "user" });
    await role("con_2");
    await role("con_3");
    await edit("con_2", "Original");
    const merge = await merged("contact")(w);
    const during = await read();
    const saved = await save("con_3");
    await w.fn("recordMerges.undo", merge);
    assert.deepEqual([during.targetId, during.draft?.body, saved, (await read()).draft?.body], ["con_1", "Original", 0, "Original"]);
  });

  await t.test("a survivor already on the deal in another role moves nobody's message", async () => {
    // The merged person held the step: it passes to the next holder, and the message waits beside it for undo.
    const held = await plannedStep({ role: "user" });
    for (const [id, role] of [["con_2"], ["con_3"], ["con_1", "involved"]] as const) await held.role(id, role);
    await held.edit("con_2", "Original");
    const merge = await merged("contact")(held.w);
    assert.deepEqual(await held.shown(), ["con_3", null, [["con_2", "Original"]]]);
    assert.equal(await held.save("con_3"), 1);
    assert.deepEqual(await held.shown(), ["con_3", "automatic", [["con_2", "Original"]]]);
    await held.w.fn("recordMerges.undo", merge);
    assert.deepEqual(await held.shown(), ["con_2", "Original", []]);
    // The merged person came first in another role: the survivor doesn't jump ahead of the holder.
    const other = await plannedStep({ role: "user" });
    for (const [id, role] of [["con_2", "involved"], ["con_3"], ["con_1"]] as const) await other.role(id, role);
    await other.edit("con_3", "Original");
    await merged("contact")(other.w);
    const step = await other.read();
    assert.deepEqual([step.targetId, step.draft?.body, await other.save("con_1")], ["con_3", "Original", 0]);
  });

  await t.test("a message written over the keeper's belongs to the survivor", async () => {
    const { w, role, save, edit, read } = await plannedStep({ role: "user" });
    await role("con_2");
    await save("con_2");
    await w.fn("dealCommittee.removeFromDeal", { streamId: DEAL, contactId: "con_2" });
    await role("con_1");
    const merge = await merged("contact")(w);
    await edit("con_1", "For the survivor");
    await w.fn("recordMerges.undo", merge);
    const step = await read();
    assert.deepEqual([step.targetId, step.draft?.body, await save("con_1")], ["con_1", "For the survivor", 0]);
  });

  await t.test("without a merge, an old deal's person keeps every role they hold", async () => {
    const { legacy, read } = await plannedStep({ role: "user" });
    for (const [id, slot] of [["con_2"], ["con_2", "security"], ["con_3"]] as const) await legacy(id, slot);
    assert.equal((await read()).targetId, "con_2");
  });

  await t.test("an archived holder yields to the next person", async () => {
    const { w, role, read, save } = await plannedStep({ role: "user" });
    await role("con_2");
    await role("con_1");
    const streamId = await w.db.insert("canonEntities", { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "con_2" });
    await w.db.insert("ledgerEntries", { orgId: ORG, streamId, version: 1, body: { kind: "lifecycle", op: "delete" } });
    assert.deepEqual([(await read()).targetId, await save("con_2"), await save("con_1")], ["con_1", 0, 1]);
  });

  await t.test("a legacy survivor keeps its own role and appears once", async () => {
    const { w, legacy, save } = await plannedStep({ role: "user" });
    await legacy("con_2");
    await legacy("con_1", "security");
    const merge = await merged("contact")(w);
    const members = (await w.fn("dealCommittee.forDeal", { streamId: DEAL })).members;
    const saved = await save("con_1");
    await w.fn("recordMerges.undo", merge);
    assert.deepEqual([plain(members.map((m: { role: string }) => m.role)), saved, await save("con_2")], [["security"], 0, 1]);
  });

  await t.test("a legacy role survives conversion until the survivor is removed or reassigned", async () => {
    const { w, legacy, role, save, read, edit, stepId } = await plannedStep({ role: "user" });
    await legacy("con_2");
    const merge = await merged("contact")(w);
    assert.equal(await save("con_1"), 1);
    await role("con_3", "security");
    const seeded = (await read()).targetId;
    await w.fn("dealCommittee.removeFromDeal", { streamId: DEAL, contactId: "con_1" });
    const removed = (await read()).targetId;
    await edit("con_1", "");
    assert.equal((await w.db.get(stepId))?.draft, undefined);
    await role("con_1", "procurement");
    const survivor = (await w.fn("dealCommittee.forDeal", { streamId: DEAL })).members.find((m: { contactId: string }) => m.contactId === "con_1");
    assert.deepEqual([seeded, removed, (await read()).targetId, survivor?.role], ["con_1", null, null, "procurement"]);
    await w.fn("recordMerges.undo", merge);
    assert.equal((await read()).targetId, "con_2");
  });

  await t.test("a deal with more links than one read still lists its people and holds a merged person's place", async () => {
    const { w, role, save } = await plannedStep({ role: "user" });
    await role("con_2");
    await role("con_3");
    const merge = await merged("contact")(w);
    for (let i = 0; i < 200; i++) await w.db.insert("associations", { orgId: ORG, association: "deal_contact", fromId: DEAL, toId: `left_${i}`, label: "user", active: false, primary: false, createdAt: 1 });
    const { members } = await w.fn("dealCommittee.dealPeople", { orgId: ORG, userId: ADMIN, streamId: DEAL });
    assert.deepEqual(plain(members.map((m: { contactId: string; unavailable?: boolean }) => [m.contactId, m.unavailable ?? false])), [["con_2", true], ["con_3", false], ["con_1", false]]);
    assert.deepEqual([await save("con_1"), await save("con_3")], [0, 0]);
    await w.fn("recordMerges.undo", merge);
  });

  await t.test("a merge chain beyond the lookup limit blocks only the affected step", async () => {
    const { w, role, edit, read, save, stepId } = await plannedStep({ role: "user" });
    await role("con_2");
    await role("con_3", "security");
    await edit("con_2", "Original");
    const merge = await merged("contact")(w);
    const survivor = w.db.rows("canonEntities").find((e) => e.projectionId === "con_1")!;
    let previous = survivor._id;
    for (let i = 0; i < 8; i++) {
      const next = await w.db.insert("canonEntities", { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: `hop_${i}` });
      await w.db.patch(previous, { mergedInto: next });
      previous = next;
    }
    const step = await read();
    assert.deepEqual([step.targetId, step.draft, await save("hop_7")], [null, null, 0]);
    // Somebody names another person for the step: it is theirs, with room for a new message.
    await w.fn("dealPlays.saveStep", { streamId: DEAL, stepId, title: "Reach out", channel: "linkedin", contactId: "con_3" });
    const named = await read();
    assert.deepEqual([named.targetId, named.draft, await save("con_3")], ["con_3", null, 1]);
    await edit("con_3", "Hello");
    assert.equal((await read()).draft?.body, "Hello");
    await w.fn("dealPlays.saveStep", { streamId: DEAL, title: "Follow up", channel: "email" });
    await w.fn("dealPlays.removeStep", { streamId: DEAL, stepId });
    assert.equal((await read()).title, "Follow up");
    await w.db.patch(survivor._id, { mergedInto: undefined });
    await w.fn("recordMerges.undo", merge);
  });
});

test("a named step keeps the handwritten draft with its original recipient", async (t) => {
  const { w, stepId, save, role, edit, read } = await plannedStep({ contactId: "con_2" });
  await role("con_2");
  await edit("con_2", "My note");
  const merge = await merged("contact")(w);
  assert.equal((await w.db.get(stepId))?.contactId, "con_1");
  assert.equal(await save("con_1"), 0);
  assert.equal((await read()).draft.body, "My note");

  await t.test("a restricted viewer cannot see the recipient's message", async () => {
    w.as("users:teamContacts");
    const step = await read();
    assert.deepEqual([step.targetId, step.draft, step.aside.length], [null, null, 0]);
  });
  w.as(ADMIN);
  await edit("con_1", "Updated");
  await w.fn("recordMerges.undo", merge);
  const after = await read();
  assert.deepEqual([after.targetId, after.draft?.body, after.draft?.by], ["con_2", "Updated", "user"]);
});

test("a step that changes hands keeps the message somebody wrote, and the keeper still drafts", async (t) => {
  for (const target of [{ role: "user" }, { contactId: "con_2" }] as const) await t.test(`written to the survivor on a ${"role" in target ? "role" : "named"} step, then the merge is undone`, async () => {
    const s = await plannedStep(target);
    await s.role("con_2");
    const merge = await merged("contact")(s.w);
    await s.edit("con_1", "For the survivor");
    await s.w.fn("recordMerges.undo", merge);
    assert.deepEqual(await s.shown(), ["con_2", null, [["con_1", "For the survivor"]]]);
    assert.equal(await s.save("con_2"), 1);
    assert.deepEqual(await s.shown(), ["con_2", "automatic", [["con_1", "For the survivor"]]]);
    s.w.as("users:teamContacts");
    assert.deepEqual((await s.read()).aside.length, 0);
    s.w.as(ADMIN);
    await s.role("con_1", "involved");
    await s.give("con_1");
    assert.deepEqual(await s.shown(), ["con_1", "For the survivor", []]);
  });

  await t.test("the step is given to the survivor during a merge", async () => {
    const s = await plannedStep({ role: "user" });
    await s.role("con_2");
    await s.edit("con_2", "Hi Bob");
    const merge = await merged("contact")(s.w);
    await s.role("con_1", "involved");
    await s.give("con_1");
    await s.w.fn("recordMerges.undo", merge);
    assert.deepEqual(await s.shown(), ["con_1", null, [["con_2", "Hi Bob"]]]);
    assert.equal(await s.save("con_1"), 1);
  });

  await t.test("a message left from before the merge doesn't stop the keeper after the undo", async () => {
    const s = await plannedStep({ contactId: "con_3" });
    for (const id of ["con_2", "con_3"]) await s.role(id);
    await s.edit("con_3", "Hi Grace");
    await s.give("con_2");
    await s.w.fn("recordMerges.undo", await merged("contact")(s.w));
    assert.equal(await s.save("con_2"), 1);
    assert.deepEqual(await s.shown(), ["con_2", "automatic", [["con_3", "Hi Grace"]]]);
    // Removing it leaves the current draft; writing over that draft leaves nothing beside it.
    await s.edit("con_3", "");
    assert.deepEqual(await s.shown(), ["con_2", "automatic", []]);
    await s.edit("con_2", "Hi Bob");
    assert.deepEqual(await s.shown(), ["con_2", "Hi Bob", []]);
  });

  await t.test("an edit during a second merge stays with the person it was written to", async () => {
    const s = await plannedStep({ role: "user" });
    await s.role("con_2");
    await merged("contact")(s.w);
    await s.edit("con_1", "For the survivor");
    const { mergeId } = await s.w.fn("recordMerges.merge", { object: "contact", survivorId: "con_3", loserIds: ["con_1"], picks: {} });
    await s.edit("con_3", "Edited");
    assert.deepEqual(await s.shown(), ["con_3", "Edited", []]);
    await s.w.fn("recordMerges.undo", { mergeId });
    assert.deepEqual(await s.shown(), ["con_1", "Edited", []]);
  });

  await t.test("two messages meet on the survivor, and removing one twice leaves the other", async () => {
    const s = await plannedStep({ contactId: "con_2" });
    for (const id of ["con_1", "con_2", "con_3"]) await s.role(id);
    await s.edit("con_2", "Hi Bob");
    await s.give("con_1");
    await s.edit("con_1", "Hi Ada");
    await s.give("con_3");
    // Messages are told apart by their time, and two calls can land in one millisecond.
    const step = (await s.w.db.get(s.stepId))!;
    const messages = [step.draft, ...step.aside as object[]].map((m, i) => ({ ...m as object, at: i + 1 }));
    await s.w.db.patch(s.stepId, { draft: messages[0], aside: messages.slice(1) });
    const merge = await merged("contact")(s.w);
    const aside = async () => plain((await s.read()).aside.map((m: { contactId: string; merged: boolean; body: string }) => [m.contactId, m.merged, m.body]));
    assert.deepEqual(await aside(), [["con_1", false, "Hi Ada"], ["con_2", true, "Hi Bob"]]);
    // Somebody with narrowed access sees the survivor, and nobody knows whether they could see the merged person.
    s.w.as("users:ownAccounts");
    assert.deepEqual(await aside(), [["con_1", false, "Hi Ada"]]);
    s.w.as(ADMIN);
    await s.edit("con_1", "", 1);
    await assert.rejects(s.edit("con_1", "", 1), { name: "ConvexError" });
    await assert.rejects(s.edit("con_1", ""), { name: "ConvexError" });
    assert.deepEqual(await aside(), [["con_2", true, "Hi Bob"]]);
    assert.equal(await s.save("con_3"), 1);
    await assert.rejects(s.edit("con_1", "", 1), { name: "ConvexError" });
    await s.w.fn("recordMerges.undo", merge);
    assert.deepEqual(await s.shown(), ["con_3", "automatic", [["con_2", "Hi Bob"]]]);
    await s.edit("con_2", "");
    assert.deepEqual(await s.shown(), ["con_3", "automatic", []]);
    await s.edit("con_3", "");
    assert.deepEqual(await s.shown(), ["con_3", null, []]);
  });

  await t.test("a role passes on past an archived holder", async () => {
    const s = await plannedStep({ role: "user" });
    for (const id of ["con_2", "con_3", "con_1"]) await s.role(id);
    const streamId = await s.w.db.insert("canonEntities", { orgId: ORG, entityType: "contact", projectionTable: "recordContacts", projectionId: "con_2" });
    await s.w.db.insert("ledgerEntries", { orgId: ORG, streamId, version: 1, body: { kind: "lifecycle", op: "delete" } });
    await s.edit("con_3", "Hi Grace");
    await s.role("con_3", "involved");
    assert.equal(await s.save("con_1"), 1);
    assert.deepEqual(await s.shown(), ["con_1", "automatic", [["con_3", "Hi Grace"]]]);
  });
});
