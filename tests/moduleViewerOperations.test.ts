import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { test } from "node:test";
import { getFunctionName, type FunctionReference, type FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import type { Id } from "../convex/_generated/dataModel";
import { openModuleDocument, uploadModuleFile } from "../src/lib/module-files.ts";
import {
  confirmModuleChange, createModuleImport, installCanonModule, readModuleCsv, saveModuleReport, submitModuleWizard, type ModuleImportProgress,
} from "../src/lib/module-operations.ts";
import { moduleViewerState, type ModuleJobWait } from "../src/lib/module-viewer-state.ts";
import { createViewerSession } from "../src/lib/viewer-session.ts";

function viewer(...responses: unknown[]) {
  const calls: [string, unknown][] = [];
  const events: unknown[] = [];
  const lifetime = new AbortController();
  const publish = (value: unknown): undefined => { events.push(value); };
  const dispatch = async <F extends FunctionReference<"query" | "action" | "mutation">>(ref: F, ...[args]: unknown[]) => {
    calls.push([getFunctionName(ref), args]);
    assert.ok(responses.length, "unexpected dispatch");
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return (typeof next === "function" ? next() : next) as FunctionReturnType<F>;
  };
  const owner = createViewerSession({ query: dispatch, action: dispatch, mutation: dispatch }, lifetime.signal);
  return { ...owner, lifetime, calls, events, publish };
}

function deferred<T = unknown>() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<T>();
  return { ...reply, started: started.promise, read: () => { started.resolve(); return reply.promise; } };
}

const preview = { title: "Visits", source: "resolved", pinned: { sha: "abc" }, manifestHash: "hash" };

test("a dialog can close only on a delivered submission, including when a retained submit handler runs later", async () => {
  const gate = deferred<string>();
  const v = viewer();
  const submit = () => confirmModuleChange(v.session, (client) => client.step(gate.read), v.publish);
  await assert.rejects(confirmModuleChange(v.session, async () => { throw new Error("refused"); }, v.publish), /refused/);
  const pending = submit();
  await gate.started;
  v.revoke();
  await assert.rejects(pending, /viewer changed/);
  await assert.rejects(submit(), /viewer changed/);
  gate.resolve("late");
  assert.deepEqual(v.events, []);
});

test("quick install pins the preview, hands upgrades to review and never installs from a former preview", async () => {
  const fresh = viewer(preview, null);
  await installCanonModule(fresh.session, "catalog", fresh.publish, fresh.publish);
  assert.deepEqual(fresh.calls, [
    ["modules:previewInstall", { source: "catalog" }],
    ["modules:install", { source: "resolved", sha: "abc", manifestHash: "hash" }],
  ]);
  assert.deepEqual(fresh.events, [{ kind: "installed", title: "Visits" }]);
  const upgrade = viewer({ ...preview, upgrade: true });
  await installCanonModule(upgrade.session, "catalog", upgrade.publish, upgrade.publish);
  assert.deepEqual([upgrade.calls.length, upgrade.events], [1, [{ kind: "upgrade", source: "catalog" }]]);
  for (const atPreview of [true, false]) {
    const gate = deferred();
    const old = atPreview ? viewer(gate.read) : viewer(preview, gate.read);
    const pending = installCanonModule(old.session, "catalog", old.publish, old.publish);
    await gate.started;
    old.revoke();
    if (atPreview) gate.resolve(preview);
    else gate.reject(new Error("denied"));
    assert.equal(await pending, "cancelled");
    assert.deepEqual([old.calls.length, old.events], [atPreview ? 1 : 2, []]);
  }
});

