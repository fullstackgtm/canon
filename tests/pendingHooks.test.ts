/**
 * The hooks the record pages and lists keep their held changes with, mounted in React (Strict Mode, so every effect runs,
 * is cleaned up and runs again on mount) over a DOM from linkedom, with the timers and `performance.now` driven by the
 * test. Pure tests of their rules (pendingEdits.test.ts) cannot see an effect that never runs again, a `mounted` flag
 * that stays false, or a timer restarted by a render: these can.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { parseHTML } from "linkedom";
import { recordTransport } from "./helpers/record-viewer.ts";

const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { ViewerSessionProvider } = await import("../src/components/shell/viewer-session.ts");
const { useDueReads } = await import("../src/components/records/use-due-reads.ts");
const { useHeldRemovals, useRelatedChanges } = await import("../src/components/records/use-related-changes.ts");
const { useSettledRead } = await import("../src/components/records/use-settled-read.ts");
const { withChanges, PENDING_EDIT_MS } = await import("../src/components/records/pending-edits.ts");
type RelatedChange = import("../src/components/records/pending-edits.ts").RelatedChange<Co>;

const { act, createElement: h, StrictMode } = React;
let now = 0;
beforeEach(() => {
  now = 0;
  mock.method(performance, "now", () => now);
  mock.timers.enable({ apis: ["setTimeout"] });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});
/** Move the clock and fire what is due, then let React and the promises settle. */
async function advance(ms: number) {
  now += ms;
  await act(async () => { mock.timers.tick(ms); });
  await act(async () => {});
}
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function mount(element: React.ReactElement) {
  const root = createRoot(document.createElement("div") as never);
  const client = recordTransport();
  const signal = new AbortController().signal;
  const render = (next: React.ReactElement) => act(async () => {
    root.render(h(StrictMode, null, h(ViewerSessionProvider, { viewerKey: "test", client, signal, children: next })));
  });
  return { render: async () => render(element), rerender: render, unmount: () => act(async () => { root.unmount(); }) };
}

type Read = { value: string; now: number };
function Due({ due, k, read, onRead, onFail }: { due: number | null; k: string; read: () => Promise<string>; onRead: (v: string, now: number) => void; onFail: (now: number) => void }) {
  useDueReads(due, k, read, onRead, onFail);
  return null;
}

test("a due read lands after Strict Mode's remount, never reports a time before it was due, and a render while it is out neither restarts nor drops it", async () => {
  const sent: Array<ReturnType<typeof deferred<string>>> = [];
  const read = () => { const d = deferred<string>(); sent.push(d); return d.promise; };
  const landed: Read[] = [];
  const view = mount(h(Due, { due: 5000, k: "acc_1", read, onRead: (value, at) => landed.push({ value, now: at }), onFail: () => assert.fail("no read failed") }));
  await view.render();
  await advance(4999);
  assert.equal(sent.length, 0);
  await advance(1);
  assert.equal(sent.length, 1);
  // The live row ticks while the read is out: new callbacks, the same due time. Nothing is read again.
  const later: Read[] = [];
  await view.rerender(h(Due, { due: 5000, k: "acc_1", read: () => assert.fail("not read again"), onRead: (value, at) => later.push({ value, now: at }), onFail: () => {} }));
  await advance(10);
  assert.equal(sent.length, 1);
  // The timer fired a fraction early by the page's clock: the read still answers for the due time.
  now = 4999.5;
  await act(async () => { sent[0]!.resolve("read"); });
  // The latest callback takes it: the page as it is now, with the mounted flag set again by Strict Mode's second mount.
  assert.deepEqual(landed, []);
  assert.deepEqual(later, [{ value: "read", now: 5000 }]);
  await view.unmount();
});

