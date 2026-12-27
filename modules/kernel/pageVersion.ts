/**
 * A person's own version of a module's page (docs/module-page-versions.md): the page's parts, one line each, shown or
 * hidden, in order, with their words. It names parts and never declares one, so what a part reads, who sees it and
 * what its buttons do stay the installed module's. Pure: the page query draws with it and the browser edits with it.
 */
import type { Binding, Column, ModuleManifest, Node, PageDecl, Role } from "./manifest.ts";
import { humanName } from "./schema.ts";

export const PAGE_VERSION_MAX_CHARS = 32 * 1024;
export const PAGE_LABEL_MAX = 120;

/** A page's id in its module: its own, else its path. It outlives a route change (`PageRef`, with the module as owner). */
export const pageIdOf = (page: Pick<PageDecl, "id" | "path">): string => page.id ?? page.path;

/** A line of a version: a part by its id, whether it shows, and its words (null when it has none to change). */
export type PartLine = { id: string; shown: boolean; label: string | null };
type Named<T> = T & { part?: string };
/** A drawn part's id. */
export const partOf = (x: object): string | undefined => (x as { part?: string }).part;
/** The tab a version's reordered tabs still open on: page reads may default to it (`{ "query": "view", "default": … }`). */
export const opensOn = (x: object): string | undefined => (x as { opens?: string }).opens;
/** The tabs a version hides, by the ids a link names them by. */
export const hiddenTabs = (x: object): readonly string[] => (x as { shut?: readonly string[] }).shut ?? [];

