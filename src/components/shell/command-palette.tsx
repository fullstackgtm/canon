"use client";

import { createContext, type ReactNode, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import { MessageSquare, Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RecordDraftContext, useRecordInspection } from "@/components/records/record-context";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { openAskCanon } from "@/lib/open-ask-canon";
import { lazyPart, PartFailed } from "@/lib/lazy-part";

export const OPEN_PALETTE_EVENT = "fsgtm:open-command-palette";

// The search library and the results load when the palette first opens. The dialog and its input are here, so typing starts at once.
const results = lazyPart(() => import("./command-palette-results").then((m) => m.PaletteResults));

// The input drawn while the results load and the one that takes over must be the same box in the same place.
export const PALETTE_ROW = "flex items-center gap-2 border-b border-border px-3";
export const PALETTE_INPUT = "h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground";
export const PALETTE_LIST = "max-h-[360px] overflow-y-auto pb-2";
/** The space kept while the results load. */
export const PALETTE_SPACE = "h-[360px]";
export const PALETTE_PLACEHOLDER = "Search records, jump to a page or run a command…";

/** What one opening of the palette hands its results when they arrive. Closing starts another, so nothing pressed in it can run later. */
export type Opening = {
  /** The keys pressed before the results could answer them. */
  held: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">[];
  /** The input typed in until then, whose caret carries over. */
  input: HTMLInputElement | null;
};
const newOpening = (): Opening => ({ held: [], input: null });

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
  // Each opening starts with a new search.
  const [visit, setVisit] = useState(0);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  // Results that take over from the waiting box keep its height until the person types, so nothing moves as they arrive.
  const [tall, setTall] = useState(false);
  const router = useRouter();
  const session = useViewerSession();
  const { subscribe, getSnapshot } = useCommandRegistry();
  const extra = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const askAvailable = useIntegrationAvailable("chatgpt");
  const { part: Results, failed } = results.usePart(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const openingRef = useRef(newOpening());
  const close = useCallback(() => {
    openingRef.current = newOpening();
    setOpen(false);
    setQuery("");
  }, []);

  useEffect(() => {
    const show = () => {
      if (open) return;
      results.warm();
      openingRef.current = newOpening();
      setVisit((n) => n + 1);
      setQuery("");
      setTall(!Results);
      setOpen(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (open) close();
        else show();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, show);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, show);
    };
  }, [open, Results, close]);

  const commandOwnsFocus = useRef(false);
  const execute = (cmd: PaletteCommand) => {
    // The box stays on screen while it fades out; once closed it runs nothing.
    if (!open || !session.isActive() || cmd.disabled) return;
    commandOwnsFocus.current = true;
    close();
    if (cmd.run) window.setTimeout(() => { if (session.isActive()) cmd.run(); }, 0);
    else if (cmd.href) router.push(cmd.href);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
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
        {Results && !composing ? (
          <Results key={visit} open={open} orgId={orgId} query={query} setQuery={(value) => (setTall(false), setQuery(value))} tall={tall} extra={extra} execute={execute} inputRef={inputRef} openingRef={openingRef} />
        ) : (
          <PaletteWaiting key={visit} query={query} setQuery={setQuery} setComposing={setComposing} failed={failed} inputRef={inputRef} openingRef={openingRef} />
        )}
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

/** The palette before its results have loaded: an input that keeps what is typed, over the space the results will take. */
function PaletteWaiting({ query, setQuery, setComposing, failed, inputRef, openingRef }: {
  query: string;
  setQuery: (value: string) => void;
  setComposing: (composing: boolean) => void;
  failed: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  openingRef: RefObject<Opening>;
}) {
  useLayoutEffect(() => {
    openingRef.current.input = inputRef.current;
    inputRef.current?.focus();
    // Closing mid-composition never ends it.
    return () => setComposing(false);
  }, [inputRef, openingRef, setComposing]);
  const entered = () => openingRef.current.held.some((k) => k.key === "Enter");
  return (
    <div className="flex min-w-0 flex-col">
      <div className={PALETTE_ROW}>
        <Search className="size-4 text-muted-foreground" />
        <input
          ref={inputRef} type="text" role="combobox" aria-label="Command palette" aria-expanded aria-controls="command-palette-waiting"
          autoComplete="off" autoCorrect="off" spellCheck={false}
          value={query} placeholder={PALETTE_PLACEHOLDER} className={PALETTE_INPUT}
          onChange={(e) => {
            if (entered()) return;
            // Typing starts the selection over, so arrows pressed before it no longer count.
            openingRef.current.held = [];
            setQuery(e.target.value);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => {
            // The keys the results answer: cmdk also moves on Ctrl+N and Ctrl+P.
            if (e.nativeEvent.isComposing || !(["Enter", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) || (e.ctrlKey && ["n", "p"].includes(e.key)))) return;
            e.preventDefault();
            if (!entered()) openingRef.current.held.push({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey });
          }}
        />
        <kbd className="font-mono text-[10px] text-muted-foreground">ESC</kbd>
      </div>
      <div id="command-palette-waiting" aria-busy={!failed} className={PALETTE_SPACE}>{failed && <PartFailed name="Search" />}</div>
    </div>
  );
}