test("a read sent for one record is dropped when the page moves to another, or unmounts, before it answers", async () => {
  const sent: Array<ReturnType<typeof deferred<string>>> = [];
  const read = () => { const d = deferred<string>(); sent.push(d); return d.promise; };
  const landed: string[] = [];
  const props = { due: 100, read, onRead: (v: string) => landed.push(v), onFail: () => landed.push("failed") };
  const view = mount(h(Due, { ...props, k: "acc_1" }));
  await view.render();
  await advance(100);
  assert.equal(sent.length, 1);
  await view.rerender(h(Due, { ...props, k: "acc_2" }));
  await act(async () => { sent[0]!.resolve("acc_1's row"); });
  assert.deepEqual(landed, []);
  // The new record's own read, at the same due time, lands.
  await advance(1);
  assert.equal(sent.length, 2);
  await act(async () => { sent[1]!.resolve("acc_2's row"); });
  assert.deepEqual(landed, ["acc_2's row"]);
  // Unmounted while out: dropped, failure included.
  await view.rerender(h(Due, { ...props, due: 200, k: "acc_2" }));
  await advance(200);
  await view.unmount();
  await act(async () => { sent[2]!.reject(new Error("gone")); });
  assert.deepEqual(landed, ["acc_2's row"]);
});

// A person's companies, as the contact page lays its changes over them.
type Co = { id: string; primary: boolean };
type Lists = { companies: Co[]; parent?: Co[] };
const RULES = {
  lists: (v: Lists) => (name: string) => (name === "companies" ? v.companies : name === "parent" ? v.parent ?? [] : undefined),
  overlay: (v: Lists, changes: readonly RelatedChange[]) => ({ companies: withChanges(v.companies, "companies", changes), parent: withChanges(v.parent ?? [], "parent", changes) }),
};
const shown = (r: { related: Lists | null | undefined }) => r.related?.companies.map((c) => `${c.id}${c.primary ? "*" : ""}`);
type Hook = ReturnType<typeof useRelatedChanges<Lists, Co>>;

function Related({ k, load, out, told, refresh }: { refresh?: number; k: string; load: () => Promise<Lists | null>; out: (hook: Hook) => void; told: string[] }) {
  out(useRelatedChanges<Lists, Co>(k, load, RULES, { onError: (cause) => told.push(`error: ${(cause as Error).message}`), onDone: (m) => told.push(m) }, refresh));
  return null;
}
/** What a mounted hook last rendered, for the test to read. */
function latest<T>() {
  const box = { current: null as T | null };
  return Object.assign(box, { set: (value: T) => { box.current = value; } });
}
/** A record's lists as the server reads them: every read still out is answered when the test says, with what it says. */
function server(first: Lists) {
  let current = first;
  const reads: Array<ReturnType<typeof deferred<Lists | null>>> = [];
  let answered = 0;
  const load = () => { const d = deferred<Lists | null>(); reads.push(d); return d.promise; };
  const answer = async (value: Lists = current) => {
    current = value;
    await act(async () => { while (answered < reads.length) reads[answered++]!.resolve(value); });
  };
  /** Every read still out fails (the record service did not answer). */
  const fail = async () => { await act(async () => { while (answered < reads.length) reads[answered++]!.reject(new Error("read failed")); }); };
  return { load, reads, answer, fail };
}

test("a related record saved elsewhere supersedes a slow read of the same record", async () => {
  const s = server({ companies: [] });
  const out = latest<Hook>();
  const props = { k: "contact:con_1", load: s.load, out: out.set, told: [] };
  const view = mount(h(Related, props));
  await view.render();
  const earlier = s.reads.splice(0);
  await view.rerender(h(Related, { ...props, refresh: 1 }));
  await s.answer({ companies: [{ id: "acc_a", primary: true }] });
  await act(async () => { for (const read of earlier) read.resolve({ companies: [] }); });
  assert.deepEqual(shown(out.current!), ["acc_a*"]);
  await view.unmount();
});

