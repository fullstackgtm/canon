"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { ArrowRight, CalendarDays, ChartColumn, Combine, Mail, MessageCircleReply, Plug, Search, Target, TrendingUp, Users, Zap } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { can } from "../../../../convex/lib/capabilities";
import type { Capability } from "../../../../modules/kernel/capabilities";
import { ActivityRow } from "@/components/background-activity-tray";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { MorningEmail } from "@/components/shell/email-switch";
import { InstallBackupsNotice } from "@/components/shell/install-backups";
import { ModuleUpdates } from "@/components/shell/module-updates";
import { DailyImports } from "@/components/shell/overnight";
import { LoadingRows, ViewFrame } from "@/components/dashboard";
import { useNav } from "@/components/shell/use-nav-sections";
import { warmAddRecords } from "@/components/crm/add-records-dialog";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { openAddPerson } from "@/lib/open-add-person";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { useSetup } from "@/hooks/use-onboarding-steps";
import { partitionBackgroundActivity } from "@/lib/background-activity";
import { HomeFindings } from "@/components/crm/conversation-findings";
import { WebsiteFormGoal } from "@/components/crm/website-form";
import { BookingLinkGoal } from "./booking-link-goal";
import { DealTwinsNotice } from "@/components/crm/deal-twins";
import { RegionNotice } from "./region-notice";
import { StoppedConnections } from "./stopped-connections";
import { DailyBriefs } from "./daily-briefs";
import { Today, type SetupStep, type TodayIs } from "./today";

/** `needs`: what a role must be able to do for the shortcut to lead anywhere. */
const goals: { id: string; label: string; icon: typeof Search; needs?: Capability }[] = [
  { id: "accounts", label: "Find customers", icon: Search },
  { id: "people", label: "Find a contact", icon: Users },
  { id: "integrations", label: "Bring in CRM data", icon: Plug, needs: "integrations.manage" },
  { id: "deals", label: "Manage pipeline", icon: TrendingUp },
  { id: "reports", label: "Explore insights", icon: ChartColumn },
  { id: "automations", label: "Automate a workflow", icon: Zap, needs: "automations.manage" },
];

