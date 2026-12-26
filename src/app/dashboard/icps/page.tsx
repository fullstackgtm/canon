"use client";

import { ConnectPlan, usePlanNames } from "@/components/connect-plan";
import { useClickPlan } from "@/lib/use-click-plan";
import { SuggestedIcp } from "@/components/icps/suggested-icp";
import { OfferingsPanel } from "@/components/offerings/offerings-panel";
import { recordHref } from "@/components/records/record-target";
import { useObjectLabels } from "@/components/records/object-labels";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronDown, ChevronRight, GripVertical, Loader2, MoreHorizontal, Plus, Star, Target } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { parseQuery, type NodeKind } from "../../../../modules/kernel/icpQuery";
import { treeMoveError } from "../../../../modules/kernel/icpTreeMove";
import type { IcpTreeCounts } from "../../../../convex/lib/recordContract";
import { EmptyState, LoadingRows, ViewFrame } from "@/components/dashboard";
import { FindBuyers, useBuyerSearch } from "@/components/icps/find-buyers";
import { AddRecordsDialog } from "@/components/crm/add-records-dialog";
import { label } from "@/components/crm/icp-fields";
import { WinnersCheck } from "@/components/icps/winners-check";
import { MarketSources } from "@/components/icps/market-sources";
import { MapMyMarket } from "@/components/icps/map-my-market";
import { IcpMap } from "@/components/icps/icp-map";
import { IcpViewer } from "@/components/icps/icp-viewer";
import { IcpSentence } from "@/components/icps/icp-sentence";
import { IcpPreview } from "@/components/icps/icp-preview";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import type { AiField } from "../../../../modules/kernel/icpSentence";
import { toast } from "@/lib/toast";
import { useUrlState } from "@/lib/url-state";
import { cn, getErrorMessage } from "@/lib/utils";
import { useConfirm } from "@/components/ui/confirm-dialog";

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const input = "w-full border border-border bg-background px-2 py-1 text-sm outline-none focus:border-primary";

type Tree = NonNullable<FunctionReturnType<typeof api.icpTree.list>>;
type Icp = Tree["icps"][number];
type Row = {
  id: string; kind: NodeKind; parent: string | null; icp: Icp; nodeId?: Id<"icpNodes">;
  name: string; query: string; on: boolean; role?: string; pointOfView?: string; offer?: string;
};
const ICON: Record<NodeKind, string> = { icp: "■", segment: "▣", persona: "●" };
const KIND: Record<NodeKind, string> = { icp: "ICP", segment: "Segment", persona: "Persona" };

function rowsOf(tree: Tree): Row[] {
  const icps = new Map(tree.icps.map((i) => [i._id as string, i]));
  return [
    ...tree.icps.map((i): Row => ({ id: i._id, kind: "icp", parent: null, icp: i, name: i.name, query: i.query, on: i.active, pointOfView: i.pointOfView, offer: i.offer })),
    ...tree.nodes.flatMap((n): Row[] => {
      const icp = icps.get(n.icpId);
      return icp ? [{ id: n._id, kind: n.kind, parent: n.parentId ?? n.icpId, icp, nodeId: n._id, name: n.name, query: n.query, on: icp.active, role: n.role, pointOfView: n.pointOfView, offer: n.offer }] : [];
    }),
  ];
}

/** Runs `read` as soon as there is a tree, then `wait` ms after each later change, so typing a query line asks once. Null = no tree yet. */
function useTreeRead(key: string | null, wait: number, read: (live: () => boolean) => void) {
  const asked = useRef(false);
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
  });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const timer = setTimeout(() => {
      asked.current = true;
      latest.current(() => live);
    }, asked.current ? wait : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, wait]);
}

/** Every row's counts, read again a moment after the tree changes (icpTree.counts). Null when the record service can't count trees. */
function useCounts(key: string | null): IcpTreeCounts | null | undefined {
  const run = useAction(api.icpTree.counts);
  const [counts, setCounts] = useState<IcpTreeCounts | null | undefined>(undefined);
  useTreeRead(key, 400, (live) => void run({}).then((r) => live() && setCounts(r), () => live() && setCounts(null)));
  return counts;
}

