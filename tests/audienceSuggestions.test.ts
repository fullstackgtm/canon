import assert from "node:assert/strict";
import test from "node:test";
import { filterKey, PER_ICP_MAX, suggestAudiences, SUGGESTIONS_MAX } from "../convex/lib/outbound/audienceSuggestions.ts";

const spec = (titles: string[] = [], departments: string[] = []) => ({
  market: { industries: [], employeeBands: [], countries: [] }, persona: { levels: [], departments, titles, countries: [] }, exclude: { industries: [], countries: [], titles: [] },
});

test("an active ICP offers everyone at its accounts, then each persona title and department once", () => {
  const out = suggestAudiences([{ key: "i1", name: "Mid-market SaaS", spec: spec(["CRO", "Sales"], ["sales", "Marketing"]), active: true }], []);
  assert.deepEqual(out.map((s) => s.name), ["Everyone at Mid-market SaaS", "CRO at Mid-market SaaS", "Sales at Mid-market SaaS", "Marketing at Mid-market SaaS"]);
  assert.deepEqual(out[1].filter, [{ field: "accountIcpIds", op: "hasAny", value: ["i1"] }, { field: "title", op: "contains", value: "cro" }]);
  // A department is the one a title names, so Operations has the COO; typed as a title, the word itself counts too.
  assert.deepEqual(out[3].filter.slice(1), [{ field: "department", op: "eq", value: "marketing" }]);
  assert.deepEqual(out[2].filter.slice(1), [{ field: "department", op: "eq", value: "sales", anyGroup: 1 }, { field: "title", op: "contains", value: "sales", anyGroup: 1 }]);
});

test("inactive ICPs offer nothing, the default comes first, and saved filters are hidden in any order", () => {
  const icps = [
    { key: "a", name: "A", spec: spec(["VP"]), active: true },
    { key: "b", name: "B", spec: spec(), active: true, isDefault: true },
    { key: "c", name: "C", spec: spec(["CEO"]), active: false },
  ];
  const saved = [[{ field: "title", op: "contains" as const, value: "vp" }, { field: "accountIcpIds", op: "hasAny" as const, value: ["a"] }]];
  assert.deepEqual(suggestAudiences(icps, saved).map((s) => s.icpId + ":" + s.name), ["b:Everyone at B", "a:Everyone at A"]);
});

test("caps per ICP and overall, ids are unique, and filter keys ignore order", () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, name: `ICP ${i}`, spec: spec(["a", "b", "c", "d", "e", "f"]), active: true }));
  const out = suggestAudiences(many, []);
  assert.equal(out.length, SUGGESTIONS_MAX);
  assert.ok(out.filter((s) => s.icpId === "k0").length <= PER_ICP_MAX);
  assert.equal(new Set(out.map((s) => s.id)).size, out.length);
  const f = [{ field: "x", op: "eq" as const, value: 1 }, { field: "y", op: "eq" as const, value: 2 }];
  assert.equal(filterKey(f), filterKey([...f].reverse()));
  assert.equal(filterKey([{ field: "title", op: "contains", value: "VP" }]), filterKey([{ field: "title", op: "contains", value: "vp" }]));
});
