import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { act, createElement, StrictMode, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { getFunctionName, type FunctionReference } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as nav from "../src/components/shell/nav.ts";
import { NAV_SLOTS } from "../modules/kernel/manifest.ts";
import { api } from "../convex/_generated/api.js";
import type { Id } from "../convex/_generated/dataModel";
import * as sessionHooks from "../src/components/shell/viewer-session.ts";
import * as snapshotHooks from "../src/components/shell/viewer-snapshot.ts";
import { can } from "../convex/lib/capabilities.ts";
import * as workspaceLink from "../convex/lib/workspaceLink.ts";
import { viewerObserver } from "../src/components/shell/viewer-observer.ts";
import { safeInternalPath } from "../src/lib/safeUrl.ts";
import type { ViewerSession } from "../src/lib/viewer-session.ts";

const require = createRequire(import.meta.url);
const childrenOnly = ({ children }: { children?: ReactNode }) => children;
const empty = () => null;
const stubs: Record<string, unknown> = {
  "../../../convex/_generated/api": { api },
  "@/components/shell/viewer-snapshot": snapshotHooks,
  "@/components/integration-gate": { IntegrationGate: childrenOnly },
  "@/lib/authMode": { LOCAL_AUTH: false, CONVEX_AUTH: false },
  "@/components/convex-sign-in": { ConvexUserButton: empty },
  "@/components/local-auth-controls": { LocalLinkDialog: empty, LocalOrgSwitcher: empty, LocalUserButton: empty },
  "next/link": { default: ({ children, ...props }: { children?: ReactNode }) => createElement("a", props, children) },
  "next/navigation": { usePathname: () => "/dashboard/integrations" },
  "@clerk/nextjs": {},
  "@/lib/utils": { cn: require("clsx").clsx },
  "@/lib/use-optional-query": { useOptionalQuery: () => undefined },
  "@/lib/support": { SUPPORT_EMAIL: "support@example.test" },
  "@/components/background-activity-tray": { BackgroundActivityDock: empty, MobileActivityLink: () => createElement("a", { href: "/dashboard/home#activity" }, "Activity") },
  "@/components/shell/overnight": { OvernightBanner: empty, searchTime: () => "" },
  "@/components/tasks/reminder-hint": { ReminderHint: empty },
  "@/components/shell/first-sync": { FirstSyncBanner: empty },
  "@/components/shell/access-preview-banner": { AccessPreviewBanner: empty },
  "@/components/logo": { Logo: empty, LogoMark: empty },
  "@/components/ui/button": { Button: childrenOnly },
  "@/components/ui/sheet": {
    // Render drawer contents even while closed, so SSR checks the mobile path too.
    Sheet: childrenOnly,
    SheetContent: ({ children }: { children?: ReactNode }) => createElement("section", { "data-mobile-drawer": true }, children),
    SheetTitle: childrenOnly,
  },
  "@/components/ui/tooltip": { Tooltip: childrenOnly, TooltipTrigger: childrenOnly, TooltipContent: childrenOnly },
  "@/components/shell/nav": nav,
  "@/components/shell/use-nav-sections": { useNavSections: () => nav.visibleSections([], [{ slug: "work", nav: null, links: [{ id: "my-work", ...NAV_SLOTS["my-work"] }, { id: "review", ...NAV_SLOTS.review }] }, { slug: "dialer", nav: { id: "dialer", label: "Dialer", icon: "phone", section: "Activity", href: "/dashboard/m/dialer/dialer", legacy: "/dashboard/dialer" } }]) },
  "@/components/records/record-inspection": { RecordInspection: childrenOnly },
  "@/components/records/record-part": { warmRecordLink: empty },
  "@/components/customize/customize-mode": { CustomizeProvider: childrenOnly },
  "@/components/shell/command-palette": { CommandPalette: empty, CommandScope: childrenOnly },
  "@/components/shell/answer-commands": { AnswerCommands: empty },
  "@/components/shell/viewer-gate": { ViewerGate: childrenOnly },
  "@/components/shell/agent-onboarding": { AgentOnboardingOverlay: empty, useAgentGate: () => ({ locked: false, domain: null }) },
  "@/components/shell/ask-canon": { AskCanon: empty },
  "@/components/crm/add-person": { AddPerson: empty },
  "@/components/records/deal-closed": { DealClosed: empty },
  "@/components/crm/deal-in-crm": { DealStays: empty },
  "@/components/crm/bring-call": { BringCallProvider: childrenOnly },
  "@/components/shell/onboarding-checklist": { OnboardingChecklist: empty },
  "@/components/shell/notifications-bell": { NotificationsBell: empty },
  "@/components/shell/org-switcher": { DevOrgSwitcher: empty, OrgSwitcher: empty },
  "@/components/shell/workspace-theme": { WorkspaceTheme: empty },
  "@/components/shell/dev-member-switcher": { DevUserButton: empty },
  "@/hooks/use-onboarding-steps": { useOnboardingSteps: () => [] },
  "@/components/tasks/due-count": { useDueTaskCount: () => 0 },
};
function load<T>(path: string, modules: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/" + path + ".tsx", import.meta.url), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {} as T;
  runInNewContext(outputText, {
    exports,
    process: { env: { NEXT_PUBLIC_FSGTM_UI_SMOKE_BYPASS: "true" } },
    window: globalThis.window,
    document: globalThis.document,
    require: (id: string) => {
      if (Object.hasOwn(modules, id)) return modules[id];
      assert.ok(["react", "react/jsx-runtime", "lucide-react"].includes(id), `Unexpected shell dependency: ${id}`);
      return require(id);
    },
  });
  return exports;
}

type Shell = typeof import("../src/app/dashboard/dashboard-shell");
const exports = load<Shell>("app/dashboard/dashboard-shell", stubs);

for (const [surface, pattern] of [
  ["desktop sidebar", /<aside\b[^>]*>([\s\S]*?)<\/aside>/],
  ["mobile drawer", /<section data-mobile-drawer="true">([\s\S]*?)<\/section>/],
] as const) {
  test(`${surface} renders navigation with work and review destinations`, () => {
    assert.ok(exports.DashboardShell);
    const html = renderToStaticMarkup(createElement(exports.DashboardShell, null, null));
    const sidebar = html.match(pattern)?.[1];
    assert.ok(sidebar, `${surface} must render`);
    if (surface === "mobile drawer") assert.ok(sidebar.includes("/dashboard/home#activity"));
    assert.match(sidebar, /<nav\b/);
    const navigation = sidebar.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.ok(navigation);
    assert.deepEqual([...navigation.matchAll(/href="([^"]+)"/g)].map((match) => match[1]), [
      // The fixed nav is Accounts, People, Opportunities, Settings and Customization (2026-12-05); modules add the rest.
      "/dashboard/accounts", "/dashboard/contacts",
      "/dashboard/tasks", "/dashboard/facts",
      "/dashboard/deals", "/dashboard/m/dialer/dialer",
      "/dashboard/settings", "/dashboard/customization",
    ]);
    assert.match(sidebar, /href="\/dashboard\/contacts"/);
    assert.match(sidebar, />People<\/span>/);
    assert.match(sidebar, />My work<\/span>/);
    assert.match(sidebar, />Review<\/span>/);
    assert.match(sidebar, /aria-expanded="true"/);
    if (surface === "desktop sidebar") assert.match(sidebar, /aria-label="Search records and commands"/);
  });
}

