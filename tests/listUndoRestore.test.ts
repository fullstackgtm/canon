/**
 * A list view (use-object-list.ts) holds a merge's losers off its rows, and a merge undone from a quick view over it
 * brings them back (W5b, review B3). Mounted in React over linkedom: the real list hook and the real records-saved
 * event (record-context.tsx), with Convex's hooks stubbed by a register that still lists the loser (the projector lags).
 */
import assert from "node:assert/strict";
import { recordTransport, recordViewer } from "./helpers/record-viewer.ts";
import { recentSaved, rememberSaved } from "../src/components/records/remembered-saves.ts";
import type { ViewerSession } from "../src/lib/viewer-session.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { parseHTML } from "linkedom";
import { api } from "../convex/_generated/api.js";
import { listRowsInMemory } from "../convex/lib/objects/listSpec.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";

const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
// The records-saved event is a window event: the modules under test get a plain EventTarget as their window.
const events = new EventTarget();
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { ViewerSessionProvider, useViewerSession } = await import("../src/components/shell/viewer-session.ts");
let session: ViewerSession;
function useEventOwner() {
  const current = useViewerSession();
  React.useLayoutEffect(() => { session = current; }, [current]);
}
function viewerFor<Args>(read: (args: Args) => Promise<unknown>) {
  const client = recordTransport((_ref, args: Args) => read(args));
  const signal = new AbortController().signal;
  return function withViewer(children: React.ReactNode) {
    const props = { viewerKey: "test", client, signal, children };
    return React.createElement(ViewerSessionProvider, props);
  };
}
const openedRecord = await import("../src/components/records/opened-record.ts");
const pendingEdits = await import("../src/components/records/pending-edits.ts");
const hotOverlay = await import("../src/components/records/hot-overlay.ts");
const related = await import("../src/components/records/use-related-changes.ts");
const visibleRefresh = await import("../src/components/records/use-visible-refresh.ts");
const views = await import("../convex/lib/objects/views.ts");
const operations = await import("../src/components/records/list-operations.ts");
const actionCache = await import("../src/lib/action-cache.ts");
const require = createRequire(import.meta.url);

/** A component module, transpiled as the app builds it, with the given modules in place of its imports. */
function load(path: string, stubs: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports: Record<string, unknown> = {};
  runInNewContext(outputText, {
    exports, module: { exports }, window: events, document, performance, CustomEvent, setTimeout, clearTimeout, setInterval, clearInterval, console, JSON,
    require: (id: string) => (Object.hasOwn(stubs, id) ? stubs[id] : id === "react" || id === "react/jsx-runtime" ? require(id) : assert.fail(`unexpected import ${id}`)),
  });
  return exports;
}
const empty = () => null;
const context = load("../src/components/records/record-context.tsx", {
  "./opened-record": openedRecord, "@/components/shell/viewer-session": { useViewerSession }, "@/lib/action-cache": actionCache,
  "next/link": { default: empty }, "lucide-react": { Eye: empty }, "@/lib/utils": { cn: (...a: unknown[]) => a.join(" ") },
  "./record-target": { recordHref: () => "" }, "./record-part": {}, "./pending-edits": pendingEdits,
}) as { announceRecordsSaved: (...a: unknown[]) => void };

