import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type ObjectRule } from "../convex/lib/access.ts";
import type { MutationCtx } from "../convex/_generated/server";
import type { Id } from "../convex/_generated/dataModel";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const handlers = loadConvex(["csvImports.ts", "stripeBookings.ts", "permissions.ts", "ledgerFeed.ts", "objects.ts"], {
  "records.ts": real => ({ ...real, clientFor: ({ client }: { client: unknown }) => client }),
}, { process: { env: {} } });
const stripe = handlers["stripeBookings.ts"];
const scope = { orgId: "sales" as Id<"organizations">, userId: "ada" as Id<"users"> };
const writePartyBatch = handlers["csvImports.ts"].writePartyBatch as unknown as typeof import("../convex/csvImports.ts").writePartyBatch;
const fixtureAccess = accessOf({ userId: scope.userId, role: "billing", rules: [{ object: "account", create: true, edit: true }] });
const company = { id: "acc_north", values: { name: "North", domain: "north.test" } as Record<string, string>, stream: null };
const paid = {
  _id: "contract", orgId: "sales", stripeSubscriptionId: "sub", customerName: "North", customerDomain: "north.test",
  status: "active", stripeStatus: "active", startDate: "2026-01-01", endDate: "2027-01-01", mrr: 50, collected: 500,
  invoiceCount: 1, outstanding: 0,
};
const lock = (object: string, ...keys: string[]): ObjectRule => ({ object, fields: keys.map(apiName => ({ apiName, level: "readOnly" })) });

function workspace(linked = true) {
  const db = memoryDb({
    organizations: [{ _id: "sales", clerkOrgId: "active" }],
    users: [{ _id: "ada", orgId: "home", name: "Ada", role: "admin", isActive: true, clerkUserId: "caller" }],
    orgMemberships: [{ _id: "member", ...scope, role: "billing", isActive: true }],
    orgRoles: [{ _id: "role", orgId: "sales", key: "billing", capabilities: ["integrations.manage", "deals.write"] }],
    rolePermissions: [{ _id: "policy", orgId: "sales", role: "billing", rules: [] }],
    revenueContracts: [paid],
  });
  const invoke = async (ref: unknown, args: unknown) => {
    const [, file, name] = String(ref).split(".");
    return handlers[file + ".ts"][name].handler({ ...ctx }, args);
  };
  const register = { visible: linked, project: true, wrongStream: false, matched: company };
  const scheduled = new Map<string, string>();
  const ctx = {
    db, runQuery: invoke, runMutation: invoke,
    auth: { getUserIdentity: async () => ({ subject: "caller", tokenIdentifier: "caller", org_id: "active" }) },
    scheduler: {
      runAfter: async (_delay: number, ref: unknown) => {
        const id = crypto.randomUUID();
        scheduled.set(id, String(ref));
        return id;
      },
      cancel: async (id: string) => { scheduled.delete(id); },
    },
    client: {
      mode: "http",
      nudgeProjector: async (_org: string, heads: unknown) => {
        register.visible = register.project;
        return heads;
      },
      listRegister: async (org: string, object: string, req: { filter: { field: string; value: string[] }[] }) => {
        assert.deepEqual([org, object], ["sales", "account"]);
        const { field, value } = req.filter[0];
        const accounts = db.rows("recordRows").filter(r => r.object === "account");
        const rows = accounts.length ? accounts.map(r => ({
          id: "acc_" + r.streamId, stream: register.wrongStream ? "different" : r.streamId, values: r.values as Record<string, string>,
        })) : linked ? [register.matched] : [];
        return { rows: register.visible ? rows.filter(r => value.includes(field === "id" ? r.id : r.values[field])) : [] };
      },
    },
  };
  const approve = (subscriptionIds = ["sub"]) => stripe.approve.handler(ctx, { subscriptionIds });
  const beforeWrite = (change: () => Promise<void>) => {
    ctx.runMutation = async (ref, args) => {
      if (String(ref).startsWith("internal.stripeBookings.")) await change();
      return invoke(ref, args);
    };
  };
  return { db, ctx, approve, beforeWrite, register, scheduled };
}

test("a paid Stripe booking checks locked deal fields before creating a company", async () => {
  const { db, approve } = workspace(false);
  await db.patch("policy", { rules: [lock("deal", "amount")] });
  const before = db.checkpoint();
  await assert.rejects(approve(), /amount/);
  assert.deepEqual(db.checkpoint(), before);
});

test("an existing company cannot bypass loss of membership after approval", async () => {
  const { db, approve, beforeWrite } = workspace();
  beforeWrite(() => db.patch("member", { isActive: false }));
  await assert.rejects(approve(), /integrations|member/i);
  assert.equal(db.rows("revenueContracts")[0].dealId, undefined);
  assert.deepEqual(db.rows("deals"), []);
  assert.deepEqual(db.rows("ledgerEntries"), []);
});

