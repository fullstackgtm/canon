/** Settings, as five areas. Each area is one row on the Settings page and a set of tabs, one per page it holds. */
import type { IntegrationFeature } from "../../../../convex/lib/integrationsAvailable.ts";

/** A settings page. Each keeps its own address, so links to it from the app, Stripe and sent emails still work. */
export type SettingsKey = "workspace" | "targets" | "data" | "team" | "permissions" | "audit" | "billing" | "connections" | "providers" | "emailLog" | "feeds" | "outbound" | "api" | "approvals" | "webhooks";
export type SettingsAreaKey = "workspace" | "team" | "billing" | "integrations" | "agents";

export type SettingsDef = {
  key: SettingsKey;
  /** The tab's label inside its area. */
  name: string;
  /** What the page covers, under its title. */
  description: string;
  href: string;
  /** Who sees the page: everyone, or admins only. */
  adminOnly?: boolean;
  /** Shown only when the deployment has this integration's keys. */
  feature?: IntegrationFeature;
  /**
   * Shown once the workspace needs it: a module that is on reads or sends through it, or the workspace already set it
   * up (settings-ui.tsx sets `needed`). A new workspace with no modules doesn't see it.
   */
  whenNeeded?: true;
};

export type SettingsArea = {
  key: SettingsAreaKey;
  name: string;
  /** One line for the area's row. */
  summary: string;
  /** What the area covers, for the rail. */
  description: string;
  /** Its pages, in tab order. The first one the viewer sees is where the area opens. */
  tabs: SettingsDef[];
};

/**
 * Five areas, each a job someone comes to Settings for. A page that used to be its own row is a tab of the area it
 * belongs to. Pipelines and the data model are on Customization; the pages a workspace adds to its sidebar are too.
 */
export const SETTINGS_AREAS: SettingsArea[] = [
  {
    key: "workspace",
    name: "Workspace",
    summary: "Name, fiscal year, currency and timezone",
    description: "The workspace's operating defaults, and moving its data in or out. The year's targets join here when a module that reads them is on.",
    tabs: [
      {
        key: "workspace",
        name: "General",
        description: "The workspace's name, when its fiscal year starts, its currency and timezone. Revenue reporting and health checks use them. Once a CRM is connected, its sync cadence is set here too.",
        href: "/dashboard/settings/workspace",
      },
      {
        key: "targets",
        name: "Targets",
        description:
          "One bookings target per fiscal year, set top down and split into teams, reps and months, with a pipeline coverage target. Everyone reads it; admins and managers set it. Reports pacing, Forecast and planning modules read it.",
        href: "/dashboard/settings/targets",
        whenNeeded: true,
      },
      {
        key: "data",
        name: "Import and export",
        description: "Move this workspace's records, history and settings out to an archive, or bring an archive from another Canon in, with the canon CLI.",
        href: "/dashboard/settings/data",
        adminOnly: true,
      },
    ],
  },
  {
    key: "team",
    name: "Team and access",
    summary: "Members, roles, teams and who sees what",
    description: "Everyone in the workspace, their role, manager and teams, what each role sees and changes, and the record of who did what.",
    tabs: [
      {
        key: "team",
        name: "Members",
        description: "Everyone in the workspace, their role and manager, and the teams they're on. Teams decide what \"their teams' records\" means in Permissions.",
        href: "/dashboard/settings/team",
      },
      {
        key: "permissions",
        name: "Permissions",
        description: "For each role, which records of each object its members see and change, and which fields they can't. View the app as any member to check.",
        href: "/dashboard/settings/permissions",
        adminOnly: true,
      },
      {
        key: "audit",
        name: "Audit log",
        description: "Read recorded operations, module writes and data-model changes in this workspace. Sensitive payloads are omitted.",
        href: "/dashboard/settings/audit",
        adminOnly: true,
      },
    ],
  },
  {
    key: "billing",
    name: "Billing and usage",
    summary: "Credits, invoices and what the workspace used",
    description: "The workspace's credits, buying more, invoices and saved cards in Stripe, and what was spent this month: credits by day, paid email hits and provider spend.",
    tabs: [
      {
        key: "billing",
        name: "Billing and usage",
        description: "The workspace's credits, buying more, invoices and saved cards in Stripe, and what was spent this month: credits by day, paid email hits and provider spend.",
        href: "/dashboard/settings/billing",
        feature: "billing",
      },
    ],
  },
  {
    key: "integrations",
    name: "Integrations",
    summary: "Your CRM, email and data providers",
    description: "What Canon is connected to: your CRM, mailboxes and calendars, the providers that find emails and send on LinkedIn, and, once a module uses them, connector feeds and what modules send out.",
    tabs: [
      {
        key: "connections",
        name: "Connections",
        description: "Connect your CRM, mailboxes, calendars, call recorders and the rest, and see how each is syncing.",
        href: "/dashboard/integrations",
      },
      {
        key: "providers",
        name: "Data providers",
        description:
          "Each data and sending capability, the provider that serves it in this workspace, whether its key is the workspace's own or the deployment's, and what a call costs. Admins and managers bring their own keys here.",
        href: "/dashboard/settings/providers",
      },
      {
        key: "emailLog",
        name: "Email logging",
        description: "BCC your address when you email a customer, or forward an email you received to it, and Canon puts it on the timeline of the people and companies on it.",
        href: "/dashboard/settings/email-logging",
        feature: "emailLog",
      },
      {
        key: "feeds",
        name: "Feeds",
        description: "Choose which modules can read your connected accounts. Integration managers also see workspace feed health and manage signed webhooks.",
        href: "/dashboard/settings/feeds",
        whenNeeded: true,
      },
      {
        key: "outbound",
        name: "Outbound",
        description:
          "Review and revoke consent for templates sent from your own mailbox. Admins also manage module channels, Slack mappings, webhook endpoints, messages and workspace do-not-contact rules.",
        href: "/dashboard/settings/outbound",
        whenNeeded: true,
      },
    ],
  },
  {
    key: "agents",
    name: "Agents and API",
    summary: "Your agents, approvals and webhooks",
    description: "How agents and your own code reach the workspace: the agents and CLIs paired with it, which of their calls wait for a person, and the endpoints Canon posts record changes to.",
    tabs: [
      {
        key: "api",
        name: "Connect your agent",
        description: "The assistants, agents and machines that reach the workspace: what each may do, and the way to end it. Connect a new one here, or pair one with canon login.",
        href: "/dashboard/cli-auth",
        adminOnly: true,
      },
      {
        key: "approvals",
        name: "Approvals",
        description: "Which risky agent calls run at once and which wait for a person, and the calls waiting on you now.",
        href: "/dashboard/settings/approvals",
      },
      {
        key: "webhooks",
        name: "Webhooks",
        description: "Canon posts a signed request to each endpoint when a record it watches is created, changed or deleted. Check each endpoint's recent deliveries here.",
        href: "/dashboard/settings/webhooks",
        adminOnly: true,
      },
    ],
  },
];

