import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { accessOf, type Access } from "../convex/lib/access.ts";

const user = { _id: "u", orgId: "ws", role: "rep", name: "Rep" };
let access: Access = accessOf({ userId: "u", role: "rep" });
const files = loadConvex(["granola.ts", "deals.ts", "explee.ts", "activity.ts", "conversationView.ts", "lib/modules/canonReads.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => user }),
  "permissions.ts": (real) => ({ ...real, accessFor: async () => access }),
});
const deal = { _id: "deal", orgId: "ws", name: "Own deal", primaryRepId: "u", accountId: "crm", amount: 100, closeDate: "2026-11-30", stage: "prospecting", createdAt: 1, updatedAt: 1 };
const recent = [{ contactId: "hidden-person", name: "Hidden person", company: "Private company", at: 1 }];
const db = memoryDb({ organizations: [{ _id: "ws" }], users: [user], deals: [deal], crmAccounts: [{ _id: "crm", orgId: "ws", name: "Private company", domain: "private.example" }], integrations: [{ _id: "integration", orgId: "ws", provider: "explee", isActive: true, syncConfig: { recent, imported: 1 } }] });
const ctx = { db };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const policies = [
  { access: accessOf({ userId: "u", role: "rep" }), owners: ["u", "peer", undefined] },
  { access: accessOf({ userId: "u", role: "rep", rules: [{ object: "account", visibility: "own", unowned: false }] }), owners: ["u"] },
  { access: accessOf({ userId: "u", role: "rep", rules: [{ object: "account", visibility: "own", unowned: true }] }), owners: ["u", undefined] },
  { access: accessOf({ userId: "u", role: "rep", teams: [{ memberIds: ["u", "peer"], leadId: "manager" }], rules: [{ object: "account", visibility: "team", unowned: false }] }), owners: ["u", "peer", "manager"] },
  { access: accessOf({ userId: "manager", role: "manager", teams: [{ memberIds: ["u", "peer"], leadId: "manager" }], rules: [{ object: "account", visibility: "team", unowned: false }] }), owners: ["u", "peer", "manager"] },
  { access: accessOf({ userId: "u", role: "rep", rules: [{ object: "account", read: false }] }), owners: [] },
  { access: accessOf({ userId: "system", role: "admin" }), owners: ["u", "peer", "manager", "outside", undefined] },
];

test("deal list and context admit legacy company labels by their owner's scope", async () => {
  for (const policy of policies) for (const ownerId of ["u", "peer", "manager", "outside", undefined]) {
    access = policy.access;
    await db.patch("crm", { ownerId });
    const admitted = policy.owners.includes(ownerId);
    // The unrestricted member sees every owner, including owners outside any team.
    const visible = !Object.keys(access.rules).length || admitted;
    for (const name of ["list", "context"]) {
      const result = await files["deals.ts"][name].handler(ctx, {});
      const rows = name === "list" ? result : result.deals;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, "Own deal");
      assert.equal(rows[0].accountName, visible ? "Private company" : null);
      assert.equal(rows[0].accountDomain, visible ? "private.example" : null);
    }
  }
});

test("module tool and history reads inherit legacy company owner admission", async () => {
  const read = files["lib/modules/canonReads.ts"].canonRead as unknown as (...args: unknown[]) => Promise<any[]>;
  await db.insert("dealVersionCursors", { orgId: "ws", shard: -1, builtAt: 1 });
  await db.insert("dealVersions", { orgId: "ws", dealId: "deal", validFrom: 0, validTo: 100, fields: { closeDate: deal.closeDate, archived: false } });
  for (const policy of policies) for (const ownerId of ["u", "peer", "manager", "outside", undefined]) {
    access = policy.access;
    await db.patch("crm", { ownerId });
    const visible = !Object.keys(access.rules).length || policy.owners.includes(ownerId);
    for (const [name, args] of [["deals.byIds", { ids: ["deal"] }], ["deals.updatedSince", { since: 0 }], ["deals.asOf", { at: 1, from: "2026-11-01", to: "2026-12-01" }]] as const) {
      const rows = await read(ctx, "ws", access, { reads: { deals: ["companyName"] } }, name, args, 10);
      assert.equal(rows.length, 1);
      assert.deepEqual(plain(rows[0].companyName), visible ? { crm: "Private company" } : null);
    }
  }
});

test("Explee omits workspace-wide recent imports for narrowed readers", async () => {
  for (const rules of [[], [{ object: "account", visibility: "own" as const, unowned: false }], [{ object: "contact", fields: [{ apiName: "title", level: "hidden" as const }] }]]) {
    access = accessOf({ userId: "u", role: "rep", rules });
    const status = await files["explee.ts"].status.handler(ctx, {});
    assert.deepEqual(plain(status.recent), rules.length ? [] : recent);
    assert.equal(status.connected, true);
    assert.equal(status.imported, 1);
  }
});

