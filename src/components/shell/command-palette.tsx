"use client";

import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useConvex } from "convex/react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import { Command, defaultFilter } from "cmdk";
import { CornerDownLeft, FileText, MessageSquare, Search } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { SearchHit } from "../../../convex/lib/objects/listSpec";
import { useDealStages } from "./use-deal-stages";
import { useNav } from "./use-nav-sections";
import { groupActivitySearchHits, groupSearchHits, type PaletteRecordGroup } from "./record-search";
import type { ModuleActivitySearchResult } from "../../../modules/kernel/activities";
import { RecordDraftContext, useRecordInspection } from "@/components/records/record-context";
import { getErrorMessage } from "@/lib/utils";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { openAskCanon } from "@/lib/open-ask-canon";

const SEARCH_DEBOUNCE_MS = 150;

export const OPEN_PALETTE_EVENT = "fsgtm:open-command-palette";

type SearchState = { kind: "loading" } | { kind: "ready"; groups: PaletteRecordGroup[] } | { kind: "failed"; message: string };

function useRecordSearch(open: boolean, query: string, orgId: string | undefined, onAnswer: (groups: PaletteRecordGroup[]) => void, labels: Readonly<Record<string, string>>) {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ q: string; orgId: string; attempt: number; hits: SearchHit[] } | { q: string; orgId: string; attempt: number; message: string }>();
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);
  const q = open ? query.trim() : "";
  const stages = useDealStages(open && Boolean(orgId));
  useEffect(() => {
    const seq = ++latest.current;
    if (!q || !orgId) return;
    const timer = setTimeout(() => {
      void session.run((client) => client.action(api.objects.search, { q, limit: 30, perObject: 5 }), (result) => {
        if (seq !== latest.current) return;
        setAnswer({ q, orgId, attempt, hits: result.hits });
      }, (cause) => {
        if (seq === latest.current) setAnswer({ q, orgId, attempt, message: getErrorMessage(cause) });
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); if (latest.current === seq) latest.current = seq + 1; };
  }, [q, orgId, session, attempt]);
  const current = q && answer?.q === q && answer.orgId === orgId && answer.attempt === attempt ? answer : undefined;
  const groups = useMemo(() => current && "hits" in current ? groupSearchHits(current.hits, labels, stages) : [], [current, labels, stages]);
  useEffect(() => { onAnswer(groups); }, [groups, onAnswer]);
  const state: SearchState = q && !current ? { kind: "loading" }
    : current && "message" in current ? { kind: "failed", message: current.message }
    : { kind: "ready", groups };
  return { state, retry: () => setAttempt((value) => value + 1) };
}

type ActivitySearchState = ModuleActivitySearchResult | { kind: "loading" } | { kind: "failed" };

function useActivitySearch(query: string, orgId: string | undefined) {
  const convex = useConvex();
  const session = useViewerSession();
  const q = query.trim();
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ q, orgId, attempt }), [q, orgId, attempt]);
  const [answer, setAnswer] = useState<{ request: typeof request; state: ActivitySearchState }>();
  useEffect(() => {
    if (!request.q || !request.orgId) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (!session.isActive()) return;
      const watch = convex.watchQuery(api.moduleActivities.search, { q: request.q, limit: 30 });
      const update = () => {
        if (!active || !session.isActive()) return;
        let state: ActivitySearchState;
        try { state = watch.localQueryResult() ?? { kind: "loading" }; }
        catch { state = { kind: "failed" }; }
        setAnswer({ request, state });
      };
      unsubscribe = watch.onUpdate(update);
      update();
    }, SEARCH_DEBOUNCE_MS);
    return () => { active = false; clearTimeout(timer); unsubscribe?.(); };
  }, [request, convex, session]);
  const state: ActivitySearchState = !q ? { kind: "ready", hits: [] } : answer?.request === request ? answer.state : { kind: "loading" };
  return { state, retry: () => setAttempt((value) => value + 1) };
}

// Records are already matched by the server, so cmdk keeps them; pages and commands use its own scoring.
const RECORD = "record:";
const ACTIVITY = "module-activity:";
const paletteFilter = (value: string, search: string, keywords?: string[]) => (value.startsWith(RECORD) || value.startsWith(ACTIVITY) ? 1 : defaultFilter(value, search, keywords));

/** What a page answers, shown beside its name, for someone who searches for that instead. */
const PAGE_ANSWERS: Readonly<Record<string, { hint: string; keywords: string[] }>> = {
  "/dashboard/home": { hint: "Who to call first", keywords: ["who to call first", "call list", "phone numbers", "follow up today"] },
};

export type PaletteCommand = {
  id: string;
  label: string;
  group?: string;
  disabled?: boolean;
} & ({ run: () => void; href?: never } | { href: string; run?: never });

function commandRegistry() {
  let registered: PaletteCommand[] = [];
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    getSnapshot: () => registered,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    register(commands: PaletteCommand[]) {
      registered = [...registered, ...commands];
      emit();
      return () => {
        const old = new Set(commands);
        registered = registered.filter((command) => !old.has(command));
        emit();
      };
    },
  };
}