/** A company's industry: a filter on it narrows the register. */
const industries = new Map<string, string>();
const row = (id: string) => ({ id, object: "account", version: 2, status: "active", title: id, createdAt: 0, updatedAt: 0, deletedAt: null, values: { industry: industries.get(id) ?? "Retail" }, stream: `s_${id}` });
// The register as the projector left it: by default the merge's loser is still listed, with the total that counts it.
let register = ["acc_keep", "acc_dup", "acc_next"];
/** objects.list over the register: an `industry` filter, and pages of `limit` from an offset cursor. */
const list = async (q: { filter?: Array<{ field: string; value: unknown }>; limit?: number; cursor?: string }) => {
  const industry = q.filter?.find((f) => f.field === "industry")?.value;
  const ids = register.filter((id) => industry === undefined || (industries.get(id) ?? "Retail") === industry);
  const from = Number(q.cursor ?? 0), to = from + (q.limit ?? 50);
  return { rows: ids.slice(from, to).map(row), total: ids.length, nextCursor: to < ids.length ? String(to) : null, projectedThrough: {} };
};
type Listed = ReturnType<typeof import("../src/components/records/use-object-list.ts").useObjectList>;
const withRegister = viewerFor(list);
const listModule = (hooks: object, useViewerSnapshot: () => unknown = () => ({ mine: { objects: {} } })) => load("../src/components/records/use-object-list.ts", {
  "@/components/shell/viewer-session": { useViewerSession },
  "@/components/shell/viewer-snapshot": { useViewerSnapshot }, "@/lib/action-cache": actionCache,
  "convex/react": hooks,
  "./list-operations": operations,
  "../../../convex/_generated/api": { api: { permissions: { mine: "viewer" }, objects: { list: "objects.list", hotRows: "objects.hotRows" } } },
  "../../../convex/lib/objects/views": views,
  "./record-context": context, "./hot-overlay": hotOverlay, "./use-related-changes": related, "./use-visible-refresh": visibleRefresh, "@/lib/utils": { getErrorMessage: String },
}) as { useObjectList: (q: unknown, opts?: { watch?: string[] }) => Listed };

const objectList = listModule({ useAction: () => list, useQuery: () => undefined, useQueries: () => ({}) });
const query = { object: "account", filter: [] };
function Probe({ out, q = query }: { out: (l: Listed) => void; q?: unknown }) {
  useEventOwner();
  out(objectList.useObjectList(q));
  return null;
}

test("a merge undone from the quick view brings its loser back to the list and its total in the first paint after the undo", async (t) => {
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  // The list refreshes itself on an interval: unmounted whatever happens, so a failing check never holds the run open.
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out })))); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // The merge answered: its loser leaves the list, and the reload after it still lists the loser.
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_next"], total: 2 });
  // Undone from the quick view before any read dropped the loser: the record page announces what came back.
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // An undo of another object's merge leaves this list's hold alone.
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "contact", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_next"], total: 2 });
});

test("a merge undone after the register already dropped its loser puts the record back where it was, with the total, until a read lists it again", async (t) => {
  register = ["acc_keep", "acc_dup", "acc_next"];
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out })))); });
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  // The projector hid the loser, and a reload saw it: the removal retires.
  register = ["acc_keep", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved(session, [], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_next"], total: 2 });
  // Undone: the reload after it still trails the projector, which has not listed the loser again.
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // The register lists it again: the read stands, the count with it.
  register = ["acc_keep", "acc_dup", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved(session, [], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
});

test("a merge's values remembered for the survivor's page keep their version and tag, and the page that opens takes them once", () => {
  const { session: origin } = recordViewer();
  rememberSaved(origin, [{ object: "account", id: "acc_keep", values: { industry: "Fintech" }, version: 4, tag: "merge" }]);
  // The module ran in its own realm: its arrays are compared as JSON.
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(recentSaved(origin, "account", "acc_other")), []);
  const taken = recentSaved(origin, "account", "acc_keep");
  assert.deepEqual(plain(taken.map((e) => [e.version, e.tag])), [[4, "merge"]]);
  assert.deepEqual(plain(recentSaved(origin, "account", "acc_keep")), []);
});

test("an undo while the list still shows the loser's row, then a read from after the projector hid it: the row stays, with the total", async (t) => {
  register = ["acc_keep", "acc_dup", "acc_next"];
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out })))); });
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  // Undone while the last read still lists the loser; the next read comes from after the projector hid it, before it
  // restored it.
  register = ["acc_keep", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.ok(paints.every((p, i) => i < 3 || p.rows.includes("acc_dup") || p.total === 2), JSON.stringify(paints));
  register = ["acc_keep", "acc_dup", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved(session, [], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
});

// N3 (W5b review): what a list held for a merge belongs to that list, and only its first page can be put back.
test("a merge's hold does not follow the list to another filter: an undo there adds nothing foreign and the total stays the server's", async (t) => {
  register = ["acc_keep", "acc_dup", "acc_f1", "acc_f2"];
  industries.clear();
  industries.set("acc_f1", "Fintech").set("acc_f2", "Fintech");
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  const render = (q: unknown) => React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out, q })))); });
  await render(query);
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => {});
  // The same list, filtered to Fintech, before any read dropped the Retail loser.
  await render({ object: "account", filter: [{ field: "industry", op: "eq", value: "Fintech" }] });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_f1", "acc_f2"], total: 2 });
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.ok(paints.every((p) => !p.rows.includes("acc_dup") || p.rows.includes("acc_keep")), JSON.stringify(paints.slice(-4)));
  assert.deepEqual(paints.at(-1), { rows: ["acc_f1", "acc_f2"], total: 2 });
});