test("research tray retains readable deal identity and omits invisible deals", async () => {
  const db = memoryDb({ deals: [deal, { ...deal, _id: "peer", primaryRepId: "other", name: "Peer deal" }], dealPlays: ["deal", "peer"].map((dealId) => ({ _id: `play-${dealId}`, orgId: "ws", dealId, streamId: dealId, research: { status: "running", startedAt: Date.now() } })) });
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", visibility: "own", unowned: false }] });
  const rows = await files["activity.ts"].background.handler({ db }, {});
  assert.equal(rows.length, 1);
  assert.ok(rows[0].title.includes("Own deal"));
  assert.ok(!JSON.stringify(rows).includes("Peer deal"));
});

test("role administration refuses hiding the identities shown by lists, pages and related links", async () => {
  const admin = { ...user, role: "admin" };
  const permissions = loadConvex(["permissions.ts"], {
    "lib.ts": (real) => ({ ...real, getCurrentUser: async () => admin, requireUser: async () => admin }),
  })["permissions.ts"];
  for (const [object, apiName] of [["account", "name"], ["contact", "fullName"], ["deal", "name"], ["lead", "lastName"], ["task", "subject"]]) {
    await assert.rejects(() => permissions.saveRole.handler(ctx, { role: "rep", rules: [{ object, fields: [{ apiName, level: "hidden" }] }] }), { name: "ConvexError" });
    await permissions.saveRole.handler(ctx, { role: "rep", rules: [{ object, fields: [{ apiName, level: "readOnly" }] }] });
  }
});


test("conversation owners remain workspace directory labels under CRM restrictions", async () => {
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "account", read: false }] });
  const db = memoryDb({ users: [{ _id: "owner", orgId: "ws", name: "Teammate" }], conversations: [{ _id: "thread", orgId: "ws", ownerUserId: "owner", channel: "email", counterpart: {}, lastMessageAt: 1 }], conversationContacts: [{ _id: "link", orgId: "ws", contactId: "person", conversationId: "thread" }] });
  const rows = await files["conversationView.ts"].listFor.handler({ db }, { people: [{ id: "person", name: "Person" }], admitted: ["person"] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ownerName, "Teammate");
});


test("hidden deal company links remove labels and link metadata from list and context", async () => {
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] }] });
  for (const companyId of [undefined, "acc_private"]) {
    await db.patch("deal", { companyId });
    for (const name of ["list", "context"]) {
      const result = await files["deals.ts"][name].handler(ctx, {});
      const row = (name === "list" ? result : result.deals)[0];
      for (const key of ["companyId", "accountId"]) assert.equal(row[key], undefined, key);
      assert.equal(row.accountName, null);
      assert.equal(row.accountDomain, null);
      if (name === "list") assert.deepEqual(plain(row.company), { kind: "none" });
    }
    const detail = await files["deals.ts"].get.handler(ctx, { dealId: "deal" });
    assert.equal(detail.accountId, undefined);
    if (companyId) {
      await assert.rejects(files["deals.ts"].forCompany.handler(ctx, { companyId }), { name: "ConvexError" });
    }
  }
});

test("latest closed derives legacy company identity only from an admitted account", async () => {
  const read = files["lib/modules/canonReads.ts"].canonRead as unknown as (...args: unknown[]) => Promise<any[]>;
  await db.patch("deal", { companyId: undefined, isClosed: true, isWon: true });
  for (const ownerId of ["peer", "u"]) {
    await db.patch("crm", { ownerId });
    access = accessOf({ userId: "u", role: "rep", rules: [{ object: "account", visibility: "own", unowned: false }] });
    const rows = await read(ctx, "ws", access, { reads: { deals: ["companyId"] } }, "deals.latestClosed", { won: true }, 10);
    assert.equal(rows.length, 1);
    assert.equal(typeof rows[0].companyId === "string", ownerId === "u");
  }
});

