"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { api } from "../../../convex/_generated/api";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { isCurrentSave } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { storedGet, storedSet } from "@/lib/safeStorage";
import { viewerToast } from "@/lib/viewer-toast";
import { TASKS_CHANGED, type TaskSave } from "./due-count";

const TOLD_KEY = "canon-reminders-need-mailbox";

/** On someone's own install, the first time they plan a follow-up and Canon can't email them about it: say so once, with the way to change it. */
export function ReminderHint() {
  const { me, mine } = useViewerSnapshot();
  const userId = me._id;
  const previewing = mine.preview !== null;
  const own = useIntegrationAvailable("ownMailbox");
  const session = useViewerSession();
  const router = useRouter();
  useEffect(() => {
    if (!own || previewing) return;
    const key = `${TOLD_KEY}:${userId}`;
    const onChange = (event: Event) => {
      if (!isCurrentSave(session, event) || !(event as CustomEvent<TaskSave>).detail.planned || storedGet(key)) return;
      void session.run((client) => client.query(api.outbound.noticeEmail, {}), (email) => {
        // Only what they can change themselves; My work says the rest.
        if (!email || email.through !== null || email.fix === "ask" || storedGet(key)) return;
        storedSet(key, "1");
        void viewerToast(session).info("Canon can email you the morning a follow-up is due", {
          description: email.fix === "link" ? "Link your mailbox and it sends you the reminder from there." : `${email.address} no longer lets Canon in. Link it again to get the reminder.`,
          duration: 20_000, action: { label: email.fix === "link" ? "Link mailbox" : "Link again", onClick: () => router.push("/dashboard/integrations/gmail") },
        });
      }, () => undefined);
    };
    window.addEventListener(TASKS_CHANGED, onChange);
    return () => window.removeEventListener(TASKS_CHANGED, onChange);
  }, [own, previewing, session, router, userId]);
  return null;
}
