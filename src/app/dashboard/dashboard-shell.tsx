"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { UserButton } from "@clerk/nextjs";
import { api } from "../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { ViewerGate } from "@/components/shell/viewer-gate";
import { ChevronRight, LifeBuoy, Menu, PanelLeftClose, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { BackgroundActivityDock, MobileActivityLink } from "@/components/background-activity-tray";
import { CustomizeProvider } from "@/components/customize/customize-mode";
import { Logo, LogoMark } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  getActiveSectionLabel,
  isNavItemActive,
} from "@/components/shell/nav";
import { useNavSections } from "@/components/shell/use-nav-sections";
import { AgentOnboardingOverlay, useAgentGate } from "@/components/shell/agent-onboarding";
import { FirstSyncBanner } from "@/components/shell/first-sync";
import { OvernightBanner } from "@/components/shell/overnight";
import { AccessPreviewBanner } from "@/components/shell/access-preview-banner";
import { AddPerson } from "@/components/crm/add-person";
import { AskCanon } from "@/components/shell/ask-canon";
import { CommandPalette, CommandScope, OPEN_PALETTE_EVENT } from "@/components/shell/command-palette";
import { AnswerCommands } from "@/components/shell/answer-commands";
import { OnboardingChecklist } from "@/components/shell/onboarding-checklist";
import { NotificationsBell } from "@/components/shell/notifications-bell";
import { DevOrgSwitcher, OrgSwitcher } from "@/components/shell/org-switcher";
import { useDueTaskCount } from "@/components/tasks/due-count";
import { ReminderHint } from "@/components/tasks/reminder-hint";
import { BringCallProvider } from "@/components/crm/bring-call";
import { DealClosed } from "@/components/records/deal-closed";
import { DealStays } from "@/components/crm/deal-in-crm";
import { RecordInspection } from "@/components/records/record-inspection";
import { warmRecordLink } from "@/components/records/record-part";
import { WorkspaceTheme } from "@/components/shell/workspace-theme";
import { DevUserButton } from "@/components/shell/dev-member-switcher";
import { useOnboardingSteps } from "@/hooks/use-onboarding-steps";
import { LOCAL_AUTH, CONVEX_AUTH } from "@/lib/authMode";
import { SUPPORT_EMAIL } from "@/lib/support";
import { ConvexUserButton } from "@/components/convex-sign-in";
import { LocalLinkDialog, LocalOrgSwitcher, LocalUserButton } from "@/components/local-auth-controls";

const DEV_MODE =
  (process.env.NODE_ENV !== "production" && !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) ||
  (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS === "true");

/** Overdue plus due-today tasks of the signed-in user; nothing when there are none. */
function DueTasksBadge({ collapsed }: { collapsed?: boolean }) {
  const count = useDueTaskCount();
  if (!count) return null;
  return (
    <span
      aria-label={`${count} tasks due`}
      className={cn("bg-primary px-1.5 font-mono text-[10px] text-primary-foreground", collapsed && "absolute right-1 top-0.5")}
    >
      {count}
    </span>
  );
}

const COLLAPSE_KEY = "fsgtm-sidebar-collapsed";

function ShellUserButton({ collapsed }: { collapsed?: boolean }) {
  if (CONVEX_AUTH) return <ConvexUserButton collapsed={collapsed} />;
  if (LOCAL_AUTH) return <LocalUserButton collapsed={collapsed} />;
  if (DEV_MODE) return <DevUserButton collapsed={collapsed} />;
  return (
    <UserButton
      showName={!collapsed}
      appearance={{
        elements: {
          avatarBox: "size-7",
          userButtonTrigger: cn(!collapsed && "w-full justify-start"),
          userButtonBox: "!flex-row-reverse",
          userButtonOuterIdentifier: "!text-sidebar-foreground/70",
        },
      }}
    />
  );
}

function ShellOrgSwitcher({ collapsed }: { collapsed?: boolean }) {
  if (LOCAL_AUTH || CONVEX_AUTH) return <LocalOrgSwitcher collapsed={collapsed} />;
  return DEV_MODE ? <DevOrgSwitcher collapsed={collapsed} /> : <OrgSwitcher collapsed={collapsed} />;
}

function ResearchInvitation() {
  const { mine } = useViewerSnapshot();
  const org = useOptionalQuery(api.shell.organization);
  const invitation = useOptionalQuery(api.researchSessions.myInvitation, org?.hasResearchInvitation && !mine.preview ? {} : "skip");
  if (!invitation) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted px-4 py-2 text-sm print:hidden">
      Your signup research is ready.
      <Link className="font-medium underline underline-offset-4" prefetch={false} href={`/start/${encodeURIComponent(invitation.token)}/claim`}>
        Choose a workspace for your buyer segments
      </Link>
    </div>
  );
}