// ── Naming ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const PLACEHOLDERS = /\{\$([a-zA-Z][a-zA-Z0-9]*)\.([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)?)(?:\|([a-zA-Z]+))?\}/g;
const safe = (s: string) => s.replace(/[^A-Za-z0-9_.:=,-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
const words = (s: string) => safe(s.toLowerCase().split(/\s+/).slice(0, 6).join("-"));

/** FNV-1a over a declaration: tells parts that would share an id apart by what they say, never by where they sit. */
function mark(x: unknown): string {
  let h = 0x811c9dc5;
  for (const c of JSON.stringify(x)) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The row or page values a text shows: what a column or a figure is, whatever it is called. */
function valuesIn(text: string): string {
  return [...text.matchAll(PLACEHOLDERS)].map(([, bind, field]) => (bind === "row" ? field : `${bind}.${field}`)).join(",");
}

function sourceOf(n: Node): string {
  const x = n as unknown as Record<string, unknown>;
  for (const k of ["id", "from", "of", "op", "call", "job", "param", "machine", "target"]) if (typeof x[k] === "string") return x[k];
  if (n.c === "banner" || n.c === "prose" || n.c === "empty") return words(n.text);
  if (n.c === "queue") return n.sources.map((s) => s.from).join(",");
  if (n.c === "actions") return (n.items ?? []).map((a) => { const r = a as unknown as Record<string, unknown>; return String(r.op ?? r.transition ?? r.call ?? r.navigate ?? r.export ?? r.canon ?? ""); }).filter(Boolean).join(",");
  if (n.c === "chart" && n.report) return n.report.collection;
  return "";
}

const whenOf = (n: Node): string => (!n.when ? "" : safe(`${n.when.bind}${"field" in n.when ? `.${n.when.field}` : ""}=${"in" in n.when ? n.when.in.join(",") : "set" in n.when ? (n.when.set ? "set" : "unset") : n.when.empty ? "empty" : "any"}`));
const nodeId = (n: Node) => { const src = safe(sourceOf(n)), when = whenOf(n); return `${n.c}${src ? `:${src}` : ""}${when ? `:if:${when}` : ""}`; };
const columnId = (c: Column) => safe(valuesIn(c.value) || (c.avatars ?? "")) || `text-${words(c.label)}`;
const itemId = (x: { label: string } & Record<string, unknown>) => safe(typeof x.value === "string" ? valuesIn(x.value)
  : x.total ? `${(x.total as { from: string }).from}.${(x.total as { sum: string }).sum}` : typeof x.count === "string" ? `${x.count}.count` : "") || `text-${words(x.label)}`;

/** Each of `list` with its id under `parent`. Those that would share one are marked by their own declaration. */
function name<T extends object>(list: readonly T[], parent: string, idOf: (x: T) => string): Named<T>[] {
  const ids = list.map(idOf);
  const marked = ids.map((id, i) => (ids.indexOf(id) === ids.lastIndexOf(id) ? id : `${id}~${mark(list[i])}`));
  // Two that say exactly the same are one part said twice; the count only keeps their ids apart.
  return list.map((x, i) => { const nth = marked.slice(0, i).filter((m) => m === marked[i]).length; return { ...x, part: `${parent}${marked[i]}${nth ? `~${nth + 1}` : ""}` }; });
}

/** `body` with every part named. Runs on the whole page, before a role's prune, so an id is the same part to everyone. */
export function identify(body: readonly Node[], parent = ""): Node[] {
  return name(body, parent, nodeId).map((n) => {
    const at = `${n.part}/`;
    if (n.c === "tabs") return { ...n, tabs: name(n.tabs, at, (t) => `tab:${t.id ?? words(t.label)}`).map((t) => ({ ...t, body: identify(t.body, `${t.part}/`) })) };
    if (n.c === "table") return { ...n, columns: name(n.columns, at, columnId) };
    if (n.c === "detail") return { ...n, items: name(n.items, at, itemId) };
    if (n.c === "kpis") return { ...n, items: name(n.items, at, itemId) };
    return n;
  });
}

/** A page's parts as `role` sees them, each named on the whole page first, so an id is the same part to every role. */
export function pageParts(page: Pick<PageDecl, "body">, role: Role): Node[] {
  const sees = (roles: readonly Role[] | undefined) => !roles || roles.includes(role);
  const prune = (nodes: readonly Node[]): Node[] => nodes.filter((n) => sees(n.roles))
    .map((n) => (n.c === "tabs" ? { ...n, tabs: n.tabs.filter((t) => sees(t.roles)).map((t) => ({ ...t, body: prune(t.body) })) } : n))
    .filter((n) => n.c !== "tabs" || n.tabs.length > 0);
  return prune(identify(page.body));
}

// ── Text ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const LINE = /^(show|hide) (\S{1,1000})(?: ("(?:[^"\\]|\\.)*"))?$/;

export const renderLines = (lines: readonly PartLine[]): string =>
  lines.map((l) => `${l.shown ? "show" : "hide"} ${l.id}${l.label === null ? "" : ` ${JSON.stringify(l.label)}`}`).join("\n");

/** The lines of a text, a part's first one only, and the lines that aren't in this form. Never throws. `max` is for a person's text: a page's own is as long as its module made it. */
export function parseLines(text: string, max = PAGE_VERSION_MAX_CHARS): { lines: PartLine[]; problems: string[] } {
  const lines: PartLine[] = [], problems: string[] = [], seen = new Set<string>();
  if (text.length > max) return { lines, problems: [`A version is at most ${PAGE_VERSION_MAX_CHARS / 1024} KB.`] };
  text.split("\n").forEach((raw, i) => {
    if (!raw.trim()) return;
    const m = LINE.exec(raw.trimEnd());
    let label: unknown = null;
    try { if (m?.[3] !== undefined) label = JSON.parse(m[3]); } catch { label = undefined; }
    if (!m || (label !== null && typeof label !== "string")) return void problems.push(`Line ${i + 1} isn't "show" or "hide", a part and its words in quotes.`);
    if (seen.has(m[2])) return void problems.push(`Line ${i + 1} names ${m[2]} again.`);
    seen.add(m[2]);
    lines.push({ id: m[2], shown: m[1] === "show", label: label as string | null });
  });
  return { lines, problems };
}

// ── Drawing ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The part's words a version may change, by the key that holds them. */
const TITLED = new Set(["header", "chart", "report", "pacing", "dashboards", "recordEditor", "setMap"]);
const LABELLED = new Set(["jobStatus", "callResult", "bulkStatus", "stepper", "dateRange"]);
function wordsKey(x: object): "title" | "label" | null {
  const n = x as Record<string, unknown>;
  const key = typeof n.c !== "string" ? "label" : TITLED.has(n.c) ? "title" : LABELLED.has(n.c) ? "label" : null;
  return key && typeof n[key] === "string" ? key : null;
}
const wordsOf = (x: object): string | null => { const k = wordsKey(x); return k ? (x as Record<string, string>)[k] : null; };

/** Why `label` can't stand where the module says `own`, or null: a placeholder reads, so only the label's own may stay. */
export function labelProblem(own: string, label: string): string | null {
  if (label === own) return null;
  if (!label.trim()) return "A name can't be empty. Hide the part instead.";
  if (label.length > PAGE_LABEL_MAX) return `A name is at most ${PAGE_LABEL_MAX} characters.`;
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(label)) return "A name is one line.";
  const token = /\{[^{}]*\}/g, had = new Set(own.match(token) ?? []);
  if (!(label.match(token) ?? []).every((t) => had.has(t)) || /[{}]/.test(label.replace(token, ""))) return "Only the words in {braces} that the module put in this name can be there.";
  return null;
}

/** A person's words where the module now says `own`: without a value `own` no longer fills in, or null when none are left. */
export function keptWords(own: string | null, said: string | null): string | null {
  if (own === null || said === null) return null;
  const had = new Set(own.match(/\{[^{}]*\}/g) ?? []);
  if ((said.match(/\{[^{}]*\}/g) ?? []).every((t) => had.has(t))) return said;
  const kept = said.replace(/\{[^{}]*\}/g, (t) => (had.has(t) ? t : "")).replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(kept) && labelProblem(own, kept) === null ? kept : null;
}

/** Whether a part is, or holds, what says a sealed record still matches its seal. */
const holdsSeal = (x: object): boolean => { const n = x as { c?: string; tabs?: object[]; body?: object[] }; return n.c === "integrity" || [...(n.tabs ?? []), ...(n.body ?? [])].some(holdsSeal); };
/** What a version can't hide: a page's own heading with its buttons, and the seal check with the tab it is in. */
const canHide = (x: object) => (x as { c?: string }).c !== "header" && !holdsSeal(x);
/** A header heads the page wherever a version puts the rest: Canon draws the leading one as the page's own. */
const canMove = (x: object) => (x as { c?: string }).c !== "header";

/** The columns a version may add, by the list they read, then by field ({@link offeredColumns}). */
export type Offered = Readonly<Record<string, Readonly<Record<string, Column>>>>;
/** What the editor and `/mcp` list: a line, what the module calls it, what it is and draws, and the part it sits in. */
export type PartInfo = PartLine & { own: string | null; kind: string; from: string | null; parent: string; canHide: boolean; canMove: boolean; added: boolean };
export type Settled = { body: Node[]; parts: PartInfo[] };

const parentOf = (id: string) => id.slice(0, id.lastIndexOf("/") + 1);

/**
 * The page a version draws from `body` ({@link identify}, then pruned for the viewer), with every part of it as the
 * version leaves it. Any lines give a page: one for a part that isn't there does nothing, and a part without one shows
 * after the module's part before it.
 */
export function settle(body: readonly Node[], lines: readonly PartLine[], offered: Offered = {}): Settled {
  const line = new Map(lines.map((l) => [l.id, l]));
  const at = new Map(lines.map((l, i) => [l.id, i]));
  const parts: PartInfo[] = [];

  function arrange<T extends object>(own: readonly Named<T>[], added: readonly Named<T>[], keepOne: boolean, pinned: string | undefined, inside: (x: Named<T>) => Named<T>): Named<T>[] {
    const all = [...own, ...added];
    const placed = all.filter((x) => at.has(x.part!)).sort((a, b) => at.get(a.part!)! - at.get(b.part!)!);
    own.forEach((x, i) => { if (!at.has(x.part!)) placed.splice(i ? placed.indexOf(own[i - 1]) + 1 : 0, 0, x); });
    // The headers the page leads with stay in front, in the module's order.
    const lead = own.findIndex(canMove), front = own.slice(0, lead < 0 ? own.length : lead);
    placed.splice(0, placed.length, ...front, ...placed.filter((x) => !front.includes(x)));
    const hideable = (x: Named<T>) => canHide(x) && x.part !== pinned;
    const hidden = (x: Named<T>) => hideable(x) && line.get(x.part!)?.shown === false;
    // A table keeps a column and tabs keep a tab, else the component draws nothing it can explain.
    const kept = keepOne && placed.length > 0 && placed.every(hidden) ? placed[0] : null;
    const out: Named<T>[] = [];
    for (const x of placed) {
      const mine = wordsOf(x), said = line.get(x.part!)?.label ?? null;
      const label = mine !== null && said !== null && labelProblem(mine, said) === null ? said : mine;
      const shown = x === kept || !hidden(x), key = wordsKey(x), from = (x as { from?: unknown }).from;
      parts.push({ id: x.part!, shown, label, own: mine, kind: (x as { c?: string }).c ?? parentKind(x.part!), from: typeof from === "string" ? from : null, parent: parentOf(x.part!), canHide: hideable(x), canMove: !front.includes(x), added: !own.includes(x) });
      const named = key && label !== mine ? { ...x, [key]: label } : x;
      const drawn = inside(named);
      if (shown) out.push(drawn);
    }
    return out;
  }

  const draw = (nodes: readonly Node[]): Node[] => arrange(nodes as Named<Node>[], [], false, undefined, (n) => {
    if (n.c === "tabs") {
      const first = n.param === undefined ? undefined : n.tabs[0];
      const tabs = arrange(n.tabs, [], true, first && partOf(first), (t) => ({ ...t, body: draw(t.body) })), shut = first ? n.tabs.filter((t) => !tabs.some((x) => x.id === t.id)).map((t) => t.id!) : [];
      return { ...n, ...(first ? { opens: first.id } : {}), ...(shut.length ? { shut } : {}), tabs };
    }
    if (n.c === "table") {
      const have = new Set(n.columns.map((c) => columnId(c)));
      const added = Object.entries(n.rows === undefined ? offered[n.from] ?? {} : {}).filter(([field]) => !have.has(safe(field)) && at.has(`${n.part}/+${field}`))
        .map(([field, column]): Named<Column> => ({ ...column, part: `${n.part}/+${field}` }));
      return { ...n, columns: arrange(n.columns, added, true, undefined, (c) => c) };
    }
    if (n.c === "detail") return { ...n, items: arrange(n.items, [], true, undefined, (x) => x) };
    if (n.c === "kpis") return { ...n, items: arrange(n.items, [], true, undefined, (x) => x) };
    return n;
  });
  return { body: draw(body), parts };
}
const parentKind = (id: string) => (id.slice(id.lastIndexOf("/") + 1).startsWith("tab:") ? "tab" : /(?:^|\/)table[:/~][^/]*\/[^/]*$/.test(id) ? "column" : "figure");

export const linesOf = (settled: Pick<Settled, "parts">): PartLine[] => settled.parts.map(({ id, shown, label }) => ({ id, shown, label }));

// ── In words ───────────────────────────────────────────────────────────────────────────────────────────────────────

const KINDS: Record<string, string> = {
  header: "heading", prose: "text", banner: "message", empty: "message", actions: "buttons", kpis: "figures", detail: "details", form: "form", tab: "tab", column: "column", figure: "figure",
  statusSteps: "steps", timeline: "history", jobStatus: "status line", thread: "comments", approvalChain: "approvals", periodNav: "period picker", integrity: "seal", callResult: "result", bulkStatus: "status line",
  pacing: "pacing", report: "report", chart: "chart", dateRange: "date range", shareLinks: "customer links", formLink: "form link", setMap: "map", recordEditor: "editor", outbox: "sent messages",
};
/** A label without the values the page fills in. */
export const plainWords = (label: string) => label.replace(/\{[^{}]*\}/g, "…").replace(/\s+/g, " ").trim();
/** What a part is called in the editor: its words, else what it is and what it reads. */
export function partName(p: Pick<PartInfo, "id" | "kind" | "from" | "label" | "own">): string {
  const said = plainWords(p.label ?? p.own ?? "");
  if (/[\p{L}\p{N}]/u.test(said)) return said;
  // A row of tabs reads nothing a person would know it by: what it is says enough.
  if (p.kind === "tabs") return "Tabs";
  const kind = KINDS[p.kind] ?? p.kind.replace(/([A-Z])/g, " $1").toLowerCase();
  const from = (p.from ?? p.id.slice(p.id.lastIndexOf("/") + 1).split("~")[0].split(":if:")[0].split(":").slice(1).join(" ")).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.,]+/g, " ").toLowerCase().trim();
  const name = from ? (kind === "message" ? `${kind}: ${from}…` : `${from} ${kind}`) : kind;
  return name.replace(/^./, (c) => c.toUpperCase());
}