test("a link and a new primary show from the click, hold over a read that trails them, and retire when a read shows them; two at once compose", async () => {
  const s = server({ companies: [{ id: "acc_a", primary: true }] });
  const out = latest<Hook>();
  const told: string[] = [];
  const view = mount(h(Related, { k: "contact:con_1", load: s.load, out: out.set, told }));
  await view.render();
  await s.answer();
  assert.deepEqual(shown(out.current!), ["acc_a*"]);
  const link = deferred<unknown>(), primary = deferred<unknown>();
  let linking!: Promise<void>, making!: Promise<void>;
  await act(async () => {
    linking = out.current!.run(() => link.promise, { list: "companies", add: { id: "acc_b", primary: false } });
    making = out.current!.run(() => primary.promise, { list: "companies", primary: "acc_b" }, "acc_b is now the primary company");
  });
  assert.deepEqual(shown(out.current!), ["acc_b*", "acc_a"]);
  assert.equal(out.current!.busy, true);
  // Both answer; the reads after them still trail the record service.
  await act(async () => { link.resolve({ status: "applied" }); primary.resolve({ status: "applied" }); });
  await s.answer({ companies: [{ id: "acc_a", primary: true }] });
  await act(async () => { await linking; await making; });
  assert.deepEqual(shown(out.current!), ["acc_b*", "acc_a"]);
  assert.equal(out.current!.busy, false);
  assert.deepEqual(told, ["acc_b is now the primary company"]);
  // Read again when due: the record service has them now, and the changes retire.
  const before = s.reads.length;
  await advance(PENDING_EDIT_MS);
  assert.equal(s.reads.length, before + 1);
  await s.answer({ companies: [{ id: "acc_b", primary: true }, { id: "acc_a", primary: false }] });
  assert.deepEqual(out.current!.changes, []);
  assert.deepEqual(shown(out.current!), ["acc_b*", "acc_a"]);
  await view.unmount();
});

test("a refused unlink is withdrawn and the person is told; a slow one keeps showing past 5 s; closing the page while one is out tells no one", async () => {
  const s = server({ companies: [{ id: "acc_a", primary: true }, { id: "acc_b", primary: false }] });
  const out = latest<Hook>();
  const told: string[] = [];
  const view = mount(h(Related, { k: "contact:con_1", load: s.load, out: out.set, told }));
  await view.render();
  await s.answer();
  // Refused (a company their role cannot see, a parent below it): the read stands again at once.
  await act(async () => { await out.current!.run(() => Promise.reject(new Error("Company not found")), { list: "companies", remove: "acc_b" }); });
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_b"]);
  assert.deepEqual(told, ["error: Company not found"]);
  assert.deepEqual(out.current!.changes, []);
  // Slow: in flight past 5 s, still shown, and nothing reads it away.
  const slow = deferred<unknown>();
  await act(async () => { void out.current!.run(() => slow.promise, { list: "companies", remove: "acc_a", primary: "acc_b" }); });
  const reads = s.reads.length;
  await advance(6000);
  assert.deepEqual(shown(out.current!), ["acc_b*"]);
  assert.equal(out.current!.busy, true);
  assert.equal(s.reads.length, reads);
  // The quick view closes while it is still out: its answer and the read after it land nowhere.
  await view.unmount();
  await act(async () => { slow.resolve({ status: "applied" }); });
  await s.answer({ companies: [] });
  assert.deepEqual(told, ["error: Company not found"]);
});

test("a change made on one record never shows on, or clears, the next record the same page opens", async () => {
  const s = server({ companies: [{ id: "acc_a", primary: true }] });
  const out = latest<Hook>();
  const told: string[] = [];
  const view = mount(h(Related, { k: "contact:con_1", load: s.load, out: out.set, told }));
  await view.render();
  await s.answer();
  const slow = deferred<unknown>();
  await act(async () => { void out.current!.run(() => slow.promise, { list: "companies", add: { id: "acc_z", primary: false } }); });
  // The page now shows con_2, whose own change is in flight too.
  const t = server({ companies: [{ id: "acc_q", primary: true }] });
  await view.rerender(h(Related, { k: "contact:con_2", load: t.load, out: out.set, told }));
  assert.equal(out.current!.related, undefined);
  await t.answer();
  // con_1's action is still out; con_2's controls are free.
  assert.equal(out.current!.busy, false);
  await act(async () => { void out.current!.run(() => new Promise(() => {}), { list: "companies", add: { id: "acc_r", primary: false } }); });
  assert.deepEqual(shown(out.current!), ["acc_q*", "acc_r"]);
  // con_1's action answers: con_2's lists and change stand.
  await act(async () => { slow.resolve({ status: "applied" }); });
  assert.deepEqual(shown(out.current!), ["acc_q*", "acc_r"]);
  await view.unmount();
});

type Row = { id: string };
type Held = ReturnType<typeof useHeldRemovals<Row>>;
function Listed({ items, read, out }: { items: Row[] | null; read: () => Promise<unknown>; out: (hook: Held) => void }) {
  out(useHeldRemovals<Row>("rows", items, "list", read));
  return null;
}

