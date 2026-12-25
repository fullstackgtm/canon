"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { ownedTasks, taskListFor } from "@/components/tasks/task-list";

import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { useQuery } from "convex/react";
import Link from "next/link";
import { CheckSquare } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { ListRow } from "../../../convex/lib/objects/listSpec";
import { EmptyState, LoadingRows, ViewFrame, ReadFailure } from "@/components/dashboard";
import type { TeamMember } from "@/components/records/fields";
import { EmailSwitch } from "@/components/shell/email-switch";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { RecordPicker, useLookupTitles, type PickedRecord } from "@/components/records/lookup-field";
import { dispatchSaveEvent, RecordLink } from "@/components/records/record-context";
import { useObjectList, type Save } from "@/components/records/use-object-list";
import { TASKS_CHANGED } from "@/components/tasks/due-count";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { Button } from "@/components/ui/button";
import { GROUP_LABELS, GROUP_ORDER, groupTasks, type TaskRow } from "@/lib/my-tasks";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";

const input = "border border-border bg-background px-2 py-1 text-sm";
const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const LINKS = [["dealId", "deal"], ["accountId", "account"], ["contactId", "contact"]] as const;

/** A listed task: the row (id, version, values) and the fields the grouping reads. */
type Row = { row: ListRow; task: TaskRow };
const asTask = (row: ListRow): Row => ({ row, task: { id: row.id, subject: text(row.values.subject) ?? row.title, dueDate: text(row.values.dueDate), status: text(row.values.status) } });