test("a changed billing domain invalidates the company choice even if every deal value still matches", async () => {
  for (const linked of [true, false]) {
    const { db, approve, beforeWrite } = workspace(linked);
    beforeWrite(() => db.patch("contract", { customerDomain: "other.test" }));
    await assert.rejects(approve(), /changed/);
    assert.deepEqual(db.rows("canonEntities"), []);
    assert.deepEqual(db.rows("deals"), []);
  }
});

for (const change of ["register domain", "ledger domain", "ledger name"]) {
  test(`a changed ${change} cannot bind a booking to a company that no longer matches`, async () => {
    const { db, ctx, approve, beforeWrite, register } = workspace();
    if (change === "register domain") {
      const query = ctx.runQuery;
      ctx.runQuery = async (ref, args) => {
        const result = await query(ref, args);
        if (String(ref) === "internal.stripeBookings.requireBookingWrites") {
          register.matched = { ...company, values: { name: "North", domain: "moved.test" } };
        }
        return result;
      };
    } else {
      const byName = change === "ledger name";
      if (byName) await db.patch("contract", { customerDomain: undefined });
      beforeWrite(async () => {
        const moved = await writePartyBatch(ctx as unknown as MutationCtx, {
          ...scope, object: "account", importId: "changed",
          rows: [{
            kind: "update", row: 1, key: "north.test", values: byName ? { name: "Renamed" } : { domain: "moved.test" },
            match: { recordId: company.id, stream: null, snapshot: { id: company.id, ...company.values, updatedAt: 1 } },
          }, ...(byName ? [] : [{ kind: "create" as const, row: 2, key: "north.test", values: { name: "Other", domain: "north.test" } }])],
        }, fixtureAccess);
        assert.equal(moved.failed.length, 0);
        assert.equal(db.rows("canonEntities").length, byName ? 1 : 2);
      });
    }
    const result = await approve();
    assert.deepEqual([result.booked, result.failed[0]?.subscriptionId], [0, "sub"]);
    assert.equal(db.rows("deals").length, 0);
    assert.equal(db.rows("revenueContracts")[0].companyId, undefined);
  });
}

test("billing rights and deal locks are checked again at both write boundaries", async () => {
  for (const linked of [false, true]) {
    for (const change of ["role", "object", "amount", "companyId", "ownerId", "arr"]) {
      const { db, approve, beforeWrite } = workspace(linked);
      beforeWrite(() => change === "role" ? db.patch("role", { capabilities: ["deals.write"] })
        : db.patch("policy", { rules: [change === "object" ? { object: "deal", create: false } : lock("deal", change)] }));
      await assert.rejects(approve(), change === "role" ? /integrations/ : change === "object" ? /create deal/ : new RegExp(change));
      assert.deepEqual(db.rows("canonEntities"), []);
      assert.deepEqual(db.rows("deals"), []);
    }
  }
});

test("a reviewer can preview without deal writes, but cannot read a whole-workspace plan while restricted or viewing as someone else", async () => {
  const { db, ctx, approve } = workspace();
  await db.patch("role", { capabilities: ["integrations.manage"] });
  const preview = () => stripe.preview.handler(ctx, {});
  assert.equal((await preview()).length, 1);
  await assert.rejects(approve(), /deals/);
  await db.patch("policy", { rules: [{ object: "account", visibility: "own" }] });
  await assert.rejects(preview(), /only some records/);
  await db.patch("member", { role: "admin" });
  await db.insert("accessPreviews", { ...scope, asUserId: "rep", expiresAt: Date.now() + 60_000 });
  await assert.rejects(preview(), /preview/);
});

test("a second-workspace reviewer without imports.run can book once and refresh a renewal with edit alone", async () => {
  const { db, ctx, approve } = workspace();
  await db.patch("policy", { rules: [{ ...lock("account", "name", "domain"), create: false, edit: false }] });
  assert.equal((await approve()).booked, 1);
  assert.equal((await approve()).booked, 0);
  const [deal] = db.rows("deals");
  assert.deepEqual(db.rows("companyFillRequests").map(r => r.userId), ["ada"], "the lookup keeps to the reviewer's role");
  assert.deepEqual([deal.companyId, deal.primaryRepId, deal.amount, deal.mrr, deal.arr], [company.id, "ada", 5000, 5000, 60000]);
  const refresh = async () => (await stripe.refreshBooked.handler(ctx, scope)).updated;
  await db.patch("contract", { renewal: true, mrr: 90 });
  await db.patch("policy", { rules: [lock("deal", "amount")] });
  assert.equal(await refresh(), 0);
  await db.patch("policy", { rules: [{ object: "deal", create: false }] });
  assert.equal(await refresh(), 1);
  assert.deepEqual([deal.dealType, deal.amount, deal.arr], ["renewal", 9000, 108000]);
  const unchanged = db.checkpoint();
  assert.equal(await refresh(), 0);
  assert.deepEqual(db.checkpoint(), unchanged);
  await db.patch("member", { isActive: false });
  await db.patch("contract", { mrr: 91 });
  assert.equal(await refresh(), 0);
  assert.equal(db.rows("deals").length, 1);
});

