import test from "node:test";
import assert from "node:assert/strict";
import {
  account,
  contacts,
  deal,
  reference,
} from "../bench/crm-compare/generate.ts";

test("CRM comparison data is seeded and tiny reference answers include joins and rollups", () => {
  assert.deepEqual(account(7, 42), account(7, 42));
  assert.notDeepEqual(account(7, 42), account(7, 43));
  assert.equal(account(0).id, "acc_6bac62c1fe9de9499ddf");
  assert.equal(
    Array.from({ length: 100 }, (_, i) => contacts(i).length).reduce(
      (a, b) => a + b,
      0,
    ),
    60,
  );
  assert.equal(deal(0).companyId, account(0).id);
  const r = reference(100);
  assert.equal(r.Q2.contacts.length, 3);
  assert.equal(r.Q2.changes.length, 50);
  assert.deepEqual([r.Q1.total, r.Q4, r.Q8, r.Q9], [4, 4, 1, 0]);
  const joined = reference(1000);
  assert.deepEqual(
    [joined.Q1.total, joined.Q4, joined.Q8, joined.Q9],
    [35, 37, 12, 1],
  );
  assert.equal(
    Object.values(r.Q6).reduce((sum, g) => sum + g[0], 0) +
      Object.values(r.Q7).reduce((sum, g) => sum + g[0], 0) <=
      25,
    true,
  );
  assert.equal(
    Object.values(r.Q5.industry).reduce((a, b) => a + b, 0),
    r.Q4,
  );
  assert.deepEqual(r, reference(100));
});

test("Q3b counts interior hits independently and its term is never a generated word prefix", () => {
  const n = 1000;
  let matches = 0;
  for (let i = 0; i < n; i++) {
    const a = account(i);
    const people = contacts(i);
    const texts = [a.name, ...people.map((c) => `${c.fullName} ${c.email}`)];
    for (const text of texts) {
      const lower = text.toLowerCase();
      assert.ok(!lower.split(/[^a-z]+/).some((word) => word.startsWith("ova")));
      assert.equal(lower.includes("ova"), lower.includes("nova"));
      if (lower.includes("ova")) matches++;
    }
  }
  assert.ok(matches > 25);
  assert.equal(reference(n).Q3b, Math.min(25, matches));
});