/** Hosted only: whoever runs a self-hosted install supports it. */
function SupportLink({ collapsed }: { collapsed?: boolean }) {
  if (LOCAL_AUTH || CONVEX_AUTH) return null;
  return (
    <a
      href={`mailto:${SUPPORT_EMAIL}`}
      aria-label="Get help by email"
      title={`Email ${SUPPORT_EMAIL}`}
      className={cn("mx-2 mb-2 flex items-center gap-2.5 px-2 py-1.5 text-sm text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground", collapsed && "justify-center px-0")}
    >
      <LifeBuoy className="size-4 shrink-0" />{!collapsed && "Get help"}
    </a>
  );
}

function SidebarNav({ collapsed }: { collapsed: boolean }) {
  const pathname = usePathname();
  const [closed, setClosed] = useState<Set<string>>(() => new Set());

  // Re-open the section holding the active route on navigation.
  const sections = useNavSections();
  const active = getActiveSectionLabel(pathname, sections);
  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setClosed((prev) => {
      if (!prev.has(active)) return prev;
      const next = new Set(prev);
      next.delete(active);
      return next;
    });
  }, [active]);

  const toggle = (label: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });

  return (
    <nav className="flex-1 space-y-3 overflow-y-auto px-2 py-3">
      {sections.map((section) => {
        const isOpen = collapsed || !closed.has(section.label);
        const sectionActive = section.label === active;
        return (
          <div key={section.label}>
            {!collapsed && section.label !== "Workspace" && (
              <button
                type="button"
                onClick={() => toggle(section.label)}
                aria-expanded={isOpen}
                className="flex w-full items-center gap-2 px-2 py-1 text-xs font-medium text-sidebar-foreground/70 hover:text-sidebar-foreground"
              >
                <span
                  className={cn(
                    "size-[7px] shrink-0",
                    sectionActive ? "bg-sidebar-primary" : "bg-sidebar-border",
                  )}
                />
                <span className="flex-1 text-left">{section.label}</span>
                <ChevronRight className={cn("size-3 transition-transform", isOpen && "rotate-90")} />
              </button>
            )}
            {collapsed && section.label !== "Workspace" && <div className="mx-2 mb-1 h-px bg-sidebar-border first:hidden" />}
            {isOpen && (
              <div className="mt-0.5 space-y-0.5">
                {section.items.map((item) => {
                  const isActive = isNavItemActive(pathname, item.href);
                  const link = (
                    <Link
                      href={item.href}
                      aria-label={collapsed ? item.label : undefined}
                      aria-current={isActive ? "page" : undefined}
                      className={cn(
                        "relative flex items-center gap-2.5 px-2 py-1.5 text-sm transition-colors",
                        collapsed && "justify-center px-0",
                        isActive
                          ? "bg-sidebar-accent text-sidebar-accent-foreground"
                          : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground",
                      )}
                    >
                      <item.icon className="size-4 shrink-0" />
                      {!collapsed && <span className="flex-1">{item.label}</span>}
                      {item.badge === "dueTasks" && <DueTasksBadge collapsed={collapsed} />}
                    </Link>
                  );
                  return collapsed ? (
                    <Tooltip key={item.href}>
                      <TooltipTrigger asChild>{link}</TooltipTrigger>
                      <TooltipContent side="right">{item.label}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <div key={item.href}>{link}</div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
}

const viewerMode = CONVEX_AUTH ? "convex" : LOCAL_AUTH ? "local" : DEV_MODE ? "dev" : "clerk";

export function DashboardShell({ children }: { children: React.ReactNode }) {
  return (
    <ViewerGate mode={viewerMode}>
      <CommandScope><RecordInspection><BringCallProvider><CustomizeProvider><Shell>{children}</Shell></CustomizeProvider></BringCallProvider><DealClosed /><DealStays /></RecordInspection></CommandScope>
    </ViewerGate>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const steps = useOnboardingSteps();
  const gate = useAgentGate(pathname);

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === "true");
    } catch {
      // storage unavailable
    }
  }, []);

  const setCollapsedPersist = (v: boolean) => {
    setCollapsed(v);
    try {
      window.localStorage.setItem(COLLAPSE_KEY, String(v));
    } catch {
      // storage unavailable
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMobileOpen(false);
  }, [pathname]);

  return (
    <>
      {/* Until the user's agent has signed in, the app is greyed out and inert under the agent onboarding overlay. */}
      <div
        className={cn("flex h-dvh overflow-hidden print:block print:h-auto print:overflow-visible", gate.locked && "pointer-events-none select-none opacity-40 grayscale")}
        inert={gate.locked}
        aria-hidden={gate.locked || undefined}
        onPointerOverCapture={warmRecordLink}
        onFocusCapture={warmRecordLink}
        onClickCapture={warmRecordLink}
      >
        {/* The first stop for a keyboard: straight to the page, past the navigation. */}
        <a href="#main" className="sr-only z-50 bg-background px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:border focus:border-border">
          Skip to content
        </a>
        {/* Mobile header */}
        <div className="fixed inset-x-0 top-0 z-40 flex h-14 items-center justify-between border-b border-sidebar-border bg-sidebar px-4 text-sidebar-foreground md:hidden print:hidden">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              className="-ml-2 size-9 text-sidebar-foreground"
              aria-label="Open navigation"
              onClick={() => setMobileOpen(true)}
            >
              <Menu className="size-5" />
            </Button>
            <Link href="/dashboard">
              <Logo />
            </Link>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="size-9 text-sidebar-foreground"
              aria-label="Search"
              onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
            >
              <Search className="size-5" />
            </Button>
            <ShellUserButton collapsed />
          </div>
        </div>

        {/* Mobile drawer */}
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent
            side="left"
            className="w-[280px] gap-0 border-sidebar-border bg-sidebar p-0 text-sidebar-foreground"
          >
            <SheetTitle className="flex h-14 items-center border-b border-sidebar-border px-4">
              <Logo />
            </SheetTitle>
            <ShellOrgSwitcher />
            <button type="button" aria-label="Search records and commands" onClick={() => { setMobileOpen(false); window.dispatchEvent(new Event(OPEN_PALETTE_EVENT)); }}
              className="mx-2 mt-3 flex h-8 items-center gap-2 border border-sidebar-border px-2 text-xs text-sidebar-foreground/70 hover:bg-sidebar-accent">
              <Search className="size-4 shrink-0" /><span className="flex-1 text-left">Search records</span>
            </button>
            <NotificationsBell side="bottom" />
            <MobileActivityLink onNavigate={() => setMobileOpen(false)} />
            {/* One scroll column on a phone: the checklist follows the nav instead of pinning over it. */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              <SidebarNav collapsed={false} />
              <OnboardingChecklist steps={steps} />
              <SupportLink />
            </div>
          </SheetContent>
        </Sheet>

        {/* Desktop sidebar */}
        <aside
          className={cn(
            "hidden shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 md:flex print:hidden",
            collapsed ? "w-[60px]" : "w-64",
          )}
        >
          <div
            className={cn(
              "flex h-14 items-center border-b border-sidebar-border px-4",
              collapsed ? "justify-center px-0" : "justify-between",
            )}
          >
            {collapsed ? (
              <button type="button" onClick={() => setCollapsedPersist(false)} aria-label="Expand sidebar">
                <LogoMark size={28} />
              </button>
            ) : (
              <>
                <Link href="/dashboard">
                  <Logo />
                </Link>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Collapse sidebar"
                  onClick={() => setCollapsedPersist(true)}
                  className="size-8 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                >
                  <PanelLeftClose className="size-4" />
                </Button>
              </>
            )}
          </div>

          <ShellOrgSwitcher collapsed={collapsed} />
          <button type="button" aria-label="Search records and commands" onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
            className="mx-2 mt-3 flex h-8 items-center gap-2 border border-sidebar-border px-2 text-xs text-sidebar-foreground/70 hover:bg-sidebar-accent">
            <Search className="size-4 shrink-0" />{!collapsed && <><span className="flex-1 text-left">Search records</span><kbd className="font-mono text-[10px]">⌘K</kbd></>}
          </button>
          <NotificationsBell collapsed={collapsed} />
          <SidebarNav collapsed={collapsed} />

          <OnboardingChecklist steps={steps} collapsed={collapsed} />
          <SupportLink collapsed={collapsed} />

          <div className={cn("border-t border-sidebar-border py-3", collapsed ? "flex justify-center" : "px-4")}>
            <ShellUserButton collapsed={collapsed} />
          </div>
        </aside>

        <div className="print:hidden"><BackgroundActivityDock /></div>
        {/* Keep the scroll viewport above the 48px tray launchers and their 16px offsets. */}
        <main className="dashboard-ui relative outline-none mt-14 flex-1 overflow-y-auto bg-background md:mb-20 md:mt-0 print:m-0 print:overflow-visible" id="main" tabIndex={-1}>
          <WorkspaceTheme />
          <AccessPreviewBanner />
          {viewerMode === "clerk" && !gate.locked && <ResearchInvitation />}
          <FirstSyncBanner />
          {pathname !== "/dashboard/home" && <OvernightBanner />}
          <ReminderHint />
          {children}
        </main>

        {!gate.locked && <><CommandPalette /><AnswerCommands /><AddPerson /></>}
        {!gate.locked && <AskCanon />}
      </div>
      {gate.locked && <AgentOnboardingOverlay />}
      {LOCAL_AUTH && <LocalLinkDialog />}
    </>
  );
}