test("a merge of rows past the first page is not put back on the first page by an undo: the read places it, and the total never passes the server's", async (t) => {
  register = Array.from({ length: 120 }, (_, i) => `acc_${String(i).padStart(3, "0")}`);
  industries.clear();
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out })))); });
  await React.act(async () => {});
  await React.act(async () => { await latest!.loadMore(); });
  assert.equal(paints.at(-1)!.rows.length, 100);
  // Row 60 merged into row 59; the reload after the merge resets the list to its first page.
  await React.act(async () => { latest!.hide(["acc_060"]); });
  register = register.filter((id) => id !== "acc_060");
  await React.act(async () => { context.announceRecordsSaved(session, [], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual([paints.at(-1)!.rows.length, paints.at(-1)!.total], [50, 119]);
  // Undone; the projector puts it back on page two.
  register = Array.from({ length: 120 }, (_, i) => `acc_${String(i).padStart(3, "0")}`);
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "account", ids: ["acc_060"] } }); });
  await React.act(async () => {});
  const last = paints.at(-1)!;
  assert.deepEqual([last.rows.length, last.total, last.rows.includes("acc_060")], [50, 120, false]);
  assert.ok(paints.every((p) => p.total <= 120), JSON.stringify(paints.map((p) => p.total)));
});

test("a merge made in a quick view over the list takes its losers off the list at once, with the total", async (t) => {
  register = ["acc_keep", "acc_dup", "acc_next"];
  industries.clear();
  const paints: Array<{ rows: string[]; total: number }> = [];
  const out = (l: Listed) => { paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, withRegister(React.createElement(Probe, { out })))); });
  await React.act(async () => {});
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { removed: { object: "account", ids: ["acc_dup"] } }); });
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_next"], total: 2 });
});

async function dealList(read: (args: { cursor?: string; limit: number }) => Promise<unknown>, live: (ids: string[]) => unknown, watch?: string[]) {
  const { ConvexProvider, useQueries, useQuery } = await import("convex/react");
  const listeners = new Set<() => void>();
  const viewer = { scope: "rep", objects: { deal: { read: true, fields: {} } } };
  const client = {
    watchQuery(_: unknown, { streamIds }: { streamIds?: string[] }) {
      return {
        localQueryResult: () => streamIds ? live(streamIds) : { ...viewer },
        onUpdate: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      };
    },
  };
  const withDeals = viewerFor(read);
  const useDealViewer = () => ({ mine: useQuery(api.permissions.mine) });
  const { useObjectList } = listModule({ useAction: () => read, useQuery, useQueries }, useDealViewer);
  const root = createRoot(document.createElement("div") as never);
  const paints: Listed[] = [];
  function Deals({ q }: { q: unknown }) {
    useEventOwner();
    const listed = useObjectList(q, { watch });
    React.useLayoutEffect(() => { paints.push(listed); });
    return null;
  }
  return {
    get list() { return paints.at(-1)!; },
    viewer, paints,
    render: (q: unknown) => React.act(async () => {
      root.render(React.createElement(ConvexProvider, { client: client as never }, withDeals(React.createElement(Deals, { q }))));
    }),
    update: () => React.act(async () => { for (const fn of listeners) fn(); }),
    more: () => React.act(async () => { await paints.at(-1)!.loadMore(); }),
    unmount: async () => { await React.act(async () => { root.unmount(); }); },
  };
}

