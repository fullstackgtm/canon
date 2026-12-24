"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useQuery } from "convex/react";
import { useMailboxGrantsAvailable, useOutboundAvailable } from "@/hooks/use-outbound-available";
import { ArrowLeft } from "lucide-react";
import { api } from "../../../../convex/_generated/api";
import { ViewFrame } from "@/components/dashboard";
import { cn } from "@/lib/utils";
import { areaOf, settingsDef, visibleTabs, type SettingsAreaKey, type SettingsKey, type SettingsViewer } from "./catalog";
import { fiscalQuarterLabel, fiscalYearLabel } from "./workspace-form";
import { money } from "@/components/reports/pacing-chart";
import { fiscalYearName } from "../../../../modules/kernel/pacing";
import { currencyCode } from "../../../../modules/kernel/text";

const num = (n: number) => Math.round(n).toLocaleString("en-US");
const plural = (n: number, one: string) => `${num(n)} ${one}${n === 1 ? "" : "s"}`;

export type SettingsFact = [label: string, value: ReactNode];

export type SettingsSummary = {
  /** Right-aligned value in the table; undefined while loading. */
  value?: string;
  /** Facts for the rail. */
  facts: SettingsFact[];
};

/** Who's looking: admins see every page, admins and managers edit the workspace. */
export function useSettingsAccess() {
  const org = useQuery(api.shell.organizationContext)?.organization;
  const role = org?.currentUserRole;
  const features = useQuery(api.integrationsAvailable.status);
  return { loading: org === undefined, isAdmin: role === "admin", canEdit: role === "admin" || role === "manager", features };
}

/**
 * Who's looking and what the workspace needs, which together decide the pages they see (catalog.ts visibleTabs). A
 * page marked whenNeeded shows once a module that is on calls for it, or the workspace already set it up, so turning
 * a module off never strands what was configured.
 */
export function useSettingsViewer(): SettingsViewer {
  const { isAdmin, features } = useSettingsAccess();
  const outboundAvailable = useOutboundAvailable();
  const needs = useQuery(api.organizations.settingsNeeds);
  const targets = useQuery(api.targets.get, {});
  const feeds = useQuery(api.connectors.health);
  const outbound = useQuery(api.outbound.settings, outboundAvailable ? {} : "skip");
  // Consent a person gave to send from their own mailbox stays theirs to find and revoke after the module is off.
  const grantsAvailable = useMailboxGrantsAvailable();
  const me = useQuery(api.users.me, grantsAvailable ? {} : "skip");
  const grants = useQuery(api.mailboxGrants.mine, me ? { scope: { orgId: me.orgId, userId: me._id } } : "skip");
  const needed = (key: SettingsKey) => {
    if (key === "targets") return needs?.targets === true || !!targets?.plan;
    if (key === "feeds") return needs?.feeds === true || (feeds?.links?.length ?? 0) > 0 || (feeds?.personal?.length ?? 0) > 0;
    if (key === "outbound") return needs?.outbound === true || (outbound?.modules.length ?? 0) > 0 || (outbound?.slack.length ?? 0) > 0 || (outbound?.webhooks.length ?? 0) > 0 || (outbound?.rows.length ?? 0) > 0 || (grants?.grants.length ?? 0) > 0;
    return true;
  };
  return { isAdmin, features, needed };
}