test("a merge's losers leave the list and its count at once, stay off a read that still lists them, and come back at once when it is undone", async () => {
  const reads: number[] = [];
  const read = async () => { reads.push(now); };
  const out = latest<Held>();
  const rows = [{ id: "acc_keep" }, { id: "acc_dup" }];
  const view = mount(h(Listed, { items: rows, read, out: out.set }));
  await view.render();
  await act(async () => { out.current!.remove(["acc_dup"]); });
  assert.deepEqual(out.current!.shown, [{ id: "acc_keep" }]);
  assert.equal(out.current!.removed, 1);
  // The reload right after the merge trails it: still off the list.
  await view.rerender(h(Listed, { items: [{ id: "acc_keep" }, { id: "acc_dup" }], read, out: out.set }));
  assert.deepEqual(out.current!.shown, [{ id: "acc_keep" }]);
  await advance(PENDING_EDIT_MS);
  assert.deepEqual(reads, [PENDING_EDIT_MS]);
  // The read that no longer lists it retires the removal; the count is the read's own.
  await view.rerender(h(Listed, { items: [{ id: "acc_keep" }], read, out: out.set }));
  assert.equal(out.current!.removed, 0);
  await act(async () => { out.current!.remove(["acc_keep"]); });
  assert.deepEqual(out.current!.shown, []);
  // Undone: back at once, before any read.
  await act(async () => { out.current!.restore(["acc_keep"]); });
  assert.deepEqual(out.current!.shown, [{ id: "acc_keep" }]);
  await view.unmount();
});

test("a removal a read retired stays retired: when an undo brings the record back, the list shows it and counts it", async () => {
  const out = latest<Held>();
  const read = async () => {};
  const view = mount(h(Listed, { items: [{ id: "acc_keep" }, { id: "acc_dup" }], read, out: out.set }));
  await view.render();
  await act(async () => { out.current!.remove(["acc_dup"]); });
  // The read after the merge no longer lists the loser: the removal retires.
  await view.rerender(h(Listed, { items: [{ id: "acc_keep" }], read, out: out.set }));
  // The merge is undone elsewhere and the next read lists it again, with nothing else done here in between.
  await view.rerender(h(Listed, { items: [{ id: "acc_keep" }, { id: "acc_dup" }], read, out: out.set }));
  assert.deepEqual(out.current!.shown, [{ id: "acc_keep" }, { id: "acc_dup" }]);
  assert.equal(out.current!.removed, 0);
  await view.unmount();
});

// B2 (W5b review): the first action's read failed, so its change is held; the second action's read is the server's
// state. The second, confirmed, outranks the first: the old state never comes back over it.
test("a second action on the same list, after a first whose read failed, shows the server's state: link then unlink, A then B primary, parent set then cleared", async () => {
  const s = server({ companies: [{ id: "acc_a", primary: true }, { id: "acc_b", primary: false }], parent: [] });
  const out = latest<Hook>();
  const told: string[] = [];
  const view = mount(h(Related, { k: "contact:con_1", load: s.load, out: out.set, told }));
  await view.render();
  await s.answer();
  const step = async (change: Parameters<Hook["run"]>[1], read: Lists | "fail") => {
    let done!: Promise<void>;
    await act(async () => { done = out.current!.run(async () => ({ status: "applied" }), change); });
    if (read === "fail") await s.fail(); else await s.answer(read);
    await act(async () => { await done; });
  };
  const base = { companies: [{ id: "acc_a", primary: true }, { id: "acc_b", primary: false }], parent: [] };
  await step({ list: "companies", add: { id: "acc_x", primary: false } }, "fail");
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_b", "acc_x"]);
  await step({ list: "companies", remove: "acc_x" }, base);
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_b"]);
  await step({ list: "companies", primary: "acc_b" }, "fail");
  assert.deepEqual(shown(out.current!), ["acc_b*", "acc_a"]);
  await step({ list: "companies", primary: "acc_a" }, base);
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_b"]);
  await step({ list: "parent", replace: true, add: { id: "acc_p1", primary: false } }, "fail");
  assert.deepEqual(out.current!.related?.parent?.map((p) => p.id), ["acc_p1"]);
  await step({ list: "parent", replace: true }, base);
  assert.deepEqual(out.current!.related?.parent, []);
  assert.deepEqual(out.current!.changes, []);
  // Nothing comes back later either: the next due read finds nothing held.
  await advance(PENDING_EDIT_MS);
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_b"]);
  await view.unmount();
});