/** Each ICP's market (companies that exist for its industries, countries and sizes), from the shared cache. */
function useMarkets(key: string | null): Record<string, number | null> {
  const load = useAction(api.icps.sizes);
  const [markets, setMarkets] = useState<Record<string, number | null>>({});
  useTreeRead(key, 1500, (live) => void load({}).then((r) => live() && setMarkets(Object.fromEntries(Object.entries(r).map(([id, s]) => [id, s.market]))), () => undefined));
  return markets;
}

/** Query lines below the ICP down to a row; a persona's lines stop at its parent (its own line reaches people, not companies). */
function linesTo(row: Row, rows: Row[]): string[] {
  const out: string[] = [];
  let at: Row | undefined = row.kind === "persona" ? rows.find((r) => r.id === row.parent) : row;
  while (at && at.kind !== "icp") {
    if (at.query.trim()) out.unshift(at.query);
    const parent = at.parent;
    at = rows.find((r) => r.id === parent);
  }
  return out;
}

const approx = (n: number) => (n >= 10_000 ? `~${Math.round(n / 1000)}k` : n >= 1000 ? `~${(n / 1000).toFixed(1)}k` : `~${n}`);

export default function IcpsPage() {
  const names = useObjectLabels();
  const tree = useQuery(api.icpTree.list);
  const panel = useQuery(api.offerings.list);
  const fields = (useQuery(api.researchAgents.list)?.agents.filter((a) => a.entityType === "account") ?? []) as AiField[];
  // `icp` is the older link (recipe templates before #484): it selects the same way.
  const [url, setUrl] = useUrlState({ sel: "", icp: "" });
  const [hovered, setHovered] = useState<string | null>(null);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [dragged, setDragged] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const updateNode = useMutation(api.icpTree.updateNode);
  const rows = useMemo(() => (tree ? rowsOf(tree) : []), [tree]);
  const countsKey = tree ? JSON.stringify(rows.map((r) => [r.id, r.parent, r.query, r.on])) : null;
  const counts = useCounts(countsKey);
  const markets = useMarkets(tree ? JSON.stringify(rows.filter((r) => r.kind === "icp").map((r) => [r.id, r.query])) : null);
  const byId = new Map((counts?.nodes ?? []).map((n) => [n.id, n]));
  const selected = rows.find((r) => r.id === (url.sel || url.icp)) ?? rows[0] ?? null;

  const move = async (source: Row, target: Row) => {
    if (!tree?.canEdit || moving || treeMoveError(rows, source.id, target.id)) return;
    setMoving(true);
    try {
      await updateNode({ nodeId: source.nodeId!, parentId: target.nodeId ?? null });
      setClosed((c) => ({ ...c, [target.id]: false }));
      setUrl({ sel: source.id, icp: "" });
    } catch (e) {
      void toast.error(getErrorMessage(e));
    } finally {
      setMoving(false);
      setDragged(null);
      setDropTarget(null);
    }
  };
  const roots = rows.filter((r) => r.kind === "icp");
  const choices = new Map((panel?.offerings ?? []).map((o) => [o.streamId, o.title]));
  const archived = new Set<Id<"canonEntities">>();
  for (const { icp: { offering } } of roots) {
    if (offering?.archived) archived.add(offering.id);
    else if (offering) choices.set(offering.id, offering.name);
  }
  const ordered: Array<[Row, number, boolean?] | { heading: Icp["offering"] }> = [];
  const walk = (r: Row, depth: number) => {
    ordered.push([r, depth]);
    if (closed[r.id]) return;
    for (const child of rows.filter((x) => x.parent === r.id)) walk(child, depth + 1);
    if (tree?.canEdit && r.kind !== "persona" && depth < 4) ordered.push([r, depth + 1, true]);
  };
  if (roots[0]?.icp.offering !== undefined && choices.size + archived.size > 1) {
    for (const id of [...choices.keys(), ...archived, undefined]) {
      const group = roots.filter((r) => r.icp.offering?.id === id);
      if (!group.length) continue;
      ordered.push({ heading: group[0].icp.offering });
      for (const r of group) walk(r, 0);
    }
  } else {
    for (const r of roots) walk(r, 0);
  }

  return (
    <ViewFrame title="ICPs" description="What you sell comes first. Each ICP is the companies it is for and who buys there; segments narrow its accounts, and personas are the people to reach inside them."
      actions={[{ id: "icps-signal-backtest", label: "Signals and priorities", href: "/dashboard/icps/signals" }]}
      secondaryActions={tree?.canEdit ? <NewIcp onCreated={(id) => setUrl({ sel: id, icp: "" })} /> : undefined}>
      {tree?.moduleOwned && <p className="mb-4 text-sm text-muted-foreground">ICPs are managed in the <Link href="/dashboard/m/icps" className="underline underline-offset-2 hover:text-foreground">ICPs module</Link>. This page is read-only.</p>}
      <OfferingsPanel />
      {tree === undefined ? (
        <LoadingRows />
      ) : tree === null ? null : rows.length === 0 && tree.canEdit ? (
        <SuggestedIcp className="max-w-2xl" onAccepted={(id) => setUrl({ sel: id, icp: "" })} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Target}
          title="No ICPs yet"
          description={tree.canEdit ? "Start one, derive one from a website, or save the ICP your signup research found." : "An admin or manager can add the workspace's ICPs."}
        />
      ) : null}
      {tree && rows.length > 0 && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(240px,300px)_minmax(0,1fr)] xl:grid-cols-[minmax(240px,300px)_minmax(0,1fr)_320px]">
          <div className="min-w-0 overflow-x-auto lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-auto">
            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className="border-b border-border text-left">
                  <th className={cn(label, "px-2 py-2 font-normal")}>Name</th>
                  <th className={cn(label, "px-2 py-2 text-right font-normal")} title={`${names("account")!.pluralLabel}; people for personas`} style={{ width: 52 }}>Size</th>
                  <th className={cn(label, "px-1 py-2 font-normal")} style={{ width: 44 }}>On</th>
                  <th style={{ width: 36 }} />
                </tr>
              </thead>
              <tbody>
                {ordered.map((entry) => {
                  if ("heading" in entry) {
                    const o = entry.heading;
                    return (
                      <tr key={o?.id ?? "none"} className="border-y border-border bg-muted/50 text-left">
                        <th colSpan={4} className="px-2 py-1.5 text-xs font-medium">
                          {o ? <Link href={recordHref("offering", o.id)} className="underline-offset-2 hover:underline">{o.name}{o.archived && " (archived)"}</Link>
                            : `No visible ${names("offering")!.label.toLowerCase()}`}
                        </th>
                      </tr>
                    );
                  }
                  const [r, depth, ghost] = entry;
                  return ghost ? (
                    <AddRows key={`${r.id}-add`} row={r} depth={depth} onCreated={(id) => setUrl({ sel: id, icp: "" })} />
                  ) : (
                    <TreeRow
                      key={r.id} row={r} depth={depth} rows={rows} canEdit={tree.canEdit}
                      selected={selected?.id === r.id} closed={Boolean(closed[r.id])}
                      moving={moving} dropTarget={dropTarget === r.id}
                      onMove={(target) => void move(r, target)}
                      onDragStart={() => setDragged(r.id)} onDragEnd={() => { setDragged(null); setDropTarget(null); }}
                      onDragOver={(e) => {
                        if (!tree.canEdit || moving || !dragged || treeMoveError(rows, dragged, r.id)) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        setDropTarget(r.id);
                      }}
                      onDragLeave={() => setDropTarget((id) => id === r.id ? null : id)}
                      onDrop={(e) => {
                        e.preventDefault();
                        const source = rows.find((row) => row.id === dragged);
                        setDragged(null);
                        setDropTarget(null);
                        if (source) void move(source, r);
                      }}
                      count={byId.get(r.id)} people={r.kind === "persona" ? byId.get(r.id)?.people : undefined}
                      onSelect={() => setUrl({ sel: r.id, icp: "" })} onHover={(on) => setHovered(on ? r.id : null)}
                      onToggle={() => setClosed((c) => ({ ...c, [r.id]: !c[r.id] }))} onCreated={(id) => setUrl({ sel: id, icp: "" })} onDeleted={() => setUrl({ sel: "", icp: "" })}
                    />
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-muted-foreground">■ ICP · ▣ segment (narrower accounts) · ● persona (people to reach). {tree.canEdit && "Drag a handle onto an ICP or segment to nest it."}</p>
          </div>
          <section className="grid min-w-0 content-start gap-4" aria-label="Definition">
            {selected && <Focus choices={choices} row={selected} rows={rows} counts={counts ?? null} market={markets[selected.icp._id] ?? null} fields={fields} canEdit={tree.canEdit} showQuery={tree.canViewQuery} onSelect={(id) => setUrl({ sel: id, icp: "" })} />}
            {counts === null ? (
              <p className="text-xs text-muted-foreground">The map&apos;s counts aren&apos;t available on this workspace yet.</p>
            ) : counts === undefined ? (
              <LoadingRows count={1} height="h-56" />
            ) : (
              <details className="border-t border-border pt-3">
                <summary className={cn(label, "cursor-pointer")}>Map of every ICP, segment and persona</summary>
                <div className="mt-2 max-w-md"><IcpMap nodes={rows} counts={counts} selected={selected?.id ?? null} hovered={hovered} onSelect={(id) => setUrl({ sel: id, icp: "" })} /></div>
              </details>
            )}
          </section>
          {selected && (
            <aside className="grid min-w-0 content-start gap-4 border-border lg:col-span-2 xl:col-span-1 xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-auto xl:border-l xl:pl-6" aria-label="Preview">
              <IcpPreview
                key={selected.id}
                target={{ id: selected.id, kind: selected.kind, name: selected.name, icpId: selected.icp._id, icpName: selected.icp.name, icpActive: selected.on, icpQuery: selected.icp.query, lines: linesTo(selected, rows) }}
                accounts={byId.get(selected.id)?.accounts} people={byId.get(selected.id)?.people}
                market={markets[selected.icp._id] ?? null}
              />
            </aside>
          )}
        </div>
      )}
      {tree && <WinnersCheck key={countsKey} />}
      {tree && <MarketSources />}
      {tree && <MapMyMarket icpId={selected?.icp._id} />}
    </ViewFrame>
  );
}


/** Saves for a row, whichever table it lives in. */
function useRowSave() {
  const updateIcp = useMutation(api.icps.update);
  const updateNode = useMutation(api.icpTree.updateNode);
  return async (row: Row, patch: { name?: string; query?: string; pointOfView?: string; offer?: string; role?: string; offeringId?: string }) => {
    try {
      if (row.kind === "icp") {
        await updateIcp({ icpId: row.icp._id, name: patch.name, query: patch.query, pointOfView: patch.pointOfView, offer: patch.offer, offeringId: patch.offeringId });
      } else await updateNode({ nodeId: row.nodeId!, ...patch });
      return true;
    } catch (e) {
      void toast.error(getErrorMessage(e));
      return false;
    }
  };
}

function TreeRow({ row, depth, rows, canEdit, selected, closed, count, people, onSelect, onHover, onToggle, onCreated, onDeleted, moving, dropTarget, onMove, onDragStart, onDragEnd, onDragOver, onDragLeave, onDrop }: {
  row: Row; depth: number; rows: Row[]; canEdit: boolean; selected: boolean; closed: boolean;
  count: { accounts: number } | undefined; people: number | undefined;
  moving: boolean; dropTarget: boolean; onMove: (target: Row) => void;
  onDragStart: () => void; onDragEnd: () => void; onDragOver: React.DragEventHandler; onDragLeave: () => void; onDrop: React.DragEventHandler;
  onSelect: () => void; onHover: (on: boolean) => void; onToggle: () => void; onCreated: (id: string) => void; onDeleted: () => void;
}) {
  const createNode = useMutation(api.icpTree.createNode);
  const updateIcp = useMutation(api.icps.update);
  const setActive = (on: boolean) => updateIcp({ icpId: row.icp._id, active: on }).then(
    () => void toast.success(on ? `${row.name} is on: fit scores are updating.` : `${row.name} is off: its accounts no longer score from it.`),
    (e) => void toast.error(getErrorMessage(e)),
  );
  const hasKids = rows.some((x) => x.parent === row.id) || (canEdit && row.kind !== "persona" && depth < 4);
  const add = (kind: "segment" | "persona") => createNode({
    icpId: row.icp._id, ...(row.kind === "segment" ? { parentId: row.nodeId } : {}), kind,
    name: kind === "segment" ? "New segment" : "New persona", query: kind === "segment" ? "" : "level:manager",
  }).then((id) => onCreated(id), (e) => void toast.error(getErrorMessage(e)));
  return (
    <tr
      onClick={onSelect} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}
      onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}
      className={cn("group border-b border-border align-middle", selected && "bg-primary/5 shadow-[inset_2px_0_var(--primary)]", dropTarget && "bg-primary/10 outline outline-primary", !row.on && "opacity-60")}
    >
      <td className="whitespace-nowrap px-2 py-1.5" style={{ paddingLeft: 8 + depth * 16 }}>
        <span className="flex min-w-0 items-center gap-1.5">
          {canEdit && row.nodeId && <span
            draggable={!moving} title={`Drag ${row.name} into an ICP or segment`} aria-label={`Drag ${row.name}`}
            onDragStart={(e) => { e.dataTransfer.setData("text/plain", row.id); e.dataTransfer.effectAllowed = "move"; onDragStart(); }}
            onDragEnd={onDragEnd} className="cursor-grab text-muted-foreground active:cursor-grabbing"
          ><GripVertical className="size-3" /></span>}
          {hasKids ? (
            <button type="button" aria-label={closed ? "Expand" : "Collapse"} onClick={(e) => { e.stopPropagation(); onToggle(); }} className="text-muted-foreground">
              {closed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
            </button>
          ) : <span className="w-3" />}
          <span className={cn("text-[11px]", row.kind === "icp" ? "text-foreground" : "text-primary")} aria-label={KIND[row.kind]}>{ICON[row.kind]}</span>
          {canEdit ? <NameInput key={row.name} row={row} /> : <span className="font-medium">{row.name}</span>}
          {row.kind === "icp" && row.icp.isDefault && <Star className="size-3 fill-current text-muted-foreground" aria-label="Default ICP" />}
        </span>
      </td>
      <td className="px-2 py-1.5 text-right text-xs tabular-nums" title={row.kind === "persona" ? "People" : undefined}>{row.kind === "persona" ? (people?.toLocaleString() ?? "—") : count ? count.accounts.toLocaleString() : "—"}</td>
      <td className="px-1 py-1.5" onClick={(e) => e.stopPropagation()}>
        {row.kind === "icp" && <Switch checked={row.on} disabled={!canEdit} onCheckedChange={(on) => void setActive(on)} aria-label={`${row.name} is active`} />}
      </td>
      <td className="whitespace-nowrap py-1.5 pr-1 text-right" onClick={(e) => e.stopPropagation()}>
        {canEdit && <RowMenu row={row} onAdd={add} onCreated={onCreated} onDeleted={onDeleted} moveTargets={rows.filter((target) => !treeMoveError(rows, row.id, target.id))} onMove={onMove} moving={moving} />}
      </td>
    </tr>
  );
}

