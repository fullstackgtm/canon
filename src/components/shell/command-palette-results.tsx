"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useConvex } from "convex/react";
import { Command, defaultFilter } from "cmdk";
import { CornerDownLeft, FileText, MessageSquareText, Search, UserPlus } from "lucide-react";
import { Marked } from "@/components/records/found-entry";
import { warmRecord } from "@/components/records/record-part";
import { openAddPerson } from "@/lib/open-add-person";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { cn, getErrorMessage } from "@/lib/utils";
import { api } from "../../../convex/_generated/api";
import { namedOnly } from "../../../convex/lib/objects/textSearch";
import type { ModuleActivitySearchResult } from "../../../modules/kernel/activities";
import { PALETTE_INPUT, PALETTE_LIST, PALETTE_PLACEHOLDER, PALETTE_ROW, PALETTE_SPACE, type Opening, type PaletteCommand } from "./command-palette";
import { groupActivitySearchHits, groupSearchHits, namedPages, textRows } from "./record-search";
import { useDealStages } from "./use-deal-stages";
import { useNav } from "./use-nav-sections";
import { useViewerSession } from "./viewer-session";

const SEARCH_DEBOUNCE_MS = 150;

type Answer<T> = { kind: "loading" } | { kind: "ready"; value: T } | { kind: "failed"; message: string };

/** What `read` answers for `q` as it is typed; an empty `q` asks nothing and reads as loading. */
function useSearch<T>(q: string, orgId: string | undefined, read: (client: ViewerClient, q: string) => Promise<T>, debounceMs: number) {
  const session = useViewerSession();
  const [answer, setAnswer] = useState<{ q: string; orgId: string; attempt: number; state: Answer<T> }>();
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const seq = ++latest.current;
    if (!q || !orgId) return;
    const timer = setTimeout(() => {
      void session.run((client) => read(client, q), (value) => {
        if (seq === latest.current) setAnswer({ q, orgId, attempt, state: { kind: "ready", value } });
      }, (cause) => {
        if (seq === latest.current) setAnswer({ q, orgId, attempt, state: { kind: "failed", message: getErrorMessage(cause) } });
      });
    }, debounceMs);
    return () => { clearTimeout(timer); if (latest.current === seq) latest.current = seq + 1; };
  }, [q, orgId, session, attempt, read, debounceMs]);
  const state: Answer<T> = answer && answer.q === q && answer.orgId === orgId && answer.attempt === attempt ? answer.state : { kind: "loading" };
  return { state, retry: () => setAttempt((value) => value + 1) };
}

const readNames = (client: ViewerClient, q: string) => client.action(api.objects.search, { q, limit: 30, perObject: 5 });
const readText = (client: ViewerClient, q: string) => client.action(api.objects.searchText, { q, limit: 10 });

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

// Records, and pages whose name matches, are already matched, so cmdk keeps them; other pages and commands use its own scoring.
const RECORD = "record:";
const ACTIVITY = "module-activity:";
const TEXT = "text:";
const PAGE = "page:";
const MATCHED = [RECORD, ACTIVITY, TEXT, PAGE];
const paletteFilter = (value: string, search: string, keywords?: string[]) => (MATCHED.some((kind) => value.startsWith(kind)) ? 1 : defaultFilter(value, search, keywords));

/** What a page answers, shown beside its name, for someone who searches for that instead. */
const PAGE_ANSWERS: Readonly<Record<string, { hint: string; keywords: string[] }>> = {
  "/dashboard/home": { hint: "What to do today", keywords: ["today", "to do", "who to call first", "call list", "phone numbers", "follow up today"] },
  "/dashboard/cli-auth": { hint: "Claude Code, Codex, ChatGPT, Cursor", keywords: ["claude", "claude code", "codex", "chatgpt", "cursor", "assistant", "connect", "connect my agent", "connect my assistant", "set up canon", "mcp", "cli", "pairing", "api token"] },
};

/**
 * The palette's search and results (command-palette.tsx draws the dialog around it). It takes over the input the person
 * may already be typing in: `openingRef` holds that input and the keys it kept for the results.
 */