/** What `after` changes on a page that stands as `before`, a sentence each, with the part it is about. */
export function changesIn(before: readonly PartInfo[], after: readonly PartInfo[]): Array<{ id: string; says: string }> {
  const was = new Map(before.map((p) => [p.id, p])), is = new Map(after.map((p) => [p.id, p]));
  const named = (p: PartInfo) => (p.kind === "tabs" ? "the tabs" : partName(p));
  const where = (p: PartInfo) => { const parent = is.get(p.parent.slice(0, -1)); return parent ? ` in ${named(parent)}` : ""; };
  const out: Array<{ id: string; says: string }> = [];
  for (const p of after) {
    const b = was.get(p.id);
    if (!b) { if (p.shown) out.push({ id: p.id, says: `Adds ${partName(p)}${where(p)}` }); continue; }
    if (b.shown !== p.shown) out.push({ id: p.id, says: `${p.shown ? "Shows" : "Hides"} ${partName(b)}${where(p)}` });
    if (b.label !== p.label) out.push({ id: p.id, says: `Calls ${partName(b)} “${plainWords(p.label ?? "")}”` });
  }
  for (const b of before) if (b.shown && !is.has(b.id)) { const parent = is.get(b.parent.slice(0, -1)); out.push({ id: b.id, says: `Removes ${partName(b)}${parent ? ` from ${named(parent)}` : ""}` }); }
  for (const parent of new Set(after.map((p) => p.parent))) {
    const order = (parts: readonly PartInfo[], other: ReadonlyMap<string, PartInfo>) => parts.filter((p) => p.parent === parent && other.has(p.id)).map((p) => p.id).join("\n");
    if (order(before, is) !== order(after, was)) { const of = is.get(parent.slice(0, -1)); out.push({ id: of?.id ?? "page", says: of ? `Reorders ${named(of)}` : "Reorders the page" }); }
  }
  return out;
}

