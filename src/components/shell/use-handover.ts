"use client";

import { api } from "../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { HANDOVER_NOTICES } from "./nav";
import { useViewerSession } from "./viewer-session";
import { useViewerSnapshot } from "./viewer-snapshot";

/** The viewer's unread notice that a teammate gave them accounts (convex/accountHandovers.ts). Undefined while it loads. */
export function useHandover() {
  const feed = useOptionalQuery(api.notifications.list, HANDOVER_NOTICES);
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  if (feed === undefined) return undefined;
  const notice = feed?.items.find((n) => !n.read);
  if (!notice) return null;
  return {
    message: `${notice.subject} ${notice.message}`,
    /** Who they came from and how many, without the notice's own advice. */
    from: `${notice.subject}. ${notice.message.split(". ")[0]}.`,
    read: () => {
      if (mine.preview) return;
      void session.run((client) => client.mutation(api.notifications.markRead, { ids: [notice.id] }), () => {}, () => {});
    },
  };
}
