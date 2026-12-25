import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { accessOf, type Access } from "../convex/lib/access.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";
import { createFakeRecordClient, createMemoryRecordStore } from "../convex/lib/recordClient.ts";
import { csvOf } from "../convex/lib/outbound/audience.ts";
import { countAudience } from "../convex/lib/outbound/count.ts";
import { withheldFields } from "../convex/lib/withheldFields.ts";
import { plainObjectDef, resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";

const user = { _id: "u", orgId: "ws", role: "rep" };
let access: Access = accessOf({ userId: "u", role: "rep" });
const store = createMemoryRecordStore();
const fields = ["custom.visible", "custom.secret", "custom.old"].map((apiName) => ({ apiName, fieldId: apiName, label: apiName, type: "text", ...(apiName === "custom.old" ? { archivedAt: 1 } : {}) }));
const greeting = { apiName: "custom.greeting", fieldId: "custom.greeting", label: "Greeting", type: "formula", returns: "text", formula: "concat('Hi ', title)" };
const customFields = fields as never[];
const contactDef = plainObjectDef(resolveObjectDef(STANDARD_OBJECTS.contact, { registryVersion: 1, customFields }));
const base = createFakeRecordClient({ store, objects: { rows: async () => ({ rows: [], defs: [contactDef], heads: {} }) } });
const files = loadConvex(["audiences.ts", "audienceActions.ts", "linkedinCadences.ts", "objects.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user }),
  "permissions.ts": (real) => ({ ...real, accessFor: async () => access }),
  "records.ts": (real) => ({ ...real, clientFor: () => base, callerClient: (_ctx: unknown, who: { access: Access }) => scopedRecordClient(base, [who.access], async () => null) }),
  "lib/objects/orgDefs.ts": (real) => ({ ...real, loadOrgObject: async () => ({ fields: [...fields, greeting] }) }),
  "lib/metadataFields.ts": (real) => ({ ...real, metadataFields: async (_ctx: unknown, _org: unknown, who: Access) => withheldFields([who], [{ ...contactDef, fields: [...contactDef.fields, greeting as never] }]) }),
  "lib/objects/write.ts": (real) => ({ ...real, materialize: async () => ({ state: {} }) }),
  "lib/objects/fold.ts": (real) => ({ ...real, project: () => ({ values: { "custom.visible": "hello", "custom.secret": "private", "custom.old": "retired" } }) }),
}, { process: { env: { UNIPILE_API_KEY: "fixture", UNIPILE_DSN: "fixture" } } });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const summary = { total: 2, withEmail: 2, customVariables: ["secret"], computedAt: 1 };
const db = memoryDb({
  audiences: [{ _id: "aud", orgId: "ws", createdBy: "u", name: "People", shared: true, filter: [], summary }],
  users: [user],
  canonEntities: [{ _id: "stream", orgId: "ws", entityType: "contact" }],
  linkedinAccounts: [{ _id: "sender", orgId: "ws", userId: "u", tier: "premium", status: "connected" }],
  linkedinCadences: [{ _id: "cad", orgId: "ws", senderAccountId: "sender", status: "active", steps: [{ kind: "invite" }] }],
});
async function seedPeople() {
  await store.putContacts("ws", ["u", "peer"].map((ownerId) => ({ id: `con_${ownerId}`, accountId: "", fullName: ownerId, ownerId, status: "new", updatedAt: 1, email: `${ownerId}@example.com`, ...(ownerId === "u" ? { stream: "stream", custom: { "custom.visible": "hello", "custom.secret": "private" } } : {}), linkedinUrl: `https://linkedin.com/in/person-${ownerId}` })));
}
const writes: unknown[] = [];
const ctx = { db, runQuery: async (ref: unknown, args: unknown): Promise<unknown> => {
  const [module, name] = String(ref).replace(/^internal\./, "").split(".");
  return files[`${module}.ts`][name].handler(ctx, args);
}, runMutation: async (_ref: unknown, args: unknown) => { writes.push(args); return { inserted: 1, raced: [] }; } };

test("audience list hides system summaries from visibility and field restricted viewers", async () => {
  for (const rules of [[{ object: "deal", visibility: "own" as const, unowned: false }], [{ object: "account", visibility: "own" as const, unowned: false }], [{ object: "contact", visibility: "own" as const, unowned: false }], [{ object: "contact", fields: [{ apiName: "custom.secret", level: "hidden" as const }] }], []]) {
    access = accessOf({ ...user, userId: "u", rules });
    const rows = await files["audiences.ts"].list.handler(ctx, {});
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(rows[0].summary ?? null)), rules.length ? null : summary);
  }
});