// ── What an added column may show ───────────────────────────────────────────────────────────────────────────────────

/** Every table among `nodes`, those in tabs too. One shown in some states only is not shown as a rule. */
function tablesIn(nodes: readonly Node[]): Extract<Node, { c: "table" }>[] {
  return nodes.filter((n) => !n.when).flatMap((n) => (n.c === "table" ? [n] : n.c === "tabs" ? n.tabs.flatMap((t) => tablesIn(t.body)) : []));
}

/** A list's rows: its view and every argument it is read with. A field shown on pending rows, or on one's own, is not shown on the rest. */
const rowsOf = (b: Binding | undefined): string | null => (b?.view === undefined ? null : JSON.stringify([b.view, Object.entries(b.args ?? {}).sort(([a], [c]) => (a < c ? -1 : 1))]));

/**
 * The columns `role` may add to a table on `page`, by the list binding it reads and the field: a column that some
 * table of the same rows already shows this role, as that table shows it. So it adds nothing to what the role is shown.
 */
export function offeredColumns(m: Pick<ModuleManifest, "pages" | "views">, page: Pick<PageDecl, "bind">, role: Role): Offered {
  const shown = new Map<string, Map<string, { column: Column; join: string | null }>>();
  for (const p of m.pages) if (!p.roles || p.roles.includes(role)) for (const t of tablesIn(pageParts(p, role))) {
    const b = p.bind?.[t.from], rows = t.rows === undefined ? rowsOf(b) : null;
    if (rows === null) continue;
    const of = shown.get(rows) ?? new Map();
    for (const c of t.columns) {
      const [only] = c.value.matchAll(PLACEHOLDERS);
      if (only?.[0] !== c.value || only[1] !== "row" || c.cases || c.when || of.has(only[2])) continue;
      const root = only[2].split(".")[0];
      // A count belongs to the binding that counts it.
      if (!Object.hasOwn(b?.count ?? {}, root)) of.set(only[2], { column: c, join: b?.join?.includes(root) ? root : null });
    }
    shown.set(rows, of);
  }
  return Object.fromEntries(Object.entries(page.bind ?? {}).flatMap(([name, b]: [string, Binding]) => {
    const fields = shown.get(rowsOf(b) ?? "");
    if (b.view === undefined || m.views[b.view]?.kind !== "list" || !fields) return [];
    // One read through a join needs this page to join it too.
    return [[name, Object.fromEntries([...fields].filter(([, { join }]) => join === null || b.join?.includes(join)).sort(([x], [y]) => (x < y ? -1 : 1)).map(([field, { column }]): [string, Column] => [field, {
      label: /[{}]/.test(column.label) ? humanName(field.split(".").pop()!) : column.label, value: column.value, sort: field, ...(column.align ? { align: column.align } : {}),
    }]))]];
  }));
}