test("delayed projection and a wrong stream cannot duplicate a domainless company or link another one", async () => {
  const { db, approve, register } = workspace(false);
  await db.patch("contract", { customerDomain: undefined });
  register.project = false;
  const first = await approve();
  assert.deepEqual([first.companiesCreated, first.booked, first.failed.length], [1, 0, 1]);
  const [account] = db.rows("canonEntities");
  const before = db.checkpoint();
  register.project = register.wrongStream = true;
  const retry = await approve();
  assert.deepEqual([retry.companiesCreated, retry.booked, retry.failed.length], [0, 0, 1]);
  assert.deepEqual(db.checkpoint(), before);
  register.visible = register.wrongStream = false;
  const last = await approve();
  assert.deepEqual([last.companiesCreated, last.booked], [0, 1]);
  assert.equal(db.rows("deals")[0].companyId, "acc_" + account._id);
});

test("a rejected ledger insert rolls back before the other subscriptions book and is safe to retry", async () => {
  const { db, ctx, approve } = workspace();
  await db.insert("revenueContracts", { ...paid, _id: "renewal", stripeSubscriptionId: "next", renewal: true });
  const definition = await db.insert("objectDefs", {
    orgId: scope.orgId, apiName: "deal", registryVersion: 1, customFields: [],
    picklistOptions: { dealType: [{ value: "renewal", label: "Renewal", active: true }] },
  });
  const run = ctx.runMutation;
  ctx.runMutation = async (ref, args) => {
    const before = db.checkpoint();
    try { return await run(ref, args); }
    catch (error) { db.rollback(before); throw error; }
  };
  const first = await approve(["sub", "next"]);
  assert.deepEqual([first.booked, first.failed[0]?.subscriptionId], [1, "sub"]);
  assert.deepEqual(db.rows("deals").map(d => d.dealType), ["renewal"]);
  assert.equal(db.rows("canonEntities").length, 1);
  await db.delete(definition);
  assert.equal((await approve(["sub", "next"])).booked, 1);
  assert.equal(db.rows("deals").length, 2);
  assert.equal(new Set(db.rows("revenueContracts").map(r => r.dealId)).size, 2);
});

test("revoking access mid-booking still wakes deal history for the committed batch", async () => {
  const { db, approve, beforeWrite, scheduled } = workspace();
  const ids = ["sub"];
  for (let i = 0; i < 20; i++) {
    const id = `next-${i}`;
    ids.push(id);
    await db.insert("revenueContracts", { ...paid, _id: id, stripeSubscriptionId: id });
  }
  const historyPending = () => [...scheduled.values()].includes("internal.dealHistory.step");
  beforeWrite(async () => {
    if (!db.rows("deals").length) return;
    assert.equal(historyPending(), false);
    await db.patch("member", { isActive: false });
  });
  await assert.rejects(approve(ids), /integrations|member/i);
  assert.equal(db.rows("deals").length, 20);
  assert.equal(historyPending(), true);
});

test("a late domain match cannot turn Stripe company creation into an edit, even for an editor", async () => {
  const { db, ctx, approve } = workspace(false);
  await writePartyBatch(ctx as unknown as MutationCtx, {
    ...scope, object: "account", importId: "earlier",
    rows: [{ kind: "create", row: 1, key: "north.test", values: { name: "Original", domain: "north.test" } }],
  }, fixtureAccess);
  const before = db.checkpoint();
  await assert.rejects(approve(), /different record/);
  assert.deepEqual(db.checkpoint(), before);
});

test("a planned create that deduplicates to an existing party needs edit and field rights before attaching identifiers", async () => {
  const { db, ctx } = workspace(false);
  const write = (importId: string, name: string, rule: ObjectRule) => writePartyBatch(ctx as unknown as MutationCtx, {
    ...scope, object: "account", importId,
    rows: [{ kind: "create", row: 2, key: "WWW.NORTH.TEST", values: { name, domain: "north.test" } }],
  }, accessOf({ userId: scope.userId, role: "billing", rules: [rule] }));
  const createOnly = { object: "account", edit: false };
  const editOnly = { object: "account", create: false };
  const original = await write("first", "North", createOnly);
  assert.equal(original.created, 1);
  const before = db.checkpoint();
  for (const rule of [createOnly, lock("account", "name"), lock("account", "domain")]) {
    const denied = await write("second", "New name", rule);
    assert.equal(denied.failed.length, 1);
    assert.equal(denied.streams.length, 0);
    assert.deepEqual(db.checkpoint(), before);
  }
  const edited = await write("second", "New name", editOnly);
  assert.equal(edited.updated, 1);
  const replay = await write("second", "New name", editOnly);
  assert.equal(replay.unchanged, 1);
  for (const out of [original, edited, replay]) {
    assert.deepEqual(structuredClone(out.streams), [{ row: 2, streamId: db.rows("canonEntities")[0]._id }]);
  }
});
