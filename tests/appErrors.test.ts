import assert from "node:assert/strict";
import test from "node:test";
import { errorReport } from "../src/lib/error-report.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("only the app's server records failures, and no error text or customer path reaches the table or Slack", async () => {
  const issuer = "https://service.test";
  const M = loadConvex(["appErrors.ts"], {}, { process: { env: { CANON_SERVICE_JWT_ISSUER: issuer } } })["appErrors.ts"];
  const db = memoryDb({});
  const sent: unknown[] = [];
  let subject = "auth_broker_server";
  const ctx = { db, auth: { getUserIdentity: async () => ({ issuer, subject }) }, scheduler: { runAfter: async (_ms: number, _ref: unknown, args: unknown) => { sent.push(args); } } };
  const record = (error: Error, path = "/dashboard/p/stripe?q=secret") =>
    M.record.handler(ctx, { source: "browser", path, ...errorReport(error), release: "secret release" });
  const failure = (name: string, message: string, frames = "") => Object.assign(new Error(message), { name, stack: `${name}: ${message}\n${frames}` });
  const quoted = "https://x.test/chunks/secret-1.js:1:7";

  await record(failure("Error", "[CONVEX M(deals:save)] [Request ID: 0a1b2c3d4e5f6071] Uncaught ConvexError: secret already has a deal"));
  await record(failure("TypeError", "Cannot read properties of undefined (reading 'secret name')", "    at x (https://canon.test/_next/static/chunks/0c-9f.js:1:2345)"));
  await record(failure("SyntaxError", `Unexpected token 's', "secret\nsecret" is not valid JSON`), "/start/secret");
  await record(failure("Error", `[CONVEX Q(runs:get)] Server Error ArgumentValidationError: Value: "${quoted}"\n    at ${quoted}`), "/dashboard/runs/accounts");
  await record(failure("TypeError", "Failed to parse URL from /callback?code=secret [CONVEX Q(secret:secret)] [Request ID: 5ec2e75ec2e7]"));
  await record(failure("Secret", "secret@secret.com"), "/secret");
  const rows = await db.query("appErrors").collect();
  assert.deepEqual(rows.map((row) => [row.path, row.message, row.at, row.requestId]), [
    ["/dashboard/p/*", "ConvexError in M(deals:save)", undefined, "0a1b2c3d4e5f6071"],
    ["/dashboard/p/*", "TypeError read a property of undefined", "0c-9f.js:1:2345", undefined],
    ["/start/*", "SyntaxError read something that is not JSON", undefined, undefined],
    ["/dashboard/runs/*", "Error in Q(runs:get) passed Convex a value of the wrong shape", undefined, undefined],
    ["/dashboard/p/*", "TypeError", undefined, undefined],
    ["/*", "Error", undefined, undefined],
  ]);
  assert.equal(sent.length, 6);
  assert.doesNotMatch(JSON.stringify([rows, sent]), /secret|stripe|5ec2/i);

  subject = "someone";
  await assert.rejects(record(new Error("forged")), /broker/i);
});
