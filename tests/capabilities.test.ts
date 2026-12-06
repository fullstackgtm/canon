import assert from "node:assert/strict";
import { test } from "node:test";
import { can } from "../convex/lib/capabilities.ts";
import { CAPABILITIES, type Capability } from "../modules/kernel/capabilities.ts";

test("built-in roles retain administration boundaries while every member may research accounts", () => {
  const held = (role: string) => (Object.keys(CAPABILITIES) as Capability[]).filter((c) => can({ role }, c));
  assert.deepEqual(held("admin"), Object.keys(CAPABILITIES));
  assert.deepEqual(held("manager"), ["research.run", "strategy.edit", "integrations.manage", "targets.set", "pipelines.edit", "agents.run", "recipes.decide", "usage.view", "imports.run", "facts.review", "cleanup.run", "team.edit", "deals.write", "workspace.edit", "tokens.manage", "audiences.manageAll"]);
  assert.deepEqual(held("rep"), ["research.run"]);
  assert.deepEqual(held("other"), ["research.run"]);
});