export const SETTINGS: SettingsDef[] = SETTINGS_AREAS.flatMap((area) => area.tabs);

export function settingsDef(key: SettingsKey): SettingsDef {
  return SETTINGS.find((item) => item.key === key)!;
}

export function isSettingsKey(value: string | null | undefined): value is SettingsKey {
  return SETTINGS.some((item) => item.key === value);
}

/** The area a page is a tab of. */
export function areaOf(key: SettingsKey): SettingsArea {
  return SETTINGS_AREAS.find((area) => area.tabs.some((tab) => tab.key === key))!;
}

/** The area a `?selected=` names: an area's own key, or a page's (links written before pages became tabs). */
export function selectedArea(value: string | null | undefined): SettingsAreaKey | null {
  const area = SETTINGS_AREAS.find((a) => a.key === value);
  if (area) return area.key;
  return isSettingsKey(value) ? areaOf(value).key : null;
}

/** What decides whether the viewer sees a page: their role, the deployment's integrations, and what the workspace needs. */
export type SettingsViewer = { isAdmin: boolean; features?: Partial<Record<IntegrationFeature, boolean>> | null; needed: (key: SettingsKey) => boolean };

/** An area's pages the viewer sees, in tab order. An area with none doesn't show. */
export function visibleTabs(area: SettingsArea, viewer: SettingsViewer): SettingsDef[] {
  return area.tabs.filter((tab) => (!tab.adminOnly || viewer.isAdmin) && (!tab.feature || viewer.features?.[tab.feature] === true) && (!tab.whenNeeded || viewer.needed(tab.key)));
}

/**
 * Where an old `/dashboard/settings?tab=` link now goes. Stripe returns and
 * links in sent emails still carry the old form.
 */
export function legacyTabHref(tab: string | null, search: URLSearchParams): string | null {
  switch (tab) {
    case "recording":
      return "/dashboard/integrations/dialer";
    case "workspace":
      return "/dashboard/settings/workspace";
    case "team":
    case "teams":
      return "/dashboard/settings/team";
    case "audit":
      return "/dashboard/settings/audit";
    case "permissions":
      return "/dashboard/settings/permissions";
    case "billing":
    case "usage":
      return search.get("credits") === "success" ? "/dashboard/settings/billing?credits=success" : "/dashboard/settings/billing";
    case "webhooks":
      return "/dashboard/settings/webhooks";
    case "ai":
      return "/dashboard/integrations?selected=chatgpt";
    case "pipelines":
      return "/dashboard/customization/pipelines";
    case "data-model":
    case "dataModel":
      return "/dashboard/customization/data-model";
    case "automations":
      return "/dashboard/automations";
    default:
      return null;
  }
}