function AddRows({ row, depth, onCreated }: { row: Row; depth: number; onCreated: (id: string) => void }) {
  const createNode = useMutation(api.icpTree.createNode);
  const [busy, setBusy] = useState(false);
  const add = async (kind: "segment" | "persona") => {
    setBusy(true);
    try {
      const id = await createNode({
        icpId: row.icp._id, parentId: row.nodeId, kind,
        name: kind === "segment" ? "New segment" : "New persona",
        query: kind === "segment" ? "" : "level:manager",
      });
      onCreated(id);
    } catch (e) {
      void toast.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return <>{(["segment", "persona"] as const).map((kind) => (
    <tr key={kind} className="border-b border-dashed border-border text-muted-foreground">
      <td colSpan={4} style={{ paddingLeft: 8 + depth * 16 }}>
        <button type="button" disabled={busy} onClick={() => void add(kind)} aria-label={`Add ${kind} under ${row.name}`}
          className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-muted hover:text-foreground disabled:opacity-50">
          <Plus className="size-3" /> Add {kind}
        </button>
      </td>
    </tr>
  ))}</>;
}

function NameInput({ row }: { row: Row }) {
  const save = useRowSave();
  const [name, setName] = useState(row.name);
  return (
    <input
      value={name} onChange={(e) => setName(e.target.value)} onClick={(e) => e.stopPropagation()}
      onBlur={() => { if (name.trim() && name !== row.name) void save(row, { name }); else setName(row.name); }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      aria-label={`${KIND[row.kind]} name`} title={row.role ? `${row.name} (${row.role})` : undefined} className="min-w-0 flex-1 truncate border border-transparent bg-transparent px-1 py-0.5 font-medium hover:border-border focus:border-primary focus:outline-none"
    />
  );
}

/** A row's stored query, edited in place: it saves on Enter or when the field loses focus, once it parses. */
function QueryCell({ row, canEdit }: { row: Row; canEdit: boolean }) {
  const save = useRowSave();
  // Keyed by the stored query (TreeRow), so a save from elsewhere starts a fresh draft.
  const [draft, setDraft] = useState(row.query);
  const { errors } = parseQuery(draft, row.kind);
  const commit = () => {
    if (draft !== row.query && !errors.length) void save(row, { query: draft });
  };
  const prefix = row.kind === "persona" ? "reach(" : row.parent ? ">" : "";
  if (!canEdit) return <code className="text-xs">{prefix} {row.query}{row.kind === "persona" ? ")" : ""}</code>;
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <div className={cn("flex items-center border font-mono text-xs", errors.length ? "border-destructive" : "border-border focus-within:border-primary")}>
        {prefix && <span className="pl-2 text-primary">{prefix}</span>}
        <input
          value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} spellCheck={false} aria-label={`${row.name} query`}
          onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") setDraft(row.query); }}
          className="w-full min-w-0 bg-transparent px-2 py-1 outline-none"
        />
        {row.kind === "persona" && <span className="pr-2 text-primary">)</span>}
      </div>
      {errors.length > 0 && <p className="mt-0.5 text-[11px] text-destructive">{errors.join(" · ")}</p>}
    </div>
  );
}