const Commands = createContext<ReturnType<typeof commandRegistry> | null>(null);

export function CommandScope({ children }: { children: ReactNode }) {
  const [registry] = useState(commandRegistry);
  return <Commands.Provider value={registry}>{children}</Commands.Provider>;
}

function useCommandRegistry() {
  const registry = useContext(Commands);
  if (!registry) throw new Error("Page commands require a dashboard command scope");
  return registry;
}

export function useCommands(commands: PaletteCommand[], scope: "page" | "record" = "page") {
  const registry = useCommandRegistry();
  const session = useViewerSession();
  const inspection = useRecordInspection();
  const latest = useRef(commands);
  useLayoutEffect(() => { latest.current = commands; }, [commands]);
  const inInspection = useContext(RecordDraftContext) !== null;
  const active = !inspection?.target || (scope === "record" && inInspection);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
    return () => { activeRef.current = false; };
  }, [active]);
  const shape = JSON.stringify(commands.map(({ id, label, group, disabled, href }) => ({ id, label, group, disabled, href })));
  useEffect(() => {
    if (!active) return;
    return registry.register(latest.current.map((command): PaletteCommand => {
      if (!command.run) return command;
      return { ...command, run: () => {
        const current = latest.current.find((item) => item.id === command.id);
        if (session.isActive() && activeRef.current && !current?.disabled) current?.run?.();
      } };
    }));
  }, [shape, active, registry, session]);
}

/** Global Cmd/Ctrl+K palette over every dashboard page plus registered commands. */
export function CommandPalette() {
  const { mine } = useViewerSnapshot();
  return <ViewerPalette key={mine.scope} orgId={mine.orgId} />;
}