test("a second action that is refused leaves the first one shown", async () => {
  const s = server({ companies: [{ id: "acc_a", primary: true }] });
  const out = latest<Hook>();
  const told: string[] = [];
  const view = mount(h(Related, { k: "contact:con_1", load: s.load, out: out.set, told }));
  await view.render();
  await s.answer();
  let done!: Promise<void>;
  await act(async () => { done = out.current!.run(async () => ({ status: "applied" }), { list: "companies", add: { id: "acc_x", primary: false } }); });
  await s.fail();
  await act(async () => { await done; });
  await act(async () => { await out.current!.run(() => Promise.reject(new Error("Company not found")), { list: "companies", remove: "acc_x" }); });
  assert.deepEqual(shown(out.current!), ["acc_a*", "acc_x"]);
  assert.deepEqual(told.at(-1), "error: Company not found");
  await view.unmount();
});

// N2 (W5b review): a record page's first read can come ahead of the register (a merge's survivor opened next).
type RowRead = { row: { id: string; version: number; registerVersion?: number; fit: number } | null };
/** The page as the hook drives it: the read it shows last. */
function Settled({ k, read, out }: { k: string; read: () => Promise<RowRead>; out: (shown: RowRead | null, apply: (r: RowRead) => void) => void }) {
  const [shown, setShown] = React.useState<RowRead | null>(null);
  const { applyRead } = useSettledRead(k, read, setShown);
  out(shown, applyRead);
  return null;
}

test("a page's first read that trails the register is read again until the register has caught up, and a record switched to mid-way drops the old one's reads", async () => {
  // The register catches up on the third read: the fit it derives arrives with it.
  const reads: string[] = [];
  let n = 0;
  const readA = async (): Promise<RowRead> => { reads.push("a"); n++; return { row: n < 3 ? { id: "acc_a", version: 5, registerVersion: 3, fit: 75 } : { id: "acc_a", version: 5, fit: 53 } }; };
  let shown: RowRead | null = null;
  let apply!: (r: RowRead) => void;
  const out = (s: RowRead | null, a: (r: RowRead) => void) => { shown = s; apply = a; };
  const view = mount(h(Settled, { k: "account:acc_a", read: readA, out }));
  await view.render();
  // The page's own first read, as its mount effect applies it.
  await act(async () => { apply(await readA()); });
  assert.equal(shown!.row!.fit, 75);
  await advance(1000);
  await advance(2000);
  assert.equal(shown!.row!.fit, 53);
  const after = reads.length;
  await advance(60_000);
  assert.equal(reads.length, after, "caught up: no more reads");
  // A trailing read for acc_b, then the page moves to acc_c before its re-read is due.
  const readB = async (): Promise<RowRead> => { reads.push("b"); return { row: { id: "acc_b", version: 9, registerVersion: 1, fit: 10 } }; };
  const readC = async (): Promise<RowRead> => { reads.push("c"); return { row: { id: "acc_c", version: 2, fit: 40 } }; };
  await view.rerender(h(Settled, { k: "account:acc_b", read: readB, out }));
  await act(async () => { apply(await readB()); });
  await view.rerender(h(Settled, { k: "account:acc_c", read: readC, out }));
  const before = reads.length;
  await advance(60_000);
  assert.equal(reads.length, before, "acc_b's re-reads went with it");
  await view.unmount();
});

test("a read that never catches up is read again on a backoff and given up at the bound", async () => {
  let n = 0;
  const read = async (): Promise<RowRead> => { n++; return { row: { id: "acc_a", version: 5, registerVersion: 3, fit: 75 } }; };
  let apply!: (r: RowRead) => void;
  const view = mount(h(Settled, { k: "account:acc_a", read, out: (_s: RowRead | null, a: (r: RowRead) => void) => { apply = a; } }));
  await view.render();
  await act(async () => { apply(await read()); });
  for (let i = 0; i < 20; i++) await advance(10_000);
  const total = n;
  assert.ok(total > 2 && total < 15, `reads: ${total}`);
  await advance(60_000);
  assert.equal(n, total);
  await view.unmount();
});