export function MyTasks({ dueOnly = false }: { dueOnly?: boolean }) {
  const session = useViewerSession();
  const viewer = useViewerSnapshot();
  const team = useQuery(api.users.list, dueOnly ? "skip" : {}) as TeamMember[] | undefined;
  const desc = useQuery(api.objects.describe, { object: "task", includeMethods: false });
  const write = useTaskWrite();
  const today = useLocalDay();
  const subjectInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<"open" | "done">("open");

  const request = taskListFor(viewer, desc, dueOnly ? { dueBy: today, list: true } : tab);
  const ready = request.state === "ready";
  const canCreate = ready && !request.preview && desc?.canCreate && viewer.mine.objects.task?.create;
  const writable = Boolean(ready && !request.preview && desc?.writable && viewer.mine.objects.task?.edit);
  const list = useObjectList(request.query, { watch: ["status", "dueDate", "ownerId"] });
  const { reload, loadMore } = list;
  const ownerId = ready ? request.ownerId : null;
  const rows = useMemo(() => ownedTasks(list.rows, ownerId), [list.rows, ownerId]);
  const error = ready ? list.error : "";
  const tasks = useMemo(() => rows?.map(asTask) ?? null, [rows]);
  const groups = useMemo(() => (tasks ? groupTasks(tasks.map((t) => t.task), today) : null), [tasks, today]);
  const byId = useMemo(() => new Map((tasks ?? []).map((t) => [t.row.id, t])), [tasks]);
  const titles = useLookupTitles(desc?.fields.filter((f) => LINKS.some(([key, target]) => key === f.apiName && viewer.mine.objects[target]?.read)) ?? [], rows);

  const outbound = useOutboundAvailable();
  const emailChoice = useOptionalQuery(api.dueTasks.emailChoice, outbound && !dueOnly ? {} : "skip");
  // A reminder links to #today, which is there only once the tasks are.
  const loaded = !dueOnly && groups !== null;
  useEffect(() => {
    if (loaded && window.location.hash === "#today") document.getElementById("today")?.scrollIntoView();
  }, [loaded]);

  async function save(row: (Pick<ListRow, "id" | "version"> & Partial<Pick<ListRow, "values">>) | null, values: Record<string, string | null>, onSaved?: () => void) {
    if (row ? !writable : !canCreate) return;
    await write({
      object: "task", values, ...(row ? { streamId: row.id as Id<"canonEntities">, expectedVersion: row.version } : {}),
    }, (r) => {
      if (r.status === "invalid") {
        void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
        return;
      }
      if (r.status !== "applied" && r.status !== "proposed") {
        void viewerToast(session).error("That task changed elsewhere. Reloaded.");
        void reload();
        return;
      }
      const saved: Save = { shard: r.shard, seq: r.seq };
      void reload([saved]);
      dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: saved }));
      if (r.status === "proposed") void viewerToast(session).success("Task change proposed for review");
      else if (row && values.status === "completed") void viewerToast(session).success("Task completed", {
        action: { label: "Undo", onClick: () => void save({ id: row.id, version: r.version }, { status: text(row.values?.status) ?? "not_started" }) },
      });
      onSaved?.();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  }

  const renderRow = (task: TaskRow) => {
    const item = byId.get(task.id);
    return item && <TaskItem key={task.id} row={item.row} task={task} today={today} dueOnly={dueOnly} team={team} titles={titles} writable={writable} fields={viewer.mine.objects.task?.fields ?? {}} onSave={(values) => save(item.row, values)} />;
  };

  const visibleGroups = GROUP_ORDER.filter(key => groups?.[key].length && (!dueOnly || key === "today" || key === "overdue"));
  const content = (
    <>
      {error && <ReadFailure message={error} retry={() => void reload()} retained={rows !== null} />}
      {request.state === "unavailable" ? (
        <EmptyState icon={CheckSquare} title="Tasks unavailable" description="Refresh to check your current access. If this continues, ask your administrator to check task permissions and the workspace version." />
      ) : !tasks || !groups ? (
        error ? null : <LoadingRows />
      ) : tab === "done" ? (
        tasks.length ? <ul>{tasks.map((t) => renderRow(t.task))}</ul> : <EmptyState icon={CheckSquare} title="Nothing completed yet" description="Tasks you finish show up here." />
      ) : visibleGroups.length === 0 ? (
        dueOnly ? <p className="text-sm text-muted-foreground">No tasks due today or overdue.</p> : <EmptyState icon={CheckSquare} title="No open tasks" description="Log a task from an account page, or add one above." />
      ) : (
        visibleGroups.map((key) => (
          <section key={key} id={dueOnly ? undefined : key} className="mb-6 scroll-mt-4" aria-label={GROUP_LABELS[key]}>
            <h3 className={cn("mb-1 text-xs font-medium", key === "overdue" ? "text-destructive" : "text-muted-foreground")}>
              {GROUP_LABELS[key]} · {groups[key].length}
            </h3>
            <ul>{groups[key].map((t) => renderRow(t))}</ul>
          </section>
        ))
      )}
      {ready && list.hasMore && <Button size="xs" variant="outline" onClick={() => void loadMore()}>Load more</Button>}
    </>
  );

  if (dueOnly) {
    if (!ready) return null;
    return (
      <section aria-label="My work" className="min-w-0">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-medium">My work</h2>
          <Link className="view-action" href="/dashboard/tasks">All my tasks</Link>
        </div>
        {content}
      </section>
    );
  }

  return (
    <ViewFrame title="My work" description="Follow up, move a date or hand work to a teammate." actions={[
      ...(ready ? [{ id: "tasks-refresh", label: "Refresh", onClick: () => void reload() }] : []),
      ...(canCreate ? [{ id: "tasks-new", label: "New task", onClick: () => subjectInput.current?.focus(), primary: true }] : []),
    ]} controls={<div className="mb-4 flex gap-1" role="tablist">
        {(["open", "done"] as const).map((t) => (
          <Button key={t} role="tab" aria-selected={tab === t} size="xs" variant={tab === t ? "secondary" : "outline"} onClick={() => setTab(t)}>
            {t === "open" ? "Open" : "Done"}
          </Button>
        ))}
      </div>}>
      {canCreate && <NewTask inputRef={subjectInput} meId={request.ownerId} team={team} onCreate={(values, done) => save(null, values, done)} />}

      {content}
      {ready && !request.preview && emailChoice && <EmailSwitch choice={emailChoice} className="mt-6" label="Email me in the morning when tasks are due that day" />}
    </ViewFrame>
  );
}

