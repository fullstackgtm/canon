/**
 * An Opportunities search finds deals by their account's name, so it must not tell a role what that name is when the
 * role may not read it: `deals.search` answers the matches, the list and the overview in one action.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { accessOf, type Access, type ObjectRule } from "../convex/lib/access.ts";
import type { ListRow } from "../convex/lib/objects/listSpec.ts";
import { plainObjectDef, resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { createFakeRecordClient, createMemoryRecordStore, type RecordClient } from "../convex/lib/recordClient.ts";
import type { AccountRow } from "../convex/lib/recordContract.ts";
import { scopedRecordClient } from "../convex/lib/scopedRecordClient.ts";

const ORG = "org", REP = "rep";
let access: Access, records: RecordClient;
const deals = loadConvex(["deals.ts"], {
  "records.ts": (real) => ({
    ...real,
    requireCaller: async () => ({ orgId: ORG, userId: REP, role: "rep", access }),
    callerClient: (_ctx: unknown, c: { access: Access }) => scopedRecordClient(records, [c.access], async () => null),
  }),
})["deals.ts"];

const row = (id: string, values: ListRow["values"]): ListRow =>
  ({ id, object: "deal", version: 1, status: "active", title: id, createdAt: 1, updatedAt: 1, deletedAt: null, values: { name: id, ownerId: REP, ...values } });

/** What "acme" finds: a deal named so, one linked to the company Acme, and one a CRM sync tied to its own Acme account. */
async function search(rules: ObjectRule[], crmAccounts = 1, owner = "peer") {
  const store = createMemoryRecordStore();
  await store.putAccounts(ORG, [{ id: "acc_acme", domain: "acme.test", name: "Acme", ownerId: "peer", fit: 0, status: "new", segmentIds: [], source: "test", updatedAt: 1, version: 1 } as AccountRow]);
  const rows = [row("acme renewal", {}), row("linked", { companyId: "acc_acme" }), row("synced", {}), row("other", {})];
  records = createFakeRecordClient({ store, objects: { rows: async () => ({ rows, defs: [plainObjectDef(resolveObjectDef(STANDARD_OBJECTS.deal))], heads: {} }) } });
  const db = memoryDb({
    crmAccounts: Array.from({ length: crmAccounts }, (_, i) => ({ _id: i ? `crm_acme_${i}` : "crm_acme", orgId: ORG, name: "Acme", ownerId: owner })),
    deals: [{ _id: "deal_synced", orgId: ORG, accountId: "crm_acme", ownerId: REP }],
    canonEntities: [{ _id: "synced", orgId: ORG, projectionId: "deal_synced" }],
  });
  access = accessOf({ userId: REP, role: "rep", rules });
  const ctx = { db, runQuery: async (ref: unknown, args: unknown) => (String(ref).endsWith(".crmAccountDeals") ? deals.crmAccountDeals.handler({ db }, args) : { rows: [], isDone: true, cursor: "" }) };
  const found = await deals.search.handler(ctx, { q: "acme", filter: [], list: { limit: 50 }, overview: { today: "2026-12-24", grain: "month", split: "none" } });
  assert.equal(found.overview.count, found.list.total);
  return { partial: found.partial, matched: [...found.companyIds, ...found.dealIds], listed: found.list.rows.map((r: ListRow) => r.id).sort() };
}

test("a deal search finds a deal by its account's name only for a role that reads that name on the deal", async () => {
  assert.deepEqual(await search([]), { partial: false, matched: ["acc_acme", "synced"], listed: ["acme renewal", "linked", "synced"] });
  const byName = { partial: false, matched: [], listed: ["acme renewal"] };
  const refused: Record<string, ObjectRule> = {
    "account name hidden": { object: "account", fields: [{ apiName: "name", level: "hidden" }] },
    "deal company hidden": { object: "deal", fields: [{ apiName: "companyId", level: "hidden" }] },
    "accounts not read": { object: "account", read: false },
    "someone else's account": { object: "account", visibility: "own", unowned: false },
  };
  for (const [role, rule] of Object.entries(refused)) assert.deepEqual(await search([rule]), byName, role);
  // More accounts match than one search reads: a role that sees none of them isn't told they exist.
  assert.equal((await search([], 50)).partial, true);
  for (const [role, rule] of Object.entries(refused)) assert.deepEqual(await search([rule], 50), byName, role);
  // Nor is a role that sees all of the first 50: the note would go away when a hidden account took one of their places.
  assert.equal((await search([refused["someone else's account"]], 50, REP)).partial, false);
});
