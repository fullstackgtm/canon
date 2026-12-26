"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Check } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { MeetingDeal } from "../../../convex/meetings";
import { overdueFrom } from "../../../convex/lib/callList";
import type { ListRow } from "../../../convex/lib/objects/listSpec";
import { announceDealStage, announceRecordsSaved, dispatchSaveEvent, RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { TASKS_CHANGED, type TaskSave } from "@/components/tasks/due-count";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { SelectField } from "@/components/ui/select";
import { dayOf } from "@/lib/day-words";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { useDealStages } from "./deal-stages";
import { DoNotContact } from "./do-not-contact";
import { NewDeal } from "./new-deal";
import { NotedChanges } from "./noted-changes";
import { useTextWay } from "./use-may-write";
import { WriteTo } from "./write-to";

type Named = { id: string; name: string };
/** Who it was with, and the deal it was about when that is known. */
export type About = { person: Named | null; company: Named | null; deal: { id: string } | null };

/** The open deals a meeting or a call can move on, else a new one. */
export function DealNext({ person, company, deal }: About) {
  const [asked, setAsked] = useState(0);
  const session = useViewerSession();
  const [deals, setDeals] = useState<readonly MeetingDeal[] | null>(null);
  const [object, id] = deal ? ["deal" as const, deal.id] : person ? ["contact" as const, person.id] : company ? ["account" as const, company.id] : [null, null];
  useEffect(() => {
    if (!object || !id) return;
    let live = true;
    void session.run((client) => client.action(api.meetings.about, { object, id }), (r) => { if (live) setDeals(r.deals); }, () => undefined);
    return () => { live = false; };
  }, [session, object, id, asked]);
  if (object && !deals) return null;
  return deals?.length ? <div className="grid gap-2">{deals.slice(0, 3).map((d) => <DealStage key={d.id} deal={d} />)}</div>
    : <div><NewDeal person={person} company={company} onCreated={() => setAsked(asked + 1)} /></div>;
}

function DealStage({ deal }: { deal: MeetingDeal }) {
  const session = useViewerSession();
  const write = useTaskWrite();
  // Read live: closing the deal here asks about it, and that can save it again or undo it (deal-closed.tsx).
  const live = useQuery(api.objects.get, { streamId: deal.id as Id<"canonEntities"> });
  const now = live ? { stage: typeof live.values.stage === "string" ? live.values.stage : null, version: live.version } : deal;
  const [saving, setSaving] = useState(false);
  const { options, labelOf, may } = useDealStages(now.stage);
  const inStage = Boolean(now.stage) && options.length > 0;
  function move(stage: string) {
    setSaving(true);
    void write({ object: "deal", streamId: deal.id as Id<"canonEntities">, expectedVersion: now.version, values: { stage } }, (r) => {
      setSaving(false);
      if (r.status === "invalid") void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      else if (r.status === "applied") {
        announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }]);
        announceDealStage(session, deal.id, r.version);
        void viewerToast(session).success(`Moved ${deal.name} to ${labelOf(stage)}`);
      } else void viewerToast(session).error(`${deal.name} changed elsewhere. Open it to move its stage.`);
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 break-words"><RecordLink object="deal" id={deal.id} className="underline">{deal.name}</RecordLink>{inStage && " is in"}</span>
      {inStage && now.stage && <SelectField aria-label={`Stage of ${deal.name}`} value={now.stage} disabled={!may("stage") || saving} onValueChange={move} options={options} />}
    </div>
  );
}

const REACHED_NOBODY = new Set(["no_answer", "left_voicemail", "busy"]);
/** Follow-ups due, listed after a call. */
const DUE_LISTED = 5;

/** The follow-ups due by today on the call's deal and person, or on its company when it had neither: the call may have been one of them. One about someone else is not. */
function useDueTasks({ person, company, deal }: About) {
  const session = useViewerSession();
  const [due, setDue] = useState<readonly ListRow[] | null>(null);
  const withId = person?.id;
  const links = JSON.stringify(deal || person ? [...(person ? [["contactId", person.id]] : []), ...(deal ? [["dealId", deal.id]] : [])] : company ? [["accountId", company.id]] : []);
  useEffect(() => {
    let live = true;
    void session.run(async (client) => {
      // The person's own come first, so the deal's can't crowd out the one "Try again" would double.
      const pages = await Promise.all((JSON.parse(links) as Array<[string, string]>).map(([field, value]) => client.action(api.objects.list, {
        object: "task", sort: { field: "dueDate", dir: "asc" }, limit: DUE_LISTED, filter: [{ field, op: "eq", value }, { field: "status", op: "neq", value: "completed" },
          { field: "dueDate", op: "gte", value: overdueFrom(Date.now()) }, { field: "dueDate", op: "lte", value: localDay() }],
        // A role that can't read one of these has no follow-up to be shown.
      }).then((page) => page.rows, () => [])));
      return [...new Map(pages.flat().map((r) => [r.id, r])).values()].filter((r) => !withId || !r.values.contactId || r.values.contactId === withId).slice(0, DUE_LISTED);
    }, (rows) => { if (live) setDue(rows); }, () => { if (live) setDue([]); });
    return () => { live = false; };
  }, [session, links, withId]);
  return { due, settle: (id: string) => setDue((held) => (held ?? []).filter((r) => r.id !== id)) };
}

/**
 * What comes after a call was saved: the follow-ups it may have settled, then the deal, `children` (a follow-up, the
 * next meeting) and what its notes would change, or for a call nobody answered, the day to try again. `onDone` takes it away; nothing here has to be answered.
 */