test("save updates owned and moderated reports, copies shared reports, and suppresses stale names, ids and errors", async () => {
  const spec = { object: "visits", filter: [], groupBy: [], measures: [{ fn: "count" as const }], chart: "table" as const };
  const base = { module: "visits", report: "totals", spec };
  const mine = { _id: "original" as Id<"reports">, name: "My totals", shared: true, mine: true };
  const other = { ...mine, mine: false };
  const update = { ...base, reportId: mine._id };
  const copy = { ...base, name: "My totals (copy)" };
  for (const [active, shared, dirty, args] of [
    [mine, true, false, update], [mine, false, true, { ...update, shared: false }],
    [other, true, true, update], [other, true, false, { ...copy, shared: true }],
    [other, false, true, { ...copy, shared: false }], [null, false, false, { ...base, name: "New", shared: false }],
  ] as const) {
    const draft = { ...base, name: active ? "" : " New ", active, shared, dirty };
    const current = viewer("saved");
    await saveModuleReport(current.session, draft, current.publish, current.publish);
    assert.deepEqual(current.calls, [["modules:saveReport", args]]);
    assert.deepEqual(current.events, ["reportId" in args
      ? { kind: "updated", name: mine.name } : { kind: "created", name: args.name, id: "saved" }]);
    const gate = deferred();
    const old = viewer(gate.read);
    const pending = saveModuleReport(old.session, draft, old.publish, old.publish);
    await gate.started;
    old.revoke();
    if (shared) gate.resolve("former");
    else gate.reject(new Error("former report"));
    assert.equal(await pending, "cancelled");
    assert.deepEqual(old.events, []);
  }
});

const csv = {
  module: "visits", call: "import", batch: 25,
  rows: Array.from({ length: 51 }, (_, i) => ({ title: String(i) })),
  lines: Array.from({ length: 51 }, (_, i) => i + 4),
};
const batchCall = (from: number, end: number) => ["modules:call", { module: csv.module, call: csv.call, args: { rows: csv.rows.slice(from, end) } }];

test("module CSV rows preserve Windows-1252 punctuation and UTF-8 names", async () => {
  for (const [value, expected] of [[Uint8Array.of(0x93, 0xe9, 0x94), "“é”"], ["東京", "東京"]] as const) {
    const v = viewer();
    const file = new File(["Title\n", value], "visits.csv");
    await readModuleCsv(v.session, { ...csv, label: "Visits", columns: [] }, file, (result) => v.publish(result.file.rows), v.publish);
    assert.deepEqual(v.events, [[[expected]]]);
  }
});

test("a CSV selection and each of 51 ordered rows stay with the session that started the import", async () => {
  const file = deferred<ArrayBuffer>();
  const gate = deferred();
  const old = viewer(gate.read);
  const read = readModuleCsv(old.session, { ...csv, label: "Visits", columns: [] }, { name: "A", arrayBuffer: file.read }, old.publish, old.publish);
  const run = createModuleImport(old.session, csv, old.publish);
  const pending = run();
  await Promise.all([file.started, gate.started]);
  old.revoke();
  file.resolve(new TextEncoder().encode("Title\nA").buffer);
  gate.resolve({});
  assert.deepEqual(await Promise.all([read, pending]), ["cancelled", "cancelled"]);
  assert.deepEqual([old.calls, old.events], [[batchCall(0, 25)], []]);
  const current = viewer({}, {}, {});
  const start = createModuleImport(current.session, csv, current.publish);
  await Promise.all([start(), start()]);
  assert.deepEqual(current.calls, [batchCall(0, 25), batchCall(25, 50), batchCall(50, 51)]);
  assert.deepEqual(current.events, [
    { kind: "progress", done: 25, total: 51 }, { kind: "progress", done: 50, total: 51 },
    { kind: "complete", done: 51, total: 51, imported: 51 },
  ]);
});

test("only a refused batch can resume, once, with its original viewer and source line", async () => {
  for (const cause of [new ConvexError("refused"), new Error("reply lost")]) {
    for (const revoke of [false, true]) {
      const v = viewer({}, cause, {});
      const events: ModuleImportProgress[] = [];
      await createModuleImport(v.session, { ...csv, batch: 50 }, (e) => { events.push(e); })();
      const failure = events[1];
      assert.equal(failure.kind, cause instanceof ConvexError ? "refused" : "unconfirmed");
      assert.ok(failure.kind === "refused" || failure.kind === "unconfirmed");
      assert.deepEqual([failure.line, failure.imported, failure.done, failure.cause], [54, 50, 50, cause]);
      if (revoke) v.revoke();
      if (failure.kind === "refused") await Promise.all([failure.retry(), failure.retry()]);
      else assert.equal("retry" in failure, false);
      if (failure.kind === "refused" && !revoke) {
        assert.deepEqual(v.calls, [batchCall(0, 50), batchCall(50, 51), batchCall(50, 51)]);
        assert.deepEqual(events[2], { kind: "complete", imported: 1, done: 51, total: 51 });
      } else assert.deepEqual([v.calls.length, events.length], [2, 2]);
    }
  }
});