test("LinkedIn preview and enrollment resolve only people visible to the enrolling member", async () => {
  await seedPeople();
  for (const restricted of [true, false]) {
    access = accessOf({ ...user, userId: "u", rules: restricted ? [{ object: "contact", visibility: "own", unowned: false }] : [] });
    const preview = await files["linkedinCadences.ts"].previewEnroll.handler(ctx, { cadenceId: "cad", audienceId: "aud" });
    assert.equal(preview.total, restricted ? 1 : 2);
    writes.length = 0;
    await files["linkedinCadences.ts"].enroll.handler(ctx, { cadenceId: "cad", audienceId: "aud", expectToEnroll: preview.enroll });
    const candidates = writes.flatMap((w: any) => w.candidates);
    assert.deepEqual(candidates.map((c: any) => c.contactId).sort(), restricted ? ["con_u"] : ["con_peer", "con_u"]);
  }
});

test("view as can preview a LinkedIn audience but cannot enroll it", async () => {
  await seedPeople();
  access = accessOf({ userId: "u", role: "rep", preview: { adminId: "admin", asUserId: "u", asName: "Rep" } });
  const args = { cadenceId: "cad", audienceId: "aud" };
  const { previewEnroll, enroll } = files["linkedinCadences.ts"];
  writes.length = 0;
  const preview = await previewEnroll.handler(ctx, args);
  assert.equal(preview.enroll, 2);
  await assert.rejects(enroll.handler(ctx, { ...args, expectToEnroll: preview.enroll }), /read-only preview/);
  assert.equal(writes.length, 0);
});

test("outbound custom projection removes fields hidden by any principal, preserving visible CSV columns", async () => {
  const restricted = accessOf({ ...user, userId: "u", rules: [{ object: "contact", fields: [{ apiName: "custom.secret", level: "hidden" }] }] });
  const full = accessOf({ ...user, userId: "u" });
  for (const accesses of [[restricted], [full, restricted], [full], []]) {
    const values = await files["objects.ts"].customFieldValues.handler(ctx, { orgId: "ws", streamIds: ["stream"], accesses });
    assert.equal(values.stream["custom.visible"], "hello");
    assert.equal(values.stream["custom.secret"], accesses.includes(restricted) ? undefined : "private");
    assert.equal(values.stream["custom.old"], undefined, "an archived field leaves exports");
    const csv = csvOf([{ id: "con_u", fullName: "U", email: null, title: null, company: null, phone: null, linkedinUrl: null, custom: values.stream }]);
    assert.equal(csv.includes("secret"), !accesses.includes(restricted));
  }
});


test("audience preview and CSV use caller field limits through the outbound resolver", async () => {
  await seedPeople();
  for (const restricted of [true, false]) {
    access = accessOf({ ...user, userId: "u", rules: restricted ? [{ object: "contact", fields: [{ apiName: "custom.secret", level: "hidden" }] }] : [] });
    const preview = await files["audienceActions.ts"].preview.handler(ctx, { audienceId: "aud" });
    assert.equal(preview.total, 2);
    assert.equal(preview.withEmail, 2);
    assert.equal(preview.customVariables.includes("secret"), !restricted);
    assert.ok(preview.customVariables.includes("visible"));
    const result = await files["audienceActions.ts"].exportCsv.handler(ctx, { audienceId: "aud" });
    assert.equal(result.count, 2);
    assert.equal(result.csv.includes("private"), !restricted);
    assert.ok(result.csv.includes("hello"));
  }
});

