"use client";

/** Follow-ups a module planned for the viewer (convex/moduleTasks.ts), on Home and in My work: where each is done, and ticking it off. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import type { FollowUp, FollowUps } from "../../../convex/followUps";
import { WRITE_HASH } from "@/components/crm/write-to";
import { ReadFailure } from "@/components/dashboard";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerSession } from "@/components/shell/viewer-session";
import { dayOf } from "@/lib/day-words";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn, getErrorMessage } from "@/lib/utils";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";

/**
 * Which planned follow-ups are still open, as they change: an email sent, or a task done on the module's own page, takes
 * one off here too. `reload` reads the list again once they do.
 */
export function usePlannedOpen(today: string, reload: () => unknown): (task: FollowUp) => boolean {
  const live = useOptionalQuery(api.moduleTasks.due, { today });
  const ids = live?.map((t) => `${t.id} ${t.version}`).join("\n");
  const before = useRef(ids);
  useEffect(() => {
    // The first answer is what the list was just read from.
    if (ids !== undefined && before.current !== undefined && ids !== before.current) void reload();
    before.current = ids;
  }, [ids, reload]);
  return (task) => !task.planned || !live || live.some((t) => t.id === task.id);
}

/** Tick one off where it is kept. */
export function usePlannedDone(reload: () => unknown): (task: FollowUp, onDone?: () => void) => Promise<void> {
  const session = useViewerSession();
  return async ({ planned, version }, onDone) => {
    if (!planned?.done) return;
    const { module, key, done } = planned;
    await session.run((client) => client.mutation(api.modules.transition, { module, key, ...done, expect: version }), () => {
      void viewerToast(session).success("Follow-up done");
      onDone?.();
      void reload();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); void reload(); });
  };
}

/** Where it is done: the message box on the person's page, with the planned email ready in it. */
export function PlannedAction({ task: { planned, person } }: { task: FollowUp }) {
  const by = planned?.kind === "manual_email" ? "email" : planned?.kind === "linkedin_task" ? "linkedin" : null;
  if (!planned || !person || !by) return null;
  const href = recordHref("contact", person.id) + (planned.drafted ? `?${new URLSearchParams({ draft: `${planned.module}|${planned.key}` })}` : WRITE_HASH[by]);
  return <Link className="view-action" href={href} aria-label={`Write to ${person.name}${by === "linkedin" ? " on LinkedIn" : ""}`}>{by === "linkedin" ? "Write on LinkedIn" : "Write the email"}</Link>;
}

/** In My work: every planned follow-up that is due. `empty` is what to say where there is none. */
export function PlannedTasks({ today, writable, empty = null }: { today: string; writable: boolean; empty?: ReactNode }) {
  const { value, failed, load } = useProjectedRead<FollowUps>(useCallback((client: ViewerClient) => client.action(api.followUps.forHome, { today, planned: "only" }), [today]));
  const reload = useCallback(() => load(), [load]);
  const isOpen = usePlannedOpen(today, reload), finish = usePlannedDone(reload);
  const [saving, setSaving] = useState<readonly string[]>([]);
  const rows = value?.rows.filter(isOpen) ?? [];
  const failure = failed && <ReadFailure message="Couldn’t read your planned follow-ups." retry={() => void load()} retained={rows.length > 0} />;
  if (!rows.length) return failure || (value && empty);
  return (<>
    {failure}
    <section className="mb-6" aria-label="Planned follow-ups">
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">Planned follow-ups due · {rows.length + (value?.more ?? 0)}</h3>
      <ul>
        {rows.map((task) => (
          <li key={task.id} className="flex flex-wrap items-center gap-3 border-b border-border py-2">
            {writable && task.planned?.done && <input type="checkbox" aria-label={`Complete ${task.subject}`} checked={saving.includes(task.id)} disabled={saving.includes(task.id)}
              onChange={() => { setSaving((was) => [...was, task.id]); void finish(task).finally(() => setSaving((was) => was.filter((id) => id !== task.id))); }} />}
            <div className="min-w-0 flex-1 basis-40 break-words">
              <div className="text-sm">{task.subject}</div>
              <p className="text-xs text-muted-foreground">
                {task.person && <RecordLink object="contact" id={task.person.id} recordName={task.person.name} className="underline hover:text-foreground">{task.person.name}</RecordLink>}
                {[task.company?.name, task.planned?.plan].filter(Boolean).map((words) => ` · ${words}`)}
              </p>
            </div>
            <span className={cn("text-xs", task.dueDate < today ? "text-destructive" : "text-muted-foreground")}>{task.dueDate === today ? "Today" : dayOf(task.dueDate)}</span>
            <PlannedAction task={task} />
          </li>
        ))}
      </ul>
      {(value?.more ?? 0) > 0 && <p className="mt-2 text-xs text-muted-foreground">The rest come up as you finish these.</p>}
    </section>
  </>);
}
