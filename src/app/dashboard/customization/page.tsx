"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronRight, Copy, FilePenLine, Github, MoreHorizontal, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { LoadingRows, ViewFrame } from "@/components/dashboard";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerClient } from "@/lib/viewer-session";
import { useCurrentVisit } from "@/lib/use-current-visit";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { AddablePageTiles, AddedPages } from "./built-in-pages";
import { pageRows, personalPageRows, standaloneHref, type PageRow } from "./page-map";
import { PointRow, type Offered } from "./point-row";
import { GithubConnections } from "./recipe-github";
import { CanonModules, InstallModuleSheet, InstalledModules } from "./recipe-modules";
import { InstallSheet, UpgradeSheet, permissionLines } from "./recipe-packages";
import { VersionPromotion } from "./personal-versions";
import { ModuleVersionPromotion } from "./module-page-versions";
import { ChangeSets } from "./change-sets";
import { RecipeSettingsSheet } from "./recipe-settings";

type View = NonNullable<FunctionReturnType<typeof api.recipes.forOrg>>;
type Recipe = View["available"][number];
type PointView = View["points"][number];
type Version = FunctionReturnType<typeof api.workspaceRecipes.personalVersions>[number];
type PersonalPage = ReturnType<typeof personalPageRows<Version>>["own"][number];
type Tab = "applied" | "browse";
type Confirmation = {
  title: string; description: string; label: string; done: string;
  change: (client: ViewerClient) => Promise<unknown>;
};

const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/90");
const tag = "inline-flex items-center border border-border px-1.5 py-0.5 text-xs font-medium text-muted-foreground";
const list = "divide-y divide-border border border-border bg-card";
const catalogLine = "grid grid-cols-1 gap-x-3 gap-y-1.5 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,auto)] sm:items-center";

/** The editor's route. Every workspace recipe is @workspace/<name>, so the route carries only the name. */
const editHref = (id: string) => `/dashboard/customization/${encodeURIComponent(id.split("/").pop()!)}/edit`;

/**
 * The tab, kept in ?tab=: Browse opens by default, and ?tab=applied lands on what the workspace runs (a link from an
 * editor back here, a checklist's "turn it on"). Read once on mount: everything that depends on it waits for the
 * workspace's data, which the server never renders, so hydration can't disagree.
 */
function useTab(current: () => boolean): [Tab, (t: Tab) => void] {
  const [tab, setTab] = useState<Tab>(() => (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("tab") === "applied" ? "applied" : "browse"));
  return [tab, (t) => {
    if (!current()) return;
    setTab(t);
    const url = new URL(window.location.href);
    if (t === "applied") url.searchParams.set("tab", "applied"); else url.searchParams.delete("tab");
    window.history.replaceState(null, "", url);
  }];
}

/**
 * Customization (docs/customization.md): what this workspace has applied, its modules and the pages it changed, and
 * what it can add. A module brings its own pages; a package (docs/recipes.md) changes Canon's pages. Admins and
 * managers change them; agents read all of it over /mcp.
 */