test("a reassigned deal leaves the list as soon as its live read is denied", async (t) => {
  const rows = ["removed", "kept"].map(id => ({ ...row(id), object: "deal" }));
  const read = async () => ({ rows, total: 2, nextCursor: null, projectedThrough: {} });
  const hot = rows.map(r => ({ ...r, streamId: r.id, lifecycle: { status: r.status }, complete: true }));
  let live: (typeof hot[number] | null)[] | undefined;
  const mounted = await dealList(read, () => live);
  t.after(mounted.unmount);
  const state = () => ({ ids: mounted.list.rows?.map(r => r.id) ?? null, total: mounted.list.total });
  await mounted.render({ object: "deal", filter: [] });
  assert.equal(state().ids, null);
  live = hot;
  await mounted.update();
  assert.deepEqual(state(), { ids: ["removed", "kept"], total: 2 });
  live = [null, hot[1]];
  await mounted.update();
  assert.deepEqual(state(), { ids: ["kept"], total: 1 });
  live = hot;
  await mounted.update();
  await React.act(async () => { mounted.list.hide(["removed"]); });
  live = [null, hot[1]];
  await mounted.update();
  await React.act(async () => { context.announceRecordsSaved(session, [], undefined, undefined, false, { restored: { object: "deal", ids: ["removed"] } }); });
  assert.deepEqual(state(), { ids: ["kept"], total: 1 });
  live = undefined;
  await mounted.update();
  assert.equal(state().ids, null);
});

test("every deal page stays live while later pages load, including deals beyond the first 100", async (t) => {
  const deals = Array.from({ length: 170 }, (_, i) => ({ ...row(String(i)), object: "deal" }));
  const denied = new Set<string>();
  let pending = "", incomplete = "", failed = "";
  const mounted = await dealList(async ({ cursor, limit }) => {
    const start = Number(cursor ?? 0), end = start + limit;
    return { rows: deals.slice(start, end), total: deals.length, nextCursor: end < deals.length ? String(end) : null, projectedThrough: {} };
  }, (ids) => {
    assert.ok(ids.length <= 100);
    if (ids.includes(pending)) return undefined;
    if (ids.includes(failed)) throw new Error("Unavailable");
    return ids.map(id => {
      const r = deals[Number(id)];
      return denied.has(id) ? null : { ...r, streamId: id, lifecycle: { status: r.status }, complete: id !== incomplete };
    });
  });
  t.after(mounted.unmount);
  for (const limit of [10, 20, 50]) {
    denied.clear();
    incomplete = pending = "";
    const counts = () => [mounted.list.rows?.length, mounted.list.total, mounted.list.loadingMore];
    await mounted.render({ object: "deal", filter: [], limit });
    assert.deepEqual(counts(), [limit, 170, false]);
    await mounted.more();
    assert.deepEqual(counts(), [limit + 50, 170, false]);
    pending = String(limit + 50);
    await mounted.more();
    assert.deepEqual(counts(), [limit + 50, 170, true]);
    denied.add("52");
    await mounted.update();
    assert.deepEqual(counts(), [limit + 49, 169, true]);
    failed = pending;
    pending = "";
    await mounted.update();
    assert.ok(mounted.list.error);
    assert.deepEqual(counts(), [limit + 49, 169, false]);
    failed = "";
    await mounted.update();
    assert.deepEqual(counts(), [limit + 99, 169, false]);
    denied.add("104");
    incomplete = "105";
    await mounted.update();
    assert.equal(mounted.list.rows?.slice(102, 105).map(r => r.id).join(","), "103,106,107");
    assert.deepEqual(counts(), [limit + 97, 167, false]);
    await mounted.more();
    assert.deepEqual(counts(), [Math.min(limit + 150, 170) - 3, 167, false]);
  }
});