export function PaletteResults({ open, orgId, query, setQuery, tall, extra, execute, inputRef, openingRef }: {
  open: boolean;
  orgId?: string;
  query: string;
  setQuery: (value: string) => void;
  tall: boolean;
  extra: readonly PaletteCommand[];
  execute: (command: PaletteCommand) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  openingRef: RefObject<Opening>;
}) {
  const [selected, setSelected] = useState("");
  const manualSelection = useRef(false);
  const changeQuery = (value: string) => {
    manualSelection.current = false;
    openingRef.current.held = [];
    setSelected("");
    setQuery(value);
  };
  const session = useViewerSession();
  const nav = useNav();
  // The sidebar's sections, then the tools off the fixed nav, so every Canon page stays one search away.
  const sections = useMemo(() => (nav.tools ? [...nav.sections, nav.tools] : nav.sections), [nav.sections, nav.tools]);
  // An org's own objects are named in its registry, not in code: their plural labels head their search groups.
  const customObjects = useOptionalQuery(api.customObjects.list);
  const labels = useMemo(() => Object.fromEntries((customObjects ?? []).map((o) => [o.apiName, o.pluralLabel])), [customObjects]);
  const stages = useDealStages(open && Boolean(orgId));
  const q = open ? query.trim() : "";
  const { state: names, retry } = useSearch(q, orgId, readNames, SEARCH_DEBOUNCE_MS);
  // The words of notes are read once the names have answered, so they never slow a name down.
  const { state: text, retry: retryText } = useSearch(names.kind === "loading" ? "" : q, orgId, readText, 0);
  const { state: activityState, retry: retryActivities } = useActivitySearch(q, orgId);
  const found = useMemo(() => (text.kind === "ready" ? text.value.hits : []), [text]);
  // A note or call found by its title too is shown once, where it says who it was with.
  const records = useMemo(() => (names.kind === "ready" ? groupSearchHits(namedOnly(names.value.hits, found), labels, stages) : []), [names, found, labels, stages]);
  const rows = useMemo(() => textRows(found, q), [found, q]);
  const activities = useMemo(() => activityState.kind === "ready" ? groupActivitySearchHits(activityState.hits) : [], [activityState]);
  // Pages by their own name, then those that answer exactly what was typed.
  const pages = useMemo(() => {
    const items = sections.flatMap((section) => section.items);
    return [...new Set([...namedPages(items, q), ...items.filter((item) => PAGE_ANSWERS[item.href]?.keywords.includes(q.toLowerCase()))])];
  }, [sections, q]);
  // What Enter opens until the person picks another: a record by name, a page by name, then what was written.
  const best = records[0] ? `${RECORD}${records[0].records[0].key}` : pages[0] ? `${PAGE}${pages[0].href}`
    : activities[0] ? `${ACTIVITY}${activities[0].records[0].key}` : rows[0] ? `${TEXT}${rows[0].key}` : "";
  // cmdk picks an item of its own as the list changes and keeps it until the value it is given changes, so its pick is
  // taken first (onValueChange) and put right here.
  useEffect(() => {
    if (best && selected !== best) queueMicrotask(() => { if (!manualSelection.current) setSelected(best); });
  }, [best, selected]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    // Someone who has tabbed on to the Ask Canon button keeps their place.
    if (!input || input.closest("[role=dialog]")?.contains(document.activeElement)) return;
    input.focus();
    const from = openingRef.current.input;
    if (from) input.setSelectionRange(from.selectionStart, from.selectionEnd);
  }, [inputRef, openingRef]);
  useEffect(() => {
    const timer = setTimeout(() => {
      const input = inputRef.current;
      const root = input?.closest("[cmdk-root]");
      // `best` is about to be marked in place of cmdk's own pick.
      if (!input || !root || (best && selected !== best && !manualSelection.current)) return;
      if (root.querySelector("[cmdk-item][aria-selected=true]")) {
        // With a match marked, a key held from before opens or moves from it as it would have. cmdk reads the marked item
        // from the page, so each key has to be drawn before the next.
        for (const key of openingRef.current.held.splice(0)) flushSync(() => { input.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true })); });
      } else {
        // Given text at its start, cmdk marks the first of everything, which the text then filters out.
        setSelected(root.querySelector("[cmdk-item]:not([aria-disabled=true])")?.getAttribute("data-value") ?? "");
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [best, selected, openingRef, inputRef]);

  const extraGroups = new Map<string, PaletteCommand[]>();
  for (const c of extra) {
    const g = c.group ?? "Actions";
    extraGroups.set(g, [...(extraGroups.get(g) ?? []), c]);
  }

  const itemClass =
    "flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm text-foreground/80 data-[selected=true]:bg-accent data-[selected=true]:text-foreground data-[disabled=true]:opacity-40";
  const headingClass =
    "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground";

  const openRecord = (r: { key: string; title: string; href: string }) => {
    warmRecord(r.href);
    execute({ id: r.key, label: r.title, href: r.href });
  };
  const pageItem = (item: (typeof sections)[number]["items"][number], value: string) => (
    <Command.Item key={item.href} value={value} keywords={PAGE_ANSWERS[item.href]?.keywords}
      onSelect={() => execute({ id: item.href, label: item.label, href: item.href })} className={itemClass}>
      <item.icon className="size-4 text-muted-foreground" />
      {item.label}
      {PAGE_ANSWERS[item.href] && <span className="text-xs text-muted-foreground">{PAGE_ANSWERS[item.href].hint}</span>}
    </Command.Item>
  );

  return (
    <Command label="Command palette" className="flex min-w-0 flex-col" filter={paletteFilter} value={selected} onValueChange={setSelected}
      onKeyDownCapture={(event) => {
        if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) manualSelection.current = true;
      }}
      onPointerMoveCapture={(event) => {
        if (event.target instanceof Element && event.target.closest("[cmdk-item]")) manualSelection.current = true;
      }}>
      <div className={PALETTE_ROW}>
        <Search className="size-4 text-muted-foreground" />
        <Command.Input
          ref={inputRef}
          value={query}
          onValueChange={changeQuery}
          placeholder={PALETTE_PLACEHOLDER}
          className={PALETTE_INPUT}
        />
        <kbd className="font-mono text-[10px] text-muted-foreground">ESC</kbd>
      </div>
      <Command.List className={cn(PALETTE_LIST, tall && PALETTE_SPACE)}>
        {q && names.kind === "ready" && activityState.kind === "ready" && text.kind === "ready" && (
          <Command.Empty className="px-3 py-6 text-center text-sm text-muted-foreground">
            {text.value.available ? "No matches in names, email addresses, pages, opportunity notes, or logged notes, calls, meetings and tasks." : "No matches in names, email addresses or pages."}
          </Command.Empty>
        )}
        {q && names.kind === "loading" && <div role="status" aria-live="polite" className="px-3 py-3 text-xs text-muted-foreground">Searching records…</div>}
        {names.kind === "failed" && <div role="alert" className="px-3 py-3 text-sm"><p>Record search failed. {names.message}</p><button type="button" onClick={retry} className="mt-2 border border-border px-2 py-1 text-xs">Retry search</button></div>}
        {activityState.kind === "loading" && <div role="status" aria-live="polite" className="px-3 py-3 text-xs text-muted-foreground">Searching activities…</div>}
        {activityState.kind === "unavailable" && <div role="status" className="px-3 py-3 text-xs text-muted-foreground">{activityState.message}</div>}
        {activityState.kind === "failed" && <div role="alert" className="px-3 py-3 text-sm"><p>Activity search is unavailable.</p><button type="button" onClick={retryActivities} className="mt-2 border border-border px-2 py-1 text-xs">Retry activity search</button></div>}
        {records.map((group) => (
          <Command.Group key={group.object} heading={group.label} className={headingClass}>
            {group.records.map((r) => (
              <Command.Item key={r.key} value={`${RECORD}${r.key}`} onSelect={() => openRecord(r)} className={itemClass}>
                <FileText className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
                  <span className="truncate">{r.title}</span>
                  {r.detail && <span className="truncate text-xs text-muted-foreground sm:ml-auto sm:max-w-[60%] sm:shrink-0">{r.detail}</span>}
                </span>
              </Command.Item>
            ))}
          </Command.Group>
        ))}
        {pages.length > 0 && (
          <Command.Group heading="Pages" className={headingClass}>{pages.map((item) => pageItem(item, `${PAGE}${item.href}`))}</Command.Group>
        )}
        {activities.map((group) => (
          <Command.Group key={group.object} heading={group.label} className={headingClass}>
            {group.records.map((r) => (
              <Command.Item key={r.key} value={`${ACTIVITY}${r.key}`} onSelect={() => openRecord(r)} className={itemClass}>
                <FileText className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{r.title}</span>
                <span className="ml-auto shrink-0 truncate pl-3 text-xs text-muted-foreground">{r.detail}</span>
              </Command.Item>
            ))}
          </Command.Group>
        ))}
        {rows.length > 0 && (
          <Command.Group heading="Notes and activities" className={headingClass}>
            {rows.map((r) => (
              <Command.Item key={r.key} value={`${TEXT}${r.key}`} onSelect={() => openRecord(r)} className={itemClass}>
                <MessageSquareText className="size-4 shrink-0 self-start text-muted-foreground" />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex min-w-0 items-baseline gap-3">
                    <span className="min-w-0 truncate">{r.title}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{r.what} · {new Date(r.at).toLocaleDateString()}</span>
                  </span>
                  {r.who && <span className="truncate text-xs">{r.who}</span>}
                  <span className="line-clamp-2 break-words text-xs text-muted-foreground"><Marked text={r.words} q={q} /></span>
                </span>
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {names.kind !== "loading" && q && text.kind === "loading" && <div role="status" aria-live="polite" className="px-3 py-3 text-xs text-muted-foreground">Searching notes and activities…</div>}
        {text.kind === "failed" && <div role="alert" className="px-3 py-3 text-sm"><p>Notes and activities couldn&apos;t be searched.</p><button type="button" onClick={retryText} className="mt-2 border border-border px-2 py-1 text-xs">Retry</button></div>}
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
            {section.items.filter((item) => !pages.includes(item)).map((item) => pageItem(item, `${section.label} ${item.label} ${item.href}`))}
          </Command.Group>
        ))}
        {q && text.kind === "ready" && (
          <p className="px-3 pt-3 text-xs text-muted-foreground">{text.value.available ? "The text of emails isn't searched." : "The text of notes, activities and emails isn't searched."}</p>
        )}
      </Command.List>
      {q.length > 1 && names.kind === "ready" && !pages.length && !records.some((group) => group.object === "contact" || group.object === "account") && (
        <button type="button" className="flex min-h-11 items-center gap-2 border-t border-border px-3 text-left text-sm hover:bg-accent focus-visible:bg-accent"
          onClick={() => execute({ id: "add-person", label: "Add a person", run: () => openAddPerson(session, q) })}>
          <UserPlus className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 truncate">Add “{q}” as a person</span>
        </button>
      )}
    </Command>
  );
}
