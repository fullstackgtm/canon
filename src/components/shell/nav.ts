import {
  Bot, Box, Briefcase, Building2, ChartColumn, CheckSquare, ClipboardList, Coins, Combine, Inbox, KeyRound, LayoutDashboard, Linkedin, MapPin, Network, Package, Phone, Plug, Radio, Receipt, Scale, Send, Settings, Sparkles, Target, TrendingUp, Users, Zap, type LucideIcon,
} from "lucide-react";
import { objectIcon } from "../records/object-icons.ts";
import { recordListOf } from "../records/record-target.ts";
import { NAV_PAGES, NAV_SECTIONS as SECTION_ORDER, NAV_SLOTS, type NavIcon, type NavPage } from "../../../modules/kernel/nav.ts";

export type NavItem = {
  /** How workspace.nav names it to add it, hide it or open on it; Settings and Customization have none, so they always show. */
  id?: string;
  label: string;
  href: string;
  icon: LucideIcon;
  /** A count shown beside the label. */
  badge?: "dueTasks";
  /** The object whose list this is: the item takes the object's plural name as the workspace calls it. */
  object?: string;
};

export type NavSection = {
  label: string;
  items: readonly NavItem[];
};

/** Where /dashboard lands when the workspace's page is hidden from the viewer and nothing else shows: the TAM explorer. */
export const HOME_HREF = "/dashboard/accounts";

/**
 * Canon's own pages in dashboard navigation: the sidebar, the phone drawer and
 * the command palette list these and each module on in the workspace (the
 * Work section, My work and Review, is the Work module's). Products,
 * Patch Plans, Plays, Notes and Duplicates are
 * off the nav (still routable).
 */
export const NAV_SECTIONS: readonly NavSection[] = [
  {
    label: "CRM",
    items: [
      { id: "accounts", label: "Accounts", href: "/dashboard/accounts", icon: Building2, object: "account" },
      { id: "people", label: "People", href: "/dashboard/contacts", icon: Users, object: "contact" },
    ],
  },
  {
    label: "Activity",
    items: [
      { id: "deals", label: "Opportunities", href: "/dashboard/deals", icon: TrendingUp, object: "deal" },
    ],
  },
  {
    label: "Admin",
    items: [
      { label: "Settings", href: "/dashboard/settings", icon: Settings },
      { label: "Customization", href: "/dashboard/customization", icon: Package },
    ],
  },
];

/** A Canon page a workspace adds to its sidebar: where it sits there, and what Customization says it is. */
export type NavTool = NavItem & { id: NavPage; section: string; about: string };

/**
 * Canon pages off the fixed sidebar (2026-12-05: the default nav is Accounts, People, Opportunities, Settings and
 * Customization). Customization lists each to add to the sidebar (workspace.nav's navShown) and the command palette
 * always lists them; a module that is on still adds its own entry for its place.
 */
export const MORE_TOOLS: readonly NavTool[] = [
  { id: "icps", label: "ICPs", href: "/dashboard/icps", icon: Target, section: "CRM", about: "Ideal customer profiles: who you sell to, as segments and personas that size your market and gate fit." },
  { id: "audiences", label: "Audiences", href: "/dashboard/audiences", icon: Send, section: "CRM", about: "Saved sets of people for outbound, kept by each rep and shared with the team." },
  { id: "linkedin", label: "LinkedIn", href: "/dashboard/linkedin", icon: Linkedin, section: "Activity", about: "LinkedIn invites and messages from connected accounts, with sender health." },
  { id: "runs", label: "Runs", href: "/dashboard/runs", icon: Radio, section: "Activity", about: "What Canon ran: research, CLI runs, syncs and jobs, with their evidence." },
  { id: "agents", label: "Agents", href: "/dashboard/agents", icon: Bot, section: "Activity", about: "Agents that watch for signals and fill fields, with what each did last." },
  { id: "reports", label: "Reports", href: "/dashboard/dashboards", icon: ChartColumn, section: "Activity", about: "Reports over Canon records, pinned to dashboards." },
  { id: "automations", label: "Automations", href: "/dashboard/automations", icon: Zap, section: "Admin", about: "Rules that act when a record changes: assign, notify, update a field." },
  { id: "integrations", label: "Integrations", href: "/dashboard/integrations", icon: Plug, section: "Admin", about: "Connections to your CRM, email, calendar and data providers. Settings opens it too." },
  { id: "canon-fields", label: "Canon fields", href: "/dashboard/canon-fields", icon: Combine, section: "Admin", about: "One field from many sources: which CRM or provider wins for each Canon field." },
  { id: "account-hierarchy", label: "Account hierarchy", href: "/dashboard/account-hierarchy", icon: Network, section: "Admin", about: "Parent and child accounts as one tree, with moves to review." },
  { id: "ai-fields", label: "AI fields", href: "/dashboard/fields", icon: Sparkles, section: "Admin", about: "Research questions answered on every account or person, with cited answers." },
  { id: "cli-pairing", label: "CLI Pairing", href: "/dashboard/cli-auth", icon: KeyRound, section: "Admin", about: "Pair the canon CLI and agents with this workspace, and revoke them. Settings opens it too." },
];

