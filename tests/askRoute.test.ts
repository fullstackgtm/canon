import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { POST, type AskRouteReply } from "../src/app/api/ask/route.ts";
import { argsHash } from "../src/lib/ask/canonBridge.ts";
import { startConvexStub } from "./fixtures/convexStub.ts";

delete process.env.CANON_AUTH;
delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
process.env.NEXT_PUBLIC_SITE_URL = "http://localhost";
process.env.CANON_SERVICE_JWT_ISSUER = "https://test.example";
process.env.CANON_SERVICE_JWT_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const scope = "a".repeat(64);
const approve = "approval1234567890";
const focus = { object: "deal", id: "stream1" };
const identity = { agent: { clerkUserId: "u1", clerkOrgId: "o1" }, status: "ok", scope, glossary: "" };
const question = "Prepare a brief and change the deal";
const change = { action: "call", tool: "canon", args: { tool: "canon_create_record", args: { object: "task", values: { subject: "Follow up" } } } };
const answer = { action: "answer", answer: "Check [Renegotiation](/dashboard/records/deal/stream1) and [Unknown](/dashboard/records/deal/other)." };

async function post(turn: object): Promise<AskRouteReply> {
  const response = await POST(new Request("http://localhost/api/ask", {
    method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ orgId: "o1", ...turn }),
  }));
  return response.json();
}

test("a brief admits a fresh subject, and neither it nor a legacy question can call an action", async (t) => {
  let step = 0;
  let visible = true;
  const stub = await startConvexStub(({ path }) => {
    if (path === "askCanon:begin") return { value: identity };
    if (path === "askCanon:read") {
      const record = { ...focus, title: "Renegotiation" };
      return { value: visible ? { seen: [record], result: record } : { seen: [], result: { error: "No such record" } } };
    }
    if (path === "askCanon:step") return { value: { status: "ok", value: step++ % 2 ? answer : change } };
    return { errorMessage: "Unexpected call" };
  });
  t.after(stub.close);
  process.env.NEXT_PUBLIC_CONVEX_URL = stub.url;
  const body = { mode: "read", scope, brief: question, focus, timeZone: "Asia/Tokyo" };
  const result = await post(body);
  assert.equal(result.status, "ok");
  assert.equal(result.writes, false);
  assert.deepEqual(result.sources.map(s => s.id), [focus.id]);
  assert.deepEqual(stub.calls.map(c => c.path), ["askCanon:begin", "askCanon:read", "askCanon:step", "askCanon:step"]);
  assert.ok(stub.calls.every(c => c.args.scope === scope));
  assert.deepEqual(stub.calls[1].args.args, focus);
  assert.match(String(stub.calls[2].args.prompt), /Renegotiation/);
  assert.match(String(stub.calls[2].args.prompt), /\(Asia\/Tokyo\)/);
  assert.doesNotMatch(String(stub.calls[2].args.prompt), /canon_tool_help/);
  visible = false;
  const hidden = await post(body);
  assert.equal(hidden.status, "error");
  assert.equal(step, 2, "an inaccessible focus cannot reach the model");
  const legacy = await post({ question });
  assert.equal(legacy.status, "ok");
  assert.equal(legacy.writes, false);
  assert.ok(stub.calls.every(c => c.path.startsWith("askCanon:")));
  const before = stub.calls.length;
  for (const invalid of [{ ...body, approve }, { ...body, question }, { ...body, mode: "act" }, { ...body, focus: { ...focus, title: "client label" } },
    { approve }, { mode: "act", approve, scope, question }, { mode: "act", question }, { mode: "other", question }]) {
    assert.equal((await post(invalid)).status, "error");
  }
  assert.equal(stub.calls.length, before, "ambiguous requests fail before approving or connecting");
});

