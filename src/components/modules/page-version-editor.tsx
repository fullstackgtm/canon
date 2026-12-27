"use client";

/** The pencil's controls for a module page's parts, and the code that applies them. Only page-version.tsx loads it. */
import { useState } from "react";
import { ArrowDown, ArrowUp, EyeOff } from "lucide-react";
import type { Node } from "../../../modules/kernel/manifest";
import { partOf, type Offered, type PartEdit, type PartInfo, type PartLine } from "../../../modules/kernel/pageVersion";

export { editParts, linesOf, renderLines, settle } from "../../../modules/kernel/pageVersion";

const KINDS: Record<string, string> = {
  header: "heading", prose: "text", banner: "message", empty: "message", actions: "buttons", kpis: "figures", detail: "details", form: "form", tabs: "tabs", tab: "tab", column: "column", figure: "figure",
  statusSteps: "steps", timeline: "history", jobStatus: "status line", thread: "comments", approvalChain: "approvals", periodNav: "period picker", integrity: "seal", callResult: "result", bulkStatus: "status line",
  pacing: "pacing", report: "report", chart: "chart", dateRange: "date range", shareLinks: "customer links", formLink: "form link", setMap: "map", recordEditor: "editor", outbox: "sent messages",
};
/** A label without the values the page fills in. */
const plain = (label: string) => label.replace(/\{[^{}]*\}/g, "…").replace(/\s+/g, " ").trim();
/** What a part is called in the editor: its words, else what it is and what it reads. */
export function partName(p: Pick<PartInfo, "id" | "kind" | "from" | "label" | "own">): string {
  const said = plain(p.label ?? p.own ?? "");
  if (/[\p{L}\p{N}]/u.test(said)) return said;
  const kind = KINDS[p.kind] ?? p.kind.replace(/([A-Z])/g, " $1").toLowerCase();
  const from = (p.from ?? p.id.slice(p.id.lastIndexOf("/") + 1).split("~")[0].split(":if:")[0].split(":").slice(1).join(" ")).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.,]+/g, " ").toLowerCase().trim();
  const name = from ? (kind === "message" ? `${kind}: ${from}…` : `${from} ${kind}`) : kind;
  return name.replace(/^./, (c) => c.toUpperCase());
}

const input = "w-full min-w-0 rounded border border-white/20 bg-stone-900 px-2 py-1.5";
const small = "rounded p-1 text-stone-300 enabled:hover:bg-white/10 disabled:opacity-30";
const plainButton = "inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2.5 py-1 enabled:hover:bg-white/10 disabled:opacity-40";

/** A name typed over the module's; it applies on Enter or when the field is left. */
function Name({ part, label, change, className }: { part: PartInfo; label: string; change: (e: PartEdit) => void; className?: string }) {
  const [text, setText] = useState(part.label ?? "");
  const apply = () => { if (text.trim() && text.trim() !== part.label) change({ op: "rename", id: part.id, label: text }); else setText(part.label ?? ""); };
  return <input aria-label={label} className={className ?? input} value={text} maxLength={120} onChange={(e) => setText(e.target.value)} onBlur={apply}
    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); apply(); } }} />;
}

/** Whether a section is on the page now: one the module shows only sometimes is stepped over, so a move is always seen. */
const drawn = (id: string) => document.querySelector(`[data-shape-section="${CSS.escape(id)}"]`) !== null;

/** Up and down among the parts beside it that show. */
function Move({ part, beside, change }: { part: PartInfo; beside: PartInfo[]; change: (e: PartEdit) => void }) {
  const at = beside.findIndex((p) => p.id === part.id), name = partName(part);
  if (!part.canMove || beside.length < 2) return null;
  return <>
    <button type="button" className={small} aria-label={`Move ${name} up`} title="Move up" disabled={at <= 0 || !beside[at - 1].canMove} onClick={() => change({ op: "move", id: part.id, before: beside[at - 1].id })}><ArrowUp className="size-3.5" /></button>
    <button type="button" className={small} aria-label={`Move ${name} down`} title="Move down" disabled={at < 0 || at === beside.length - 1} onClick={() => change({ op: "move", id: part.id, before: beside[at + 2]?.id ?? null })}><ArrowDown className="size-3.5" /></button>
  </>;
}

const INSIDE: Record<string, string> = { table: "Columns", tabs: "Tabs", detail: "Details", kpis: "Figures" };

/** The table a part names, in the page's own parts, for the list its columns come from. */
function tableAt(nodes: readonly Node[], id: string): Extract<Node, { c: "table" }> | null {
  for (const n of nodes) {
    if (n.c === "table" && partOf(n) === id) return n;
    const inside = n.c === "tabs" ? n.tabs.map((t) => tableAt(t.body, id)).find(Boolean) : null;
    if (inside) return inside;
  }
  return null;
}