function TaskItem({ dueOnly, fields, row, task, today, team, titles, writable, onSave }: {
  dueOnly: boolean;
  fields: Readonly<Record<string, string>>;
  row: ListRow;
  task: TaskRow;
  today: string;
  team?: readonly TeamMember[];
  titles: Record<string, string>;
  writable: boolean;
  onSave: (values: Record<string, string | null>) => Promise<void>;
}) {
  const session = useViewerSession();
  const [saving, setSaving] = useState(false);
  const save = async (values: Record<string, string | null>) => { setSaving(true); try { await onSave(values); } finally { if (session.isActive()) setSaving(false); } };
  const done = task.status === "completed";
  const link = LINKS.flatMap(([field, object]) => {
    const id = text(row.values[field]);
    return id && fields[field] !== "hidden" && titles[id] ? [{ object, id }] : [];
  })[0];
  return (
    <li className="flex flex-wrap items-center gap-3 border-b border-border py-2">
      <input
        type="checkbox" aria-label={done ? `Reopen ${task.subject}` : `Complete ${task.subject}`} checked={done} disabled={!writable || saving || Boolean(fields.status)}
        onChange={() => void save({ status: done ? "not_started" : "completed" })}
      />
      <div className="min-w-0 flex-1 basis-40 break-words">
        <div className={cn("text-sm", done && "text-muted-foreground line-through")}>{task.subject}</div>
        {link && (
          <RecordLink object={link.object} id={link.id} className="text-xs text-muted-foreground underline hover:text-foreground">
            {titles[link.id]}
          </RecordLink>
        )}
      </div>
      {dueOnly ? (
        <time className="text-xs text-muted-foreground">{task.dueDate}</time>
      ) : (
        <>
          <input
            type="date" aria-label={`Due date for ${task.subject}`} value={task.dueDate ?? ""}
            className={cn(input, !done && task.dueDate && task.dueDate < today && "text-destructive")}
            disabled={!writable || saving || Boolean(fields.dueDate)} onChange={(e) => void save({ dueDate: e.target.value || null })}
          />
          <SelectField
            aria-label={`Owner of ${task.subject}`} value={text(row.values.ownerId) ?? ""}
            disabled={!writable || saving || Boolean(fields.ownerId)} onValueChange={(v) => void save({ ownerId: v || null })}
            options={[
              { value: "", label: "Unassigned" },
              ...(team ?? []).filter((u) => u.isActive !== false || u._id === row.values.ownerId).map((u) => ({ value: u._id, label: u.name })),
            ]}
          />
        </>
      )}
    </li>
  );
}

function NewTask({ inputRef, meId, team, onCreate }: {
  inputRef: RefObject<HTMLInputElement | null>;
  meId: string;
  team?: readonly TeamMember[];
  onCreate: (values: Record<string, string | null>, onSaved: () => void) => Promise<void>;
}) {
  const [subject, setSubject] = useState("");
  const [due, setDue] = useState("");
  const [owner, setOwner] = useState(meId);
  const [account, setAccount] = useState<PickedRecord | null>(null);
  const session = useViewerSession();
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      await onCreate({ subject, dueDate: due || null, status: "not_started", ownerId: owner || null, accountId: account?.id ?? null }, () => {
        setSubject("");
        setDue("");
        setAccount(null);
      });
    } finally {
      if (session.isActive()) setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="mb-6 flex flex-wrap items-center gap-2 border border-border p-2">
      <input ref={inputRef} aria-label="New task subject" placeholder="New task" required value={subject} onChange={(e) => setSubject(e.target.value)} className={cn(input, "min-w-48 flex-1")} />
      <input type="date" aria-label="New task due date" value={due} onChange={(e) => setDue(e.target.value)} className={input} />
      <SelectField aria-label="New task owner" value={owner} onValueChange={setOwner}
        options={[{ value: "", label: "Unassigned" }, ...(team ?? []).filter((u) => u.isActive !== false).map((u) => ({ value: u._id, label: u.name }))]} />
      <div className="w-48">
        {account ? (
          <button type="button" className="text-xs underline" onClick={() => setAccount(null)}>{account.title} (clear)</button>
        ) : (
          <RecordPicker object="account" label="Company (optional)" onPick={setAccount} />
        )}
      </div>
      <Button type="submit" size="xs" disabled={saving}>Add task</Button>
    </form>
  );
}
