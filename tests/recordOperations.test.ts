import assert from "node:assert/strict";
import test from "node:test";
import { getFunctionName } from "convex/server";
import type { Id } from "../convex/_generated/dataModel";
import type { FieldDef, FieldId } from "../convex/lib/objects/registry";
import { shardOf } from "../convex/lib/objects/write.ts";
import { createViewerSession, type ViewerOutcome } from "../src/lib/viewer-session.ts";
import { applyCsvStages, chooseCsvFile, importCustomCsv } from "../src/components/records/csv-operations.ts";
import { changeSelection, exportList, moveBoardCard, readRegisterRow, refreshSelection } from "../src/components/records/list-operations.ts";
import { recentSaved, rememberSaved } from "../src/components/records/remembered-saves.ts";
import { PENDING_MAX_MS } from "../src/components/records/pending-edits.ts";

/** Only the transport is synthetic. Pause a real operation with a request still in flight. */
function fixture(reply: (name: string, args: Record<string, unknown>) => unknown, stop?: string) {
  const trace: string[] = [];
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  async function step<T>(name: string, result: T) {
    trace.push(name);
    if (stop === name) {
      waiting.resolve();
      await release.promise;
    }
    return result;
  }
  const send = async (ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) => reply(getFunctionName(ref), args);
  const client = { query: send, action: send, mutation: send } as Parameters<typeof createViewerSession>[0];
  const { session, revoke } = createViewerSession(client);
  const publish = () => { trace.push("published"); return undefined; };
  const fail = () => { trace.push("failed"); return undefined; };
  async function cancel(pending: Promise<ViewerOutcome | null | object>, reject = false, outcome: "cancelled" | null = "cancelled") {
    await Promise.race([waiting.promise, pending.then(() => assert.fail(`didn't reach ${stop}`))]);
    revoke();
    if (reject) release.reject(new Error("private failure"));
    else release.resolve();
    assert.equal(await pending, outcome);
  }
  return { session, revoke, trace, step, publish, fail, cancel };
}

test("a custom CSV cannot send the next lookup page or the remaining 26 writes to a replacement viewer", async () => {
  const fields: FieldDef[] = [
    { apiName: "name", fieldId: "name" as FieldId, label: "Name", type: "text" },
    { apiName: "company", fieldId: "company" as FieldId, label: "Company", type: "lookup", lookupTo: "account" },
  ];
  const text = ["Name,Company ID,Company", ...Array.from({ length: 51 }, (_, i) => `Row ${i},${i ? "" : "a"},Acme`)].join("\n");
  const sequence = ["file", "id", "id2", "recordTitle", "recordTitle2", "write25", "write50", "write51"];
  for (const stop of [undefined, ...sequence]) {
    let sent = 0;
    const f = fixture((name, args) => {
      if (name === "objects:list") {
        const field = (args.filter as { field: string }[])[0].field;
        return f.step(field + (args.cursor ? "2" : ""), args.cursor
          ? { rows: [{ id: "a", title: "Acme" }], nextCursor: null }
          : { rows: [], nextCursor: "more" });
      }
      assert.equal(name, "objects:createManyScoped");
      const rows = args.rows as { company: string }[];
      for (const row of rows) assert.equal(row.company, "a");
      sent += rows.length;
      return f.step(`write${sent}`, rows.map(() => sent === 51
        ? { status: "invalid", errors: [{ message: "Required" }] } : { status: "applied" }));
    }, stop);
    const file = new File([text], "example.csv");
    file.arrayBuffer = () => f.step("file", new TextEncoder().encode(text).buffer);
    const pending = importCustomCsv(f.session, { file, fields, label: "Sample", object: "sample", members: [] }, (result) => {
      assert.equal(result.created, 50);
      assert.match(result.problems[0], /52/);
      f.publish();
    }, f.fail);
    if (stop) await f.cancel(pending, stop === "write51");
    else assert.equal(await pending, "published");
    assert.deepEqual(f.trace, stop ? sequence.slice(0, sequence.indexOf(stop) + 1) : [...sequence, "published"]);
  }
});

