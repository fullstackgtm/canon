"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import type { ViewerClient } from "@/lib/viewer-session";
import { installCanonModule } from "@/lib/module-operations";
import { moduleViewerState } from "@/lib/module-viewer-state";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ArrowUpCircle, ChevronRight, Trash2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { TryOnYourData } from "./try-on-your-data";

type Preview = FunctionReturnType<typeof api.modules.previewInstall>;
type InstalledView = NonNullable<FunctionReturnType<typeof api.modules.installed>>;
type Installed = InstalledView["modules"][number];
type InstalledProps = { onInstall: (source: string) => void; onBrowse: () => void };
type Example = NonNullable<FunctionReturnType<typeof api.modules.examples>>["examples"][number];
type Readiness = FunctionReturnType<typeof api.modules.readiness>["modules"][string];

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/90");
const heading = "text-xs font-medium text-muted-foreground";
const tag = "inline-flex items-center border border-border px-1.5 py-0.5 text-xs font-medium text-muted-foreground";
type NavEntry = { section: string; label: string; href: string };
const navEntries = (m: { nav: NavEntry | null; links: readonly NavEntry[] }): NavEntry[] => [...m.links, ...(m.nav ? [m.nav] : [])];

/** Where a module came from, and the newer build Canon ships when it has one. */
export function moduleStatus(m: Pick<Installed, "moduleId" | "source"> & { availableUpdate?: { version: string; source: string } | null }, examples: readonly Example[]) {
  const ex = examples.find((x) => x.moduleId === m.moduleId);
  const fromCanon = m.source.startsWith("canon:");
  return { fromCanon, update: m.availableUpdate ?? (fromCanon && ex?.installed && !ex.installed.current ? { version: ex.version, source: ex.source } : null) };
}
/** What a module reads, by the name its manifest gives it. */
const READS: Record<string, string> = { deals: "Deals", users: "Members", teams: "Teams", companies: "Companies", people: "People", activities: "Activities", observations: "Email, LinkedIn and room touches", audiences: "Audiences", offerings: "Offerings", calls: "Calls and meetings", proposals: "Its own proposals", runs: "Run history", research: "Hosted research fields", records: "Records it reports on", me: "Your own world", "facts.deals": "Deal facts, with their sources and evidence", "facts.companies": "Company facts, with their sources and evidence", "facts.people": "People facts, with their sources and evidence" };
/** The single fields a name alone doesn't explain, inside a sentence. */
const READ_FIELDS: Record<string, string> = { "people.suppression": "who asked not to be contacted", "senders.status": "whether each person’s mailbox is linked" };
/** What an update newly reads (kernel/upgrade.ts newReads) in plain words, one line for each thing read. */
export function newReadLines(newReads: readonly string[], needs: Preview["needs"]): string[] {
  const fields = new Map<string, string[]>(), rest: string[] = [];
  for (const read of newReads) {
    const at = read.lastIndexOf("."), object = read.slice(0, at), need = needs?.find((n) => read === `needs ${n.name}`);
    if (READ_FIELDS[read]) rest.push(READ_FIELDS[read]);
    else if (need) rest.push(`${need.label.toLowerCase()}, from other modules`);
    else if (READS[object]) fields.set(object, [...(fields.get(object) ?? []), read.slice(at + 1)]);
    else rest.push(read);
  }
  return [...rest, ...[...fields].map(([object, names]) => `${READS[object].toLowerCase()}: ${names.map((n) => n.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()).join(", ")}`)];
}
/** What `reads.records` grants: the Canon objects a module reports on, each as the reading person's role shows it. */
const recordGrants = (names: readonly string[]) =>
  `${names.includes("*") ? "every record type, custom objects too" : names.join(", ")}, with every field and related record each person's role shows them`;

/**
 * The workspace's modules (docs/modules.md), one row each: on or off, version, source and a newer build, with one
 * action. Its details hold its commit, background work, an upgrade in progress, and turning it off or uninstalling.
 */
export function InstalledModules(props: InstalledProps) {
  const view = useQuery(api.modules.installed);
  const { me } = useViewerSnapshot();
  if (!view) return <div className="h-14 animate-pulse border border-border bg-muted/40" />;
  return (
    <div className="space-y-3">
      {view.canEdit && <ModuleDrafts key={`${me.orgId}:${me._id}`} />}
      <ModuleList key={`${me.orgId}:${me._id}:${view.canEdit}`} view={view} {...props} />
    </div>
  );
}

type Drafts = FunctionReturnType<typeof api.moduleDrafts.list>;
/**
 * Modules made in this workspace and not published (docs/modules.md, "Make a module over /mcp"): what an agent saved,
 * for a person to review and publish. A build already installed isn't listed.
 */
