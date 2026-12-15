/**
 * A list view (use-object-list.ts) holds a merge's losers off its rows, and a merge undone from a quick view over it
 * brings them back (W5b, review B3). Mounted in React over linkedom: the real list hook and the real records-saved
 * event (record-context.tsx), with Convex's hooks stubbed by a register that still lists the loser (the projector lags).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { parseHTML } from "linkedom";

const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
// The records-saved event is a window event: the modules under test get a plain EventTarget as their window.
const events = new EventTarget();
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const pendingEdits = await import("../src/components/records/pending-edits.ts");
const hotOverlay = await import("../src/components/records/hot-overlay.ts");
const related = await import("../src/components/records/use-related-changes.ts");
const views = await import("../convex/lib/objects/views.ts");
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
  "next/link": { default: empty }, "lucide-react": { Eye: empty }, "@/lib/utils": { cn: (...a: unknown[]) => a.join(" ") },
  "./record-target": { recordHref: () => "" }, "./pending-edits": pendingEdits,
}) as { announceRecordsSaved: (...a: unknown[]) => void; rememberSaved: (edits: unknown[]) => void; recentSaved: (object: string, id: string) => Array<{ version: number; tag?: string }> };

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
const listModule = (hooks: object) => load("../src/components/records/use-object-list.ts", {
  "convex/react": hooks,
  "../../../convex/_generated/api": { api: { objects: { list: "objects.list", hotRows: "objects.hotRows" } } },
  "../../../convex/lib/objects/views": views,
  "./record-context": context, "./hot-overlay": hotOverlay, "./use-related-changes": related, "@/lib/utils": { getErrorMessage: String },
}) as { useObjectList: (q: unknown) => { rows: Array<{ id: string }> | null; total: number; hide: (ids: string[]) => void; loadMore: () => Promise<void> } };

const objectList = listModule({ useAction: () => list, useQuery: () => undefined });
type Listed = ReturnType<typeof objectList.useObjectList>;
const query = { object: "account", filter: [] };
function Probe({ out, q = query }: { out: (l: Listed) => void; q?: unknown }) {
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
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out }))); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // The merge answered: its loser leaves the list, and the reload after it still lists the loser.
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_next"], total: 2 });
  // Undone from the quick view before any read dropped the loser: the record page announces what came back.
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // An undo of another object's merge leaves this list's hold alone.
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "contact", ids: ["acc_dup"] } }); });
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
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out }))); });
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  // The projector hid the loser, and a reload saw it: the removal retires.
  register = ["acc_keep", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved([], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_next"], total: 2 });
  // Undone: the reload after it still trails the projector, which has not listed the loser again.
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  // The register lists it again: the read stands, the count with it.
  register = ["acc_keep", "acc_dup", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved([], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
});

test("a merge's values remembered for the survivor's page keep their version and tag, and the page that opens takes them once", () => {
  context.rememberSaved([{ object: "account", id: "acc_keep", values: { industry: "Fintech" }, version: 4, tag: "merge" }]);
  // The module ran in its own realm: its arrays are compared as JSON.
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(context.recentSaved("account", "acc_other")), []);
  const taken = context.recentSaved("account", "acc_keep");
  assert.deepEqual(plain(taken.map((e) => [e.version, e.tag])), [[4, "merge"]]);
  assert.deepEqual(plain(context.recentSaved("account", "acc_keep")), []);
});

test("an undo while the list still shows the loser's row, then a read from after the projector hid it: the row stays, with the total", async (t) => {
  register = ["acc_keep", "acc_dup", "acc_next"];
  const paints: Array<{ rows: string[]; total: number }> = [];
  let latest: Listed | null = null;
  const out = (l: Listed) => { latest = l; paints.push({ rows: l.rows?.map((r) => r.id) ?? [], total: l.total }); };
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out }))); });
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  // Undone while the last read still lists the loser; the next read comes from after the projector hid it, before it
  // restored it.
  register = ["acc_keep", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_keep", "acc_dup", "acc_next"], total: 3 });
  assert.ok(paints.every((p, i) => i < 3 || p.rows.includes("acc_dup") || p.total === 2), JSON.stringify(paints));
  register = ["acc_keep", "acc_dup", "acc_next"];
  await React.act(async () => { context.announceRecordsSaved([], ["account"]); });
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
  const render = (q: unknown) => React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out, q }))); });
  await render(query);
  await React.act(async () => {});
  await React.act(async () => { latest!.hide(["acc_dup"]); });
  await React.act(async () => {});
  // The same list, filtered to Fintech, before any read dropped the Retail loser.
  await render({ object: "account", filter: [{ field: "industry", op: "eq", value: "Fintech" }] });
  await React.act(async () => {});
  assert.deepEqual(paints.at(-1), { rows: ["acc_f1", "acc_f2"], total: 2 });
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "account", ids: ["acc_dup"] } }); });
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
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out }))); });
  await React.act(async () => {});
  await React.act(async () => { await latest!.loadMore(); });
  assert.equal(paints.at(-1)!.rows.length, 100);
  // Row 60 merged into row 59; the reload after the merge resets the list to its first page.
  await React.act(async () => { latest!.hide(["acc_060"]); });
  register = register.filter((id) => id !== "acc_060");
  await React.act(async () => { context.announceRecordsSaved([], ["account"]); });
  await React.act(async () => {});
  assert.deepEqual([paints.at(-1)!.rows.length, paints.at(-1)!.total], [50, 119]);
  // Undone; the projector puts it back on page two.
  register = Array.from({ length: 120 }, (_, i) => `acc_${String(i).padStart(3, "0")}`);
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { restored: { object: "account", ids: ["acc_060"] } }); });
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
  await React.act(async () => { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { out }))); });
  await React.act(async () => {});
  const before = paints.length;
  await React.act(async () => { context.announceRecordsSaved([], undefined, undefined, false, { removed: { object: "account", ids: ["acc_dup"] } }); });
  assert.deepEqual(paints[before], { rows: ["acc_keep", "acc_next"], total: 2 });
});

test("a reassigned deal leaves the list as soon as its live read is denied", async (t) => {
  const rows = ["removed", "kept"].map(id => ({ ...row(id), object: "deal" }));
  const read = async () => ({ rows, total: 2, nextCursor: null, projectedThrough: {} });
  const hot = rows.map(r => ({ ...r, streamId: r.id, lifecycle: { status: r.status } }));
  let live: (typeof hot[number] | null)[] | undefined;
  const { useObjectList } = listModule({ useAction: () => read, useQuery: () => live });
  const root = createRoot(document.createElement("div") as never);
  t.after(() => React.act(async () => { root.unmount(); }));
  const paints: Array<{ ids: string[] | null; total: number }> = [];
  function Deals() {
    const listed = useObjectList({ object: "deal", filter: [] });
    paints.push({ ids: listed.rows?.map(r => r.id) ?? null, total: listed.total });
    return null;
  }
  const render = () => React.act(async () => { root.render(React.createElement(Deals)); });
  await render();
  assert.equal(paints.at(-1)?.ids, null);
  live = hot;
  await render();
  assert.deepEqual(paints.at(-1), { ids: ["removed", "kept"], total: 2 });
  live = [null, hot[1]];
  await render();
  assert.deepEqual(paints.at(-1), { ids: ["kept"], total: 1 });
  live = undefined;
  await render();
  assert.equal(paints.at(-1)?.ids, null);
});