// ── Editing ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One edit, from a control on the page or from the workflow agent. */
export type PartEdit =
  | { op: "show" | "hide"; id: string }
  | { op: "rename"; id: string; label: string }
  /** Before another part beside it, or null: last. */
  | { op: "move"; id: string; before: string | null }
  | { op: "addColumn"; table: string; field: string; before?: string | null };

/** `body` as a version leaves it after `edits`, one after another, or why the first that can't be made can't. */
export function editAll(body: readonly Node[], lines: readonly PartLine[], offered: Offered, edits: readonly PartEdit[]): Settled | { error: string; edit: PartEdit } {
  let now = settle(body, lines, offered);
  for (const edit of edits) {
    const next = editParts(body, linesOf(now), offered, edit);
    if ("error" in next) return { error: next.error, edit };
    now = next;
  }
  return now;
}

/** `body` as a version leaves it after one more edit, or why the edit can't be made. */
export function editParts(body: readonly Node[], lines: readonly PartLine[], offered: Offered, edit: PartEdit): Settled | { error: string } {
  const now = settle(body, lines, offered);
  const find = (id: string) => now.parts.find((p) => p.id === id);
  const next = (change: (parts: PartInfo[]) => PartLine[]) => settle(body, change([...now.parts]), offered);
  if (edit.op === "addColumn") {
    const table = find(edit.table), id = `${edit.table}/+${edit.field}`;
    if (table?.kind !== "table") return { error: "That table isn't on this page." };
    const has = find(id);
    if (has?.shown) return { error: "That column is already in the table." };
    // One the version added and then hid comes back where it was.
    if (has) return editParts(body, lines, offered, { op: "show", id });
    const added = settle(body, [...now.parts, { id, shown: true, label: null }], offered);
    if (!added.parts.some((p) => p.id === id)) return { error: "This list doesn't show you that field." };
    return edit.before ? editParts(body, linesOf(added), offered, { op: "move", id, before: edit.before }) : added;
  }
  const part = find(edit.id);
  if (!part) return { error: "That part isn't on this page." };
  if (edit.op === "rename") {
    if (part.own === null) return { error: "That part has no title to change." };
    const problem = labelProblem(part.own, edit.label.trim());
    if (problem) return { error: problem };
    return next((ps) => ps.map((p) => (p.id === edit.id ? { ...p, label: edit.label.trim() } : p)));
  }
  if (edit.op === "move") {
    if (!part.canMove) return { error: "The page's heading stays at the top." };
    const before = edit.before === null ? null : find(edit.before);
    if (before === undefined || (before && before.parent !== part.parent)) return { error: "A part moves only among the parts beside it." };
    if (before?.id === part.id) return now;
    return next((ps) => {
      const rest = ps.filter((p) => p.id !== part.id);
      rest.splice(before ? rest.findIndex((p) => p.id === before.id) : rest.length, 0, part);
      return rest;
    });
  }
  if (edit.op === "hide") {
    if (!part.canHide) return { error: part.kind === "header" ? "The page's heading stays on the page." : part.kind === "tab" ? "This tab stays: the page opens on it, or it shows whether the record still matches its seal." : "This shows whether the record still matches its seal, so it stays on the page." };
    const beside = now.parts.filter((p) => p.parent === part.parent && p.shown);
    if (["tab", "column", "figure"].includes(part.kind) && beside.length === 1 && beside[0].id === part.id) return { error: "Keep at least one. Hide the whole part instead." };
  }
  return next((ps) => ps.map((p) => (p.id === edit.id ? { ...p, shown: edit.op === "show" } : p)));
}