test("self-hosted recovery can render sign out without subscribing to a closed client", () => {
  const modules = {
    ...stubs,
    "convex/react": { useQuery: (_ref: unknown, args: unknown) => {
      if (args !== "skip") assert.fail("queried a closed client");
    } },
    "../../convex/_generated/api": { api },
    "@convex-dev/auth/react": { useAuthActions: () => ({ signOut: empty }) },
    "@/components/ui/dialog": {},
    "@/components/ui/dropdown-menu": Object.fromEntries(["", "Trigger", "Content", "Item"].map((part) => [`DropdownMenu${part}`, ({ children }: { children?: unknown }) => children])),
    "@/lib/localLinks": {},
    "./local-password-forms": {},
    "./only-this-computer": {},
    "./ui/button": {},
    "../lib/convexAuthError": {},
    "../lib/localSignIn": {},
  };
  const { LocalUserButton } = load<typeof import("../src/components/local-auth-controls")>("components/local-auth-controls", modules);
  const { ConvexUserButton } = load<typeof import("../src/components/convex-sign-in")>("components/convex-sign-in", modules);
  for (const button of [LocalUserButton, ConvexUserButton]) {
    assert.match(renderToStaticMarkup(createElement(button, { collapsed: true })), /Sign out/);
  }
});

test("the live shell isolates batched viewer and auth changes and delivers only a requested matching preview", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  const root = createRoot(container);
  const pushes: string[] = [];
  const notices: string[] = [];
  const subscribers = new Set<ViewerSession>();
  function ViewerToaster() {
    const session = sessionHooks.useViewerSession();
    // Sonner subscribes in a passive effect and does not replay notices emitted before it mounted.
    useEffect(() => {
      subscribers.add(session);
      return () => { subscribers.delete(session); };
    }, [session]);
    return null;
  }
  const subscriptions = new Set<() => void>();
  const writes: string[] = [];
  const me = { _id: "A", orgId: "org", role: "admin" };
  const mine = { orgId: "org", role: "admin", scope: "all", objects: {}, preview: null };
  const preview = { ...mine, role: "rep", scope: "preview", preview: { asUserId: "member", asName: "Member" } };
  const data: Record<string, unknown> = { "users:me": me, "permissions:mine": { ...mine, scope: undefined } };
  const update = (user: typeof me, grants: unknown) => {
    Object.assign(data, { "users:me": user, "permissions:mine": grants });
    for (const refresh of subscriptions) refresh();
  };
  const client = {
    watchQuery: (ref: FunctionReference<"query">) => ({
      localQueryResult: () => data[getFunctionName(ref)],
      onUpdate: (listener: () => void) => {
        subscriptions.add(listener);
        return () => subscriptions.delete(listener);
      },
    }),
    mutation: async (ref: FunctionReference<"mutation">) => { writes.push(getFunctionName(ref)); return null; },
  };
  let activeClient = client;
  const invalidated = new Set<typeof client>();
  const observers = new Map<typeof client, () => void>();
  function loseAuth() {
    invalidated.add(activeClient);
    const invalidate = observers.get(activeClient);
    assert.ok(invalidate);
    invalidate();
    assert.equal(current.isActive(), false);
  }
  const modules: Record<string, unknown> = {
    ...stubs,
    "@/lib/authMode": { LOCAL_AUTH: true, CONVEX_AUTH: false },
    "@/components/convex-auth-lifetime": {
      observeConvexAuth: (bound: typeof client, invalidate: () => void) => {
        if (invalidated.has(bound)) invalidate();
        else observers.set(bound, invalidate);
        return () => observers.delete(bound);
      },
    },
    "next/navigation": { usePathname: () => "/dashboard", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: (url: string) => pushes.push(url) }) },
    "convex/react": { useConvex: () => activeClient, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) },
    "./viewer-session": sessionHooks,
    "./viewer-snapshot": snapshotHooks,
    "../../../convex/lib/capabilities": { can },
    "../../../convex/lib/workspaceLink": workspaceLink,
    "./viewer-observer": { viewerObserver },
    "./viewer-toaster": { ViewerToaster },
    "@/lib/safeUrl": { safeInternalPath },
    "@/lib/viewer-toast": { viewerToast: (session: ViewerSession) => ({
      success: (message: string) => { if (subscribers.has(session)) notices.push(message); },
      error: assert.fail,
    }) },
  };
  const intents = load<typeof import("../src/components/shell/preview-intent")>("components/shell/preview-intent", modules);
  modules["./preview-intent"] = intents;
  modules["@/components/shell/viewer-gate"] = load("components/shell/viewer-gate", modules);
  const { DashboardShell } = load<Shell>("app/dashboard/dashboard-shell", modules);
  let current!: ViewerSession;
  let start!: () => void;
  let edit!: (value: string) => void;
  function Child() {
    const session = sessionHooks.useViewerSession();
    const begin = intents.useStartPreview();
    const [draft, setDraft] = useState("new");
    useLayoutEffect(() => {
      current = session;
      start = () => void begin({ asUserId: "member" as Id<"users">, to: "/dashboard/deals" });
      edit = setDraft;
    }, [session, begin]);
    return createElement("output", null, draft);
  }
  const render = () => root.render(createElement(StrictMode, null, createElement(DashboardShell, null, createElement(Child))));
  await act(async () => render());
  assert.equal(container.querySelector("output"), null);
  await act(async () => update(me, { ...mine, orgId: "another" }));
  assert.equal(container.querySelector("output"), null);
  await act(async () => update(me, mine));
  const first = current;
  await act(async () => edit("private"));
  await act(async () => update({ ...me }, { ...mine }));
  assert.equal(current, first);
  assert.equal(container.querySelector("output")?.textContent, "private");
  await act(async () => {
    const resolved = first.run(async client => {
      await client.step(async () => 1);
      return client.mutation(api.permissions.stopPreview, {});
    }, () => assert.fail(), () => assert.fail());
    update({ ...me, _id: "B" }, mine);
    assert.equal(first.isActive(), false);
    update(me, mine);
    assert.equal(await resolved, "cancelled");
  });
  assert.deepEqual(writes, []);
  assert.notEqual(current, first);
  assert.equal(container.querySelector("output")?.textContent, "new");
  await act(async () => {
    start();
    update({ ...me, _id: "B" }, mine);
    update(me, preview);
  });
  assert.deepEqual(writes, ["permissions:startPreview"]);
  assert.deepEqual(pushes, []);
  assert.deepEqual(notices, []);
  await act(async () => update(me, mine));
  await act(async () => { start(); update(me, preview); });
  await act(async () => update(me, { ...preview }));
  assert.deepEqual(pushes, ["/dashboard/deals"]);
  assert.deepEqual(notices, ["Viewing as Member. Changes are off until you exit."]);

  const revoked = current;
  const staleQueries = [...subscriptions];
  await act(async () => {
    const unexpected = () => assert.fail("lost auth published a result");
    const pending = revoked.run(c => c.step(async () => 1), unexpected, unexpected);
    loseAuth();
    update(me, mine);
    assert.equal(await pending, "cancelled");
    assert.equal(await revoked.run(c => c.mutation(api.permissions.stopPreview, {}), unexpected, unexpected), "cancelled");
  });
  assert.equal(container.querySelector("output"), null);
  const closedClient = { ...client, watchQuery: () => assert.fail("queried a closed client") };
  invalidated.add(closedClient);
  activeClient = closedClient;
  await act(async () => render());
  assert.equal(container.querySelector("output"), null);
  activeClient = { ...client };
  await act(async () => render());
  const second = current;
  assert.ok(second.isActive());
  await act(async () => {
    loseAuth();
    activeClient = { ...client };
    update(me, undefined);
    render();
  });
  assert.equal(container.querySelector("output"), null);
  await act(async () => update(me, mine));
  assert.notEqual(current, second);
  assert.ok(current.isActive());
  await act(async () => { for (const refresh of staleQueries) refresh(); });
  assert.equal(revoked.isActive(), false);
  assert.deepEqual(writes, ["permissions:startPreview", "permissions:startPreview"]);
  await act(async () => root.unmount());
  assert.equal(current.isActive(), false);
  assert.equal(subscriptions.size, 0);
  assert.equal(observers.size, 0);
});