export default function HomePage() {
  const { sections, tools, home } = useNav();
  const setup = useSetup();
  const steps = setup ?? [];
  const { me, mine } = useViewerSnapshot();
  const session = useViewerSession();
  // What stands around Today is read once Today is known, so its rows come first and nothing goes away again: Today
  // offers the setup step itself once nothing else waits, and in an empty workspace only notices and imports stand under it.
  // Each viewer's own: view-as starts and ends on this page.
  const [settled, setSettled] = useState<{ scope: string; is: TodayIs }>();
  const onSettled = useCallback((is: TodayIs) => setSettled({ scope: mine.scope, is }), [mine.scope]);
  const today = settled?.scope === mine.scope ? settled.is : undefined;
  const only = today === undefined || today === "start";
  const calendar = useOptionalQuery(api.calendarFeeds.mine, only ? "skip" : {});
  const activity = useQuery(api.activity.background, {});
  const hostedMail = useIntegrationAvailable("unipile");
  const items = [...sections.flatMap((section) => section.items), ...(tools?.items ?? [])];
  const reachable = (step: (typeof steps)[number]) => Boolean(step.href) && items.some((item) => item.href === step.href?.split(/[?#]/)[0]);
  const next = steps.find((step) => !step.done && !step.optional && reachable(step));
  const ways = ["add_records", "connect_crm", "link_mailbox"].flatMap((id): SetupStep[] => {
    const step = steps.find((s) => s.id === id && s !== next && !s.done);
    return step?.href ? [{ href: step.href, label: step.label }] : [];
  });
  const runs = items.find((item) => item.id === "runs");
  const hrefOf = (id: string) => items.find((item) => item.id === id)?.href;
  const { active, recent } = partitionBackgroundActivity(activity ?? []);
  const failed = recent.filter((entry) => entry.status === "failed");
  const destinations = goals.flatMap((goal) => {
    const item = items.find((entry) => entry.id === goal.id);
    return item && (!goal.needs || can(me, goal.needs)) ? [{ ...goal, item }] : [];
  });
  const mailbox = steps.find((step) => step.id === "link_mailbox" && !step.done)?.href;
  const groups = [
    { title: "Needs attention", entries: failed },
    { title: "In progress", entries: active },
    { title: "Recently completed", entries: recent.filter((entry) => entry.status === "completed") },
  ];
  return (
    <ViewFrame title="Home" actions={[{ id: "home-add-person", label: "Add a person", onClick: () => openAddPerson(session), onReach: warmAddRecords, primary: true }]} secondaryActions={runs && <Link className="view-action" href={runs.href}>View all runs</Link>}>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(16rem,2fr)]">
        <div className="min-w-0 space-y-6">
          <StoppedConnections />
          <Today key={mine.scope} pages={home ? { deals: hrefOf("deals"), people: hrefOf("people"), accounts: hrefOf("accounts"), tasks: hrefOf("my-work") } : undefined}
            setup={next?.href ? { href: next.href, label: next.label, hint: next.hint } : setup && null} ways={ways} onSettled={onSettled} />
          {today && <>
            <DealTwinsNotice />
            <RegionNotice />
            <InstallBackupsNotice />
            <ModuleUpdates />
            {home && <HomeFindings />}
            <DailyImports />
          </>}
          {!only && <DailyBriefs />}
          <section aria-label="Activity" id="activity" className="space-y-6">
            {activity === undefined ? (only ? null : <LoadingRows count={3} />) : activity.length === 0 ? !only && (
              <div className="border border-border p-5">
                <h2 className="font-medium">No recent research, imports or syncs</h2>
                <p className="mt-1 text-sm text-muted-foreground">Track research, imports and syncs here as they run.</p>
              </div>
            ) : groups.map(({ title, entries }) => entries.length > 0 && (
              <section key={title}>
                <h2 className="mb-2 text-sm font-medium">{title} · {entries.length}</h2>
                <div className="divide-y divide-border border border-border">
                  {entries.map((entry) => <ActivityRow key={entry.id} entry={entry} />)}
                </div>
              </section>
            ))}
          </section>
          {!only && <MorningEmail />}
        </div>
        {!only && (!home || destinations.length > 0 || (next && today !== "setup")) && <section aria-label="Next steps" className="space-y-5">
          {home && next?.href && today !== "setup" && (
            <div className="border border-border bg-muted/30 p-4">
              <h2 className="text-xs font-medium text-muted-foreground">Suggested next step</h2>
              <Link href={next.href} className="mt-2 flex items-center justify-between gap-3 font-medium hover:underline">
                {next.label}<ArrowRight className="size-4 shrink-0" />
              </Link>
              {next.hint && <p className="mt-1 text-sm text-muted-foreground">{next.hint}</p>}
            </div>
          )}
          {destinations.length > 0 && <h2 className="text-sm font-medium">What would you like to do?</h2>}
          {!home ? <LoadingRows count={3} /> : <div className="divide-y divide-border">
            {mailbox && <Link href={mailbox} className="flex items-center gap-3 py-3 text-sm hover:underline">
              <Mail className="size-4" />Start from your mailbox<span className="ml-auto text-xs text-muted-foreground">{hostedMail ? "Gmail, Outlook and others" : "Gmail, Microsoft 365 and others"}</span>
            </Link>}
            {calendar?.calendar === null && !mine.preview && mine.objects.meeting?.read && <Link href="/dashboard/integrations/calendar" className="flex items-center gap-3 py-3 text-sm hover:underline">
              <CalendarDays className="size-4" />See your buyer meetings<span className="ml-auto text-xs text-muted-foreground">Google Calendar or Outlook</span>
            </Link>}
            {destinations.map(({ id, label, icon: Icon, item }) => (
              <Link key={id} href={item.href} className="flex items-center gap-3 py-3 text-sm hover:underline">
                <Icon className="size-4" />{label}<span className="ml-auto text-xs text-muted-foreground">{item.label}</span>
              </Link>
            ))}
            <WebsiteFormGoal />
            <BookingLinkGoal />
            {hrefOf("deals") && <Link href="/dashboard/revenue" className="flex items-center gap-3 py-3 text-sm hover:underline">
              <Target className="size-4" />See if the quarter will make it<span className="ml-auto text-xs text-muted-foreground">This quarter</span>
            </Link>}
            {hrefOf("people") && <Link href="/dashboard/outreach" className="flex items-center gap-3 py-3 text-sm hover:underline">
              <MessageCircleReply className="size-4" />See who answers you<span className="ml-auto text-xs text-muted-foreground">What gets answers</span>
            </Link>}
            {items.some((item) => item.id === "accounts") && <Link href="/dashboard/duplicates" className="flex items-center gap-3 py-3 text-sm hover:underline">
              <Combine className="size-4" />Review duplicates
            </Link>}
          </div>}
        </section>}
      </div>
    </ViewFrame>
  );
}