test("revoking while the last CSV batch is pending keeps earlier progress but publishes no retry or completion", async () => {
  const gate = deferred();
  const v = viewer({}, gate.read);
  const pending = createModuleImport(v.session, { ...csv, batch: 50 }, v.publish)();
  await gate.started;
  v.revoke();
  gate.reject(new ConvexError("late refusal"));
  assert.equal(await pending, "cancelled");
  assert.deepEqual(v.events, [{ kind: "progress", done: 50, total: 51 }]);
});

const wizard = { module: "visits", op: "add", data: { title: "Atlas" } };

test("wizard saves are acknowledged before refresh and remain saved on a failed or superseded refresh", async () => {
  for (const recordRefs of [true, false]) {
    const v = viewer({ recordRefs }, { key: "added" });
    const refresh = async () => { if (recordRefs) throw new Error("offline"); return false; };
    await submitModuleWizard(v.session, wizard, refresh, v.publish, v.publish);
    assert.deepEqual(v.calls, [["modules:describe", { module: "visits" }], [recordRefs ? "modules:writeOp" : "modules:op", wizard]]);
    assert.deepEqual(v.events, [{ kind: "saved" }, { kind: "refreshFailed" }]);
  }
  const current = viewer({ value: { key: "added" } });
  await submitModuleWizard(current.session, { module: wizard.module, call: "plan", data: wizard.data }, async () => true, current.publish, current.publish);
  assert.deepEqual(current.calls, [["modules:call", { module: "visits", call: "plan", args: wizard.data }]]);
  assert.deepEqual(current.events, [{ kind: "saved" }, { kind: "refreshed", result: { value: { key: "added" } } }]);
});

test("a viewer change during describe, write or refresh stops the wizard before the next step", async () => {
  for (const at of ["describe", "write", "refresh"]) {
    const gate = deferred<boolean>();
    const v = viewer(at === "describe" ? gate.read : { recordRefs: true }, at === "write" ? gate.read : {});
    const pending = submitModuleWizard(v.session, wizard, gate.read, v.publish, v.publish);
    await gate.started;
    v.revoke();
    assert.equal(await pending, "cancelled");
    gate.resolve(true);
    assert.deepEqual([v.calls.length, v.events], [at === "describe" ? 1 : 2, at === "refresh" ? [{ kind: "saved" }] : []]);
  }
  const v = viewer({ recordRefs: false }, {});
  await submitModuleWizard(v.session, wizard, async () => { v.publish("reload"); return true; }, (event) => {
    v.publish(event);
    v.revoke();
  }, v.publish);
  assert.deepEqual(v.events, [{ kind: "saved" }]);
});

test("calls, invalidation and job completion survive navigation and stay isolated across A to B to A", async () => {
  const gate = deferred();
  const a = viewer(gate.read);
  const store = moduleViewerState(a.session);
  const args = { module: "visits", call: "list" };
  const load = () => store.loadCall("key", args, false, a.publish, a.publish);
  const pending = Promise.all([load(), load()]);
  const job: ModuleJobWait = {
    id: 1, module: "visits", job: "import", prefix: [], follow: [], toast: "Imported", action: "import", busy: null, at: 1,
    scope: { binds: {}, members: new Map(), currency: "USD" },
  };
  const unsubscribe = store.waits.subscribe(() => { a.publish(store.waits.get().length); });
  store.waits.add(job);
  const nextPage = moduleViewerState(a.session);
  nextPage.waits.finish(job, () => { a.publish(job.toast); });
  store.waits.finish(job, () => { a.publish("duplicate"); });
  unsubscribe();
  store.waits.add(job);
  await gate.started;
  a.revoke();
  store.waits.finish(job, () => { a.publish("late"); });
  for (const value of ["B", "A again"]) {
    const v = viewer({ value });
    const state = moduleViewerState(v.session);
    assert.deepEqual([state.waits.get(), state.cachedCall("key")], [[], undefined]);
    await state.loadCall("key", args, false, v.publish, v.publish);
    store.invalidateCalls();
    assert.deepEqual(state.cachedCall("key"), { value });
    v.revoke();
  }
  gate.resolve({ value: "old A" });
  assert.deepEqual(await pending, ["cancelled", "cancelled"]);
  assert.deepEqual([a.calls.length, a.events, store.waits.get(), store.cachedCall("key")], [1, [1, "Imported", 0], [], undefined]);
  const switching = viewer();
  const waits = moduleViewerState(switching.session).waits;
  waits.subscribe(switching.revoke);
  waits.subscribe(() => { switching.publish("former listener"); });
  waits.add(job);
  assert.deepEqual(switching.events, []);
});