function RowMenu({ row, onAdd, onCreated, onDeleted, moveTargets, onMove, moving }: { row: Row; onAdd: (kind: "segment" | "persona") => void; onCreated: (id: string) => void; onDeleted: () => void; moveTargets: Row[]; onMove: (target: Row) => void; moving: boolean }) {
  const router = useRouter();
  const search = useBuyerSearch();
  const setDefault = useMutation(api.icps.setDefault);
  const create = useMutation(api.icps.create);
  const duplicate = useMutation(api.icps.duplicate);
  const remove = useMutation(api.icps.remove);
  const removeNode = useMutation(api.icpTree.removeNode);
  const [confirmDialog, ask] = useConfirm();
  const createAudience = useMutation(api.audiences.createFromIcp);
  // Mounted from the first time it opens: closed, the dialog may still be importing a file chosen in it.
  const [fill, setFill] = useState<boolean | null>(null);
  const run = (fn: () => Promise<unknown>, done?: string) => fn().then(() => done && void toast.success(done), (e) => void toast.error(getErrorMessage(e)));
  const del = async () => {
    const what = row.kind === "icp" ? `${row.name} and its segments and personas` : `${row.name}${row.kind === "segment" ? " and what sits under it" : ""}`;
    if (!(await ask({ title: `Delete ${what}?`, confirmLabel: "Delete", destructive: true }))) return;
    void run(async () => { await (row.kind === "icp" ? remove({ icpId: row.icp._id }) : removeNode({ nodeId: row.nodeId! })); onDeleted(); }, "Deleted.");
  };
  return (
    <>
      {confirmDialog}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" className={btn} aria-label={`${row.name} actions`}><MoreHorizontal className="size-3" /></button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {row.kind !== "persona" && (
            <>
              <DropdownMenuItem onSelect={() => onAdd("segment")}>Add a segment<span className="ml-auto pl-4 text-xs text-muted-foreground">narrower accounts</span></DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onAdd("persona")}>Add a persona<span className="ml-auto pl-4 text-xs text-muted-foreground">people to reach</span></DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {row.kind === "icp" && (
            <>
              {row.on && <DropdownMenuItem asChild><Link href={`/dashboard/accounts?icp=${row.icp._id}`}>View accounts</Link></DropdownMenuItem>}
              {row.on && <DropdownMenuItem onSelect={() => void run(async () => router.push(`/dashboard/records/contact?audience=${await createAudience({ icpId: row.icp._id })}`), "Audience created. Narrow it, then save.")}>New audience</DropdownMenuItem>}
              {row.on && search.mayRun && <DropdownMenuItem onSelect={() => setFill(true)}>Find companies and buyers</DropdownMenuItem>}
              {!row.icp.isDefault && <DropdownMenuItem onSelect={() => void run(() => setDefault({ icpId: row.icp._id }), `${row.name} is the default.`)}>Make default</DropdownMenuItem>}
              <DropdownMenuItem onSelect={() => void run(async () => onCreated(row.icp.offering === undefined
                ? await create({ name: `${row.name} (copy)`, query: row.query, pointOfView: row.pointOfView, offer: row.offer })
                : await duplicate({ icpId: row.icp._id })), "Duplicated. The copy is off until you switch it on.")}>Duplicate</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {moveTargets.map((target) => <DropdownMenuItem key={target.id} disabled={moving} onSelect={() => onMove(target)}>Move to {target.name}</DropdownMenuItem>)}
          <DropdownMenuItem onSelect={() => void del()} className="text-destructive">Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {fill !== null && <AddRecordsDialog open={fill} onOpenChange={setFill} icpId={row.icp._id} />}
    </>
  );
}

/** New ICPs: blank, read from a website, or the signup research not saved yet. */
function NewIcp({ onCreated }: { onCreated: (id: string) => void }) {
  const create = useMutation(api.icps.create);
  const derive = useAction(api.icpActions.deriveFromWebsite);
  const importResearch = useMutation(api.icps.importFromResearch);
  const research = useQuery(api.icps.list)?.research ?? null;
  const [website, setWebsite] = useState(false);
  const needsChatgpt = useQuery(api.icpSuggestions.current, website ? {} : "skip")?.needsChatgpt;
  const { pressOnly, runsOn, click, offersClaude, offersKey, loading: planLoading } = useClickPlan();
  const planNames = usePlanNames();
  const [domain, setDomain] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<Id<"icps">>, done: string) => {
    setBusy(true);
    try {
      onCreated(await fn());
      void toast.success(done);
      setWebsite(false);
      setDomain("");
    } catch (e) {
      void toast.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" className={btn} disabled={busy}>{busy ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3" />}New ICP</button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => void run(() => create({ name: "New ICP", query: "" }), "Created. It is off until you switch it on.")}>Blank</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setWebsite(true)}>From a website…</DropdownMenuItem>
          {research && <DropdownMenuItem onSelect={() => void run(() => importResearch({}), "Saved your signup research's ICP.")}>From signup research ({research.domain})</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={website} onOpenChange={setWebsite}>
        <DialogContent>
          <DialogHeader><DialogTitle>Derive an ICP from a website</DialogTitle></DialogHeader>
          {needsChatgpt && !pressOnly ? <><p className="text-sm">Canon reads the website with your {planNames}. Connect {offersClaude || offersKey ? "one" : "it"} here first.</p><ConnectPlan /></> : <><form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (domain.trim() && !planLoading) void run(async () => (await derive({ domain, ...click })).icpId, `Derived an ICP from ${domain.trim()}. It is off until you switch it on.`); }}>
            <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="acme.com" aria-label="Website" className={input} autoFocus />
            <button type="submit" disabled={busy || planLoading || !domain.trim()} className={btn}>{busy && <Loader2 className="size-3 animate-spin" />}Derive</button>
          </form>
          {pressOnly && <p className="text-xs text-muted-foreground">Runs on {runsOn}.</p>}</>}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The selected row, in a few lines: what it is, its sentence to edit, its size, and which siblings share its accounts. */