/** One line per area for the Settings table, and the facts its rail shows. */
export function useSettingsSummaries(viewer: SettingsViewer): Record<SettingsAreaKey, SettingsSummary> {
  const org = useQuery(api.shell.organizationContext)?.organization;
  const users = useQuery(api.users.context)?.users;
  const permissions = useQuery(api.permissions.settings);
  const credits = useQuery(api.credits.summary);
  const webhooks = useQuery(api.recordWebhooks.list);
  const tokens = useQuery(api.cliAuth.list);
  const targets = useQuery(api.targets.get, {});
  const crm = useQuery(api.integrations.context);
  const providers = useQuery(api.providers.settings);
  const liveTokens = (tokens ?? []).filter((t) => !t.revokedAt && !t.expired);

  const members = users?.filter((u) => u.isActive && !u.isHidden);
  const narrowed = permissions?.roles.filter((r) => r.rules.length > 0) ?? [];
  const endpoints = webhooks?.endpoints ?? [];
  const failing = endpoints.filter((e) => e.enabled && e.lastDelivery?.status === "failed").length;
  const connected = [crm?.hubspot?.isActive && "HubSpot", crm?.salesforce?.isActive && "Salesforce"].filter((x): x is string => !!x);

  return {
    workspace: org
      ? {
          value: `${fiscalYearLabel(org.fiscalYearStartMonth)} ${fiscalQuarterLabel(org.fiscalYearStartMonth)} · ${org.defaultCurrency}`,
          facts: [
            ["Name", org.name],
            ["Fiscal year", `${fiscalYearLabel(org.fiscalYearStartMonth)} ${fiscalQuarterLabel(org.fiscalYearStartMonth)}`],
            ["Currency", org.defaultCurrency],
            ["Timezone", org.timezone.replace(/_/g, " ")],
            ...(viewer.needed("targets") && targets ? [[`${fiscalYearName(targets.year, targets.fyStart)} target`, targets.plan ? money(targets.plan.total, currencyCode(org.defaultCurrency)) : "Not set"] as SettingsFact] : []),
          ],
        }
      : { facts: [] },
    team: members
      ? {
          value: plural(members.length, "member") + (permissions ? ` · ${plural(permissions.teams.length, "team")}` : ""),
          facts: [
            ["Members", num(members.length)],
            ["Admins", num(members.filter((m) => m.role === "admin").length)],
            ["Managers", num(members.filter((m) => m.role === "manager").length)],
            ["Reps", num(members.filter((m) => m.role === "rep").length)],
            ...(permissions ? [["Teams", num(permissions.teams.length)] as SettingsFact, ["Access", narrowed.length ? `${plural(narrowed.length, "role")} narrowed` : "Everyone sees everything"] as SettingsFact] : []),
          ],
        }
      : { facts: [] },
    billing: credits
      ? {
          value: `${num(credits.spendable)} credits`,
          facts: [
            ["Credits to spend", num(credits.spendable)],
            ["Free left this month", `${num(credits.free.left)} of ${num(credits.free.allowance)}`],
            ["Bought", num(credits.balance)],
          ],
        }
      : { value: credits === null ? "" : undefined, facts: [] },
    integrations: crm
      ? {
          value: connected.length ? `${connected.join(" and ")} connected` : "No CRM connected",
          facts: [
            ["CRM", connected.length ? connected.join(", ") : "None connected"],
            ...(providers ? providers.capabilities.map((c): SettingsFact => [c.label, c.providers.find((p) => p.serving)?.label ?? "Bring your own key"]) : []),
          ],
        }
      : { facts: [] },
    agents: tokens
      ? {
          value: liveTokens.length ? plural(liveTokens.length, "agent") + " paired" : "None paired",
          facts: [
            ["Paired", num(liveTokens.length)],
            ...(webhooks ? [["Webhook endpoints", num(endpoints.length)] as SettingsFact, ...(failing ? [["Last delivery failed", num(failing)] as SettingsFact] : [])] : []),
          ],
        }
      : { facts: [] },
  };
}

/** An area's pages as tabs, the current one marked. With one page to show, there is nothing to switch between. */
export function SettingsTabs({ current }: { current: SettingsKey }) {
  const viewer = useSettingsViewer();
  const area = areaOf(current);
  const tabs = visibleTabs(area, viewer);
  // The page being looked at keeps its tab, whatever the viewer's role or the workspace's modules say.
  const shown = tabs.some((tab) => tab.key === current) ? tabs : area.tabs.filter((tab) => tab.key === current || tabs.includes(tab));
  if (shown.length < 2) return null;
  return (
    <nav aria-label={area.name} className="flex flex-wrap gap-x-5 gap-y-1" data-testid="settings-tabs">
      {shown.map((tab) => (
        <Link key={tab.key} href={tab.href} aria-current={tab.key === current ? "page" : undefined}
          className={cn("border-b-2 pb-1 text-sm", tab.key === current ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
          {tab.name}
        </Link>
      ))}
    </nav>
  );
}

/** The way back to Settings, with the page's area selected. */
export function SettingsBack({ current }: { current: SettingsKey }) {
  return (
    <Link href={`/dashboard/settings?selected=${areaOf(current).key}`} className="eyebrow inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-3.5 w-3.5" /> Settings
    </Link>
  );
}

/** The top of a settings page: its area's name, what the page covers, the way back and the area's other pages. */
export function SettingsPage({ area, children }: { area: SettingsKey; children: ReactNode }) {
  const def = settingsDef(area);
  return (
    <ViewFrame
      title={areaOf(area).name}
      description={def.description}
      controls={<div className="flex flex-wrap items-center gap-x-6 gap-y-2"><SettingsBack current={area} /><SettingsTabs current={area} /></div>}
    >
      {children}
    </ViewFrame>
  );
}