test("a deal moving from page three to the top keeps verified rows live through the sort refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deals = Array.from({ length: 140 }, (_, i) => ({ ...row(String(i)), object: "deal" }));
  const edited = { ...deals[114], version: 3, updatedAt: 10 };
  const checked = new Set<string>();
  let ordered = deals, waiting = false, denied = "";
  const mounted = await dealList(async ({ cursor, limit }) => {
    const start = Number(cursor ?? 0), end = start + limit;
    return { rows: ordered.slice(start, end), total: ordered.length, nextCursor: end < ordered.length ? String(end) : null, projectedThrough: {} };
  }, ids => {
    if (waiting && !checked.has(ids.join())) return undefined;
    checked.add(ids.join());
    return ids.map(id => {
      const r = id === edited.id && ordered !== deals ? edited : deals[Number(id)];
      return id === denied ? null : { ...r, streamId: id, lifecycle: { status: r.status }, complete: true };
    });
  }, ["$updatedAt"]);
  t.after(mounted.unmount);
  await mounted.render({ object: "deal", filter: [], limit: 20 });
  await mounted.more();
  await mounted.more();
  const before = mounted.paints.length;
  ordered = [edited, ...deals.filter(r => r.id !== edited.id)];
  waiting = true;
  await mounted.update();
  await React.act(async () => { t.mock.timers.tick(900); });
  assert.equal(mounted.list.rows?.length, 120);
  denied = "105";
  await mounted.update();
  assert.equal(mounted.list.rows?.some(r => r.id === denied), false);
  waiting = false;
  await mounted.update();
  assert.equal(mounted.list.rows?.[0].id, edited.id);
  assert.ok(mounted.paints.slice(before).every(p => (p.rows?.length ?? 0) >= 119));
  await mounted.more();
  assert.deepEqual([mounted.list.rows?.length, mounted.list.total, mounted.list.hasMore], [139, 139, false]);
});

test("a second edit crossing a refresh cursor cannot take an already loaded deal off the list", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const def = resolveObjectDef(STANDARD_OBJECTS.deal);
  for (const total of [140, 265]) {
    const deals = Array.from({ length: total }, (_, i) => ({ ...row(String(i)), object: "deal", status: "active" as const, updatedAt: 1000 - i }));
    let seq = 1;
    const edit = (i: number) => { deals[i] = { ...deals[i], version: 3, updatedAt: 1000 + ++seq }; };
    const mounted = await dealList(async q => {
      if (seq === 2 && q.cursor) edit(120);
      return listRowsInMemory(def, deals, q, { "0": seq });
    }, ids => ids.map(id => ({ ...deals[Number(id)], streamId: id, lifecycle: { status: "active" }, complete: true })), ["$updatedAt"]);
    t.after(mounted.unmount);
    await mounted.render({ object: "deal", filter: [], limit: 50 });
    await mounted.more();
    await mounted.more();
    const before = mounted.paints.length;
    edit(115);
    await mounted.update();
    await React.act(async () => { t.mock.timers.tick(900); });
    assert.ok(mounted.paints.slice(before).every(p => p.rows?.some(r => r.id === "120")));
    assert.equal(mounted.list.rows?.slice(0, 2).map(r => r.id).join(), "120,115");
    assert.equal(mounted.list.rows?.length, Math.min(total, 150));
    assert.equal(mounted.list.hasMore, total > 150);
  }
});

test("a changed deal filter or viewer clears the previous read before late pages can land", async (t) => {
  const calls: Array<(ids: string[]) => void> = [];
  const deal = (id: string) => ({ ...row(id), object: "deal" });
  const mounted = await dealList(async () => new Promise(resolve => {
    calls.push(ids => resolve({ rows: ids.map(deal), total: ids.length + 1, nextCursor: "more", projectedThrough: {} }));
  }), ids => ids.map(id => ({ ...deal(id), streamId: id, lifecycle: { status: "active" }, complete: true })));
  t.after(mounted.unmount);
  const show = (value: string) => mounted.render({ object: "deal", filter: [{ field: "stage", op: "eq", value }] });
  const answer = (i: number, id: string) => React.act(async () => { calls[i]([id]); });
  const state = () => [mounted.list.rows?.[0]?.id, mounted.list.total, mounted.list.hasMore, mounted.list.loadingMore];
  await show("A");
  await answer(0, "old");
  assert.deepEqual(state(), ["old", 2, true, false]);
  await React.act(async () => { void mounted.list.loadMore(); });
  const before = mounted.paints.length;
  await show("B");
  await show("A");
  await answer(1, "late-page");
  await answer(2, "late-B");
  // Back on A within the fresh window, its cached first page draws while A is read again (lib/action-cache.ts);
  // neither the old read's late page nor B's late answer lands.
  assert.deepEqual(state(), ["old", 2, true, true]);
  assert.ok(mounted.paints.slice(before).every(p => p.rows === null ? p.total === 0 && !p.hasMore : p.rows.map(r => r.id).join() === "old"));
  await answer(3, "new");
  assert.deepEqual(state(), ["new", 2, true, false]);
  mounted.viewer.scope = "preview";
  await mounted.update();
  assert.deepEqual(state(), [undefined, 0, false, false]);
  await answer(4, "preview");
  assert.deepEqual(state(), ["preview", 2, true, false]);
});