export function PartEditor({ id, parts, offered, source, change, close, error }: { id: string; parts: PartInfo[]; offered: Offered; source: readonly Node[]; change: (e: PartEdit) => void; close: () => void; error?: string }) {
  const part = parts.find((p) => p.id === id);
  if (!part) return null;
  const inside = parts.filter((p) => p.parent === `${id}/`), shownInside = inside.filter((p) => p.shown);
  const beside = parts.filter((p) => p.parent === part.parent && p.shown && drawn(p.id));
  const table = part.kind === "table" ? tableAt(source, id) : null;
  const shows = new Set(shownInside.map((p) => p.id));
  const more = table && table.rows === undefined ? Object.entries(offered[table.from] ?? {}).filter(([field]) => !inside.some((p) => p.id.replace(/~[^/]*$/, "") === `${id}/${field}`) && !shows.has(`${id}/+${field}`)) : [];
  const braces = [part, ...inside].some((p) => p.own?.includes("{"));
  return <div className="space-y-3 text-xs">
    {part.own !== null && <label className="block space-y-1"><span className="text-stone-400">Name</span><Name key={part.label} part={part} label="Name" change={change} /></label>}
    {part.own !== null && part.label !== part.own && <button type="button" className="text-stone-400 underline hover:text-white" onClick={() => change({ op: "rename", id, label: part.own! })}>Use the module&apos;s name: {plain(part.own)}</button>}
    {inside.length > 0 && <fieldset className="space-y-1">
      <legend className="mb-1 text-stone-400">{INSIDE[part.kind]}</legend>
      {inside.map((p) => <div key={`${p.id}:${p.label}`} className="flex items-center gap-1.5">
        <input type="checkbox" aria-label={`Show ${partName(p)}`} checked={p.shown} disabled={p.shown && (!p.canHide || shownInside.length === 1)} onChange={(e) => change({ op: e.target.checked ? "show" : "hide", id: p.id })} />
        {p.own === null ? <span className="min-w-0 flex-1 truncate">{partName(p)}</span> : <Name part={p} label={`Name of ${partName(p)}`} change={change} className={`${input} flex-1 py-1 ${p.shown ? "" : "text-stone-500"}`} />}
        {p.shown && <Move part={p} beside={shownInside} change={change} />}
      </div>)}
    </fieldset>}
    {more.length > 0 && <label className="block space-y-1"><span className="text-stone-400">Add a column</span>
      <select className={input} value="" onChange={(e) => { if (e.target.value) change({ op: "addColumn", table: id, field: e.target.value }); }}>
        <option value="">Pick a field…</option>
        {more.map(([field, column]) => <option key={field} value={field}>{column.label}</option>)}
      </select>
    </label>}
    {braces && <p className="text-stone-500">Canon fills in the words in {"{braces}"}. Leave them as they are, or take them out.</p>}
    {error && <p role="alert" className="text-amber-200">{error}</p>}
    <div className="flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
      <Move part={part} beside={beside} change={change} />
      {part.canHide && <button type="button" className={plainButton} onClick={() => { change({ op: "hide", id }); close(); }}><EyeOff className="size-3" /> Hide from the page</button>}
      <button type="button" className={`${plainButton} ml-auto`} onClick={close}>Done</button>
    </div>
  </div>;
}

/** In the tray: what is hidden, each with the way back, and what an upgrade changed that the person had changed too. */
export function HiddenParts({ parts, beneath, conflicts, change, settle }: { parts: PartInfo[]; beneath: readonly PartLine[]; conflicts: readonly string[]; change: (e: PartEdit) => void; settle?: () => void }) {
  const byId = new Map(parts.map((p) => [p.id, p]));
  // A column hidden in a table that shows is listed with the table's own columns.
  const hidden = parts.filter((p) => !p.shown && !["column", "figure"].includes(p.kind) && (!p.parent || byId.get(p.parent.slice(0, -1))?.shown !== false));
  if (!hidden.length && !settle) return null;
  const theirs = conflicts.flatMap((id) => { const p = byId.get(id), m = beneath.find((l) => l.id === id); return p && m ? [{ p, m }] : []; });
  return <div className="space-y-3 px-4 py-3 text-xs">
    {settle && <section aria-label="Changed by the module too" className="space-y-1.5">
      {theirs.filter(({ p, m }) => m.shown !== p.shown || (m.label !== null && m.label !== p.label)).map(({ p, m }) => <div key={p.id} className="flex items-center gap-2">
        <span className="min-w-0 flex-1">{partName(p)}{m.label !== null && m.label !== p.label ? <span className="text-stone-400"> · the module says {plain(m.label)}</span> : m.shown !== p.shown ? <span className="text-stone-400"> · the module {m.shown ? "shows" : "hides"} it</span> : null}</span>
        <button type="button" className={plainButton} onClick={() => { if (m.label !== null && m.label !== p.label) change({ op: "rename", id: p.id, label: m.label }); else change({ op: m.shown ? "show" : "hide", id: p.id }); }}>Use the module&apos;s</button>
      </div>)}
      {conflicts.length > theirs.length && <p className="text-stone-400">The order of the parts changed too. Yours is kept.</p>}
      <button type="button" className={plainButton} onClick={settle}>Keep my page as it is</button>
    </section>}
    {hidden.length > 0 && <section aria-label="Hidden parts" className="space-y-1">
      <p className="text-stone-400">Hidden from the page</p>
      {hidden.map((p) => <div key={p.id} className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{partName(p)}</span>
        <button type="button" className={plainButton} onClick={() => change({ op: "show", id: p.id })}>Show</button>
      </div>)}
    </section>}
  </div>;
}
