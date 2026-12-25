"use client";

import { useState } from "react";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { Bell } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { lazyPart, PartFailed, useEscape } from "@/lib/lazy-part";
import { cn } from "@/lib/utils";

const panelPart = lazyPart(() => import("./notifications-panel"));

/**
 * The member's in-app notifications (convex/notifications.ts): what a module told them, newest first, each with what
 * kind of notice it is, its subject and two lines of its message. Only the person marks one read: opening it, its
 * Mark read, or Mark all read (decision 2026-10-18); opening the list marks nothing. In an admin's "view as" preview it
 * lists the member previewed's, and marks nothing read.
 */
export function NotificationsBell({ collapsed, side = "right" }: { collapsed?: boolean; side?: "right" | "bottom" }) {
  // Every page needs only the count. The list is read once the pointer or focus reaches the bell.
  const unread = useOptionalQuery(api.notifications.list, { limit: 1 })?.unread ?? 0;
  const [reached, setReached] = useState(false);
  const feed = useOptionalQuery(api.notifications.list, reached ? {} : "skip");
  const [open, setOpen] = useState(false);
  const { part: panel, failed } = panelPart.usePart(open);
  const ready = failed || (panel !== null && feed !== undefined);
  const reach = () => { panelPart.warm(); setReached(true); };
  useEscape(open && !ready, () => setOpen(false));
  // The nav shows the bell only when something is unread (or its list is open, so marking the last one read keeps it up).
  if (unread === 0 && !open) return null;
  return (
    // Opens whole, when its code and the notifications are both here. A second click before then cancels.
    <Popover open={open && ready} onOpenChange={(next) => { reach(); setOpen(next && !(open && !ready)); }}>
      <PopoverTrigger asChild>
        <button type="button" aria-busy={open && !ready} onPointerEnter={reach} onFocus={reach} aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
          className={cn("relative mx-2 mt-2 flex items-center gap-2 border border-sidebar-border px-2 py-1.5 text-xs text-sidebar-foreground/70 hover:text-sidebar-foreground", collapsed && "justify-center px-0")}>
          <Bell className="size-3.5 shrink-0" />
          {!collapsed && <span className="flex-1 text-left">Notifications</span>}
          {unread > 0 && <span className={cn("bg-primary px-1.5 font-mono text-[10px] text-primary-foreground tabular-nums", collapsed && "absolute top-0.5 right-1")}>{unread > 98 ? "99+" : unread}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side={side} className="w-[min(24rem,calc(100vw-2rem))] rounded-none p-0">
        {panel ? <panel.NotificationsPanel feed={feed} onClose={() => setOpen(false)} /> : <PartFailed name="Notifications" />}
      </PopoverContent>
    </Popover>
  );
}
