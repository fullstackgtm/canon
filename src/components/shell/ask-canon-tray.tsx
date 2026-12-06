"use client";

import { useEffect } from "react";
import { useQuery } from "convex/react";
import { MessageSquare, Plus } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { cn } from "@/lib/utils";
import { askThreads, useAskThreads } from "@/lib/ask-canon-threads";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { trayLauncherClassName, useHoverTray } from "@/components/floating-tray-dock";
import { ThreadStatus, threadDetail } from "./ask-canon";

/** Ask Canon threads in the lower-right dock: a closed panel's threads keep running here. Hidden until there is a thread. */
export function AskCanonTray() {
  const { open, setOpen, triggerProps, contentProps } = useHoverTray();
  const { threads } = useAskThreads();
  // The dock outlives the Ask sheet (which an integration gate can unmount), so it scopes the threads to the workspace too.
  const orgId = useQuery(api.users.me)?.orgId;
  useEffect(() => {
    if (orgId) askThreads.scope(orgId);
  }, [orgId]);
  const started = threads.filter((t) => t.turns.length > 0).sort((a, b) => b.updatedAt - a.updatedAt);
  if (started.length === 0) return null;
  const running = started.filter((t) => t.busy).length;
  const unseen = started.some((t) => t.unseen);
  const show = (id?: string) => {
    setOpen(false);
    if (id) askThreads.select(id);
    else askThreads.setOpen(true);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={running ? `Ask Canon, ${running} running` : unseen ? "Ask Canon, new answers" : "Ask Canon threads"}
          {...triggerProps}
          onClick={() => show()}
          className={cn(trayLauncherClassName, running > 0 && "border-primary/40 bg-primary/10 text-primary")}
        >
          <MessageSquare className={cn("size-5", running > 0 && "animate-pulse")} aria-hidden />
          {running > 0 ? (
            <span className="absolute -right-1 -top-1 flex size-5 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground ring-2 ring-background">
              {running > 9 ? "9+" : running}
            </span>
          ) : unseen && (
            <span className="absolute -right-0.5 -top-0.5 size-3 rounded-full bg-primary ring-2 ring-background" aria-hidden />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={12} {...contentProps} className="w-[340px] max-w-[calc(100vw-2rem)] overflow-hidden p-0">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <p className="text-sm font-semibold">Ask Canon</p>
            <p className="text-xs text-muted-foreground">{running ? `${running} ${running === 1 ? "thread is" : "threads are"} running` : "Your threads in this tab"}</p>
          </div>
          <button type="button" onClick={() => show(askThreads.create())}
            className="inline-flex items-center gap-1 border border-border px-2 py-1 text-xs hover:bg-muted">
            <Plus className="size-3.5" /> New
          </button>
        </div>
        <div className="max-h-[min(420px,calc(100vh-9rem))] overflow-y-auto p-2">
          {started.map((t) => (
            <button key={t.id} type="button" onClick={() => show(t.id)} className="flex w-full items-center gap-3 px-2 py-2 text-left hover:bg-muted/60">
              <ThreadStatus thread={t} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{t.title}</span>
                <span className="block text-[11px] text-muted-foreground">{threadDetail(t)}</span>
              </span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