test("an explicit change thread can act, but recapping a single approval cannot make another change", async (t) => {
  let step = 0;
  let currentScope = scope;
  const args = { object: "task", streamId: "task1" };
  const stub = await startConvexStub(({ path }) => {
    if (path === "askCanon:begin") return { value: identity };
    if (path === "askCanon:step") return { value: { status: "ok", value: step++ === 1 ? change : answer } };
    if (path === "permissions:mine") return { value: { scope: currentScope, orgId: "o1", preview: null } };
    if (path === "mcpApprovals:claim") return { value: { tool: "canon_delete_record", args, argsHash: argsHash(args) } };
    if (path === "objects:remove" || path === "mcpApprovals:finish") return { value: { status: "applied" } };
    return { errorMessage: "Unexpected call" };
  });
  t.after(stub.close);
  process.env.NEXT_PUBLIC_CONVEX_URL = stub.url;
  const first = await post({ mode: "act", scope, question });
  assert.equal(first.status, "ok");
  assert.equal(first.writes, true);
  assert.match(String(stub.calls[1].args.prompt), /canon_tool_help/);
  const result = await post({ mode: "act", scope, approve });
  assert.equal(result.status, "ok");
  assert.equal(result.approval, "ran");
  assert.equal(result.writes, false);
  assert.deepEqual(result.changes, [{ tool: "canon_delete_record" }]);
  assert.deepEqual(stub.calls.filter(c => c.kind === "mutation").map(c => c.path), ["mcpApprovals:claim", "objects:remove", "mcpApprovals:finish"]);
  assert.doesNotMatch(String(stub.calls.at(-1)?.args.prompt), /canon_tool_help/);
  currentScope = "b".repeat(64);
  const before = stub.calls.length;
  const changed = await post({ mode: "act", scope, approve });
  assert.equal(changed.status, "error");
  assert.ok(!stub.calls.slice(before).some(c => c.kind === "mutation"), "a new viewer cannot spend the old approval");
});

test("an access refusal before dispatch and a lost response after dispatch have different receipts", async (t) => {
  const args = { object: "task", streamId: "task1" };
  let claimed = false;
  let loseAccess = true;
  let ordinary = false;
  const stub = await startConvexStub(({ path }) => {
    if (path === "askCanon:begin") return { value: identity };
    if (path === "permissions:mine") return { value: { orgId: "o1", scope: claimed && loseAccess ? "b".repeat(64) : scope } };
    if (path === "mcpApprovals:claim") {
      claimed = true;
      return { value: { tool: "canon_delete_record", args, argsHash: argsHash(args) } };
    }
    if (path === "mcpApprovals:finish") return { value: null };
    if (path === "objects:remove") return { errorMessage: "Response lost" };
    if (path === "askCanon:step") {
      const value = ordinary ? change : answer;
      ordinary = false;
      return { value: { status: "ok", value } };
    }
    return { errorMessage: "Unexpected call" };
  });
  t.after(stub.close);
  process.env.NEXT_PUBLIC_CONVEX_URL = stub.url;

  const refused = await post({ mode: "act", scope, approve });
  assert.equal(refused.status, "ok");
  assert.equal(refused.approval, "failed");
  assert.equal(refused.changes?.[0]?.unknown, undefined);
  assert.match(String(stub.calls.find(c => c.path === "mcpApprovals:finish")?.args.result), /Not run/);
  assert.ok(!stub.calls.some(c => c.path === "objects:remove"));

  ordinary = true;
  const blocked = await post({ mode: "act", scope, question });
  assert.equal(blocked.status, "ok");
  assert.ok(blocked.changes?.[0]?.error);
  assert.equal(blocked.changes[0].unknown, undefined);
  assert.ok(!stub.calls.some(c => c.path === "objects:writeScoped"));

  loseAccess = false;
  const lost = await post({ mode: "act", scope, approve: "approval1234567891" });
  assert.equal(lost.status, "ok");
  assert.equal(lost.approval, "unknown");
  assert.equal(lost.changes?.[0]?.unknown, true);
  assert.equal(stub.calls.filter(c => c.path === "objects:remove").length, 1);
  assert.doesNotMatch(String(stub.calls.at(-1)?.args.prompt), /"applied"\s*:\s*false/);
});