test("CSV samples preserve Excel accents and UTF-8 when a character crosses the sample boundary", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ storageId: "file" }));
  const f = fixture(() => "https://upload.invalid");
  const excel = new File(["Name\nJos", Uint8Array.of(0xe9, 32, 79, 0x92), "Neil"], "excel.csv");
  const prefix = new TextEncoder().encode("\uFEFFName\nJosé O’Neil\n");
  const utf8 = new File([prefix, "a".repeat(65535 - prefix.length), "é"], "utf8.csv");
  for (const file of [excel, utf8]) {
    let name: string | undefined;
    await chooseCsvFile(f.session, file, { object: "contact" }, ({ samples }) => {
      name = samples[0][0];
    }, f.fail);
    assert.equal(name, "José O’Neil");
  }
});

test("revocation aborts a pending CSV upload and prevents the claim or preview", async (t) => {
  const f = fixture((name) => f.step(name, "https://upload.invalid"), "post");
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    signal = init.signal;
    return f.step("post", Response.json({ storageId: "file" }));
  });
  await f.cancel(chooseCsvFile(f.session, new File(["Name\nAlice"], "data.csv"), { object: "contact" }, f.publish, f.fail));
  assert.equal(signal?.aborted, true);
  assert.deepEqual(f.trace, ["csvImports:generateUploadUrl", "post"]);
});

test("a file whose preview fails does not stay on the server", async (t) => {
  const f = fixture(async (name) => {
    await f.step(name, null);
    if (name === "csvImports:preview") throw new Error("preview unavailable");
    return "https://upload.invalid";
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ storageId: "file" }));
  assert.equal(await chooseCsvFile(f.session, new File(["Name\nAlice"], "data.csv"), { object: "contact" }, f.publish, f.fail), "failed");
  assert.deepEqual(f.trace, ["csvImports:generateUploadUrl", "csvImports:claimUpload", "csvImports:preview", "csvImports:discardUpload", "failed"]);
});

test("a committed stage mapping survives preview failure, but a late save cannot start a preview", async () => {
  for (const stop of [undefined, "pipelines:save", "csvImports:preview"]) {
    const f = fixture(async (name) => {
      await f.step(name, null);
      if (name === "csvImports:preview") throw new Error("preview unavailable");
    }, stop);
    const pending = applyCsvStages(f.session, { pipelineId: "default", name: "Sales", stages: [] },
      { object: "deal", storageId: "file" as Id<"_storage">, stageMap: { prospect: "Discovery" } },
      { saved: () => { f.trace.push("mapped"); }, refreshed: f.publish, saveFailed: f.fail, refreshFailed: f.fail });
    if (stop) await f.cancel(pending);
    else assert.equal(await pending, "failed");
    const active = ["pipelines:save", "mapped", "csvImports:preview", "failed"];
    assert.deepEqual(f.trace, stop ? active.slice(0, active.indexOf(stop) + 1) : active);
  }
});

test("a list export never mixes pages or resolves a former viewer's lookup titles", async () => {
  for (const stop of [undefined, "page", "more", "titles"]) {
    const f = fixture((_name, args) => {
      if (args.object === "account") return f.step("titles", { rows: [{ id: "a", title: "Acme" }] });
      return f.step(args.cursor ? "more" : "page", {
        rows: [{ id: args.cursor ?? "first", title: "Ada", values: { company: "a" } }],
        total: 2, nextCursor: args.cursor ? null : "second",
      });
    }, stop);
    const pending = exportList(f.session, { object: "contact", filter: [] }, {
      fields: [{ apiName: "company", fieldId: "company", label: "Company", type: "lookup", lookupTo: "account" }],
      titleLabel: "Name", columns: ["company"], users: new Map(),
    }, ({ csv }) => {
      assert.match(csv, /second,Ada,Acme,a/);
      f.publish();
    }, f.fail);
    if (stop) await f.cancel(pending);
    else assert.equal(await pending, "published");
    const active = ["page", "more", "titles", "published"];
    assert.deepEqual(f.trace, stop ? active.slice(0, active.indexOf(stop) + 1) : active);
  }
});

