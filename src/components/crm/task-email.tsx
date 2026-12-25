"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { api } from "../../../convex/_generated/api";
import { useViewerSession } from "@/components/shell/viewer-session";

export type TaskEmail = { back: string; own: boolean; open: boolean; sent?: boolean; start?: { subject: string; body: string; thread: boolean } };

/** The email a module's task asks for, named by the address bar as `draft=<module>|<task>` (convex/sequenceVariables.ts draft). */
export function useTaskEmail(contactId: string): { key: string; task: TaskEmail | null; sent: () => void } {
  const draft = useSearchParams().get("draft");
  const session = useViewerSession();
  const [got, setGot] = useState<{ draft: string; task: TaskEmail & { contactId: string } } | null>(null);
  useEffect(() => {
    const at = draft?.indexOf("|") ?? -1;
    if (!draft || at < 1) return;
    void session.run((client) => client.action(api.sequenceVariables.draft, { module: draft.slice(0, at), task: draft.slice(at + 1) }), (r) => {
      if (r) setGot({ draft, task: { contactId: r.contactId, back: r.back, own: r.own, open: r.open, ...(r.open ? { start: { subject: r.subject, body: r.body, thread: r.thread } } : {}) } });
    }, () => undefined);
  }, [draft, session]);
  // Another person or task opened since: never the draft of the one before.
  const task = got && got.draft === draft && got.task.contactId === contactId ? got.task : null;
  return { key: task?.start ? got!.draft : "", task, sent: () => setGot((g) => g && { ...g, task: { ...g.task, sent: true } }) };
}

/** The box sits below the details on a phone. */
const arrive = (note: HTMLElement | null) => note?.scrollIntoView({ block: "start" });

/** Above the message box: what sending does to the task, and the way back to the rest. */
export function TaskEmailNote({ task }: { task: TaskEmail | null }) {
  return task && (
    <p ref={arrive} className="mb-2 text-sm text-muted-foreground" data-testid="task-email-note">
      {task.open && !task.own ? "This is a teammate's follow-up. Sending it yourself doesn't complete their task: choose Done on it afterwards." : task.sent ? "Sent, so this task is done." : task.open ? "This is one of your planned follow-ups. Read it, change what you like, then send it: sending completes the task." : "This follow-up is already done, or was stopped."}{" "}
      <Link href={task.back} className="underline underline-offset-2 hover:text-foreground">Back to your tasks</Link>
    </p>
  );
}