test("counting an audience gives what reading its people gives, and only a count of everyone is kept", async () => {
  const person = (id: string, title: string, rest: object = {}) => ({ id, accountId: "", fullName: id, title, status: "new", updatedAt: 1, ownerId: "u", ...rest });
  const worked = (stream: string) => ({ stream, custom: { "custom.visible": "hello", "custom.secret": "private" } });
  await store.putContacts("counts", [
    person("cfo", "CFO", { email: "cfo@example.com" }), person("cfo_theirs", "CFO", { email: "theirs@example.com", ownerId: "peer" }), person("cfo_no_email", "CFO"),
    person("ceo", "CEO", { email: "ceo@example.com", ...worked("ceo_stream") }), person("ceo_theirs", "CEO", { ownerId: "peer" }),
    person("ceo_archived", "CEO", { email: "gone@example.com", deletedAt: 5 }), person("cto", "CTO", { email: "cto@example.com" }),
  ] as never);
  const stored: any[] = [];
  const all = [{ _id: "aud", orgId: "counts", createdBy: "u", name: "People", shared: true, filter: [] as unknown[] }];
  const tables = (filter: unknown[], added: string[]) => memoryDb({
    audiences: [{ ...all[0], filter }], canonEntities: [{ _id: "ceo_stream", orgId: "counts", entityType: "contact" }],
    audienceAdditions: added.map((contactId, i) => ({ _id: `add${i}`, orgId: "counts", audienceId: "aud", contactId })),
  });
  const [cfos, nobody] = [[{ field: "title", op: "eq", value: "CFO" }], [{ field: "title", op: "eq", value: "Pilot" }]];
  const added = ["cfo", "ceo", "ceo_theirs", "ceo_archived", "erased"];
  const hide = (apiName: string) => [{ object: "contact", fields: [{ apiName, level: "hidden" as const }] }];
  const readers = { everyone: [], own: [{ object: "contact", visibility: "own" as const, unowned: false }], noEmail: hide("email"), noSecret: hide("custom.secret"), viewAs: [], readOnlyAgent: [] };
  const previousOrg = user.orgId;
  user.orgId = "counts";
  const seen: Record<string, unknown> = {};
  try {
    for (const [reader, rules] of Object.entries(readers)) for (const [filter, ids] of [[[], []], [cfos, []], [cfos, added], [nobody, added], [nobody, []]] as const) {
      const db = tables([...filter], [...ids]);
      const reads = { ...ctx, db, runQuery: async (ref: unknown, args: unknown) => {
        const [module, name] = String(ref).replace(/^internal\./, "").split(".");
        return files[`${module}.ts`][name].handler({ ...ctx, db }, args);
      }, runMutation: async (_ref: unknown, args: unknown) => { stored.push(args); } };
      access = {
        ...accessOf({ userId: "u", role: "rep", rules, ...(reader === "viewAs" ? { preview: { adminId: "admin", asUserId: "u", asName: "Rep" } } : {}) }),
        ...(reader === "readOnlyAgent" ? { readOnly: true } : {}),
      };
      stored.length = 0;
      const { computedAt, push, ...counted } = await files["audienceActions.ts"].preview.handler(reads, { audienceId: "aud" });
      const { contacts } = await (files["audienceActions.ts"].audienceContacts as any)(reads, { orgId: "counts", userId: "u", role: "rep", access }, "aud");
      const label = `${reader} ${JSON.stringify(filter)} +${ids.length}`;
      assert.deepEqual(plain(counted), {
        total: contacts.length, withEmail: contacts.filter((c: any) => c.email).length,
        customVariables: [...new Set<string>(contacts.flatMap((c: any) => Object.keys(c.custom)))].sort(),
      }, label);
      assert.deepEqual(plain(stored.map((s) => s.summary)), reader === "everyone" ? [{ ...plain(counted), computedAt }] : [], label);
      seen[label] = counted.total;
    }
  } finally {
    user.orgId = previousOrg;
  }
  assert.equal(seen[`everyone ${JSON.stringify(cfos)} +5`], 6, "three CFOs and three of the five added; one added person is a CFO already and one is gone");
  assert.equal(seen[`own ${JSON.stringify(cfos)} +5`], 4);
});

test("a hand-added person who stops matching the filter while it is counted is counted once", async () => {
  let title = "CFO";
  const { total } = await countAudience({
    lists: async (requests) => {
      const rows = title === "CFO" ? [{ id: "sam" }] : [];
      title = "CTO";
      return requests.map(() => ({ rows, total: rows.length })) as never;
    },
    seesEmail: true, customFields: [], added: async (ids) => ids.map(() => ({ customFields: [] })),
  }, [{ field: "title", op: "eq", value: "CFO" }], ["sam"]);
  assert.equal(total, 1);
});

test("a custom field only a member past the first page has is still reported in use", async () => {
  const people = Array.from({ length: 450 }, (_, i) => ({ id: `p${i}`, accountId: "", fullName: `P${i}`, title: "CFO", status: "new", updatedAt: i + 1, custom: i === 0 ? { "custom.secret": "x" } : { "custom.visible": "hello" } }));
  await store.putContacts("many", people as never);
  const requests: number[] = [];
  const filter = [1, 20].map((anyGroup) => ({ field: "title", op: "eq" as const, value: "CFO", anyGroup }));
  const count = await countAudience({
    lists: (reqs) => { requests.push(reqs.length); return base.listBatch("many", reqs.map((body) => ({ kind: "register" as const, object: "contact" as const, body }))); },
    seesEmail: true, customFields: ["custom.visible", "custom.secret", "custom.not_read_yet"], added: async () => [],
  }, filter);
  assert.deepEqual(plain(count), { total: 450, withEmail: 0, customVariables: ["secret", "visible"] });
  assert.deepEqual(requests, [2, 2, 1], "refused for the field the service does not know, then asked without it, then one check for the field nobody on the first page has");
});

