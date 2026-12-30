import assert from "node:assert/strict";
import * as capabilities from "../convex/lib/capabilities.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as access from "../convex/lib/access.ts";
import { loadConvex } from "./convexHandlers.ts";

const require = createRequire(import.meta.url);
const internal = { audienceActions: { refreshSummary: "refresh" } };
const user = { orgId: "org", _id: "user" };
const register = (definition: unknown) => definition;
const stubs: Record<string, unknown> = {
  "./_generated/server": { query: register, mutation: register, internalQuery: register, internalMutation: register },
  "./_generated/api": { internal },
  "./lib/audienceUses": loadConvex(["lib/audienceUses.ts"])["lib/audienceUses.ts"],
  "./lib/capabilities": capabilities,
  "./lib/metadataFields": loadConvex(["lib/metadataFields.ts"])["lib/metadataFields.ts"],
  "./lib/outbound/related": loadConvex(["lib/outbound/related.ts"])["lib/outbound/related.ts"],
  "./lib/objects/validators": { relatedCondition: require("convex/values").v.any() },
  "./lib/access": access,
  "./lib": { getCurrentUser: async () => user, requireUser: async () => user },
  "./permissions": { accessFor: async () => ({ userId: "user", role: "admin", teamOwners: ["user"], rules: {} }) },
  "./savedViews": { listedDef: async () => ({}) },
  "./lib/objects/listSpec": { compileListRequest: () => ({}) },
  "../modules/kernel/reportValidators": { listFilter: require("convex/values").v.any() },
  "./lib/tokenHelpers": {},
  "./lib/outbound/audience": {},
  "./lib/outbound/sequencers": {},
  "./icpFills": { scheduleAudienceIcpGaps: async () => {} },
  "./lib/icpsInterface": loadConvex(["lib/icpsInterface.ts"])["lib/icpsInterface.ts"],
  "./lib/outbound/audienceSuggestions": loadConvex(["lib/outbound/audienceSuggestions.ts"])["lib/outbound/audienceSuggestions.ts"],
};
const exports: Record<string, { handler: (ctx: any, args: any) => Promise<any> }> = {};
const { outputText } = ts.transpileModule(readFileSync(new URL("../convex/audiences.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
});
runInNewContext(outputText, { exports, require: (id: string) => Object.hasOwn(stubs, id) ? stubs[id] : require(id) });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("summary publication rejects another tenant, changed filters, and older calculations", async () => {
  const summary = { total: 4, withEmail: 3, customVariables: [], computedAt: 10 };
  const audience = { _id: "audience", orgId: "org", filter: [], summary };
  const writes: unknown[] = [];
  const ctx = { db: { get: async () => audience, patch: async (...args: unknown[]) => writes.push(args) } };
  const args = { audienceId: "audience", orgId: "org", filter: [], summary: { ...summary, computedAt: 11 } };
  await exports.storeSummary.handler(ctx, { ...args, orgId: "other" });
  await exports.storeSummary.handler(ctx, { ...args, filter: [{ field: "title", op: "eq", value: "CEO" }] });
  await exports.storeSummary.handler(ctx, { ...args, related: [{ path: "company", filter: [] }] });
  await exports.storeSummary.handler(ctx, { ...args, summary: { ...summary, computedAt: 9 } });
  assert.equal(writes.length, 0);
  await exports.storeSummary.handler(ctx, args);
  assert.deepEqual(plain(writes), [["audience", { summary: args.summary }]]);
});

test("editing a filter invalidates its summary and schedules a count", async () => {
  const scheduled: unknown[] = [];
  const writes: unknown[] = [];
  const ctx = {
    scheduler: { runAfter: async (...args: unknown[]) => scheduled.push(args) },
    db: {
      get: async () => ({ _id: "audience", orgId: "org", createdBy: "user" }),
      patch: async (_id: string, patch: unknown) => writes.push(patch),
    },
  };
  await exports.update.handler(ctx, { audienceId: "audience", filter: [] });
  assert.ok(Object.hasOwn(writes[0]!, "summary"));
  assert.equal((writes[0] as { summary?: unknown }).summary, undefined);
  assert.equal(typeof (writes[0] as { definedAt?: unknown }).definedAt, "number", "an open page counts the new definition");
  assert.deepEqual(plain(scheduled), [[0, "refresh", { audienceId: "audience", orgId: "org" }]]);
});

test("an audience is its creator's until shared; admins and managers see and change every one", () => {
  const { canSee, canChange } = exports as unknown as Record<string, (viewer: object, audience: object, access?: object) => boolean>;
  const all = access.accessOf({ userId: "rep", role: "rep" });
  const rep = { _id: "rep", orgId: "org", role: "rep" };
  const manager = { _id: "boss", orgId: "org", role: "manager" };
  const own = { orgId: "org", createdBy: "rep", shared: false };
  const others = { orgId: "org", createdBy: "peer", shared: false };
  const team = { orgId: "org", createdBy: "peer", shared: true };
  const legacy = { orgId: "org", createdBy: "peer" };
  assert.deepEqual([own, others, team, legacy].map((a) => canSee(rep, a, all)), [true, false, true, true]);
  assert.equal(canSee(manager, own, access.accessOf({ userId: "boss", role: "manager", rules: [{ object: "contact", read: false }] })), false, "a role that can't read people sees none");
  assert.deepEqual([own, others, team, legacy].map((a) => canChange(rep, a)), [true, false, false, false]);
  assert.deepEqual([own, others, team].map((a) => canChange(manager, a)), [true, true, true]);
  assert.equal(canSee(manager, { ...others, orgId: "elsewhere" }, all), false);
});