/** The Work module and the core task list share the same visibility rules. */
export function hiddenPages(hidden: readonly string[], includeTasks: boolean): readonly string[] {
  return includeTasks ? hidden : [...hidden, "my-work"];
}

/** The palette's extra group: the off-nav tools whose page a module's own entry doesn't already list. */
export function moreToolsSection(sections: readonly NavSection[]): NavSection | null {
  const shown = new Set(sections.flatMap((s) => s.items.flatMap((i) => [i.href, ...(i.id ? [`id:${i.id}`] : [])])));
  const candidates: readonly NavItem[] = [...MORE_TOOLS, { ...NAV_SLOTS["my-work"], id: "my-work", icon: CheckSquare }];
  const items = candidates.filter((i) => !shown.has(i.href) && !(i.id && shown.has(`id:${i.id}`)));
  return items.length ? { label: "More tools", items } : null;
}

export const PALETTE_SECTIONS: readonly NavSection[] = [...NAV_SECTIONS, { label: "More tools", items: MORE_TOOLS }];

/** Longest-prefix match so nested items don't double-highlight. */
export function isNavItemActive(pathname: string, href: string): boolean {
  if (href === "/dashboard") return pathname === "/dashboard";
  // A module's one entry opens its landing page, and stays active on every page of the module.
  const slug = /^\/dashboard\/m\/([^/?#]+)/.exec(href)?.[1];
  if (slug) return pathname === `/dashboard/m/${slug}` || pathname.startsWith(`/dashboard/m/${slug}/`);
  const object = /^\/dashboard\/records\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  if (object && recordListOf(object, "").href === href) return true;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** An org's own object, as the nav lists it (convex/customObjects.ts list). */
export type NavRecordObject = { apiName: string; pluralLabel: string; icon: string; archived: boolean };

/**
 * The sections with a Records group after Activity: one item per live custom
 * object (CP7d), each opening its generic list at /dashboard/records/<object>.
 * Archived objects are left out; with none, the sections are as they were.
 */
export function withRecordObjects(sections: readonly NavSection[], objects: readonly NavRecordObject[]): readonly NavSection[] {
  const items = objects.filter((o) => !o.archived).map((o) => ({ label: o.pluralLabel, href: `/dashboard/records/${o.apiName}`, icon: objectIcon(o.icon) }));
  if (!items.length) return sections;
  const at = sections.findIndex((s) => s.label === "Admin");
  const records: NavSection = { label: "Records", items };
  return at < 0 ? [...sections, records] : [...sections.slice(0, at), records, ...sections.slice(at)];
}

/** A place in the nav where a module shows Canon's own page (manifest NAV_SLOTS), with the id workspace.nav hides it by. */
export type NavLink = { id: string; label: string; href: string; icon: NavIcon; section: string; badge?: "dueTasks" };
/**
 * An installed module's nav entries (convex/modules.ts list): its own, when it has pages, and Canon pages it shows. An
 * own entry that takes a place in the nav has the place's `id` and the old URL that now opens it (`legacy`).
 */
export type NavModule = { moduleId?: string; reportsTakeover?: boolean; slug: string; nav: { label: string; icon: NavIcon; section: string; href: string; id?: string; legacy?: string } | null; links?: readonly NavLink[] };

export const MODULE_ICONS: Record<NavIcon, LucideIcon> = {
  box: Box, clipboard: ClipboardList, coins: Coins, receipt: Receipt, scale: Scale, target: Target, briefcase: Briefcase, chart: ChartColumn, map: MapPin,
  check: CheckSquare, inbox: Inbox, send: Send, layout: LayoutDashboard, linkedin: Linkedin, phone: Phone, radio: Radio, bot: Bot, plug: Plug, sparkles: Sparkles, key: KeyRound,
};

const slotOrder = (id: string | undefined) => (id ? (NAV_PAGES as readonly string[]).indexOf(id) : -1);

/** Insert by NAV_PAGES order, or append unslotted entries, keeping Reports last in Activity. */
function placed(items: readonly NavItem[], item: NavItem): NavItem[] {
  if (item.id === "reports") return [...items, item];
  const at = slotOrder(item.id);
  const before = items.findIndex((i) => i.id === "reports" || (at >= 0 && slotOrder(i.id) > at));
  return before < 0 ? [...items, item] : [...items.slice(0, before), item, ...items.slice(before)];
}

/**
 * The sections with each module on in the workspace (docs/modules.md, "Places in the nav"): an entry that takes a
 * place, or shows Canon's page there, sits where that page sits; other entries follow slotted pages, except Reports
 * stays last in Activity. A place Canon's own page still holds stays Canon's, and the module's entry for it doesn't show.
 * A place two modules take keeps the first, and the second entry goes in as a module's own. A section only modules fill
 * shows where the sections' order puts it.
 */
export function withModules(sections: readonly NavSection[], modules: readonly NavModule[]): readonly NavSection[] {
  if (!modules.length) return sections;
  if (modules.some((m) => m.moduleId === "@canon/reports" && m.reportsTakeover && m.nav)) {
    sections = sections.map((s) => ({ ...s, items: s.items.filter((i) => i.id !== "reports") }));
  }
  // The ICPs module owns ICPs once it is on (Canon's page turns read-only): its entry takes the ICPs place, so the
  // nav shows one ICPs link, the module's, where Canon's sat.
  // Reports on before it takes over shows Canon's Reports page in its place (it is off the fixed nav).
  modules = modules.map((m) => (m.moduleId === "@canon/reports" && !m.reportsTakeover && m.nav?.id === "reports" ? { ...m, nav: { ...m.nav, href: "/dashboard/dashboards" } } : m));
  const icpsModule = modules.some((m) => m.moduleId === "@canon/icps" && m.nav);
  if (icpsModule) sections = sections.map((s) => ({ ...s, items: s.items.filter((i) => i.id !== "icps") }));
  // While Canon's own page still holds a place, it keeps it, and a module entry for that place waits for its retirement.
  const builtIn = new Set(sections.flatMap((s) => s.items.map((i) => i.id)).filter(Boolean));
  const entries = modules.flatMap((m) => [
    ...(m.links ?? []).map((l): NavItem & { section: string } => ({ id: l.id as NavPage, label: l.label, href: l.href, icon: MODULE_ICONS[l.icon] ?? Box, section: l.section, ...(l.badge ? { badge: l.badge } : {}) })),
    ...(m.nav ? [{ ...(m.nav.id ? { id: m.nav.id as NavPage } : icpsModule && m.moduleId === "@canon/icps" ? { id: "icps" as NavPage } : {}), label: m.nav.label, href: m.nav.href, icon: MODULE_ICONS[m.nav.icon] ?? Box, section: m.nav.section }] : []),
  ]).filter((e) => !(e.id && builtIn.has(e.id)));
  const ordered = [...entries.filter((e) => e.id), ...entries.filter((e) => !e.id)];
  const added = (s: NavSection): NavSection => ({
    ...s,
    items: ordered.filter((e) => e.section === s.label).reduce<NavItem[]>((items, { section: _s, ...item }) => placed(items, item.id && items.some((i) => i.id === item.id) ? { ...item, id: undefined } : item), [...s.items]),
  });
  const all = SECTION_ORDER.map((label) => added(sections.find((s) => s.label === label) ?? { label, items: [] }));
  return [...all, ...sections.filter((s) => !(SECTION_ORDER as readonly string[]).includes(s.label))].filter((s) => s.items.length);
}

/** Where an old Canon URL, or one under it, now opens: the landing page of the module whose entry took its place, else null. */
export function movedTo(pathname: string, modules: readonly NavModule[]): string | null {
  const m = modules.find((x) => x.nav?.legacy && (x.nav.id !== "reports" || x.reportsTakeover === true) && (pathname === x.nav.legacy || pathname.startsWith(`${x.nav.legacy}/`)));
  return m?.nav ? m.nav.href : null;
}

/** The fixed sections with the Canon pages a workspace added (workspace.nav's navShown), each where it sits in its section. */
export function withTools(sections: readonly NavSection[], shown: readonly string[]): readonly NavSection[] {
  const added = MORE_TOOLS.filter((t) => shown.includes(t.id));
  if (!added.length) return sections;
  return sections.map((s) => ({ ...s, items: added.filter((t) => t.section === s.label).reduce<NavItem[]>((items, { section: _s, about: _a, ...item }) => placed(items, item), [...s.items]) }));
}

/**
 * The built-in sections, with the Canon pages the workspace added and its modules, less the pages workspace.nav
 * hides. Modules join first, so a section whose built-in pages are all hidden keeps its modules.
 */
export function visibleSections(hidden: readonly string[], modules: readonly NavModule[], shown: readonly string[] = []): readonly NavSection[] {
  return withoutHidden(withModules(withTools(NAV_SECTIONS, shown), modules), hidden);
}

/** The sections without the pages workspace.nav hides from the viewer; a section left empty goes too. */
export function withoutHidden(sections: readonly NavSection[], hidden: readonly string[]): readonly NavSection[] {
  if (!hidden.length) return sections;
  return sections.map((s) => ({ ...s, items: s.items.filter((i) => !i.id || !hidden.includes(i.id)) })).filter((s) => s.items.length);
}

/** The workspace's landing page if the viewer sees it, else the first page they do. */
export function homeHref(sections: readonly NavSection[], home: string): string {
  const items = sections.flatMap((s) => s.items);
  return (items.find((i) => i.id === home) ?? items.find((i) => i.id))?.href ?? HOME_HREF;
}

/** The unread notices that a teammate gave this person accounts (convex/accountHandovers.ts), which open Home first. */
export const HANDOVER_NOTICES = { module: "core:account-handover", limit: 20 };

type Available = { unipile?: boolean; chatgpt?: boolean; openrouter?: boolean; dialer?: boolean };
/** What the nav is worked out from. A read is null when it failed, and undefined while it loads. */
export type NavReads = {
  nav: { hidden: readonly string[]; shown: readonly string[]; home: string | null } | null | undefined;
  modules: readonly NavModule[] | null | undefined;
  available: Available | null | undefined;
  pages: readonly { slug: string; title: string; icon?: string; nav: string }[] | null | undefined;
  /** The viewer reads tasks. */
  tasks: boolean;
  objects?: readonly NavRecordObject[] | null;
  plural?: (object: string) => string | undefined;
};

/**
 * The sidebar's and the palette's sections, the palette's off-nav tools, and where /dashboard opens (null until its
 * reads have loaded). The browser (use-nav-sections.ts) and the server's /dashboard redirect (src/lib/dashboardLanding.ts)
 * both ask this, so they open the same page.
 */
export function navFor({ nav, modules, available, pages, tasks, objects, plural }: NavReads): { sections: readonly NavSection[]; tools: NavSection | null; home: string | null } {
  const hidden = hiddenPages(nav?.hidden ?? [], Boolean(nav && modules && tasks));
  const offered = (item: NavItem) => {
    if (item.id === "linkedin") return available?.unipile === true;
    if (item.id === "agents") return available?.chatgpt === true;
    if (item.id === "ai-fields") return available?.chatgpt === true || available?.openrouter === true;
    return true;
  };
  const named = withObjectLabels(visibleSections(hidden, modules ?? [], nav?.shown ?? []), plural ?? (() => undefined));
  const sections = withRecordObjects(named, objects ?? []).map((section) => ({ ...section, items: section.items.filter((item) => offered(item) && !(item.href.startsWith("/dashboard/m/dialer") && !available?.dialer)) }));
  const custom = (pages ?? []).filter((p) => p.nav === "main").map((p) => ({ id: p.slug, label: p.title, href: `/dashboard/p/${p.slug}`, icon: MODULE_ICONS[p.icon as keyof typeof MODULE_ICONS] ?? MODULE_ICONS.layout }));
  const all = withoutHidden(custom.length ? [...sections, { label: "Pages", items: custom }] : sections, hidden);
  // The off-nav tools, for the palette: the same availability and workspace.nav hiding as the sidebar.
  const more = moreToolsSection(all);
  const tools = (more && withoutHidden([{ ...more, items: more.items.filter(offered) }], hidden)[0]) ?? null;
  const loaded = nav !== undefined && modules !== undefined && available !== undefined;
  return { sections: all, tools, home: loaded ? homeHref(tools ? [...sections, tools] : sections, nav?.home ?? "accounts") : null };
}

/** The sections with each object's list named as the workspace calls the object. */
export function withObjectLabels(sections: readonly NavSection[], plural: (object: string) => string | undefined): readonly NavSection[] {
  return sections.map((s) => ({ ...s, items: s.items.map((i) => (i.object && plural(i.object) ? { ...i, label: plural(i.object)! } : i)) }));
}

export function getActiveSectionLabel(pathname: string, sections: readonly NavSection[] = PALETTE_SECTIONS): string | undefined {
  return sections.find((section) =>
    section.items.some((item) => isNavItemActive(pathname, item.href)),
  )?.label;
}

export function reportsModuleTarget(modules: readonly (NavModule & { moduleId: string })[], path: "reports" | "dashboards", query: string): string | null {
  const reports = modules.find((m) => m.moduleId === "@canon/reports" && m.reportsTakeover && m.nav);
  if (!reports?.nav) return null;
  const params = new URLSearchParams(query);
  const view = params.get("view");
  if (view === "targets") return `/dashboard/settings/targets${query ? `?${query}` : ""}`;
  const page = view === "stages" ? "stages" : params.has("d") ? "dashboards" : params.has("report") || path === "reports" ? "builder" : null;
  const href = page ? `/dashboard/m/${reports.slug}/${page}` : reports.nav.href;
  return `${href}${query ? `?${query}` : ""}`;
}