test("readiness remembers the latest installation set within one session and expires after a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const first = deferred();
  const v = viewer(first.read, { modules: ["current"] }, { modules: ["fresh"] });
  const load = (key: string) => moduleViewerState(v.session).loadReadiness(key, v.publish, v.publish);
  const pending = load("old");
  await first.started;
  await load("current");
  first.resolve({ modules: ["old"] });
  await pending;
  await load("current");
  t.mock.timers.tick(60_000);
  await load("current");
  assert.deepEqual([v.calls.length, v.events], [3, [["current"], ["current"], ["fresh"]]]);
  v.revoke();
  const other = viewer({ modules: ["other"] });
  await moduleViewerState(other.session).loadReadiness("current", other.publish, other.publish);
  assert.deepEqual(other.events, [["other"]]);
});

test("a revoked upload cannot use a late ticket, finish a POST, or publish a parsed file", async () => {
  const file = { id: "file", name: "A.txt", bytes: 42 };
  for (const at of ["ticket", "post", "parse", "complete"]) {
    const ticket = deferred<{ url: string }>(), post = deferred<Response>(), parse = deferred<typeof file>();
    const v = viewer(ticket.read);
    const sent: [string, AbortSignal][] = [];
    const pending = uploadModuleFile(v.session, "visits", (url, signal) => {
      sent.push([url, signal]);
      return post.read();
    }, v.publish, v.publish);
    await ticket.started;
    if (at === "ticket") v.revoke();
    ticket.resolve({ url: "target" });
    if (at !== "ticket") {
      await post.started;
      if (at === "post") {
        v.lifetime.abort();
        assert.ok(sent[0][1].aborted);
      }
      const response = Response.json(file);
      response.json = parse.read;
      post.resolve(response);
      if (at !== "post") {
        await parse.started;
        if (at === "parse") v.revoke();
        parse.resolve(file);
      }
    }
    assert.equal(await pending, at === "complete" ? "published" : "cancelled");
    assert.deepEqual(sent.map(([url]) => url), at === "ticket" ? [] : ["target"]);
    assert.deepEqual(v.events, at === "complete" ? [file] : []);
  }
  const malformed = viewer({ url: "target" });
  await uploadModuleFile(malformed.session, "visits", async () => Response.json({ id: "partial" }), malformed.publish, malformed.publish);
  assert.ok(malformed.events[0] instanceof Error);
});

test("cancel closes an unused download tab promptly, and a blocked PDF popup uses a temporary object URL", async (t) => {
  const file = { module: "visits", collection: "notes", key: "1", file: "id" };
  const pdf = { module: "visits", path: ["notes"] };
  for (const request of [{ file }, { pdf }]) {
    const gate = deferred();
    const old = viewer(gate.read);
    const tab = { closed: false, close() { this.closed = true; } };
    const pending = openModuleDocument(old.session, request, () => tab, old.publish, old.publish);
    await gate.started;
    old.revoke();
    assert.equal(await pending, "cancelled");
    assert.ok(tab.closed);
    gate.reject(new Error("late"));
    assert.deepEqual(old.events, []);
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const v = viewer({ filename: "A.pdf", base64: btoa("pdf"), contentType: "application/pdf" });
  let href = "";
  await openModuleDocument(v.session, { pdf }, () => null, (tab, url, name) => {
    href = url;
    v.publish([tab, name]);
  }, v.publish);
  assert.deepEqual(v.events, [[null, "A.pdf"]]);
  assert.equal(await resolveObjectURL(href)?.text(), "pdf");
  t.mock.timers.tick(60_000);
  assert.equal(resolveObjectURL(href), undefined);
  const broken = viewer({ filename: "B.pdf", base64: btoa("pdf"), contentType: "application/pdf" });
  const tab = { closed: false, close() { this.closed = true; } };
  await assert.rejects(openModuleDocument(broken.session, { pdf }, () => tab, (_, url) => {
    href = url;
    throw new Error("tab unavailable");
  }, broken.publish), /tab unavailable/);
  assert.ok(tab.closed);
  assert.equal(resolveObjectURL(href), undefined);
  assert.deepEqual(broken.events, []);
});
