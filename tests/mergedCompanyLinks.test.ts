import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { createHttpRecordClient } from "../convex/lib/recordClient.ts";
import { accessOf } from "../convex/lib/access.ts";
// Only the test jobs install the service dependencies. Feed real mutation entries to its HTTP projector.
const service = "../services/record-service/test/";

test("company ownership after edits and undo", async () => {
  const { startApp, TOKEN } = await import(service + "helpers.ts");
  const { FakeLedger } = await import(service + "ledgerFake.ts");
  const ledger = new FakeLedger();
  const app = await startApp({ projector: { sourceUrl: await ledger.listen(), pollMs: 0, pageSize: 50, rebuildChunk: 50 } });
  try {
    const client = createHttpRecordClient({ baseUrl: app.base, token: TOKEN });
    const files = loadConvex(["recordMerges.ts", "associations.ts", "objects.ts"], {
      "records.ts": (real) => ({ ...real, clientFor: () => client, callerClient: () => client }),
    });
    const merge = files["recordMerges.ts"] as any,
      links = files["associations.ts"] as any;
    let n = 0;
    for (const arrival of ["before", "after"])
      for (const depth of [1, 2])
        for (const edit of ["none", "removed", "secondary", "primary", "survivor", "duplicate", "readded"]) {
          const orgId = "sequence" + ++n,
            userId = "users:u";
          const caller = { orgId, userId, role: "admin", access: accessOf({ role: "admin", userId }) };
          const db = memoryDb({ organizations: [{ _id: orgId }], users: [{ _id: userId, orgId, role: "admin", isActive: true }] });
          const call = (ref: unknown, args: any) => {
            const [, file, fn] = String(ref).split(".");
            return files[file + ".ts"][fn].handler(ctx, args);
          };
          const ctx = { db, runQuery: call, runMutation: call };
          let sent = 0;
          const project = async () => {
            for (const entry of db.rows("ledgerEntries").slice(sent)) {
              const e = (files["objects.ts"] as any).asEntry(entry);
              ledger.append(orgId, (await db.get(e.streamId))!.entityType as any, e.streamId, e.body, e.observedAt, e.source);
              sent++;
            }
            const res = await app.client.ws(orgId).post("projector/nudge", { wait: true });
            assert.equal(res.status, 200, JSON.stringify(res.json));
          };
          const [a, b, c, d] = (
            await client.upsertAccounts(orgId, {
              records: ["a", "b", "c", "d"].map((name) => ({ name, domain: name + ".example" })),
              source: "api",
              idempotencyKey: "companies",
            })
          ).ids;
          const add = async (key: string) =>
            (
              await client.upsertContacts(orgId, {
                records: [{ fullName: key, email: key + "@test.example", accountDomain: "a.example" }],
                source: "api",
                idempotencyKey: key,
              })
            ).ids[0];
          const combine = async (object: string, loser: string, survivorId: string) => {
            const { mergeId } = await merge.mergeAs(ctx, caller, { object, survivorId, loserIds: [loser], picks: {} });
            await project();
            return async () => {
              await merge.revert.handler(ctx, { orgId, userId, mergeId });
              await project();
            };
          };
          let person = arrival === "before" ? await add("ann") : "";
          const undo = await combine("account", a, b);
          if (!person) person = await add("ann");
          const undo2 = depth === 2 ? await combine("account", b, c) : null;
          const shown = depth === 2 ? c : b;
          const change = async (op: string, toId: string) => {
            for (let i = 0; i < 2; i++) {
              const r = await links.changeAs(ctx, caller, { op, fromId: person, toId });
              assert.notEqual(r.status, "invalid", r.message);
            }
            await project();
          };
          if (edit === "removed" || edit === "readded") await change("unlink", shown);
          if (edit === "readded") await change("link", shown);
          if (edit === "secondary" || edit === "primary") await change("link", d);
          if (edit === "primary") {
            await change("makePrimary", d);
            await change("makePrimary", shown);
            await change("makePrimary", d);
          }
          if (edit === "survivor" || edit === "duplicate") {
            const other = await add("other");
            const restore = await combine("contact", edit === "duplicate" ? person : other, edit === "duplicate" ? other : person);
            await restore();
          }
          const check = async (current: string) => {
            const own = edit === "readded" ? shown : current;
            const expected = edit === "removed" ? "" : edit === "primary" ? d : own;
            const row = await client.getContact(orgId, person);
            assert.equal(row?.accountId, expected, JSON.stringify({ arrival, depth, edit, expected, row }));
            const edges = await links.edgesOf(ctx, orgId, "contact_account", "from", person);
            const wanted = [own, ...(edit === "primary" || edit === "secondary" ? [d] : [])].filter(() => edit !== "removed");
            if (edges.worked) assert.deepEqual([...edges.active].map((e) => [e.toId, e.primary]).sort(), wanted.map((id) => [id, id === expected]).sort());
            for (const company of [a, b, c, d]) {
              const people = await links.peopleOfCompany(ctx, client, orgId, company);
              assert.equal(
                people.find((p: any) => p.id === person)?.primary,
                wanted.includes(company) ? expected === company : undefined,
                JSON.stringify({ arrival, depth, edit, current, company, people }),
              );
            }
          };
          await check(shown);
          if (undo2) {
            await undo2();
            await check(b);
          }
          await undo();
          await check(a);
        }
  } finally {
    await app.app.shutdown();
    await ledger.close();
  }
});