export function AfterCall({ outcome, about, targets, noted, callId, children, onDone }: {
  outcome: string | null; about: About; targets: ReadonlyArray<{ object: string; id: string }>; noted?: { callId: string; day: string }; callId?: string; children: ReactNode; onDone: () => void;
}) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const write = useTaskWrite();
  const { due, settle } = useDueTasks(about);
  const [again, setAgain] = useState(tomorrow);
  const [busy, setBusy] = useState(false);
  const { person, company, deal } = about;
  const missed = REACHED_NOBODY.has(outcome ?? "");
  const wrong = outcome === "wrong_number";
  // Nobody picked up: a text may reach them, if that number takes one.
  const [text] = useTextWay(person?.id ?? "", missed && person && !mine.preview ? undefined : null);
  const texts = text !== null && text !== "failed" && (text.may === "open" || text.may === "person") && (!text.problem || text.problem === "country");
  const task = mine.objects.task;
  const may = (field: string) => !mine.preview && task?.fields[field] === undefined;
  const failed = (cause: unknown): undefined => { setBusy(false); void viewerToast(session).error(getErrorMessage(cause)); };
  const saved = (r: { shard: number; seq: number }, planned: boolean) => {
    const save = { shard: r.shard, seq: r.seq };
    announceRecordsSaved(session, [save], ["task"]);
    dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: { ...save, planned } satisfies TaskSave }));
  };

  /** Finish a follow-up, or move it to another day. */
  function change(row: ListRow, values: Record<string, string>, said: string, then?: () => void) {
    setBusy(true);
    void write({ object: "task", streamId: row.id as Id<"canonEntities">, expectedVersion: row.version, values }, (r) => {
      setBusy(false);
      if (r.status === "invalid") return void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      if (r.status !== "applied" && r.status !== "proposed" && r.status !== "unchanged") return void viewerToast(session).error("That follow-up changed elsewhere. Open it to change it.");
      if (r.status !== "unchanged") saved(r, Boolean(values.dueDate));
      void viewerToast(session).success(r.status === "proposed" ? "Follow-up change proposed for review" : said);
      settle(row.id);
      then?.();
    }, failed);
  }
  function tryAgain() {
    setBusy(true);
    const who = person?.name ?? company?.name;
    void session.run((client) => client.action(api.activityTargets.logScoped, { object: "task", targets: [...targets],
      values: { subject: who ? `Call ${who} again` : "Call again", dueDate: again, ...(may("status") ? { status: "not_started" } : {}) } }), (r) => {
      setBusy(false);
      if (r.status === "invalid") return void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      if (r.status !== "applied" && r.status !== "proposed") return void viewerToast(session).error("That didn’t save. Try again.");
      saved(r, true);
      void viewerToast(session).success(r.status === "proposed" ? "Follow-up proposed for review" : `Call again ${dayOf(again)}. It is on Home that day.`);
      onDone();
    }, failed);
  }

  const day = (named: string) => <input type="date" required aria-label={named} min={localDay()} value={again} onChange={(e) => setAgain(e.target.value)} className="border border-border bg-background px-2 py-1 text-sm" />;
  const moves = missed && Boolean(task?.edit) && may("dueDate");
  // A follow-up on the deal that isn't about the person called is not when to try them again.
  const theirs = (row: ListRow) => !person || row.values.contactId === person.id;
  const adds = missed && due !== null && !due.some(theirs) && Boolean(task?.create) && may("dueDate");
  return (
    <section aria-label="What comes next" className="grid gap-2 border border-border bg-muted/30 p-3 text-sm" data-testid="after-call">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">{missed ? "Call saved. When will you try again?" : "Call saved. What comes next?"}</p>
        <button type="button" className="view-action" disabled={busy} onClick={onDone}><Check className="size-3" /> Done</button>
      </div>
      {wrong && person && <p>That number is wrong. <RecordLink object="contact" id={person.id} className="underline">Open {person.name}</RecordLink> to change it.</p>}
      {adds && <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); tryAgain(); }}>
        {day("Try again on")}
        <button type="submit" className="view-action view-action-primary" disabled={busy}>Try again {again && dayOf(again)}</button>
      </form>}
      {moves && !adds && due && due.length > 0 && <div className="flex flex-wrap items-center gap-2">Try again on {day("Try again on")}</div>}
      {due?.map((row) => {
        const on = String(row.values.dueDate);
        return (
          <div key={row.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words">Follow-up due {on === localDay() ? "today" : dayOf(on)}: {row.title}</span>
            {moves && <button type="button" className="view-action view-action-primary" disabled={busy || again < localDay()} aria-label={`Move to ${again ? dayOf(again) : "that day"}: ${row.title}`}
              onClick={() => change(row, { dueDate: again }, `Moved to ${dayOf(again)}`, due.length === 1 && theirs(row) ? onDone : undefined)}>Move to {again ? dayOf(again) : "that day"}</button>}
            {task?.edit && may("status") && <button type="button" className="view-action" disabled={busy} aria-label={`Mark done: ${row.title}`} onClick={() => change(row, { status: "completed" }, "Follow-up done")}>Mark done</button>}
          </div>
        );
      })}
      {!missed && !wrong && (person || company || deal) && <DealNext {...about} />}
      {person && !wrong && !mine.preview && <div className="flex flex-wrap gap-2">{texts && <WriteTo text person={person} about={callId} />}<WriteTo person={person} dealId={deal?.id} about={callId} /></div>}
      {!missed && children}
      {noted && <NotedChanges {...noted} />}
      {!missed && !wrong && person && <DoNotContact person={person} label="They don’t want to be contacted" className="justify-self-start" onDone={onDone} />}
    </section>
  );
}