test("a module counts the custom fields it exports: formulas too, unless the reader is refused a field one reads", async () => {
  const inUse = async (rules: object[], formulas?: boolean) => plain(await files["objects.ts"].contactCustomFields.handler(ctx, { orgId: "ws", accesses: [accessOf({ userId: "u", role: "rep", rules } as never)], ...(formulas ? { formulas } : {}) }));
  const hideTitle = [{ object: "contact", fields: [{ apiName: "title", level: "hidden" }] }];
  assert.deepEqual(await inUse([]), ["custom.visible", "custom.secret"]);
  assert.deepEqual(await inUse([], true), ["custom.visible", "custom.secret", "custom.greeting"]);
  assert.deepEqual(await inUse(hideTitle, true), ["custom.visible", "custom.secret"]);
});

test("audience filter edits preserve related conditions and saving checks editor field limits", async () => {
  const { registerListDef } = await import("../convex/lib/objects/listSpec.ts");
  const { resolveObjectDef, STANDARD_OBJECTS } = await import("../convex/lib/objects/registry.ts");
  const handlers = loadConvex(["audiences.ts"], {
    "lib.ts": (real) => ({ ...real, requireUser: async () => user }),
    "permissions.ts": (real) => ({ ...real, accessFor: async () => access }),
    "savedViews.ts": (real) => ({ ...real, listedDef: async (_ctx: unknown, _org: unknown, object: "contact" | "account" | "deal") => object === "deal" ? resolveObjectDef(STANDARD_OBJECTS.deal) : registerListDef(object, resolveObjectDef(STANDARD_OBJECTS[object])) }),
    "icpFills.ts": (real) => ({ ...real, scheduleAudienceIcpGaps: async () => {} }),
  })["audiences.ts"];
  const related = [{ path: "company", filter: [{ field: "industry", op: "eq", value: "Software" }] }];
  const db = memoryDb({ audiences: [{ _id: "aud", orgId: "ws", createdBy: "u", filter: [], related, shared: false }] });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  access = accessOf({ userId: "u", role: "rep" });
  await handlers.update.handler(ctx, { audienceId: "aud", filter: [{ field: "title", op: "eq", value: "CFO" }] });
  assert.deepEqual(JSON.parse(JSON.stringify((await db.get("aud"))!.related)), related);
  access = accessOf({ userId: "u", role: "rep" });
  await assert.rejects(() => handlers.update.handler(ctx, { audienceId: "aud", related: Array.from({ length: 4 }, () => ({ path: "company", filter: [] })) }));
  await handlers.update.handler(ctx, { audienceId: "aud", related: [{ path: "company.deals", has: "some", filter: [{ field: "isClosed", op: "eq", value: false }] }] });
  await handlers.update.handler(ctx, { audienceId: "aud", related: [{ path: "company.deals", has: "none", filter: [] }] });
  await handlers.create.handler(ctx, { name: "No deals", filter: [], related: [{ path: "company.deals", has: "none", filter: [] }] });
  await handlers.update.handler(ctx, { audienceId: "aud", related });
  for (const apiName of ["companyId", "isClosed"]) for (const has of ["some", "none"]) {
    access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", fields: [{ apiName, level: "hidden" }] }] });
    await assert.rejects(() => handlers.update.handler(ctx, { audienceId: "aud", related: [{ path: "company.deals", has, filter: [{ field: "isClosed", op: "eq", value: false }] }] }));
  }
  for (const [object, apiName] of [["contact", "title"], ["contact", "accountId"], ["account", "industry"]]) {
    access = accessOf({ userId: "u", role: "rep", rules: [{ object, fields: [{ apiName, level: "hidden" }] }] });
    await assert.rejects(() => handlers.update.handler(ctx, { audienceId: "aud", filter: [{ field: "title", op: "eq", value: "CFO" }] }));
  }
});

test("cached negative-deal summaries are available to unrestricted viewers", async () => {
  access = accessOf({ userId: "u", role: "rep" });
  await db.patch("aud", { related: [{ path: "company.deals", has: "none", filter: [] }] });
  try {
    const rows = await files["audiences.ts"].list.handler(ctx, {});
    assert.deepEqual(JSON.parse(JSON.stringify(rows[0].summary)), summary);
    assert.equal((await files["audienceActions.ts"].preview.handler(ctx, { audienceId: "aud" })).total, 2);
  } finally {
    await db.patch("aud", { related: [] });
  }
});
