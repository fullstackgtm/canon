"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { Bell, Check } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { REPLY_CLASS_LABEL } from "../../../convex/lib/email/replies";
import type { Id } from "../../../convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { recordHref } from "@/components/records/record-target";
import { safeInternalPath } from "@/lib/safeUrl";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";

/**
 * Who each reply notice is about, read when the list opens. The notice names nobody (convex/lib/buyerReplies.ts), so one
 * about someone the viewer can no longer see, or whose name didn't load, stays "A buyer replied" and opens Home.
 */
function useReplyNames(ids: string) {
  const session = useViewerSession();
  const [named, setNamed] = useState<FunctionReturnType<typeof api.buyerReplies.named>>([]);
  useEffect(() => {
    let current = true;
    if (ids) void session.run((client) => client.action(api.buyerReplies.named, { ids: ids.split(",") as Id<"notifications">[] }),
      (next) => { if (current) setNamed(next); }, () => { if (current) setNamed([]); });
    return () => { current = false; };
  }, [session, ids]);
  return new Map(ids ? named.map((r) => [r.id, {
    subject: `${r.name}${r.company ? ` at ${r.company}` : ""} replied`, badge: r.class ? REPLY_CLASS_LABEL[r.class] : "Reply",
    message: "Open them to answer, set a follow-up or start a deal.", link: recordHref("contact", r.contactId),
  }]) : []);
}

/**
 * The member's in-app notifications (convex/notifications.ts): what a module told them, newest first, each with what
 * kind of notice it is, its subject and two lines of its message. Only the person marks one read: opening it, its
 * Mark read, or Mark all read (decision 2026-10-18); opening the list marks nothing. In an admin's "view as" preview it
 * lists the member previewed's, and marks nothing read.
 */
export function NotificationsBell({ collapsed, side = "right" }: { collapsed?: boolean; side?: "right" | "bottom" }) {
  const feed = useOptionalQuery(api.notifications.list, {});
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const [open, setOpen] = useState(false);
  const unread = feed?.unread ?? 0;
  const told = feed?.items ?? [];
  const names = useReplyNames(open ? told.flatMap((n) => (n.reply ? [n.id] : [])).join() : "");
  const items = told.map((n) => ({ ...n, ...names.get(n.id) }));
  const viewingAs = mine.preview?.asName ?? feed?.preview ?? null;
  function read(id?: Id<"notifications">) {
    if (viewingAs !== null) return;
    void session.run(
      (client) => client.mutation(api.notifications.markRead, id ? { ids: [id] } : { all: true }),
      () => {},
      (cause) => { void viewerToast(session).error(getErrorMessage(cause)); },
    );
  }
  // The nav shows the bell only when something is unread (or its list is open, so marking the last one read keeps it up).
  if (unread === 0 && !open) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
          className={cn("relative mx-2 mt-2 flex items-center gap-2 border border-sidebar-border px-2 py-1.5 text-xs text-sidebar-foreground/70 hover:text-sidebar-foreground", collapsed && "justify-center px-0")}>
          <Bell className="size-3.5 shrink-0" />
          {!collapsed && <span className="flex-1 text-left">Notifications</span>}
          {unread > 0 && <span className={cn("bg-primary px-1.5 font-mono text-[10px] text-primary-foreground tabular-nums", collapsed && "absolute top-0.5 right-1")}>{unread > 98 ? "99+" : unread}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side={side} className="w-[min(24rem,calc(100vw-2rem))] rounded-none p-0">
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <p className="text-xs font-medium">Notifications{unread > 0 ? <span className="font-normal text-muted-foreground tabular-nums"> · {unread} unread</span> : null}</p>
          {unread > 0 && viewingAs === null && <button type="button" className="text-xs text-muted-foreground underline" onClick={() => read()}>Mark all read</button>}
        </div>
        {viewingAs !== null && <p role="status" className="border-b border-border bg-amber-100 px-3 py-1.5 text-xs text-amber-950 dark:bg-amber-950 dark:text-amber-100">{viewingAs}&apos;s notifications. Viewing as them, marking read is off.</p>}
        {!items.length ? <p className="px-3 py-6 text-center text-sm text-muted-foreground">{feed === null ? "Couldn't load your notifications. Refresh to try again." : "Nothing yet."}</p> : (
          <ul className="max-h-[28rem] divide-y divide-border overflow-y-auto">
            {items.map((n) => {
              const body = (
                <>
                  <span className="flex items-center gap-1.5">
                    {n.badge && <span className="border border-border bg-muted px-1 py-px text-[10px] font-medium tracking-wide text-muted-foreground uppercase">{n.badge}</span>}
                    {!n.read && <span className="sr-only">Unread.</span>}
                    {n.subject && <span className={cn("min-w-0 truncate", !n.read && "font-medium")}>{n.subject}</span>}
                  </span>
                  <span className={cn("line-clamp-2 block", n.subject ? "text-xs text-muted-foreground" : !n.read && "font-medium")}>{n.message}</span>
                  <span className="block text-xs text-muted-foreground">{new Date(n.at).toLocaleString()}</span>
                </>
              );
              // Only a path on this site opens: a link that leaves Canon (`//evil.com`, `https:`) shows as plain text.
              const link = safeInternalPath(n.link);
              return (
                <li key={n.id} className={cn("flex items-start gap-2 px-3 py-2 text-sm", !n.read && "border-l-2 border-primary")}>
                  <div className="min-w-0 flex-1">
                    {link ? <Link href={link} className="block space-y-0.5 hover:underline" onClick={(event) => {
                      if (!session.isActive()) { event.preventDefault(); return; }
                      if (!n.read) read(n.id);
                      setOpen(false);
                    }}>{body}</Link> : <div className="space-y-0.5">{body}</div>}
                  </div>
                  {!n.read && viewingAs === null && (
                    <button type="button" className="inline-flex shrink-0 items-center gap-1 border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                      aria-label={`Mark read: ${n.subject ?? n.message}`} onClick={() => read(n.id)}><Check className="size-3" />Mark read</button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <EmailChoices />
      </PopoverContent>
    </Popover>
  );
}

/** How the member wants each module's notices emailed (docs/modules.md, "Outbound"): as they happen, a daily digest, or not. */
function EmailChoices() {
  const available = useOutboundAvailable();
  const choices = useOptionalQuery(api.outbound.emailChoices, available ? {} : "skip");
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  if (!choices?.length) return null;
  return (
    <div className="space-y-1 border-t border-border px-3 py-2">
      <p className="text-xs font-medium">Email me</p>
      {choices.map((c) => (
        <label key={c.moduleId} className="flex items-center justify-between gap-2 text-xs">
          <span className="truncate">{c.title}</span>
          <select className="border border-border bg-background px-1 py-0.5 text-xs" value={c.mode} aria-label={`Email ${c.title} notices`}
            disabled={!!mine.preview} onChange={(e) => {
              if (mine.preview) return;
              const mode = e.target.value as "instant" | "digest" | "off";
              void session.run(
                (client) => client.mutation(api.outbound.setEmailChoice, { moduleId: c.moduleId, mode }),
                () => {},
                (cause) => { void viewerToast(session).error(getErrorMessage(cause)); },
              );
            }}>
            <option value="instant">Each one</option>
            <option value="digest">Daily digest</option>
            <option value="off">Off</option>
          </select>
        </label>
      ))}
    </div>
  );
}