export default function CustomizationPage() {
  const view = useQuery(api.recipes.forOrg, { includePencilAttribution: true });
  const modules = useQuery(api.modules.installed);
  const personalVersions = useQuery(api.workspaceRecipes.personalVersions, view ? { all: view.canEdit } : "skip");
  const ownModulePages = useQuery(api.modulePages.mine) ?? [];
  const modulePageVersions = useQuery(api.modulePages.forDeciders, view?.canEdit ? {} : "skip") ?? { teammates: [], shared: [], more: false };
  const router = useRouter();
  const session = useViewerSession();
  const current = useCurrentVisit(session, usePathname(), useSearchParams().toString());
  const [tab, setTab] = useTab(current);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<{ label: string; ids: string[] } | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installingModule, setInstallingModule] = useState<string | null>(null);
  const [developing, setDeveloping] = useState(false);
  const [updating, setUpdating] = useState<{ id: string; title: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);

  async function run<T>(change: (client: ViewerClient) => Promise<T>, done: string, publish?: (value: T) => undefined) {
    if (busy || !session.isActive()) return;
    setBusy(true);
    await session.run(change, (value) => {
      setBusy(false);
      void viewerToast(session).success(done);
      publish?.(value);
    }, (error) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(error));
    });
  }

  const frame = {
    title: "Customization",
    description: "What this workspace runs, and what you can add.",
  };
  if (view === undefined) return <ViewFrame {...frame}><LoadingRows count={3} height="h-28" /></ViewFrame>;
  if (view === null) return <ViewFrame {...frame}>{null}</ViewFrame>;

  const { pages, workspace } = pageRows(view.points);
  const changed = pages.filter((p) => p.applied.length);
  const unchanged = pages.filter((p) => !p.applied.length);
  const waiting = unchanged.reduce((sum, p) => sum + p.offered, 0);
  const modulePages = (modules?.modules ?? []).flatMap((m) => (m.enabled && m.nav ? [{ ...m, nav: m.nav }] : []));
  const point = (id: string) => view.points.find((p) => p.id === id);
  const personal = personalPageRows<Version>(personalVersions ?? []);
  const teammates = personal.people.filter((person) => !person.isOwn);
  const workspacePages = point("workspace.pages")?.contributions.filter((c) => c.enabled) ?? [];
  const inForce = (id: string) => point(id)?.contributions.find((c) => c.enabled)?.recipeTitle ?? "Canon's default";
  const usedAt = (r: Recipe) => view.points.flatMap((p) => (p.contributions.some((c) => c.recipeId === r.id && c.enabled) ? [p.title] : []));
  const onCustomize = (r: { id: string; title: string }) =>
    void run((client) => client.action(api.workspaceRecipes.customize, { recipeId: r.id }),
      `Made a copy of ${r.title} for this workspace`, ({ recipeId }) => { if (current()) router.push(editHref(recipeId)); });

  function resetButton(p: PersonalPage) {
    const label = p.standalone ? "Delete" : "Reset to workspace";
    const otherPages = p.primary ? p.version.pages.filter((page) => page.slug !== p.object) : [];
    const description = p.standalone ? "This deletes your personal page." : "This discards your personal changes to this page.";
    return <button type="button" className={btn} onClick={() => setConfirm({
      title: p.standalone ? `Delete ${p.title}?` : `Reset your version of the ${p.title}?`,
      description: otherPages.length ? `${description} It also deletes ${otherPages.map((page) => page.title).join(", ")}.` : description,
      label, done: p.standalone ? "Personal page deleted" : "Personal page reset",
      change: (client) => client.mutation(api.workspaceRecipes.resetPersonal, { object: p.object, layerId: p.version._id }),
    })}>{label}</button>;
  }

  return (
    <ViewFrame {...frame}>
      <div role="tablist" aria-label="Customization" className="mb-6 flex gap-5 border-b border-border">
        {([["browse", "Browse"], ["applied", "Your workspace"]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={cn("-mb-px border-b-2 px-0.5 pb-2 text-sm", tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>{label}</button>
        ))}
      </div>

      {tab === "applied" ? (
        <>
          <p className="mb-4 max-w-2xl text-sm text-muted-foreground">
            Canon builds every page from these layers, from Canon&apos;s defaults at the bottom up to your own changes. A higher layer wins on the pages it touches.
          </p>
          <div className="space-y-4">
            <Layer tone="border-l-chart-3" title="Your changes" who="Only you" count={personal.own.length + ownModulePages.length}
              note={personal.own.length + ownModulePages.length ? undefined : "Changes you make with the pencil on any page appear here, for you alone until an admin promotes them."}>
              {personal.own.length > 0 && (
                <ul className={list}>
                  {personal.own.map((p) => {
                    // A version set aside from the pencil stays here, marked, until it is switched back on or deleted.
                    const inactive = p.version.active === false;
                    const actions = <>
                      {inactive && p.primary && <button type="button" className={btn} disabled={busy}
                        onClick={() => void run((client) => client.mutation(api.workspaceRecipes.setPersonalActive, { object: p.object, layerId: p.version._id, active: true }), "Using your version again")}>Use my version</button>}
                      <PageLinks href={p.href} />
                      {resetButton(p)}
                    </>;
                    const canPromote = view.canEdit && p.primary;
                    return (
                      <li key={p.href} className={catalogLine}>
                        <div>
                          <Link href={p.href} className="break-words text-sm font-medium hover:underline">{p.standalone ? p.title : `Your version of the ${p.title}`}</Link>
                          {inactive && <span className={cn(tag, "ml-2 align-middle")} title="Set aside: you see the workspace page until you switch back">Inactive</span>}
                          {p.standalone && <p className="break-all text-xs text-muted-foreground">{p.object}</p>}
                        </div>
                        <div className="text-xs text-muted-foreground">{p.standalone ? "Your own page" : `${p.changedLines} ${p.changedLines === 1 ? "changed line" : "changed lines"}`}</div>
                        {canPromote
                          ? <VersionPromotion id={p.version._id} diff={p.version.diff.text} buttonClass={btn} actions={actions} />
                          : <div className="flex flex-wrap gap-1.5 sm:justify-end">{actions}</div>}
                      </li>
                    );
                  })}
                </ul>
              )}
              {ownModulePages.length > 0 && (
                <ul className={cn(list, personal.own.length > 0 && "mt-2")}>
                  {ownModulePages.map((p) => (
                    <li key={p.id} className={catalogLine}>
                      <div>
                        <ModulePageName {...p} />
                        {!p.active && !p.idle && <span className={cn(tag, "ml-2 align-middle")} title="Set aside until you switch back">Inactive</span>}
                      </div>
                      <div className="text-xs text-muted-foreground">{p.idle ?? (p.conflicts ? "The page changed where you had changed it too. Yours are kept." : p.lost ? "Some of your changes no longer apply." : <>Your version of the module&apos;s page · updated <Timestamp at={p.updatedAt} /></>)}</div>
                      <OwnActions id={p.id} canPromote={view.canEdit && !p.idle}>
                        {!p.active && !p.idle && <button type="button" className={btn} disabled={busy} onClick={() => void run((client) => client.mutation(api.modulePages.setActive, { id: p.id, active: true }), "Using your version again")}>Use my version</button>}
                        {p.href && <PageLinks href={p.href} />}
                        <button type="button" className={btn} onClick={() => setConfirm({
                          title: `Delete your version of ${p.page}?`, description: "This discards your changes to the page.",
                          label: "Delete", done: "Your version deleted", change: (client) => client.mutation(api.modulePages.reset, { id: p.id }),
                        })}>Delete</button>
                      </OwnActions>
                    </li>
                  ))}
                </ul>
              )}
            </Layer>

            <ChangeSets list={list} Layer={Layer} />

            {view.canEdit && teammates.length + modulePageVersions.teammates.length > 0 && (
              <Layer tone="border-l-chart-3/50" title="Teammates' changes" who="Each person, until promoted" count={teammates.reduce((n, person) => n + person.pages.length, modulePageVersions.teammates.length)}
                note="Promote a version for everyone, a role or a team.">
                {teammates.length > 0 && <ul className={list}>
                  {teammates.map((person) => (
                    <li key={person.userId}>
                      <p className="px-4 pt-3 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{person.name}</span> · updated <Timestamp at={person.updatedAt} />
                      </p>
                      <ul className="divide-y divide-border">
                        {person.pages.map((p) => (
                          <li key={p.href} className={catalogLine}>
                            <span className="break-words text-sm font-medium">{p.title}</span>
                            <span className="text-xs text-muted-foreground">{p.changedLines} {p.changedLines === 1 ? "changed line" : "changed lines"}</span>
                            {p.primary && <VersionPromotion id={p.version._id} diff={p.version.diff.text} buttonClass={btn} />}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>}
                {modulePageVersions.teammates.length > 0 && <ul className={cn(list, teammates.length > 0 && "mt-2")}>
                  {modulePageVersions.teammates.map((p) => (
                    <li key={p.id} className={catalogLine}>
                      <ModulePageName {...p} />
                      <div className="text-xs text-muted-foreground">{p.idle ?? <><span className="font-medium text-foreground">{p.name}</span> · updated <Timestamp at={p.updatedAt} /></>}</div>
                      {!p.idle && <ModuleVersionPromotion id={p.id} buttonClass={btn} />}
                    </li>
                  ))}
                </ul>}
                {modulePageVersions.more && <p className="mt-2 text-xs text-muted-foreground">Only the first 100 versions of modules&apos; pages are listed.</p>}
              </Layer>
            )}

            {view.canEdit && <RoleVersions modulePages={modulePageVersions.shared} onConfirm={setConfirm} />}

            <Layer tone="border-l-chart-5" title="Modules" who="Everyone" count={modules?.modules.length}
              action={view.canEdit && <button type="button" className={btn} onClick={() => setTab("browse")}>Add a module</button>}>
              <InstalledModules onInstall={setInstallingModule} onBrowse={() => setTab("browse")} />
              <AddedPages canEdit={view.canEdit} />
              {modulePages.length > 0 && (
                <ul className={cn(list, "mt-2")}>
                  {modulePages.map((m) => (
                    <li key={m.moduleId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)_auto]">
                      <Link href={m.nav.href} className="text-sm font-medium hover:underline">{m.nav.label}</Link>
                      <span className="col-span-2 row-start-2 flex flex-wrap gap-1.5 sm:col-span-1 sm:row-start-auto"><span className={tag}>{m.title} module · {m.pages} {m.pages === 1 ? "page" : "pages"}</span></span>
                      <Link href={m.nav.href} className={btn}>Open</Link>
                    </li>
                  ))}
                </ul>
              )}
            </Layer>

            <Layer tone="border-l-chart-1" title="Workspace changes" who="Everyone" count={changed.length + workspacePages.length}>
              {changed.length > 0 && (
                <ul className={cn(list, "mb-2")}>
                  {changed.map((p) => <PageLine key={p.id} page={p} onCustomize={() => setPage({ label: p.label, ids: p.points.map((x) => x.id) })} />)}
                </ul>
              )}
              {workspacePages.length > 0 && (
                <ul className={cn(list, "mb-2")}>
                  {workspacePages.map((p) => (
                    <li key={`${p.recipeId}:${p.key}`} className={catalogLine}>
                      <Link href={standaloneHref(p.key)} className="break-words text-sm font-medium hover:underline">{p.title}</Link>
                      <div><span className={tag}>Workspace page · {p.recipeTitle}</span></div>
                      <div className="flex flex-wrap gap-1.5 sm:justify-end">
                        <PageLinks href={standaloneHref(p.key)} />
                        {view.canEdit && <button type="button" className={btn} onClick={() => setConfirm({
                          title: `Remove ${p.title} from the workspace?`,
                          description: "You can turn it back on from Pages, under Workspace changes.",
                          label: "Remove", done: "Workspace page turned off",
                          change: (client) => client.mutation(api.recipes.disableContribution, { point: "workspace.pages", recipeId: p.recipeId, key: p.key }),
                        })}>Remove</button>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <WorkspaceShape canEdit={view.canEdit} rows={[
                { title: "Theme", value: inForce("workspace.theme"), onClick: () => setPage({ label: "Theme", ids: ["workspace.theme"] }) },
                { title: "Pages", value: inForce("workspace.pages"), onClick: () => setPage({ label: "Pages", ids: ["workspace.pages"] }) },
                { title: "Navigation", value: workspace.applied.some((a) => a.point === "workspace.nav") ? inForce("workspace.nav") : "Canon's default", onClick: () => setPage({ label: "Navigation", ids: ["workspace.nav"] }) },
              ]} />
            </Layer>

            <Layer tone="border-l-chart-4" title="Canon's defaults" who="Everyone" count={unchanged.length}
              note="What a new workspace starts with. Every layer above builds on it.">
              {unchanged.length > 0 && (
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />{unchanged.length} pages as Canon ships them{waiting > 0 && <span className="text-primary"> · {waiting} {waiting === 1 ? "option" : "options"} to turn on</span>}
                  </summary>
                  <ul className={cn(list, "mt-1")}>
                    {unchanged.map((p) => <PageLine key={p.id} page={p} onCustomize={() => setPage({ label: p.label, ids: p.points.map((x) => x.id) })} />)}
                  </ul>
                </details>
              )}
              {view.available.length > 0 && (
                <details className="group/packages mt-1">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="h-3.5 w-3.5 transition-transform group-open/packages:rotate-90" />Packages behind these layers · {view.available.length}
                  </summary>
                  <ul className={cn(list, "mt-1")}>
                    {view.available.map((r) => (
                      <PackageRow key={r.id} r={r} usedAt={usedAt(r)} canEdit={view.canEdit} busy={busy}
                        onSettings={() => setEditing({ id: r.id, title: r.title })}
                        onUpdates={() => setUpdating({ id: r.id, title: r.title })}
                        onUninstall={() => void run((client) => client.mutation(api.recipes.uninstall, { recipeId: r.id }), `${r.title} uninstalled`)}
                        onCustomize={() => onCustomize(r)} />
                    ))}
                  </ul>
                </details>
              )}
            </Layer>
          </div>
        </>
      ) : (
        <>
          <Section title="Modules from Canon" note="Each adds its own pages under one nav entry. Tiles are sized by how much a module adds; each tick is a page. Grouped by sales stage, early funnel first. Pages built into Canon stay off the sidebar until you add them.">
            <CanonModules onUpgrade={setInstallingModule} builtIn={(stage) => <AddablePageTiles canEdit={view.canEdit} stage={stage} />} />
          </Section>

          <Section title="From GitHub">
            <div className="grid gap-3 md:grid-cols-2">
              <GithubCard title="A module" source="module.json" action="Preview a module" canEdit={view.canEdit} onClick={() => setInstallingModule("")} />
              <GithubCard title="A customization" source="customization.md" action="Preview a customization" canEdit={view.canEdit} onClick={() => setInstalling(true)} />
            </div>
            {modules?.developmentInstalls && (
              <div className="mt-3 flex items-center justify-between gap-3 border border-dashed border-border bg-card px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">A module you're building</p>
                  <p className="text-xs text-muted-foreground">Its module.json and bundle from this computer, as a development install. Self-hosted Canon only.</p>
                </div>
                {view.canEdit ? <button type="button" className={btn} onClick={() => setDeveloping(true)}>Choose files</button> : <span className="text-xs text-muted-foreground">Admins and managers</span>}
              </div>
            )}
            <div className="mt-3 border border-border bg-card px-4 pb-4"><GithubConnections /></div>
          </Section>
        </>
      )}

      <PageSheet page={page} points={page ? page.ids.flatMap((id) => point(id) ?? []) : []} available={view.available} canEdit={view.canEdit} busy={busy}
        onOpenChange={(open) => { if (!open) setPage(null); }}
        onSettings={(c) => setEditing({ id: c.recipeId, title: c.recipeTitle })}
        onCustomize={onCustomize}
        onEnable={(p, c) => run((client) => client.mutation(api.recipes.enableContribution, { point: p.id, recipeId: c.recipeId, key: c.key }), p.cardinality === "exclusive" ? `${p.title} now runs ${c.recipeTitle}` : c.install?.state === "none" ? `${c.title} installed` : `${c.title} turned on`)}
        onDisable={(p, c) => run((client) => client.mutation(api.recipes.disableContribution, { point: p.id, recipeId: c.recipeId, key: c.key }), p.cardinality === "exclusive" ? `${c.recipeTitle} turned off` : `${c.title} turned off`)} />
      <RecipeSettingsSheet recipe={editing} onOpenChange={(open) => { if (!open) setEditing(null); }} />
      <InstallSheet open={installing} onOpenChange={setInstalling} canEdit={view.canEdit} />
      <UpgradeSheet recipe={updating} onOpenChange={(open) => { if (!open) setUpdating(null); }} canEdit={view.canEdit} />
      {installingModule !== null && <InstallModuleSheet initial={installingModule} onClose={() => setInstallingModule(null)} />}
      {developing && <InstallModuleSheet initial="" development onClose={() => setDeveloping(false)} />}
      {confirm && <ConfirmDialog title={confirm.title} description={confirm.description} confirmLabel={confirm.label} destructive={confirm.label !== "Remove"}
        onConfirm={confirm.change} onSuccess={() => { void viewerToast(session).success(confirm.done); }} onClose={() => setConfirm(null)} />}
    </ViewFrame>
  );
}

type ModulePages = FunctionReturnType<typeof api.modulePages.forDeciders>;
/** A module page a version is of, as a link while it opens. */
function ModulePageName({ module, page, href }: { module: string; page: string; href: string | null }) {
  const name = `${module}: ${page}`;
  return href ? <Link href={href} className="break-words text-sm font-medium hover:underline">{name}</Link> : <span className="break-words text-sm font-medium">{name}</span>;
}

/** What a person may do with their own version of a module's page; whoever decides may also promote it. */
function OwnActions({ id, canPromote, children }: { id: ModulePages["shared"][number]["id"]; canPromote: boolean; children: ReactNode }) {
  return canPromote ? <ModuleVersionPromotion id={id} buttonClass={btn} actions={children} /> : <div className="flex flex-wrap gap-1.5 sm:justify-end">{children}</div>;
}

function RoleVersions({ modulePages, onConfirm }: { modulePages: ModulePages["shared"]; onConfirm: (value: Confirmation) => void }) {
  const { results, status, loadMore } = usePaginatedQuery(api.workspaceRecipes.roleVersions, {}, { initialNumItems: 10 });
  if (!results.length && !modulePages.length) return null;
  return <Layer tone="border-l-chart-2" title="Shared pages" who="Members of each">
    {modulePages.length > 0 && <ul className={cn(list, results.length > 0 && "mb-2")}>
      {modulePages.map((p) => (
        <li key={p.id} className={catalogLine}>
          <ModulePageName {...p} />
          <div className="text-xs text-muted-foreground"><span className="font-medium text-foreground">{p.who}</span> · {p.idle ?? (p.conflicts ? "The module changed where this version did too. This version's are kept." : p.lost ? "Some of its changes no longer apply." : <>updated <Timestamp at={p.updatedAt} /></>)}</div>
          <button type="button" className={cn(btn, "justify-self-start sm:justify-self-end")} onClick={() => onConfirm({
            title: `Reset ${p.page} for ${p.who}?`, description: "They go back to the page beneath this one. Personal changes stay.", label: "Reset page", done: "Page reset",
            change: (client) => client.mutation(api.modulePages.resetShared, { id: p.id, revision: p.revision }),
          })}>Reset page</button>
        </li>
      ))}
    </ul>}
    {results.length > 0 && <ul className={list}>
      {results.map((version) => (
        <li key={version._id} className={catalogLine}>
          <span className="break-words text-sm font-medium">{version.object}</span>
          <div className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{version.roleName}</span> · {version.note} · <Timestamp at={version.updatedAt} />
          </div>
          <button type="button" className={cn(btn, "justify-self-start sm:justify-self-end")} onClick={() => onConfirm({
            title: `Reset the ${version.object} page for ${version.roleName}?`,
            description: "Its members go back to the page beneath it: their role's if this is a team's, else the workspace's. Personal changes stay.",
            label: "Reset page", done: "Page reset",
            change: (client) => client.mutation(api.workspaceRecipes.resetRole, { layerId: version._id, revision: version.revision }),
          })}>Reset page</button>
        </li>
      ))}
    </ul>}
    {status === "CanLoadMore" && <button type="button" className={cn(btn, "mt-2")} onClick={() => loadMore(10)}>Show more pages</button>}
  </Layer>;
}

function PageLinks({ href }: { href: string }) {
  return <>
    <Link href={href} className={btn}>Open</Link>
    <Link href={`${href}?customize=1`} className={btn}>Edit</Link>
  </>;
}

/**
 * One layer of what builds the workspace's pages (Your workspace tab): its colour on the left edge, its name, who it
 * applies to and how many things it holds, then its rows. Layers stack: a higher one wins on the pages it touches.
 */
function Layer({ tone, title, who, count, note, action, children }: { tone: string; title: string; who: string; count?: number; note?: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <section className={cn("border-l-4 pl-4", tone)} aria-label={title}>
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">
            {title}{count !== undefined && <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">{count}</span>}
            <span className={cn(tag, "ml-2 align-middle font-normal")}>{who}</span>
          </h2>
          {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Timestamp({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

function Section({ id, title, count, note, action, children }: { id?: string; title: string; count?: number; note?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="mb-8 scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{title}{count !== undefined && <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">{count}</span>}</h2>
          {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A Canon page: what is applied to it, and Customize. */
function PageLine({ page, onCustomize }: { page: PageRow; onCustomize: () => void }) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)_auto]">
      <Link href={page.href} className="text-sm font-medium hover:underline">{page.label}</Link>
      <span className="col-span-2 row-start-2 flex flex-wrap gap-1.5 sm:col-span-1 sm:row-start-auto">
        {page.applied.length
          ? page.applied.map((a) => <span key={a.point} className={cn(tag, "text-foreground")}>{a.title}: {a.by}</span>)
          : <span className="text-xs text-muted-foreground">As Canon ships it</span>}
        {page.offered > 0 && <span className={cn(tag, "border-primary text-primary")}>{page.offered} more {page.offered === 1 ? "option" : "options"} to turn on</span>}
      </span>
      <button type="button" className={btn} onClick={onCustomize}>Customize</button>
    </li>
  );
}

/** What changes every page: the theme and the navigation, then the workspace's pipelines and objects on their own pages. */
function WorkspaceShape({ canEdit, rows }: { canEdit: boolean; rows: Array<{ title: string; value: string; onClick: () => void }> }) {
  const pipelines = useQuery(api.pipelines.list);
  const objects = useQuery(api.dataModel.objects);
  const custom = objects?.filter((o) => o.custom).length ?? 0;
  const fields = objects?.reduce((sum, o) => sum + o.customFields, 0) ?? 0;
  const links = [
    { href: "/dashboard/customization/data-model", title: "Data model", value: objects ? `${custom} own object${custom === 1 ? "" : "s"} · ${fields} custom field${fields === 1 ? "" : "s"}` : null },
    ...(canEdit ? [{ href: "/dashboard/customization/pipelines", title: "Pipelines", value: pipelines ? `${pipelines.length} pipeline${pipelines.length === 1 ? "" : "s"}` : null }] : []),
  ];
  const line = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)_auto]";
  return (
    <ul className={list}>
      {rows.map((r) => (
        <li key={r.title} className={line}>
          <span className="text-sm font-medium">{r.title}</span>
          <span className="col-span-2 row-start-2 text-xs text-muted-foreground sm:col-span-1 sm:row-start-auto">{r.value}</span>
          <button type="button" className={btn} onClick={r.onClick}>Customize</button>
        </li>
      ))}
      {links.map((l) => (
        <li key={l.href}>
          <Link href={l.href} className={cn(line, "hover:bg-muted/40")}>
            <span className="text-sm font-medium">{l.title}</span>
            <span className="col-span-2 row-start-2 text-xs text-muted-foreground sm:col-span-1 sm:row-start-auto">{l.value ?? <span className="inline-block h-3 w-20 animate-pulse bg-muted" />}</span>
            <span className={btn}>Edit<ChevronRight className="h-3.5 w-3.5" /></span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function GithubCard({ title, source, action, canEdit, onClick }: { title: string; source: string; action: string; canEdit: boolean; onClick: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 border border-border bg-card px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="font-mono text-[11px] text-muted-foreground">github:owner/repo · {source}</p>
      </div>
      {canEdit ? <button type="button" className={btn} onClick={onClick}><Github className="h-3.5 w-3.5" />{action}</button> : <span className="text-xs text-muted-foreground">Admins and managers</span>}
    </div>
  );
}

/** An installed package: its source, version and where it is in use, one action, and its details on demand. */
function PackageRow({ r, usedAt, canEdit, busy, onSettings, onUpdates, onUninstall, onCustomize }: {
  r: Recipe; usedAt: string[]; canEdit: boolean; busy: boolean; onSettings: () => void; onUpdates: () => void; onUninstall: () => void; onCustomize: () => void;
}) {
  const [open, setOpen] = useState(false);
  const own = r.source?.workspace ?? false;
  const github = !!r.source && !own;
  const more = [
    ...(r.hasSettings ? [{ label: `Settings${r.revision !== null ? ` · rev ${r.revision}` : ""}`, icon: SlidersHorizontal, run: onSettings }] : []),
    ...(github && canEdit ? [{ label: "Check for updates", icon: RefreshCw, run: onUpdates }] : []),
    ...(r.source && canEdit ? [{ label: "Uninstall", icon: Trash2, run: onUninstall, disabled: usedAt.length > 0 }] : []),
  ];
  return (
    <li>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
        <button type="button" aria-expanded={open} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-left" onClick={() => setOpen(!open)}>
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <span className="text-sm font-medium">{r.title}</span>
          <span className={tag}>v{r.version}</span>
          <span className={tag}>{own ? "This workspace" : r.source ? (r.source.private ? "Private repo" : "GitHub") : "Canon"}</span>
          <span className="text-xs text-muted-foreground">{usedAt.length ? `In use on ${usedAt.length}` : "Not in use"}</span>
          {r.upstream && <span className={cn(tag, "border-warning text-warning")}>v{r.upstream.version} upstream</span>}
        </button>
        <span className="flex shrink-0 items-center gap-2">
          {r.proposals > 0
            ? <button type="button" className={primary} onClick={onSettings}>Review {r.proposals}</button>
            : own
              ? <Link className={primary} href={editHref(r.id)}><FilePenLine className="h-3.5 w-3.5" />{canEdit ? "Edit" : "View"}</Link>
              : canEdit && <button type="button" className={btn} disabled={busy} title="Make this workspace its own copy to edit" onClick={onCustomize}><Copy className="h-3.5 w-3.5" />Customize</button>}
          {more.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><button type="button" className={btn} aria-label={`More for ${r.title}`}><MoreHorizontal className="h-3.5 w-3.5" /></button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="rounded-none">
                {more.map((m) => (
                  <DropdownMenuItem key={m.label} className="rounded-none text-xs" disabled={busy || ("disabled" in m && m.disabled)} onSelect={m.run}
                    title={"disabled" in m && m.disabled ? `Pick another customization for ${usedAt.join(" and ")} first` : undefined}>
                    <m.icon className="h-3.5 w-3.5" />{m.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </div>
      {r.pencilAttribution && (
        <p className="px-4 pb-3 text-xs text-muted-foreground sm:pl-9">
          {r.pencilAttribution.kind === "promotion" ? `Promoted from ${r.pencilAttribution.from}` : `Last changed with the pencil by ${r.pencilAttribution.by}`}, <Timestamp at={r.pencilAttribution.at} />
        </p>
      )}
      {open && (
        <div className="space-y-2 border-t border-border px-4 py-3 sm:pl-9">
          <p className="max-w-[72ch] text-sm text-muted-foreground">{r.description}</p>
          {r.upstream && (
            <p className="text-xs text-warning">{r.upstream.title} is at v{r.upstream.version}; this copy took v{r.upstream.from}. <Link className="underline" href={editHref(r.id)}>Merge it in the editor</Link></p>
          )}
          <p className="break-all font-mono text-[11px] text-muted-foreground">
            by {r.author.org}{own ? ` · ${r.source!.text}` : r.source ? ` · ${r.source.text} · ${r.source.sha.slice(0, 12)}` : " · updates with Canon"}
          </p>
          {usedAt.length > 0 && <p className="text-xs text-muted-foreground">In use on {usedAt.join(", ")}</p>}
          <div className="flex flex-wrap gap-1.5">
            {permissionLines(r.permissions).map((l) => <span key={l} className={tag}>{l}</span>)}
          </div>
        </div>
      )}
    </li>
  );
}

/** One page's points in a sheet: what each runs, switches for what can be on, and editing the page's layout. */
function PageSheet({ page, points, available, canEdit, busy, onOpenChange, onSettings, onCustomize, onEnable, onDisable }: {
  page: { label: string } | null; points: PointView[]; available: Recipe[]; canEdit: boolean; busy: boolean; onOpenChange: (open: boolean) => void;
  onSettings: (c: Offered) => void; onCustomize: (r: { id: string; title: string }) => void;
  onEnable: (p: PointView, c: Offered) => Promise<void>; onDisable: (p: PointView, c: Offered) => Promise<void>;
}) {
  const layout = points.find((p) => p.kind === "page");
  const on = layout?.contributions.find((c) => c.enabled);
  const pkg = on && available.find((r) => r.id === on.recipeId);
  return (
    <Sheet open={page !== null} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-xl">
        <div className="border-b border-border p-4 pr-10">
          <SheetTitle className="text-base">{page?.label}</SheetTitle>
          <SheetDescription className="text-xs">{canEdit ? "What runs here, for everyone in the workspace." : "What runs here. Admins and managers change it."}</SheetDescription>
        </div>
        {layout && pkg && canEdit && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 text-xs">
            <span className="text-muted-foreground">Layout from {pkg.title}</span>
            {pkg.source?.workspace
              ? <Link className={primary} href={editHref(pkg.id)}><FilePenLine className="h-3.5 w-3.5" />Edit layout</Link>
              : <button type="button" className={primary} disabled={busy} onClick={() => onCustomize(pkg)}><Copy className="h-3.5 w-3.5" />Copy and edit</button>}
          </div>
        )}
        <div className="divide-y divide-border">
          {points.map((p) => (
            <PointRow key={p.id} point={p} open canEdit={canEdit} busy={busy} onSettings={onSettings}
              onEnable={(c) => onEnable(p, c)} onDisable={(c) => onDisable(p, c)} />
          ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}