function Focus({ row, rows, counts, market, fields, canEdit, showQuery, onSelect, choices }: {
  choices: Map<Id<"canonEntities">, string>;
  row: Row; rows: Row[]; counts: IcpTreeCounts | null; market: number | null; fields: AiField[]; canEdit: boolean; showQuery: boolean; onSelect: (id: string) => void;
}) {
  const save = useRowSave();
  const names = useObjectLabels();
  const offering = row.icp.offering;
  const c = counts?.nodes.find((n) => n.id === row.id);
  const siblings = rows.filter((x) => x.parent === row.parent && x.id !== row.id);
  const shared = siblings.map((s) => [s, counts?.overlaps.find((o) => (o.a === row.id && o.b === s.id) || (o.b === row.id && o.a === s.id))?.accounts ?? 0] as const).filter(([, n]) => n > 0);
  const size = !c ? null : row.kind === "persona" ? `${c.people.toLocaleString()} people at ${c.accounts.toLocaleString()} accounts` : `${c.accounts.toLocaleString()} accounts${row.kind === "icp" && market !== null ? ` · ${approx(market)} in the market` : ""}`;
  return (
    <div className="grid gap-3">
      <div className="flex items-baseline gap-2">
        <span className="text-[11px] text-primary">{ICON[row.kind]}</span>
        <h2 className="font-display text-xl font-semibold">{row.name}</h2>
        <span className={label}>{KIND[row.kind]}</span>
        {size && <span className="ml-auto whitespace-nowrap text-xs tabular-nums text-primary">{size}</span>}
      </div>
      {row.kind === "icp" && <FindBuyers icpKey={row.icp._id} active={row.on} />}
      {row.kind === "icp" && canEdit && offering !== undefined && (choices.size > 1 || offering?.archived) && (
        <label className="grid gap-1">
          <span className={label}>{names("offering")!.label}</span>
          <select className={input} value={offering?.id ?? ""} onChange={(e) => void save(row, { offeringId: e.target.value })}>
            {!offering && <option disabled value="">None visible</option>}
            {offering?.archived && <option disabled value={offering.id}>{offering.name} (archived)</option>}
            {[...choices].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      )}
      {canEdit ? (
        <div className="border border-border p-3"><IcpSentence key={row.id} kind={row.kind} query={row.query} fields={fields} onSave={(query) => void save(row, { query })} /></div>
      ) : <IcpViewer kind={row.kind} query={row.query} />}
      {showQuery && (
        <details>
          <summary className={cn(label, "cursor-pointer")}>Query</summary>
          <div className="mt-1"><QueryCell key={row.id + row.query} row={row} canEdit={canEdit} /></div>
        </details>
      )}
      {counts && siblings.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {shared.length ? (
            <>Shares {shared.map(([s, n], i) => (
              <Fragment key={s.id}>{i ? ", " : ""}<b className="tabular-nums text-foreground">{n.toLocaleString()}</b> with <button type="button" onClick={() => onSelect(s.id)} className="underline underline-offset-2 hover:text-foreground">{s.name}</button></Fragment>
            ))}</>
          ) : `No accounts shared with ${row.kind === "icp" ? "other ICPs" : "its siblings"}.`}
        </p>
      )}
      <Message row={row} canEdit={canEdit} />
    </div>
  );
}