test("a link in an email opens its workspace, also for someone who has none open, but only on the pages emails open", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(window, { location: { hash: "#morning-email" } });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const went = async (link: string, orgId: string | null, refuse = false) => {
    const url = new URL(link, "https://canon.test"), did: string[] = [];
    const clerk = { setActive: async (to: { organization: string; redirectUrl: string }) => { did.push(`${to.organization} ${to.redirectUrl}`); if (refuse) throw new Error("not a member"); } };
    const params = new URLSearchParams(url.search), router = { replace: (to: string) => did.push(to) };
    const { ViewerGate } = load<typeof import("../src/components/shell/viewer-gate")>("components/shell/viewer-gate", {
      ...stubs,
      "@clerk/nextjs": {
        useClerk: () => clerk, useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "ada", sessionId: "s", orgId }),
        useOrganization: () => ({ isLoaded: true, organization: orgId && { id: orgId } }), CreateOrganization: empty, OrganizationSwitcher: empty, UserButton: empty,
      },
      "@/components/convex-auth-lifetime": {}, "./preview-intent": {}, "./viewer-session": sessionHooks, "./viewer-snapshot": snapshotHooks, "./viewer-observer": {}, "./viewer-toaster": {}, "@/lib/viewer-toast": {},
      "../../../convex/lib/capabilities": { can }, "../../../convex/lib/workspaceLink": workspaceLink,
      "next/navigation": { usePathname: () => url.pathname, useSearchParams: () => params, useRouter: () => router },
      "convex/react": { useConvex: empty, useConvexAuth: () => ({ isAuthenticated: false, isLoading: false }) },
    });
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(ViewerGate as (props: { mode: "clerk" }) => ReactNode, { mode: "clerk" })));
    await act(async () => root.unmount());
    return did;
  };
  const home = "/dashboard/home#morning-email", link = "/dashboard/home?workspace=org_b";
  assert.deepEqual(await went(link, "org_a"), [`org_b ${home}`]);
  assert.deepEqual(await went(link, null), [`org_b ${home}`]);
  assert.deepEqual(await went(link, "org_b"), [home]);
  assert.deepEqual(await went(link, "org_a", true), [`org_b ${home}`, home]);
  assert.deepEqual(await went("/dashboard/cli-auth?code=AAAA-BBBB&workspace=org_b", "org_a"), []);
  assert.deepEqual(await went("/dashboard/home?workspace=acme", "org_a"), []);
});