test("non-deal lists skip cache seeding for restricted viewers and when pastSaves is ahead of cached through", async (t) => {
  const calls: Array<() => void> = [];
  const restrictedList = listModule(
    { useAction: () => () => new Promise(() => {}), useQuery: () => undefined, useQueries: () => ({}) },
    () => ({ mine: { unrestricted: false, objects: { account: { read: true, visibility: "own", unowned: false, create: false, edit: false, delete: false, fields: {} } } } }),
  );
  const fullList = listModule(
    { useAction: () => () => new Promise(() => {}), useQuery: () => undefined, useQueries: () => ({}) },
    () => ({ mine: { unrestricted: true, objects: { account: { read: true, visibility: "all", unowned: true, create: false, edit: false, delete: false, fields: {} } } } }),
  );
  const withDeferred = viewerFor(() => new Promise((resolve) => {
    calls.push(() => resolve({ rows: [row("acc_1")], total: 1, nextCursor: null, projectedThrough: { "0": 1 } }));
  }));
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  let latest: Listed | null = null;
  const record = (l: Listed) => { latest = l; };
  const ids = () => latest?.rows?.map((r) => r.id) ?? null;
  function Restricted({ q, out }: { q: unknown; out: (l: Listed) => void }) {
    useEventOwner();
    out(restrictedList.useObjectList(q));
    return null;
  }
  function Full({ q, pastSaves, out }: { q: unknown; pastSaves?: Array<{ shard: number; seq: number }>; out: (l: Listed) => void }) {
    useEventOwner();
    out(fullList.useObjectList(q, { pastSaves } as never));
    return null;
  }
  const qA = { object: "account", filter: [{ field: "industry", op: "eq", value: "A" }] };
  const qB = { object: "account", filter: [{ field: "industry", op: "eq", value: "B" }] };
  // Restricted own-only viewer: returning to qA must NOT paint cached rows before fresh server read resolves.
  await React.act(async () => { root.render(withDeferred(React.createElement(Restricted, { q: qA, out: record }))); });
  await React.act(async () => { calls[0](); });
  assert.deepEqual(ids(), ["acc_1"]);
  await React.act(async () => { root.render(withDeferred(React.createElement(Restricted, { q: qB, out: record }))); });
  await React.act(async () => { root.render(withDeferred(React.createElement(Restricted, { q: qA, out: record }))); });
  assert.equal(ids(), null);

  // Full viewer with pastSaves ahead of cached through: must NOT seed stale rows.
  await React.act(async () => { root.render(withDeferred(React.createElement(Full, { q: qA, out: record }))); });
  await React.act(async () => { calls.at(-1)!(); });
  assert.deepEqual(ids(), ["acc_1"]);
  await React.act(async () => { root.render(withDeferred(React.createElement(Full, { q: qB, out: record }))); });
  await React.act(async () => { root.render(withDeferred(React.createElement(Full, { q: qA, pastSaves: [{ shard: 0, seq: 5 }], out: record }))); });
  assert.equal(ids(), null);
  await React.act(async () => { root.render(withDeferred(React.createElement(Full, { q: qB, out: record }))); });
  await React.act(async () => { root.render(withDeferred(React.createElement(Full, { q: qA, pastSaves: [{ shard: 0, seq: 1 }], out: record }))); });
  assert.deepEqual(ids(), ["acc_1"]);
});