/** What the seller says: a point of view (ICPs and segments), an offer (ICPs and personas), a persona's role. */
function Message({ row, canEdit }: { row: Row; canEdit: boolean }) {
  const save = useRowSave();
  const fieldsFor: Array<["pointOfView" | "offer" | "role", string, string]> = [
    ...(row.kind !== "persona" ? [["pointOfView", "We believe", "What surprises them about their own problem"] as ["pointOfView", string, string]] : []),
    ...(row.kind !== "segment" ? [["offer", "First-touch offer", "One free thing a first email can send"] as ["offer", string, string]] : []),
    ...(row.kind === "persona" ? [["role", "Role", "Champion, economic buyer…"] as ["role", string, string]] : []),
  ];
  return (
    <details className="text-sm" key={row.id}>
      <summary className={cn(label, "cursor-pointer")}>Message</summary>
      <div className="mt-2 grid gap-2">
        {fieldsFor.map(([key, title, placeholder]) => (
          <label key={key} className="grid gap-1">
            <span className={label}>{title}</span>
            <textarea
              defaultValue={row[key] ?? ""} rows={key === "role" ? 1 : 2} maxLength={key === "role" ? 40 : 400} placeholder={placeholder} disabled={!canEdit}
              onBlur={(e) => { if (e.target.value !== (row[key] ?? "")) void save(row, { [key]: e.target.value }); }}
              className={cn(input, "resize-y")}
            />
          </label>
        ))}
        {row.kind !== "icp" && <p className="text-[11px] text-muted-foreground">Deal drafts still read the ICP&apos;s point of view and offer.</p>}
      </div>
    </details>
  );
}