function ViewerPalette({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const router = useRouter();
  const session = useViewerSession();
  const { subscribe, getSnapshot } = useCommandRegistry();
  const extra = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [selected, setSelected] = useState("");
  const manualSelection = useRef(false);
  const changeQuery = (value: string) => {
    manualSelection.current = false;
    setSelected("");
    setQuery(value);
  };
  const selectFirst = useCallback((groups: PaletteRecordGroup[]) => {
    const first = groups[0]?.records[0];
    if (first && !manualSelection.current) setSelected(`${RECORD}${first.key}`);
  }, []);
  const nav = useNav();
  const askAvailable = useIntegrationAvailable("chatgpt");
  // The sidebar's sections, then the tools off the fixed nav, so every Canon page stays one search away.
  const sections = useMemo(() => (nav.tools ? [...nav.sections, nav.tools] : nav.sections), [nav.sections, nav.tools]);
  // An org's own objects are named in its registry, not in code: their plural labels head their search groups.
  const customObjects = useOptionalQuery(api.customObjects.list);
  const labels = useMemo(() => Object.fromEntries((customObjects ?? []).map((o) => [o.apiName, o.pluralLabel])), [customObjects]);
  const { state: searchState, retry } = useRecordSearch(open, query, orgId, selectFirst, labels);
  const { state: activityState, retry: retryActivities } = useActivitySearch(open ? query : "", orgId);
  const records = searchState.kind === "ready" ? searchState.groups : [];
  const activities = useMemo(() => activityState.kind === "ready" ? groupActivitySearchHits(activityState.hits) : [], [activityState]);
  const missingSelection = selected.startsWith(RECORD)
    ? !records.some((group) => group.records.some((r) => `${RECORD}${r.key}` === selected))
    : selected.startsWith(ACTIVITY) && !activities.some((group) => group.records.some((r) => `${ACTIVITY}${r.key}` === selected));
  const firstActivity = activities[0]?.records[0];
  const currentSelection = !selected || missingSelection ? firstActivity ? `${ACTIVITY}${firstActivity.key}` : "" : selected;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        changeQuery("");
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, []);

  const commandOwnsFocus = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const execute = (cmd: PaletteCommand) => {
    if (!session.isActive() || cmd.disabled) return;
    commandOwnsFocus.current = true;
    setOpen(false);
    changeQuery("");
    if (cmd.run) window.setTimeout(() => { if (session.isActive()) cmd.run(); }, 0);
    else if (cmd.href) router.push(cmd.href);
  };

  const extraGroups = new Map<string, PaletteCommand[]>();
  for (const c of extra) {
    const g = c.group ?? "Actions";
    extraGroups.set(g, [...(extraGroups.get(g) ?? []), c]);
  }

  const itemClass =
    "flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm text-foreground/80 data-[selected=true]:bg-accent data-[selected=true]:text-foreground data-[disabled=true]:opacity-40";
  const headingClass =
    "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground";

  return (
    <Dialog open={open} onOpenChange={(next) => (setOpen(next), changeQuery(""))}>
      <DialogContent className="top-[20%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg" showCloseButton={false}
        onOpenAutoFocus={(event) => {
          commandOwnsFocus.current = false;
          // Focus the search input ourselves so typing starts at once after ⌘K.
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (commandOwnsFocus.current) event.preventDefault();
          commandOwnsFocus.current = false;
        }}>
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <Command label="Command palette" className="flex min-w-0 flex-col" filter={paletteFilter} value={currentSelection} onValueChange={setSelected}
          onKeyDownCapture={(event) => {
            if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) manualSelection.current = true;
          }}
          onPointerMoveCapture={(event) => {
            if (event.target instanceof Element && event.target.closest("[cmdk-item]")) manualSelection.current = true;
          }}>
          <div className="flex items-center gap-2 border-b border-border px-3">
            <Search className="size-4 text-muted-foreground" />
            <Command.Input
              ref={inputRef}
              autoFocus
              value={query}
              onValueChange={changeQuery}
              placeholder="Search records, jump to a page or run a command…"
              className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <kbd className="font-mono text-[10px] text-muted-foreground">ESC</kbd>
          </div>
          <Command.List className="max-h-[360px] overflow-y-auto pb-2">
            {searchState.kind === "ready" && activityState.kind === "ready" && (
              <Command.Empty className="px-3 py-6 text-center text-sm text-muted-foreground">
                No matches. Try a different name, email or page title.
              </Command.Empty>
            )}
            {searchState.kind === "loading" && <div role="status" aria-live="polite" className="px-3 py-3 text-xs text-muted-foreground">Searching records…</div>}
            {searchState.kind === "failed" && <div role="alert" className="px-3 py-3 text-sm"><p>Record search failed. {searchState.message}</p><button type="button" onClick={retry} className="mt-2 border border-border px-2 py-1 text-xs">Retry search</button></div>}
            {activityState.kind === "loading" && <div role="status" aria-live="polite" className="px-3 py-3 text-xs text-muted-foreground">Searching activities…</div>}
            {activityState.kind === "unavailable" && <div role="status" className="px-3 py-3 text-xs text-muted-foreground">{activityState.message}</div>}
            {activityState.kind === "failed" && <div role="alert" className="px-3 py-3 text-sm"><p>Activity search is unavailable.</p><button type="button" onClick={retryActivities} className="mt-2 border border-border px-2 py-1 text-xs">Retry activity search</button></div>}
            {records.map((group) => (
              <Command.Group key={group.object} heading={group.label} className={headingClass}>
                {group.records.map((r) => (
                  <Command.Item key={r.key} value={`${RECORD}${r.key}`} onSelect={() => execute({ id: r.key, label: r.title, href: r.href })} className={itemClass}>
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
                      <span className="truncate">{r.title}</span>
                      {r.detail && <span className="truncate text-xs text-muted-foreground sm:ml-auto sm:max-w-[60%] sm:shrink-0">{r.detail}</span>}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
            {activities.map((group) => (
              <Command.Group key={group.object} heading={group.label} className={headingClass}>
                {group.records.map((r) => (
                  <Command.Item key={r.key} value={`${ACTIVITY}${r.key}`} onSelect={() => execute({ id: r.key, label: r.title, href: r.href })} className={itemClass}>
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{r.title}</span>
                    <span className="ml-auto shrink-0 truncate pl-3 text-xs text-muted-foreground">{r.detail}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
            {[...extraGroups].map(([group, cmds]) => (
              <Command.Group key={group} heading={group} className={headingClass}>
                {cmds.map((c) => (
                  <Command.Item disabled={c.disabled} key={c.id} value={`${group} ${c.label} ${c.id}`} onSelect={() => execute(c)} className={itemClass}>
                    <CornerDownLeft className="size-4 text-muted-foreground" />
                    {c.label}
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
            {sections.map((section) => (
              <Command.Group key={section.label} heading={section.label} className={headingClass}>
                {section.items.map((item) => (
                  <Command.Item
                    key={item.href}
                    value={`${section.label} ${item.label} ${item.href}`}
                    keywords={PAGE_ANSWERS[item.href]?.keywords}
                    onSelect={() => execute({ id: item.href, label: item.label, href: item.href })}
                    className={itemClass}
                  >
                    <item.icon className="size-4 text-muted-foreground" />
                    {item.label}
                    {PAGE_ANSWERS[item.href] && <span className="text-xs text-muted-foreground">{PAGE_ANSWERS[item.href].hint}</span>}
                  </Command.Item>
                ))}
              </Command.Group>
            ))}
          </Command.List>
        </Command>
        {askAvailable && (
          <button type="button" className="flex min-h-11 items-center gap-2 border-t border-border px-3 text-sm hover:bg-accent focus-visible:bg-accent"
            onClick={() => {
              const draft = query.trim();
              execute({ id: "ask-canon", label: "Ask Canon", run: () => openAskCanon(session, { draft }) });
            }}>
            <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
            {query.trim() ? "Open as a draft in Ask Canon" : "Ask Canon a question"}
          </button>
        )}
      </DialogContent>
    </Dialog>
  );
}
