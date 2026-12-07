import assert from "node:assert/strict";
import { test } from "node:test";
import { FIRST_PARTY_MARKDOWN } from "../recipes/_bundles.generated.ts";
import { apply } from "../recipes/md/edit.ts";
import { parseRecipe } from "../recipes/md/parse.ts";
import { accessOf } from "../convex/lib/access.ts";
import { refusal } from "../convex/lib/capabilities.ts";
import { describeObject, type DescribeInput } from "../convex/lib/objects/describe.ts";
import { describeRuleMethod } from "../convex/lib/objects/methods.ts";
import { resolveOrgObject } from "../convex/lib/objects/registry.ts";
import { promotePreview } from "../convex/lib/promotePreview.ts";

test("promotion previews classify the page using role locks and the runtime method admissions", () => {
  const edit = apply(FIRST_PARTY_MARKDOWN["canon-base"], {
    op: "addSection", object: "account", component: "highlights", title: "Highlights", before: null,
    props: { fields: ["name", "industry", "country"], actions: ["method.merge", "kernel.merge", "method.rule_example"] },
  });
  assert.ok("markdown" in edit);
  const { recipe, problems } = parseRecipe(edit.markdown);
  assert.equal(problems.filter((problem) => problem.level === "error").length, 0);
  const def = resolveOrgObject("account")!;
  const fieldLabels = new Map(def.fields.map((field) => [field.apiName, field.label]));
  const previewAs = (role: string, rules: Parameters<typeof accessOf>[0]["rules"]) => {
    const access = accessOf({ userId: role, role, rules, teams: [] });
    const caller = { access, member: { role }, agent: null };
    const input: DescribeInput = { object: "account", def, ...caller, dealsWrite: role === "manager", icpOptions: [], aiSlugs: new Set() };
    const described = describeObject(input);
    described.methods.push(describeRuleMethod(caller, "account", { id: "example", name: "Run intake", sentence: "Run intake for this account" }));
    return promotePreview(recipe, { object: "account", described, caller, fieldLabels });
  };

  const ae = previewAs("role_ae", null);
  assert.deepEqual(ae.hiddenActions.map(({ id, reason }) => ({ id, reason })), [
    { id: "method.merge", reason: refusal("cleanup.run") },
    { id: "kernel.merge", reason: refusal("cleanup.run") },
  ]);
  assert.deepEqual(ae.allowedActions, [{ id: "method.rule_example", label: "Run intake" }]);

  // Merge admission checks field locks before the capability. Use both snapshots to pin each refusal.
  const restricted = previewAs("role_ae", [{ object: "account", fields: [
    { apiName: "industry", level: "readOnly" }, { apiName: "country", level: "hidden" },
  ] }]);
  assert.deepEqual(restricted.readOnlyFields, [{ apiName: "industry", label: "Industry" }]);
  assert.deepEqual(restricted.hiddenFields, [{ apiName: "country", label: "Country" }]);
  assert.match(restricted.hiddenActions[0]?.reason ?? "", /hidden or read-only/);

  const manager = previewAs("manager", null);
  assert.deepEqual({ ...manager, allowedActions: manager.allowedActions.map((action) => action.id) }, {
    allowedActions: ["method.merge", "kernel.merge", "method.rule_example"], hiddenActions: [], readOnlyFields: [], hiddenFields: [],
  });
});