test("Granola recent and outside owners use call visibility including a readable linked deal", async () => {
  const calls = [
    { _id: "own", ownerId: "u" }, { _id: "private", ownerId: "peer" }, { _id: "linked", ownerId: "peer", dealId: "deal" }, { _id: "blocked", ownerId: "peer", dealId: "other-deal" },
  ].map((c) => ({ ...c, orgId: "ws", provider: "granola", title: c._id, createdAt: 1, participants: [{ role: "owner", email: `${c._id}@outside.example` }], sourceMetadata: { suggestionCheck: { reason: "not_our_meeting" } } }));
  const db = memoryDb({ users: [user], deals: [deal, { ...deal, _id: "other-deal", primaryRepId: "peer" }], callRecordings: calls, integrations: [{ _id: "g", orgId: "ws", provider: "granola", isActive: true }] });
  const query = db.query;
  db.query = (table) => {
    const chain = query(table);
    return Object.assign(chain, { filter: (predicate: (q: { field: (name: string) => string; eq: (field: string, value: unknown) => [string, unknown] }) => [string, unknown]) => {
      const [field, value] = predicate({ field: (name) => name, eq: (field, value) => [field, value] });
      return chain.withIndex("filter", (q: any) => q.eq(field, value));
    } });
  };
  for (const restricted of [true, false]) {
    access = accessOf({ userId: "u", role: "rep", rules: restricted ? [{ object: "call", visibility: "own", unowned: false }, { object: "deal", visibility: "own", unowned: false }] : [] });
    const result = await files["granola.ts"].status.handler({ db }, {});
    assert.deepEqual(plain(result.recent.map((r: any) => r.id).sort()), restricted ? ["linked", "own"] : ["blocked", "linked", "own", "private"]);
    const meetings = await files["granola.ts"].meetings.handler({ db }, {});
    assert.deepEqual(plain(meetings.map((r: any) => r.id).sort()), restricted ? ["linked", "own"] : ["blocked", "linked", "own", "private"]);
    assert.deepEqual(plain(result.outsideOwners.sort()), (restricted ? ["linked", "own"] : ["blocked", "linked", "own", "private"]).map((id) => `${id}@outside.example`));
  }
});

test("Deals pages continue through hidden rows and join references beyond organization samples", async (t) => {
  const previous = access;
  t.after(() => { access = previous; });
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", visibility: "own", unowned: true }] });
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...deal, _id: "d" + i, _creationTime: 201 - i, accountId: "late", name: i === 200 ? "Needle" : "Other" }));
  const db = memoryDb({
    users: [user],
    deals: [...rows, { ...deal, _id: "hidden", _creationTime: 300, primaryRepId: "peer", name: "Needle" }],
    crmAccounts: [...Array.from({ length: 500 }, (_, i) => ({ _id: "a" + i, orgId: "ws" })), { _id: "late", orgId: "ws", name: "Late account" }],
    commissionLineItems: [...Array.from({ length: 1000 }, (_, i) => ({ _id: "l" + i, orgId: "ws", dealId: "unrelated", commissionAmount: 1 })),
      { _id: "earned", orgId: "ws", dealId: "d0", commissionAmount: 123 }, { _id: "foreign", orgId: "elsewhere", dealId: "d0", commissionAmount: 456 }],
  });
  const read = (cursor: string | null) => files["deals.ts"].page.handler({ db }, { paginationOpts: { cursor, numItems: 101 } });
  const first = await read(null);
  assert.equal(first.isDone, false);
  assert.equal(first.page.length, 100);
  const last = await read(first.continueCursor);
  assert.equal(last.isDone, true);
  const all = [...first.page, ...last.page];
  assert.equal(new Set(all.map((d) => d._id)).size, 201);
  assert.deepEqual(all.filter((d) => d.name === "Needle").map((d) => [d._id, d.accountName]), [["d200", "Late account"]]);
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", visibility: "own", unowned: false }] });
  assert.equal((await read(null)).page.length, 101);
  const [recent] = await files["deals.ts"].list.handler({ db }, {});
  assert.equal(recent.totalCommission, 123);
  assert.equal(recent.commissionLineItems, 1);
  await db.patch("late", { orgId: "elsewhere" });
  assert.equal((await read(null)).page[0].accountName, null);
  access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", fields: [{ apiName: "ownerId", level: "hidden" }, { apiName: "companyId", level: "hidden" }] }] });
  const masked = (await read(null)).page[0];
  assert.equal(masked.primaryRepName, "");
  assert.equal(masked.company.kind, "none");
});

test("an oversized commission history leaves other deals and their exact amounts available", async (t) => {
  const previous = access;
  t.after(() => { access = previous; });
  access = accessOf({ userId: "u", role: "rep" });
  const db = memoryDb({
    organizations: [{ _id: "ws" }], users: [user], deals: [deal, { ...deal, _id: "busy" }],
    commissionLineItems: [
      ...Array.from({ length: 4001 }, (_, i) => ({ _id: "busy" + i, orgId: "ws", dealId: "busy", commissionAmount: 5 })),
      { _id: "earned", orgId: "ws", dealId: "deal", commissionAmount: 123 },
    ],
  });
  for (const name of ["list", "context"]) {
    const result = await files["deals.ts"][name].handler({ db }, {});
    const [busy, normal] = name === "list" ? result : result.deals;
    assert.equal(busy.commissionIncomplete, true);
    assert.equal(busy.totalCommission, null);
    assert.equal(normal.totalCommission, 123);
  }
});
