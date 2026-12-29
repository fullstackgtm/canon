/**
 * Where modules and Canon's own pages sit in the nav. The sidebar reads these on every page, so this file imports
 * nothing. `manifest.ts` and `recipes/models.ts` export them too, but bring the module and recipe parsers with them.
 */
export const NAV_ICONS = ["box", "clipboard", "coins", "receipt", "scale", "target", "briefcase", "chart", "map", "check", "inbox", "send", "layout", "linkedin", "phone", "radio", "bot", "plug", "sparkles", "key"] as const;
export type NavIcon = (typeof NAV_ICONS)[number];
export const NAV_SECTIONS = ["CRM", "Work", "Activity", "Admin"] as const;
/**
 * The places in the nav for Canon's pages that are not core (docs/modules.md, "Places in the nav"), each under the id
 * workspace.nav hides it by, in its section. A module shows Canon's page there (`links`) or takes the place with its
 * own entry (`nav.slot`): it keeps the place's position and id, and the page's old URL, and every URL under it, opens
 * the module.
 */
export const NAV_SLOTS = {
  icps: { section: "CRM", label: "ICPs", icon: "target", href: "/dashboard/icps" },
  audiences: { section: "CRM", label: "Audiences", icon: "send", href: "/dashboard/audiences" },
  "my-work": { section: "Work", label: "My work", icon: "check", href: "/dashboard/tasks", badge: "dueTasks" },
  review: { section: "Work", label: "Review", icon: "inbox", href: "/dashboard/facts" },
  reports: { section: "Activity", label: "Reports", icon: "layout", href: "/dashboard/dashboards" },
  linkedin: { section: "Activity", label: "LinkedIn", icon: "linkedin", href: "/dashboard/linkedin" },
  dialer: { section: "Activity", label: "Dialer", icon: "phone", href: "/dashboard/dialer" },
  runs: { section: "Activity", label: "Runs", icon: "radio", href: "/dashboard/runs" },
  agents: { section: "Activity", label: "Agents", icon: "bot", href: "/dashboard/agents" },
  integrations: { section: "Admin", label: "Integrations", icon: "plug", href: "/dashboard/integrations" },
  "ai-fields": { section: "Admin", label: "AI fields", icon: "sparkles", href: "/dashboard/fields" },
  "cli-pairing": { section: "Admin", label: "Connect your agent", icon: "key", href: "/dashboard/cli-auth" },
} as const satisfies Record<string, { section: (typeof NAV_SECTIONS)[number]; label: string; icon: NavIcon; href: string; badge?: "dueTasks" }>;
export type NavSlot = keyof typeof NAV_SLOTS;

/**
 * The pages a workspace can hide from the sidebar and the command palette (src/components/shell/nav.ts). Settings and
 * Recipes always show, so an admin can always undo a change here.
 */
export const NAV_PAGES = ["accounts", "people", "icps", "audiences", "my-work", "review", "deals", "reports", "linkedin", "dialer", "runs", "agents", "integrations", "ai-fields", "cli-pairing", "automations", "canon-fields", "account-hierarchy"] as const;
export type NavPage = (typeof NAV_PAGES)[number];
/** The pages Canon can open on: Home, which everyone has, or one of the first twelve above. */
export const NAV_HOMES: readonly NavHome[] = ["home", ...NAV_PAGES.slice(0, 12)];
export type NavHome = "home" | NavPage;
