import assert from "node:assert/strict";
import test from "node:test";
import { accessOf, type Access, type ObjectRule } from "../convex/lib/access.ts";
import { suggestCommittee, type Person } from "../convex/lib/committee.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const people: Person[] = [
  { id: "ceo", fullName: "Ada Lim", title: "CEO" },
  { id: "gc", fullName: "Jane Roe", title: "General Counsel" },
  { id: "vpsales", fullName: "Bo Diaz", title: "VP Sales" },
  { id: "vplegal", fullName: "Sam Lee", title: "VP Legal Operations" },
  { id: "eng", fullName: "Cy Park", title: "Software Engineer" },
];

test("the N-1 is the most senior person below the Executive in the Executive's department", () => {
  const picks = suggestCommittee(people, { executive: "gc" }, new Set(["gc"]));
  assert.deepEqual(picks.map((p) => [p.slot, p.contactId]), [["n1", "vplegal"]]);
});

test("with no anchor the most senior title is the Executive; a CEO has no department, so anyone below counts", () => {
  const picks = suggestCommittee(people.filter((p) => p.id !== "gc" && p.id !== "vplegal"), {}, new Set());
  assert.deepEqual(picks.map((p) => [p.slot, p.contactId]), [["executive", "ceo"], ["n1", "vpsales"]]);
});

test("nobody at director level or above means no picks", () => {
  const picks = suggestCommittee([{ id: "a", fullName: "A", title: "Account Manager" }, { id: "b", fullName: "B", title: "Analyst" }], {}, new Set());
  assert.deepEqual(picks, []);
});

test("only the people of a lost deal are left alone: a colleague, a customer and anyone with a deal open are not", async () => {
  const M = loadConvex(["dealCommittee.ts"]);
  const db = memoryDb({ deals: [], canonEntities: [], associations: [], dealContacts: [], crmAccounts: [] });
  const deal = async (companyId: string, outcome: "open" | "won" | "lost", closedAt: number, people: string[] = [], closeDate = "2026-12-25") => {
    const dealId = await db.insert("deals", { orgId: "org", name: "Deal", companyId, currency: "USD", closeDate, isClosed: outcome !== "open", isWon: outcome === "won", ...(outcome === "open" ? {} : { closedAt }) });
    const fromId = await db.insert("canonEntities", { orgId: "org", projectionTable: "deals", projectionId: dealId });
    for (const toId of people) await db.insert("associations", { orgId: "org", association: "deal_contact", fromId, toId, label: "champion", active: true, createdAt: 1 });
  };
  await deal("birch", "lost", 5, ["alice"]);
  // Imported today, lost years ago.
  await deal("elm", "lost", Date.now(), [], "2024-03-01");
  await deal("oak", "won", 1);
  await deal("oak", "lost", 7);
  await deal("fir", "lost", 8, ["fay"]);
  await deal("fir", "open", 0);
  const ask = async (rules: ObjectRule[]) => [...await M["dealCommittee.ts"]!.lostAtOf!.handler({ db }, {
    orgId: "org", access: accessOf({ userId: "u", role: "rep", rules }),
    people: [["alice", "birch"], ["bob", "birch"], ["eve", "elm"], ["olga", "oak"], ["fay", "fir"]].map(([contactId, companyId]) => ({ contactId, company: { companyId } })),
  }) as Array<number | null>];
  assert.deepEqual(await ask([]), [5, null, Date.UTC(2024, 2, 3), null, null]);
  // Marked won at 5, corrected to lost at 9.
  await db.patch(db.rows("deals")[0]!._id, { closing: { at: 9, from: {} } });
  assert.equal((await ask([]))[0], 9);
  assert.deepEqual(await ask([{ object: "deal", fields: [{ apiName: "isWon", level: "hidden" }] }]), [null, null, null, null, null], "a role that can't tell won from lost is told nothing");
});

test("a deal read leaves out what its last close changed when the role can't read every field", () => {
  const { dealForCaller } = loadConvex(["permissions.ts"])["permissions.ts"] as unknown as { dealForCaller: (access: Access, deal: Record<string, unknown>) => Record<string, unknown> };
  const access = accessOf({ userId: "u", role: "rep", rules: [{ object: "deal", fields: [{ apiName: "amount", level: "hidden" }] }] });
  assert.deepEqual({ ...dealForCaller(access, { name: "Deal", amount: 5, closing: { version: 2, from: { amount: 5 } } }) }, { name: "Deal" });
});