test("a delayed register miss or 100-record refresh cannot read the recycle bin or refresh the next record after revocation", async () => {
  const read = fixture((_name, args) => read.step(args.deleted ? "deleted" : "active", { rows: [] }), "active");
  await read.cancel(read.session.run((client) => readRegisterRow(client, "contact", "id"), read.publish, read.fail));
  assert.deepEqual(read.trace, ["active"]);
  const refresh = fixture((_name, args) => refresh.step(String((args.ids as string[]).length), {
    status: "done", value: { records: 100, applied: 100, unchanged: 0, skipped: 0, failed: 0, failedIds: [] },
  }), "100");
  await refresh.cancel(refreshSelection(refresh.session, "contact", "sync", Array.from({ length: 101 }, (_, i) => String(i)), refresh.publish, refresh.fail));
  assert.deepEqual(refresh.trace, ["100"]);
});

test("bulk archive preserves one replay key across batches and stops on revocation even if a batch rejects", async () => {
  const ids: string[] = [];
  for (let i = 0; ids.length < 27; i++) if (shardOf(String(i)) === 0) ids.push(String(i));
  for (const scenario of ["active", "late", "rejected"]) {
    const keys = new Set<unknown>();
    const f = fixture((_name, args) => {
      keys.add(args.batchKey);
      const batch = args.ids as string[];
      return f.step(String(batch.length), { results: batch.map((streamId) => ({ streamId, result: { status: "applied" } })), unprocessed: [] });
    }, scenario === "active" ? undefined : "25");
    const pending = changeSelection(f.session, ids, { register: true, object: "account", op: "delete" }, (out) => {
      assert.equal(out.results.size, 27);
      f.publish();
    }, f.fail);
    if (scenario === "active") assert.equal(await pending, "published");
    else await f.cancel(pending, scenario === "rejected");
    assert.deepEqual(f.trace, scenario === "active" ? ["25", "2", "published"] : ["25"]);
    assert.equal(keys.size, 1);
    assert.equal(typeof [...keys][0], "string");
  }
});

test("board moves pass on the saved version and distinguish cancellation from a refused edit", async () => {
  const target = { object: "task", register: false, field: "status" };
  const row = { id: "task", version: 1 };
  for (const stop of [undefined, "v1"]) {
    const f = fixture((_name, args) => f.step(`v${args.expectedVersion}`, { status: "applied", version: 4 }), stop);
    const first = moveBoardCard(f.session, target, row, "waiting", f.publish);
    if (stop) await f.cancel(first, true, null);
    else assert.equal((await first)?.version, 4);
    await moveBoardCard(f.session, target, { ...row, version: 4 }, "completed", f.publish);
    assert.deepEqual(f.trace, stop ? ["v1"] : ["v1", "published", "v4", "published"]);
  }
});

test("remembered merge edits expire, transfer once, and stay with their original session even when the same viewer returns", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const original = fixture(assert.fail);
  const edit = { object: "account", id: "a", version: 1, values: { name: "Private" } };
  rememberSaved(original.session, [edit, { ...edit, inFlight: true }, { ...edit, withdrawn: true }]);
  assert.deepEqual(recentSaved(fixture(assert.fail).session, "account", "a"), []);
  assert.deepEqual(recentSaved(original.session, "account", "a"), [edit]);
  assert.deepEqual(recentSaved(original.session, "account", "a"), []);
  rememberSaved(original.session, [edit]);
  now += PENDING_MAX_MS;
  assert.deepEqual(recentSaved(original.session, "account", "a"), []);
  rememberSaved(original.session, [edit]);
  original.revoke();
  assert.deepEqual(recentSaved(original.session, "account", "a"), []);
  assert.deepEqual(recentSaved(fixture(assert.fail).session, "account", "a"), []);
});