function ModuleDrafts() {
  const session = useViewerSession();
  const view = useQuery(api.moduleDrafts.list);
  const [open, setOpen] = useState<Drafts["drafts"][number] | null>(null);
  const [busy, setBusy] = useState(false);
  const drafts = view?.drafts.filter((d) => !d.published) ?? [];
  if (!view || (!drafts.length && !open)) return null;
  async function discard(d: Drafts["drafts"][number]) {
    if (!session.isActive() || busy) return;
    setBusy(true);
    try {
      await session.run((client) => client.mutation(api.moduleDrafts.discard, { draft: d.draft, savedAt: d.savedAt }), () => { void viewerToast(session).success(`${d.title} draft discarded`); }, (e) => { void viewerToast(session).error(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }
  return (
    <>
      <ul className="divide-y divide-border border border-border bg-card" aria-label="Module drafts">
        {drafts.map((d) => (
          <li key={d.draft} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <div>
              <p><span className="font-medium">{d.title}</span> <span className={cn(tag, "border-warning text-warning")}>Draft</span> <span className={tag}>v{d.version}</span></p>
              <p className="text-xs text-muted-foreground">Saved {new Date(d.savedAt).toLocaleString()} by {d.byAgent ? `an agent for ${d.savedBy ?? "a member"}` : d.savedBy ?? "a member"}. Nobody uses it until you publish it.</p>
              {!view.runs && <p className="text-xs text-muted-foreground">This Canon doesn&apos;t publish modules made in a workspace. Its operator can allow it.</p>}
            </div>
            <span className="flex gap-1.5">
              <button type="button" className={btn} disabled={busy} onClick={() => void discard(d)}>Discard</button>
              <button type="button" className={primary} disabled={busy} onClick={() => setOpen(d)}>Review</button>
            </span>
          </li>
        ))}
      </ul>
      {open && <InstallModuleSheet key={open.draft} initial="" draft={{ id: open.draft, title: open.title, publishes: view.runs && view.canPublish }} onClose={() => setOpen(null)} />}
    </>
  );
}

function ModuleList({ view, onInstall, onBrowse }: InstalledProps & { view: InstalledView }) {
  const catalog = useQuery(api.modules.examples);
  const session = useViewerSession();
  const grants = useQuery(api.moduleGrants.list);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useLayoutEffect(() => () => { pending.current = false; }, []);

  async function run(change: (client: ViewerClient) => Promise<unknown>, done: string) {
    if (pending.current || !view.canEdit || !session.isActive()) return;
    pending.current = true;
    setBusy(true);
    try {
      await session.run(change, () => {
        if (pending.current) void viewerToast(session).success(done);
      }, (error) => {
        if (!pending.current) return;
        const message = getErrorMessage(error);
        void viewerToast(session).error(message.includes("Module activity publication is retaining this source.")
          ? "This module is still updating. Try again in a moment."
          : message);
      });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const toggle = (m: Installed) => void run((client) => client.mutation(api.modules.setEnabled, { moduleId: m.moduleId, enabled: !m.enabled }), m.enabled ? `${m.title} turned off` : `${m.title} turned on`);

  if (!view.modules.length) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 border border-dashed border-border px-4 py-4 text-sm text-muted-foreground">
        No modules installed.
        <button type="button" className={btn} onClick={onBrowse}>Browse modules</button>
      </div>
    );
  }
  return (
    <div className="space-y-3">
    <InterfaceSources canEdit={view.canEdit} busy={busy} onChoose={(name, moduleId, done) => void run((client) => client.mutation(api.modules.chooseProvider, { interface: name, moduleId }), done)} />
    <ul className="divide-y divide-border border border-border bg-card">
      {view.modules.map((m) => (
        <ModuleRow key={m.moduleId} m={m} status={moduleStatus(m, catalog?.examples ?? [])} canEdit={view.canEdit} busy={busy} onInstall={onInstall} onToggle={() => toggle(m)}
          grants={grants?.modules.filter((g) => g.moduleId === m.moduleId).map((g) => <GrantsLine key={g.moduleId} moduleId={g.moduleId} operations={g.operations} canManage={grants.canManage} signingReady={grants.signingReady} maxDays={grants.maxDays} />)}
          onCancelUpgrade={() => void run((client) => client.mutation(api.modules.cancelUpgrade, { moduleId: m.moduleId }), "Update cancelled")}
          onUninstall={() => void run((client) => client.mutation(api.modules.uninstall, { moduleId: m.moduleId }), `${m.title} uninstalled`)} />
      ))}
    </ul>
    </div>
  );
}

const SOURCE_PROBLEM = { not_installed: "isn't installed", off: "is turned off", not_provided: "no longer provides this" } as const;
/**
 * Which module serves each shared interface an installed module reads (docs/modules.md, "Shared interfaces"). Shown
 * only when there is something to choose: more than one source, or a choice someone made.
 */
function InterfaceSources({ canEdit, busy, onChoose }: { canEdit: boolean; busy: boolean; onChoose: (name: string, moduleId: string | null, done: string) => void }) {
  const rows = useQuery(api.modules.interfaces)?.filter((r) => r.providers.length > 1 || r.chosen !== null) ?? [];
  if (!rows.length) return null;
  return (
    <ul className="divide-y divide-border border border-border bg-card">
      {rows.map((r) => {
        const title = (id: string | null) => r.providers.find((p) => p.moduleId === id)?.title ?? id;
        return (
          <li key={r.name} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <div>
              <p className="font-medium">Where {r.label.toLowerCase()} come from</p>
              <p className="text-xs text-muted-foreground">Read by {r.readers.join(", ")}.</p>
              {r.chosen !== null && r.missing && <p role="alert" className="text-xs text-destructive">{title(r.chosen)} {SOURCE_PROBLEM[r.missing]}, so nothing is read. {r.missing === "off" ? "Turn it on or choose another source." : "Choose another source."}</p>}
            </div>
            <select aria-label={`Where ${r.label.toLowerCase()} come from`} className="border border-border bg-background px-2 py-1 text-xs disabled:opacity-50" disabled={!canEdit || busy} value={r.chosen ?? ""}
              onChange={(e) => onChoose(r.name, e.target.value || null, e.target.value ? `${r.label} now come from ${title(e.target.value)}` : `${r.label} now come from the first module installed that is on`)}>
              <option value="">Automatic{r.chosen === null && r.served ? `: ${title(r.served)}` : ""}</option>
              {r.chosen !== null && !r.providers.some((p) => p.moduleId === r.chosen) && <option value={r.chosen}>{r.chosen}</option>}
              {r.providers.map((p) => <option key={p.moduleId} value={p.moduleId}>{p.title}{p.on ? "" : " (off)"}</option>)}
            </select>
          </li>
        );
      })}
    </ul>
  );
}

function PendingChanges({ id, retrying }: { id: string; retrying: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 15_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <p id={id} role="status" className="px-4 pb-2 text-xs text-muted-foreground">
      {retrying ? "Background updates are delayed. Canon will retry them automatically."
        : slow ? "Module changes are taking longer than usual. You can leave and check back later."
        : "Finishing module changes…"}
    </p>
  );
}

function ModuleRow({ m, status: { fromCanon, update }, canEdit, busy, grants, onInstall, onToggle, onCancelUpgrade, onUninstall }: {
  m: Installed; status: ReturnType<typeof moduleStatus>; canEdit: boolean; busy: boolean; grants: ReactNode;
  onInstall: (source: string) => void; onToggle: () => void; onCancelUpgrade: () => void; onUninstall: () => void;
}) {
  const [open, setOpen] = useState(false);
  const statusId = useId();
  const toggle = { disabled: busy || m.toggleBlocked, "aria-describedby": m.toggleBlocked ? statusId : undefined, onClick: onToggle };
  const imports = m.imports ?? [];
  const attention = imports.some((i) => i.error) || m.upgrade?.error || m.jobs?.feedError || m.jobs?.runnerPaused || m.jobs?.feeds?.some((f) => f.error) || (m.jobs?.failed.length ?? 0) > 0;
  return (
    <li>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
        <button type="button" aria-expanded={open} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-left" onClick={() => setOpen(!open)}>
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <span className="text-sm font-medium">{m.title}</span>
          <span className={cn(tag, m.enabled && "border-primary text-primary")}>{m.enabled ? "On" : "Off"}</span>
          <span className={tag}>v{m.version}</span>
          <span className={cn(tag, m.development && "border-warning text-warning")}>{m.development ? "Development install" : m.madeHere ? "Made here" : fromCanon ? "Canon" : "GitHub"}</span>
          <span className="text-xs text-muted-foreground">{navEntries(m)[0]?.section} · {m.pages} {m.pages === 1 ? "page" : "pages"}</span>
          {update && <span className={cn(tag, "border-warning text-warning")}>v{update.version} available</span>}
          {m.upgrade && !m.upgrade.error && <span className={cn(tag, "border-warning text-warning")}>Updating</span>}
          {attention && <span className={cn(tag, "border-destructive text-destructive")}>Needs attention</span>}
        </button>
        <span className="flex shrink-0 items-center gap-2">
          {update && canEdit && !m.upgrade
            ? <button type="button" className={primary} disabled={busy} onClick={() => onInstall(update.source)}>Update</button>
            : m.enabled
              ? <Link className={primary} href={navEntries(m)[0]?.href ?? "/dashboard"}>Open</Link>
              : canEdit && <button type="button" className={primary} {...toggle}>Turn on</button>}
        </span>
      </div>
      {canEdit && m.toggleBlocked && <PendingChanges id={statusId} retrying={m.jobs?.activityPublication?.state === "failed"} />}
      {m.autoUpgrade && m.autoUpgrade.newReads.length > 0 && (
        <p className="px-4 pb-2 text-xs text-muted-foreground" role="status">
          Upgraded to v{m.autoUpgrade.version}; now also reads: {m.autoUpgrade.newReads.join(", ")}
        </p>
      )}
      {imports.map((i) => (
        <p key={i.name} className={cn("px-4 pb-2 text-xs", i.error ? "text-destructive" : "text-muted-foreground")} role="status">
          {i.label}: {i.error ? `Stopped. ${i.error}` : i.done ? "Imported" : "Importing"}
        </p>
      ))}
      {open && (
        <div className="space-y-2 border-t border-border px-4 py-3 sm:pl-9">
          <p className="max-w-[72ch] text-sm text-muted-foreground">{m.description}</p>
          <p className="break-all font-mono text-[11px] text-muted-foreground">{m.moduleId} · by {m.author} · {m.source} · {m.sha.slice(0, 12)}</p>
          {m.jobs && <JobsLine jobs={m.jobs} />}
          {grants}
          {m.upgrade && (
            <p className={cn("text-xs", m.upgrade.error ? "text-destructive" : "text-muted-foreground")} role="status">
              {upgradeLine(m.version, m.upgrade)}
              {canEdit && m.upgrade.phase !== "cutover" && <button type="button" className="ml-2 underline" disabled={busy} onClick={onCancelUpgrade}>Cancel update</button>}
            </p>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2 pt-1">
              <button type="button" role="switch" aria-checked={m.enabled} aria-label={`${m.title} on`} className={btn} {...toggle}>{m.enabled ? "Turn off" : "Turn on"}</button>
              {(!m.upgrade || m.upgrade.error) && !m.development && !m.madeHere && (
                <button type="button" className={btn} disabled={busy} onClick={() => onInstall(update?.source ?? m.source)}><ArrowUpCircle className="h-3.5 w-3.5" />{m.upgrade ? "Try again" : "Check for updates"}</button>
              )}
              <button type="button" className={btn} disabled={busy || m.enabled} title={m.enabled ? "Turn it off first" : undefined} onClick={onUninstall}><Trash2 className="h-3.5 w-3.5" />Uninstall</button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The modules Canon ships (docs/modules.md, "Modules Canon ships"), to browse: installed in one click with no
 * GitHub, and upgraded on the install screen once Canon ships a newer build.
 */
export function CanonModules({ onUpgrade, builtIn }: { onUpgrade: (source: string) => void; builtIn?: (stage: StageId) => ReactNode }) {
  const view = useQuery(api.modules.examples);
  const session = useViewerSession();
  const state = moduleViewerState(session);
  const [busy, setBusy] = useState<string | null>(null);
  // Stages start collapsed: defer the workspace-wide readiness count until someone opens a stage, and reuse a recent
  // answer across tab switches so opening Customization doesn't fire dozens of aggregates before any tile is shown.
  const [expanded, setExpanded] = useState(false);
  const [answer, setReadiness] = useState<{ key: string; modules: Record<string, Readiness> | null }>();
  const installedKey = view ? `${view.orgId}:${view.examples.map((x) => (x.installed ? `${x.slug}@${x.installed.version}` : "")).join(",")}` : undefined;
  useEffect(() => {
    if (!expanded || installedKey === undefined) return;
    let live = true;
    void state.loadReadiness(installedKey, (modules) => {
      if (live) setReadiness({ key: installedKey, modules });
    }, () => { if (live) setReadiness({ key: installedKey, modules: null }); });
    return () => { live = false; };
  }, [expanded, installedKey, state]);
  const readiness = answer && answer.key === installedKey ? answer.modules : undefined;
  if (!view) return <div className="h-40 animate-pulse border border-border bg-muted/40" />;

  async function installNow(source: string) {
    if (!session.isActive() || busy !== null) return;
    setBusy(source);
    try {
      await installCanonModule(session, source, (out) => {
        if (out.kind === "upgrade") onUpgrade(out.source);
        else void viewerToast(session).success(`${out.title} installed. Turn it on to add it to the nav.`);
      }, (e) => { void viewerToast(session).error(getErrorMessage(e)); });
    } finally { setBusy(null); }
  }

  // Heaviest first, so the dense grid packs the large and medium tiles above the small ones.
  const examples = [...view.examples].sort((a, b) => SIZE_ORDER[a.heft.size] - SIZE_ORDER[b.heft.size] || b.heft.pages - a.heft.pages);
  // Early funnel first; each stage starts collapsed, with how many modules it holds.
  return (
    <div className="space-y-2">
      {STAGES.map((stage) => {
        const count = examples.filter((x) => asStage(x.stage) === stage.id).length;
        return (
          <details key={stage.id} className="group/stage border border-border bg-card" data-testid={`stage-${stage.id}`} onToggle={(e) => { if (e.currentTarget.open && !expanded) setExpanded(true); }}>
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open/stage:rotate-90" />
              <span className="text-sm font-semibold">{stage.title}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{plural(count, "module")}</span>
              <span className="hidden text-xs text-muted-foreground sm:inline">· {stage.note}</span>
            </summary>
            <ul className="grid grid-flow-row-dense grid-cols-2 gap-3 border-t border-border p-3 md:grid-cols-4">
              {examples.filter((x) => asStage(x.stage) === stage.id).map((x) => (
                <ModuleTile key={x.slug} x={x} ready={readiness === undefined ? undefined : readiness?.[x.slug] ?? null}>
                  {!x.installed && view.canEdit && (
                    <button type="button" className={primary} disabled={busy !== null} onClick={() => void installNow(x.source)}>{busy === x.source ? "Installing…" : "Install"}</button>
                  )}
                  {x.installed && !x.installed.fromCanon && <span className={tag} title="Uninstall the GitHub copy (its data stays), then install Canon's build here.">Installed from GitHub</span>}
                  {x.installed?.fromCanon && x.installed.current && <span className={cn(tag, "border-primary text-primary")}>Installed</span>}
                  {x.installed?.fromCanon && !x.installed.current && view.canEdit && (
                    <button type="button" className={primary} onClick={() => onUpgrade(x.source)}><ArrowUpCircle className="h-3.5 w-3.5" />Update to v{x.version}</button>
                  )}
                </ModuleTile>
              ))}
              {builtIn?.(stage.id)}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

/**
 * Browse groups Canon's modules and built-in pages by where they sit in the sales lifecycle, early funnel first.
 * Anything without a known stage falls under "Across the funnel".
 */
export const STAGES = [
  { id: "plan", title: "Plan and target", note: "Who to sell to, how big the market is, and what the team aims for." },
  { id: "prospect", title: "Prospect and engage", note: "Reaching people: inbound, outbound, ads, calls and visits." },
  { id: "deals", title: "Work deals", note: "Meetings, deal rooms, rep prep and the forecast." },
  { id: "close", title: "Close and pay", note: "Why deals were won or lost, and what reps earn." },
  { id: "customers", title: "Customers", note: "After the sale: health, renewals and expansion." },
  { id: "across", title: "Across the funnel", note: "Agents, fields, reports and admin that serve every stage." },
] as const;
export type StageId = (typeof STAGES)[number]["id"];

/** Canon's own pages; each module's stage comes from its browse.json, through api.modules.examples. */
const PAGE_STAGE: Record<string, StageId> = { icps: "plan", audiences: "prospect", linkedin: "prospect" };
export const pageStage = (pageId: string): StageId => PAGE_STAGE[pageId] ?? "across";
export const asStage = (stage: string): StageId => (STAGES.some((s) => s.id === stage) ? stage as StageId : "across");

const SIZE_ORDER = { large: 0, medium: 1, small: 2 } as const;
/** A nav section's colour, on the tile's top edge and its page ticks. */
export const SECTION_TONE: Record<string, string> = { CRM: "border-t-chart-1 text-chart-1", Activity: "border-t-chart-2 text-chart-2", Work: "border-t-chart-3 text-chart-3" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One module in the Browse grid, sized by how much it adds (convex/lib/modules/heft.ts): a tick per page, then its
 * data stores and automations, the Canon pages it adds to, and on the largest tile the names of its pages.
 */
function ModuleTile({ x, ready, children }: { x: Example; ready: Readiness | null | undefined; children: ReactNode }) {
  const h = x.heft;
  const large = h.size === "large";
  const tone = SECTION_TONE[x.nav?.section ?? ""] ?? "border-t-chart-4 text-chart-4";
  const facts = [plural(h.pages, "page"), h.stores > 0 && plural(h.stores, "data store"), h.automations > 0 && plural(h.automations, "automation")].filter(Boolean);
  const shownPages = h.pageNames.slice(0, 14);
  return (
    <li className={cn("flex min-w-0 flex-col gap-2 border border-t-2 border-border bg-card p-4", tone, large ? "col-span-2 row-span-2" : h.size === "medium" ? "col-span-2" : "col-span-1")}>
      <div className="flex items-start justify-between gap-2">
        <span className={cn("min-w-0 font-semibold text-foreground", large ? "font-display text-lg" : "text-sm")}>
          {x.title}{x.catalog === "beta" && <span className={cn(tag, "ml-2 align-middle")}>Beta</span>}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">v{x.version}</span>
      </div>
      <p className="text-xs text-muted-foreground">
        {navEntries(x).map((n) => `${n.section} › ${n.label}`).join(", ")}{h.ai ? " · uses AI" : ""}{h.sends ? " · sends as you" : ""}{x.default ? " · on in every workspace" : ""}
      </p>
      <div className="flex flex-wrap gap-0.5" aria-hidden="true" title={plural(h.pages, "page")}>
        {Array.from({ length: h.pages }, (_, i) => <span key={i} className="h-2 w-1.5 bg-current opacity-80" />)}
      </div>
      <p className="text-xs text-foreground">{facts.join(" · ")}</p>
      {h.surfaces.length > 0 && h.size !== "small" && <p className="text-xs text-muted-foreground">Adds to {h.surfaces.join(", ")}</p>}
      <p className={cn("text-xs leading-5 text-muted-foreground", large ? "line-clamp-4" : "line-clamp-2")} title={x.description}>{x.description}</p>
      {large && shownPages.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {shownPages.map((p) => <span key={p} className={tag}>{p}</span>)}
          {h.pageNames.length > shownPages.length && <span className="self-center text-xs text-muted-foreground">+{h.pageNames.length - shownPages.length} more</span>}
        </div>
      )}
      {large && <p className="text-xs text-muted-foreground">{plural(h.actions, "action")} people can take{h.exports > 0 ? ` · ${plural(h.exports, "export")}` : ""}</p>}
      <div className="mt-auto space-y-2 pt-1">
        {ready === undefined ? <div className="h-1.5 animate-pulse bg-muted" /> : ready && <ReadinessLine ready={ready} />}
        <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>
      </div>
    </li>
  );
}

const readyTone = (score: number) => (score >= 0.8 ? "bg-primary text-primary" : score >= 0.4 ? "bg-warning text-warning" : "bg-destructive text-destructive");
const humanField = (field: string) => field.replace(/Id$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

/** How much of what a module reads this workspace has (convex/lib/modules/readiness.ts): a bar, its blocker, and each check. */
function ReadinessLine({ ready }: { ready: Readiness }) {
  const tone = readyTone(ready.score);
  const [bar, text] = tone.split(" ");
  return (
    <details className="group text-xs">
      <summary className="cursor-pointer list-none space-y-1 [&::-webkit-details-marker]:hidden">
        <div className="h-1.5 bg-muted" role="meter" aria-label="Ready on your data" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ready.score * 100)}>
          <div className={cn("h-full", bar)} style={{ width: `${Math.max(ready.score * 100, 3)}%` }} />
        </div>
        <span className={cn("flex items-center gap-1", text)}>
          <ChevronRight className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90" />
          {ready.blocker ?? "Works on your data now"}
        </span>
      </summary>
      <ul className="mt-1.5 space-y-1 text-muted-foreground">
        {ready.rows.map((r) => (
          <li key={`${r.kind}:${r.source}`} className="flex gap-1.5">
            <span className={cn("w-3 shrink-0 font-semibold", r.ok ? "text-primary" : r.count > 0 ? "text-warning" : "text-destructive")} aria-hidden="true">{r.ok ? "✓" : r.count > 0 ? "!" : "✕"}</span>
            <span className="min-w-0">
              <span className="text-foreground">{r.label}</span>{" · "}
              {r.kind === "module" ? (r.ok ? "installed and on" : "not on")
                : r.kind === "feed" ? (r.ok ? "receiving events" : "no events yet")
                : r.count === 0 ? "none yet"
                : r.field && r.filled !== undefined && r.filled < 1 ? `${(r.fieldLabel ?? humanField(r.field)).toLowerCase()} on ${Math.round(r.filled * 100)}%`
                : "present"}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

type Upgrade = NonNullable<NonNullable<FunctionReturnType<typeof api.modules.installed>>["modules"][number]["upgrade"]>;

/** How far a module's upgrade is, or the doc that stopped it (docs/modules.md, "Upgrades and migrations"). */
function upgradeLine(serving: string, u: Upgrade): string {
  if (u.error) return `The update to v${u.version} stopped: ${u.error} v${serving} works as before.`;
  const step = `step ${Math.min(u.step + 1, u.steps)} of ${u.steps}${u.collection ? `, ${u.collection}` : ""}`;
  if (u.phase === "cutover") return `Updating to v${u.version}: putting its migrated data in place (${step}). The module opens again in a moment.`;
  if (u.phase === "migrate") return `Updating to v${u.version}: migrating its data (${u.done} docs, ${step}). v${serving} serves, read only, until it is done.`;
  return `Updating to v${u.version}: rebuilding its data (${u.done} docs, ${step}). v${serving} serves until it is done.`;
}

type Jobs = NonNullable<NonNullable<FunctionReturnType<typeof api.modules.installed>>["modules"][number]["jobs"]>;

/** A module's background work (docs/modules.md, "Jobs, watches and schedules"): keys waiting, running, failing, and its deal feed. */
function JobsLine({ jobs: j }: { jobs: Jobs }) {
  const parts = [
    j.waiting || j.running ? `${j.waiting} waiting, ${j.running} running` : "nothing waiting",
    ...(j.retrying ? [`${j.retrying} retrying`] : []),
    j.lastRunAt ? `last run ${new Date(j.lastRunAt).toLocaleString()}` : "not run yet",
    ...(j.feedBehind === null ? [] : [j.feedBehind === 0 ? "deal feed current" : `deal feed ${j.feedBehind} ${j.feedBehind === 1 ? "entry" : "entries"} behind`]),
  ];
  return (
    <div className="space-y-0.5 text-xs" role="status">
      <p className="text-muted-foreground">Background work: {parts.join(" · ")}</p>
      {(j.feeds ?? []).map((f) => <p key={f.name} className={f.error ? "text-destructive" : "text-muted-foreground"}>{f.name} · {f.behind} behind{f.backfill ? " · backfill pending" : ""}{f.error ? ` · ${f.error}` : ""}</p>)}
      {j.feedError && <p className="text-destructive">The deal feed stopped: {j.feedError}</p>}
      {j.runnerPaused && <p className="text-destructive">{j.runnerPaused}</p>}
      {j.failed.map((f) => <p key={`${f.job}:${f.key}`} className="text-destructive">{f.job} {f.key} stopped after {f.attempts} tries: {f.error}</p>)}
    </div>
  );
}

type Grants = NonNullable<FunctionReturnType<typeof api.moduleGrants.list>>["modules"][number]["operations"];

/**
 * A module's standing grants (docs/modules.md, "Standing grants"): what an admin lets it do without asking, until when,
 * and how much of it ran today. An admin allows it for the longest a grant lasts, or revokes it.
 */
function GrantsLine({ moduleId, operations, canManage, signingReady, maxDays }: { moduleId: string; operations: Grants; canManage: boolean; signingReady: boolean; maxDays: number }) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  async function run(change: (client: ViewerClient) => Promise<unknown>, done: string) {
    if (!session.isActive() || !canManage || !signingReady || busy) return;
    setBusy(true);
    try {
      await session.run(change, () => { void viewerToast(session).success(done); }, (e) => { void viewerToast(session).error(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }
  return (
    <div className="space-y-0.5 text-xs">
      {operations.map((o) => {
        const live = o.grants.find((g) => g.state === "live");
        const last = live ?? o.grants[0];
        return (
          <p key={o.operation} className="text-muted-foreground">
            <span className="font-medium text-foreground">{o.grantable}</span>
            {live ? <>: without asking, allowed by {live.createdBy ?? "an admin"} until {new Date(live.expiresAt).toLocaleDateString()} ({live.usedToday} today{live.maxPerDay ? ` of ${live.maxPerDay}` : ""})</>
              : <>: each time on Patch plans{last ? ` (last grant ${last.stateLabel.toLowerCase()})` : ""}</>}
            {canManage && !signingReady && <span className="ml-2">Grants can&apos;t be signed on this deployment yet: its encryption key isn&apos;t configured.</span>}
            {canManage && signingReady && (live
              ? <button type="button" className="ml-2 underline" disabled={busy} onClick={() => void run((client) => client.mutation(api.moduleGrants.revoke, { grantId: live.id }), "Grant revoked")}>Revoke</button>
              : <button type="button" className="ml-2 underline" disabled={busy} onClick={() => void run((client) => client.mutation(api.moduleGrants.create, { moduleId, operation: o.operation, days: maxDays }), `Allowed for ${maxDays} days`)}>Allow without asking for {maxDays} days</button>)}
          </p>
        );
      })}
    </div>
  );
}

/**
 * Preview a module at the commit its source names now, then install it pinned to that commit. Over an installed
 * version it upgrades in place: what it newly reads needs approving here, and a collection it removes with its docs
 * needs ticking.
 */
type DraftToPublish = { id: Id<"moduleDrafts">; title: string; publishes: boolean };
export function InstallModuleSheet({ initial, development = false, draft, onClose }: { initial: string; development?: boolean; draft?: DraftToPublish; onClose: () => void }) {
  const session = useViewerSession();
  const [source, setSource] = useState(initial);
  const [drop, setDrop] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview & { code?: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A development install's files, read from the admin's own machine.
  const [files, setFiles] = useState<{ manifest?: string; bundle?: string }>({});
  const selections = useRef({ manifest: 0, bundle: 0 });
  const [reading, setReading] = useState({ manifest: false, bundle: false });
  const readingFiles = reading.manifest || reading.bundle;
  function selectFile(field: "manifest" | "bundle", file?: File) {
    if (!session.isActive() || busy) return;
    const request = ++selections.current[field];
    setPreview(null); setDrop([]); setError(null);
    setFiles((old) => ({ ...old, [field]: undefined }));
    setReading((old) => ({ ...old, [field]: !!file }));
    if (!file) return;
    void session.run((client) => client.step(() => file.text()), (text) => {
      if (request === selections.current[field]) setFiles((old) => ({ ...old, [field]: text }));
    }, (e) => {
      if (request === selections.current[field]) setError(getErrorMessage(e));
    }).finally(() => {
      if (request === selections.current[field]) setReading((old) => ({ ...old, [field]: false }));
    });
  }
  const imports = preview?.imports ?? [];
  // One of Canon's own modules (canon:<slug>, from Browse or an Update button) isn't a GitHub install to the person.
  const canon = source.trim().startsWith("canon:");

  async function onPreview() {
    if (!session.isActive() || busy || readingFiles) return;
    setBusy(true); setError(null); setPreview(null); setDrop([]);
    try {
      await session.run((client) => draft ? client.action(api.moduleDrafts.preview, { draft: draft.id }) : development
        ? client.action(api.modules.previewDevelopment, { manifest: files.manifest ?? "", ...(files.bundle ? { bundle: files.bundle } : {}) })
        : client.action(api.modules.previewInstall, { source }),
      (next) => { setPreview(next); }, (e) => { setError(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }
  // A draft or one of Canon's own modules leaves nothing to choose, so the sheet opens on what installing it does.
  const chosen = Boolean(draft) || initial.startsWith("canon:");
  const openChosen = useEffectEvent(() => { if (chosen) void onPreview(); });
  useEffect(() => { openChosen(); }, []);
  async function onInstall(p: Preview) {
    if (!session.isActive() || busy || readingFiles || p !== preview) return;
    setBusy(true);
    try {
      const consent = p.upgrade ? { approveReads: p.upgrade.newReads.length > 0, drop } : {};
      await session.run((client) => draft
        ? client.action(api.moduleDrafts.publish, { draft: draft.id, hash: p.manifestHash, over: p.over, ...consent }) : development
        ? client.action(api.modules.installDevelopment, { manifest: files.manifest ?? "", ...(files.bundle ? { bundle: files.bundle } : {}), manifestHash: p.manifestHash, ...consent })
        : client.action(api.modules.install, { source: p.source, sha: p.pinned.sha, manifestHash: p.manifestHash, ...consent }),
      (out) => {
        void viewerToast(session).success(!p.upgrade ? `${p.title} installed. Turn it on to add it to the nav.` : out.status === "upgrading" ? `${p.title} is updating to v${p.version}. It keeps working meanwhile.` : `${p.title} updated to v${p.version}.`);
        onClose();
      }, (e) => { void viewerToast(session).error(getErrorMessage(e)); });
    } finally { setBusy(false); }
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl">
        <div className="border-b border-border p-4 pr-10">
          <SheetTitle className="text-base">{draft ? `Publish ${draft.title}` : development ? "Install a module you're building" : preview?.upgrade ? `Update ${preview.title}` : canon ? "Install a Canon module" : "Install a module from GitHub"}</SheetTitle>
          <SheetDescription className="text-xs">{draft
            ? "A module made in this workspace. Read what it reads, stores and lets agents do before you publish it."
            : development
            ? "module.json and the bundle npx canon-module-kit build wrote. It installs as a development install, not a release; choose new files after each build to upgrade it in place."
            : canon ? (preview?.upgrade ? "What the new version brings, and what it changes." : "A module Canon ships. Read what it adds, then install it.")
            : "A repo, or a directory in one, holding module.json. Pinned to the commit its tag or branch names now."}</SheetDescription>
        </div>
        <div className="flex-1 space-y-6 p-4">
          {chosen ? (busy && !preview && <p className="text-xs text-muted-foreground" role="status">{draft ? "Checking the draft…" : "Checking what it changes…"}</p>) : development ? (
            <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void onPreview(); }}>
              <label className="block text-xs">module.json <input type="file" accept=".json,application/json" className="mt-1 block text-xs" aria-label="module.json"
                disabled={busy} onChange={(e) => selectFile("manifest", e.target.files?.[0])} /></label>
              <label className="block text-xs">Bundle (dist/module.js), for a module with server code <input type="file" accept=".js,.mjs,text/javascript" className="mt-1 block text-xs" aria-label="Bundle"
                disabled={busy} onChange={(e) => selectFile("bundle", e.target.files?.[0])} /></label>
              <button type="submit" className={btn} disabled={busy || readingFiles || !files.manifest}>{busy && !preview ? "Reading…" : "Preview"}</button>
            </form>
          ) : (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void onPreview(); }}>
              <input className="w-full border border-border bg-background px-2 py-1 font-mono text-xs" placeholder="github:owner/repo/path@v1.0.0" value={source} disabled={busy} onChange={(e) => { setSource(e.target.value); setPreview(null); setDrop([]); }} aria-label="Module source" spellCheck={false} />
              <button type="submit" className={btn} disabled={busy || !source.trim()}>{busy && !preview ? "Reading…" : "Preview"}</button>
            </form>
          )}
          {error && <p className="text-xs text-destructive" role="alert">{error}{chosen && <button type="button" className={cn(btn, "ml-2 text-foreground")} disabled={busy} onClick={() => void onPreview()}>Try again</button>}</p>}
          {preview && (
            <div className="space-y-4 text-sm">
              <div>
                <h3 className="text-base font-semibold">{preview.title} <span className="text-xs font-normal text-muted-foreground">v{preview.version}</span></h3>
                <p className="text-muted-foreground">{preview.description}</p>
                <p className="break-all font-mono text-[11px] text-muted-foreground">{preview.id} · by {preview.author} · {preview.source} · {preview.pinned.sha.slice(0, 12)}</p>
              </div>
              {preview.upgrade && <UpgradeSection upgrade={preview.upgrade} news={preview.news} needs={preview.needs} drop={drop} setDrop={setDrop} />}
              {preview.server && preview.over?.installed && preview.canInstall && preview.installed?.sameSource && !preview.upgrade?.sameCommit && !preview.upgrade?.running && !development && (!draft || draft.publishes) && (
                <TryOnYourData key={`${preview.manifestHash} ${preview.over.epoch}`} of={draft ? { draft: draft.id } : { source: preview.source, sha: preview.pinned.sha }} hash={preview.manifestHash} epoch={preview.over.epoch} />
              )}
              <section><h4 className={cn(heading, "mb-1")}>Nav entries</h4>{navEntries(preview).map((n) => <p key={n.href}>{n.section} · {n.label}</p>)}</section>
              <section>
                <h4 className={cn(heading, "mb-1")}>Its data</h4>
                <ul className="space-y-1">{preview.collections.map((c) => <li key={c.name}><span className="font-medium">{c.name}</span>{c.setOf ? ` (in each ${c.setOf})` : ""}: <span className="text-muted-foreground">{c.fields.join(", ")}</span></li>)}</ul>
              </section>
              {preview.reads.length > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What it reads of your workspace</h4>
                  <p className="mb-1 text-xs text-muted-foreground">Each person&apos;s use of the module reads only the records they can see. What it computes from them is stored in its data, which its own roles read.</p>
                  <ul className="space-y-1">{preview.reads.map((r) => <li key={r.object}><span className="font-medium">{READS[r.object] ?? r.object}</span>: <span className="text-muted-foreground">{r.object === "records" ? recordGrants(r.fields) : r.object === "me" ? "your LinkedIn profile and posts, and metadata about people you interact with in opted-in intake and visible calls" : r.fields.join(", ")}</span></li>)}</ul>
                  {/* What was said (shared gap P11) is the most sensitive grant a module takes: its own line. */}
                  {preview.reads.some((r) => r.object === "activities" && r.fields.some((f) => f === "text" || f === "transcript" || f === "insights")) && (
                    <p className="mt-2 border-l-2 border-provenance px-2 text-xs">It reads what was said: notes, and the transcripts of recorded calls and meetings on the deals each person can see.</p>
                  )}
                  {preview.reads.some((r) => r.object === "calls" && r.fields.some((f) => f === "transcript" || f === "insights")) && (
                    <p className="mt-2 border-l-2 border-provenance px-2 text-xs">It reads call transcripts: who said what and when, on the recorded calls and meetings each person can see.</p>
                  )}
                </section>
              )}
              {(preview.feeds?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>Connector feeds it reads</h4>
                  <ul className="space-y-1">{preview.feeds.map((f) => <li key={f.name}><span className="font-medium">{f.label}</span>{f.perMember ? " · per member" : ""} · <span className="text-muted-foreground">{f.fields.join(", ")}</span></li>)}</ul>
                  {preview.feeds.some((f) => f.perMember) && <p className="text-xs text-muted-foreground">Members can turn off their own feed access in Settings → Feeds. Imported records follow this module&apos;s visibility rules and may be visible to their team. Read access does not authorize messages, calls or recordings.</p>}
                </section>
              )}
              {(preview.uses?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What it reads of other modules</h4>
                  <p className="mb-1 text-xs text-muted-foreground">Each person reads only what that module lets them read. When it isn&apos;t installed or on, this module says so.</p>
                  <ul className="space-y-1">{preview.uses!.map((u) => <li key={`${u.module} ${u.name}`}><span className="font-medium">{u.module}</span> <span className="text-muted-foreground">{u.name}</span></li>)}</ul>
                </section>
              )}
              {(preview.needs?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What it reads from whichever module provides it</h4>
                  <p className="mb-1 text-xs text-muted-foreground">An admin chooses the source here on Customization when more than one module provides it. Each person reads only what that module lets them read.</p>
                  <ul className="space-y-1">{preview.needs!.map((n) => <li key={n.name}><span className="font-medium">{n.label}</span> <span className="text-muted-foreground">{n.name}</span></li>)}</ul>
                </section>
              )}
              {(preview.provides?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What other modules may read of it</h4>
                  <ul className="space-y-1">{preview.provides!.map((p) => <li key={p.name}><span className="font-medium">{p.name}</span>: <span className="text-muted-foreground">{p.fields.join(", ")}</span></li>)}</ul>
                </section>
              )}
              {(preview.proposes?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What it may propose to change</h4>
                  <p className="mb-1 text-xs text-muted-foreground">It never changes these records itself. Each change waits on Patch plans until a person approves it, and a record edited since it was proposed is skipped. An admin may let it make the ones marked below without asking, for a time, after installing.</p>
                  <ul className="space-y-1">{preview.proposes!.map((p) => <li key={p.operation}><span className="font-medium">{p.label}</span> <span className="text-muted-foreground">({p.operation}){p.grantable ? `. Can be allowed without asking: ${p.grantable.toLowerCase()}` : ""}</span></li>)}</ul>
                </section>
              )}
              {(preview.outbound?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>What it may send</h4>
                  <p className="mb-1 text-xs text-muted-foreground">Nothing goes until an admin turns each channel on in Settings &gt; Outbound, where the Slack channels and webhook endpoints it names are mapped. Every message is listed there.</p>
                  <ul className="space-y-1">{preview.outbound!.map((o) => <li key={o.channel}>{o.what}</li>)}</ul>
                </section>
              )}
              {(preview.aggregates?.length ?? 0) > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>Team figures</h4>
                  <p className="mb-1 text-xs text-muted-foreground">These count, sum or average every doc of a collection, the ones a person can&apos;t read too, and show only the figures, and only when the docs belong to enough people. Never a doc or one person&apos;s value.</p>
                  <ul className="space-y-1">{preview.aggregates!.map((a, i) => <li key={i}><span className="font-medium">{a.call}</span>: <span className="text-muted-foreground">{a.collection}, from at least {a.minOwners} people</span></li>)}</ul>
                </section>
              )}
              {imports.length > 0 && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>Imports from Canon</h4>
                  <ul className="space-y-1">{imports.map((i) => <li key={i.name}>{i.label}. <span className="text-muted-foreground">Runs once for this workspace.</span></li>)}</ul>
                </section>
              )}
              {preview.server && (
                <section>
                  <h4 className={cn(heading, "mb-1")}>Its code</h4>
                  <p className="text-xs text-muted-foreground">{preview.server.path}, {Math.ceil(preview.server.bytes / 1024)} KB, runs in Canon&apos;s sandbox with no network: {preview.calls.map((c) => c.label).join(", ")}.</p>
                  {preview.code && (
                    <details className="mt-1 text-xs">
                      <summary className="cursor-pointer">Read the code</summary>
                      <pre className="mt-1 max-h-96 overflow-auto border border-border bg-muted/40 p-2 font-mono text-[11px]">{preview.code}</pre>
                    </details>
                  )}
                </section>
              )}
              <section>
                <h4 className={cn(heading, "mb-1")}>What agents can do</h4>
                <ul className="space-y-1">{preview.ops.map((o) => <li key={o.name}>{o.label}: <span className="text-muted-foreground">{o.agent === "allowed" ? "an agent can, as its person" : o.agent === "propose" ? "an agent proposes it" : "a person only"}</span></li>)}</ul>
              </section>
            </div>
          )}
        </div>
        {preview && (
          <div className="sticky bottom-0 flex items-center justify-between gap-2 border-t border-border bg-background p-3 text-xs">
            <span className="text-muted-foreground">{installNote(preview, drop)}</span>
            <button type="button" className={primary} disabled={busy || (draft && !draft.publishes) || !(preview.upgrade ? upgradable(preview, drop) : preview.canInstall && preview.installed === null)} onClick={() => void onInstall(preview)}>
              {preview.upgrade ? `Update to v${preview.version}` : draft ? "Publish" : "Install"}
            </button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** Whether the previewed version can upgrade the installed one now, with the collections ticked for deletion. */
function upgradable(p: Preview, drop: readonly string[]): boolean {
  const u = p.upgrade;
  return !!u && p.canInstall && (u.kept || p.installed?.sameSource === true) && !u.older && !u.sameCommit && !u.running && !u.problems.length && u.dropped.every((c) => drop.includes(c));
}

/** The line beside the install button: why it can't install, or what it will do. */
function installNote(p: Preview, drop: readonly string[]): string {
  if (!p.canInstall) return "Admins and managers install modules.";
  const u = p.upgrade;
  if (!u) return p.installed ? `Already installed: v${p.installed.version} from ${p.installed.source}.` : `Installs v${p.version} at ${p.pinned.sha.slice(0, 12)}.`;
  if (!u.kept && !p.installed?.sameSource) return `Installed from ${p.installed?.source}. Uninstall it to install from another source.`;
  if (u.running) return `An upgrade to v${u.running} is running.`;
  if (u.sameCommit) return `Already installed at this commit (v${u.from}).`;
  if (u.older) return `v${p.version} is older than the installed v${u.from}.`;
  if (u.problems.length) return "This version can't upgrade the installed one in place.";
  if (!upgradable(p, drop)) return "Tick what it removes to confirm.";
  return u.kept ? `Installs v${p.version} at ${p.pinned.sha.slice(0, 12)} over the data v${u.from} kept when it was uninstalled.` : p.pinned.kind === "canon" && !u.dropped.length ? "What you have in it stays." : `Updates v${u.from} to v${p.version} at ${p.pinned.sha.slice(0, 12)}. Its data stays.`;
}

/** What upgrading does: what it newly reads (approved by upgrading), the data it rebuilds, and what it removes. */
function UpgradeSection({ upgrade: u, news, needs, drop, setDrop }: { upgrade: NonNullable<Preview["upgrade"]>; news: string[]; needs: Preview["needs"]; drop: string[]; setDrop: (d: string[]) => void }) {
  const rebuilt = [...new Set([...u.reindexed, ...u.rechecked])].filter((c) => !u.migrated.includes(c));
  return (
    <section className="space-y-2 border border-border p-3">
      <h4 className={heading}>{u.kept ? `Upgrade the data v${u.from} kept` : `What changes from v${u.from}`}</h4>
      {u.problems.length > 0 && <ul className="list-disc pl-4 text-xs text-destructive">{u.problems.map((x) => <li key={x}>{x}</li>)}</ul>}
      {news.length > 0 && <ul className="list-disc space-y-1 pl-4">{news.map((x) => <li key={x}>{x}</li>)}</ul>}
      {u.newReads.length > 0 && (
        <div className="text-xs">
          <p><span className="font-medium">It reads more of your workspace.</span> Updating approves it:</p>
          <ul className="list-disc pl-4">{newReadLines(u.newReads, needs).map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      )}
      {rebuilt.length > 0 && (
        <p className="text-xs text-muted-foreground">It checks everything in {rebuilt.join(", ")} for the new version, in the background. v{u.from} keeps working until that is done, and stays if anything doesn&apos;t fit.</p>
      )}
      {u.migrated.length > 0 && (
        <p className="text-xs text-muted-foreground">It migrates {u.migrated.join(", ")}: the module&apos;s own migration rewrites each doc, checked against the new version, in the background. v{u.from} serves until that is done, and its data is read only meanwhile. A doc that fails stops the upgrade, named, and v{u.from} keeps serving.</p>
      )}
      {u.dropped.map((c) => (
        <label key={c} className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={drop.includes(c)} onChange={(e) => setDrop(e.target.checked ? [...drop, c] : drop.filter((x) => x !== c))} />
          It removes {c}. Delete its docs.
        </label>
      ))}
      {!u.problems.length && !u.newReads.length && !u.reindexed.length && !u.rechecked.length && !u.dropped.length && !u.migrated.length && <p className="text-xs text-muted-foreground">Its data stays as it is.</p>}
    </section>
  );
}
