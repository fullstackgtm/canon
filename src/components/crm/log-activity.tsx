"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { api } from "../../../convex/_generated/api";
import { ACTIVITY_OBJECTS, type ActivityComposerKind, type ActivityObject } from "../../../convex/lib/activities";
import { ACTIVITY_LABELS } from "../../../recipes/recordActivity";
import { STANDARD_OBJECTS, type PicklistOption } from "../../../convex/lib/objects/registry";
import { Button, buttonVariants } from "@/components/ui/button";
import { viewerToast } from "@/lib/viewer-toast";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import { btn } from "@/components/records/record-parts";
import { announceRecordsSaved, dispatchSaveEvent, useRecordDraft } from "@/components/records/record-context";
import { useCommands } from "@/components/shell/command-palette";
import { TASKS_CHANGED, type TaskSave } from "@/components/tasks/due-count";
import { SelectField } from "@/components/ui/select";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { BringCall } from "./bring-call";
import { CallFields, useCallLog } from "./call-form";
import { CalendarPanel, MeetingFields, useMeetingPlan, useWhoAbout, type SavedMeeting } from "./meeting-plan";
import { useStaysInCanon } from "./stays-in-canon";
import type { About } from "./what-next";

export type Save = { shard: number; seq: number };
/** What was just saved. */
export type Logged = { kind: ActivityObject; values: Record<string, string | number | null> };

export function optionsOf(object: ActivityObject, field: string): readonly PicklistOption[] {
  const fields: ReadonlyArray<{ apiName: string; options?: readonly PicklistOption[] }> = STANDARD_OBJECTS[object].fields;
  return fields.find((f) => f.apiName === field)?.options ?? [];
}

/** A picklist value's label from the standard options, else the value. */
export const optionLabel = (object: ActivityObject, field: string, value: string) => optionsOf(object, field).find((o) => o.value === value)?.label ?? value;

export const KIND_LABEL: Record<ActivityObject, string> = ACTIVITY_LABELS;
const input = "w-full border border-border bg-background px-2 py-1 text-sm";

/** What a person can add once a meeting or a call is over. */
export const NEXT_STEPS = [{ kind: "task", label: "Follow up", disabled: false }, { kind: "meeting", label: "Plan next meeting", disabled: false }, { kind: "note", label: "Add note", disabled: false }] as const;

/** What comes after a call brings the new-deal form with it, so it loads once a call is saved. */
const AfterCall = dynamic(() => import("./what-next").then((m) => m.AfterCall), { ssr: false });

/** The form open in a composer: `kind` when there is something in it to save, `typed` when a person wrote it. */
export type FormState = { kind: Exclude<ActivityComposerKind, "email"> | null; typed: boolean; saving: boolean };

type SavedCall = { outcome: string | null; about: About; targets: ReadonlyArray<{ object: string; id: string }>; /** The saved call and its day, when someone answered and there are notes to read. */ noted?: { callId: string; day: string }; /** The saved call, when someone answered. */ callId?: string };

/** What comes after a call just saved, here or by the dialer (what-next.tsx). */
export function CallNext({ draftKey, onLogged, onDone, ...call }: SavedCall & { draftKey: string; onLogged?: (saved: Logged) => void; onDone: () => void }) {
  return (
    <AfterCall {...call} onDone={onDone}>
      <LogActivity targets={call.targets} onLogged={onLogged} composer={{ draftKey: `${draftKey}-next`, controls: NEXT_STEPS, due: tomorrow, contactId: call.about.person?.id }} />
    </AfterCall>
  );
}

/** Log a note, task, call or meeting about `targets` (this record and the ones it implies, such as its company), and optionally one of `contacts`. */
export function LogActivity({ targets, contacts = [], onLogged, onBusy, label = (kind) => KIND_LABEL[kind], composer }: {
  /** The page's own record first. */
  targets: ReadonlyArray<{ object: string; id: string }>;
  /** Each kind's button, as the page names it. */
  label?: (kind: ActivityObject) => string;
  contacts?: ReadonlyArray<{ id: string; fullName: string }>;
  /** After a save. The record's timeline re-reads by itself (useActivities). */
  onLogged?: (saved: Logged) => void;
  /** A call is being written up here, or what comes after it or a planned meeting is open; false once that is over. A list keeps the row in place meanwhile. */
  onBusy?: (busy: boolean) => void;
  composer?: {
    draftKey: string;
    controls: ReadonlyArray<{ kind: ActivityComposerKind; label: string; disabled: boolean }>;
    email?: ReactNode;
    /** The due date a new task starts with; blank without it. */
    due?: () => string;
    /** The words a new activity starts with; blank without it. */
    text?: string;
    /** The kind that is open to begin with. */
    start?: ActivityComposerKind;
    /** A button before the others, for what isn't an activity. */
    before?: ReactNode;
    /** Who a new activity is with, one of `contacts`, until the person picks someone else. */
    contactId?: string;
    onOpen?: () => void;
    /** Once `start` is saved, `then` opens, whose words start as `text`. */
    flow?: { then: ActivityComposerKind; text: string };
    /** The page draws the form's Save button itself, from what this says is open. */
    onForm?: (form: FormState) => void;
  };
}) {
  // Through the action, which admits the companies and people for a role that sees only some (CP14).
  const session = useViewerSession();
  const { mine: permissions } = useViewerSnapshot();
  const available = ACTIVITY_OBJECTS.filter((object) => !permissions?.preview && permissions?.objects[object]?.create);
  const prefix = composer?.draftKey ?? "activity";
  // The page's own record comes first, here and in what comes next, so both offer the same people and deals.
  const source = (["contact", "deal", "account"] as const).flatMap((object) => (targets[0]?.object === object ? [{ object, id: targets[0].id }] : []))[0];
  const [contactId, setContactId] = useRecordDraft(`${prefix}-contact`, "");
  const call = useCallLog(`${prefix}:${targets[0]?.id ?? ""}`);
  // A call half written up when the page was left is open again on coming back.
  const [kind, setKind] = useRecordDraft<ActivityComposerKind | null>(`${prefix}-kind`, call.kept ? "call" : composer?.start ?? null);
  // The kind last folded: its button opens it again on the same draft.
  const [folded, setFolded] = useRecordDraft<ActivityComposerKind | null>(`${prefix}-folded`, null);
  const [text, setText] = useRecordDraft(`${prefix}-text`, (composer?.start && composer.text) || "");
  const [date, setDate] = useRecordDraft(`${prefix}-date`, (composer?.start && composer.due?.()) || "");
  const [calendar, setCalendar] = useRecordDraft<SavedMeeting | null>(`${prefix}-calendar`, null);
  const [next, setNext] = useState<SavedCall & { draftKey: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [confirmDialog, ask] = useConfirm();
  const controls = composer?.controls ?? available.map((kind) => ({ kind, label: label(kind), disabled: false }));
  const enabled = (kind: ActivityComposerKind) => controls.some((control) => control.kind === kind && !control.disabled) &&
    (kind === "email" ? Boolean(composer?.email) : available.includes(kind));
  const active = kind !== null && enabled(kind) ? kind : null;
  const aboutDeal = targets.find((t) => t.object === "deal")?.id;
  const callWho = useWhoAbout({ source, open: active === "call", contactId: contactId || composer?.contactId, dealId: aboutDeal, chosen: call.draft, may: call.may });
  const plan = useMeetingPlan({ draftKey: prefix, source, open: active === "meeting", contactId: contactId || undefined, dealId: aboutDeal, title: text });
  const loading = plan.loading || callWho.loading;
  const stays = useStaysInCanon(active !== null && active !== "email");
  const typed = Boolean(text.trim() && text !== composer?.text && text !== composer?.flow?.text) || ((kind ?? folded) === "meeting" && plan.typed) || ((kind ?? folded) === "call" && call.typed)
    || Boolean(kind === "task" && composer?.flow && date !== (composer.due?.() ?? ""));
  const fieldClass = composer ? "w-full min-w-0 max-w-full border border-border bg-background px-2 record-field-row record-value" : input;

  const busy = active === "call" || Boolean(next || calendar);
  const tell = useRef(onBusy);
  useEffect(() => { tell.current = onBusy; });
  useEffect(() => {
    if (!busy) return;
    tell.current?.(true);
    return () => { tell.current?.(false); };
  }, [busy]);

  const told = useRef(composer?.onForm);
  useEffect(() => { told.current = composer?.onForm; });
  const filled = active && active !== "email" && (typed || (active === "task" && text.trim())) ? active : null;
  useEffect(() => { told.current?.({ kind: filled, typed, saving }); }, [filled, typed, saving]);

  const wordsFor = (next: ActivityComposerKind) => (composer?.flow?.then === next ? composer.flow.text : composer?.text ?? "");
  async function open(next: ActivityComposerKind) {
    if (!session.isActive() || saving || !enabled(next)) return;
    const resumes = kind === null && next === folded && typed;
    if (next !== kind && typed && !resumes && !(await ask({ title: "Discard the activity draft?", description: "The draft is lost and another activity starts.", confirmLabel: "Discard draft", destructive: true }))) return;
    if (!session.isActive()) return;
    setFolded(kind);
    setKind(next === kind ? null : next);
    setPressed(true);
    if (next !== kind) {
      composer?.onOpen?.();
      if (resumes) return;
      setText(wordsFor(next)); setDate(composer?.due?.() ?? ""); plan.reset(); call.reset(); setCalendar(null);
      if (composer?.contactId) setContactId(composer.contactId);
    }
  }

  useCommands(composer ? [] : available.map((object) => ({ id: `activity-${object}`, label: label(object), run: () => void open(object), disabled: saving, group: "This record" })), "record");

  function valuesFor(object: ActivityObject): Record<string, string | number | null> {
    const may = (field: string) => permissions.objects[object]?.fields[field] === undefined;
    switch (object) {
      case "note": return { body: text };
      case "task": return { subject: text, ...(may("dueDate") ? { dueDate: date || null } : {}), ...(may("status") ? { status: "not_started" } : {}) };
      case "call": return call.values(callWho.person?.name ?? callWho.company?.name);
      case "meeting": return plan.values();
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!session.isActive() || !kind || kind === "email" || !enabled(kind) || saving || loading) return;
    setSaving(true);
    // Whoever logs it owns it: the server says so where their role may.
    const values = valuesFor(kind);
    const who = kind === "meeting" ? plan.who : kind === "call" ? callWho : null;
    const planned = who?.targets ?? (contacts.some((contact) => contact.id === contactId) ? [{ object: "contact", id: contactId }] : []);
    const about = [...targets.filter((t) => !who?.decides.includes(t.object)), ...planned.filter((t) => who?.decides.includes(t.object) || !targets.some((x) => x.id === t.id))];
    await session.run((client) => client.action(api.activityTargets.logScoped, { object: kind, values, targets: about }), (r) => {
      setSaving(false);
      if (r.status === "applied" || r.status === "proposed") {
        const then = composer?.flow && composer.start === kind ? composer.flow.then : null;
        setKind(then);
        setFolded(null);
        setText(then ? wordsFor(then) : "");
        if (then) setDate(composer?.due?.() ?? "");
        call.reset();
        const save = { shard: r.shard, seq: r.seq };
        if (r.status === "proposed") void viewerToast(session).success(`${KIND_LABEL[kind]} proposed for review`);
        else {
          stays.done();
          void viewerToast(session).success(`${KIND_LABEL[kind]} saved`);
          const meeting = kind === "meeting" ? plan.saved(r.streamId, r.version) : null;
          if (meeting) setCalendar(meeting);
          if (kind === "call") {
            const { person, company } = callWho;
            const deal = about.find((t) => t.object === "deal")?.id;
            setNext({ draftKey: `${prefix}:${r.streamId}`, outcome: call.draft.outcome || null, targets: about, ...(values.outcome === "connected" ? { callId: r.streamId } : {}), ...(values.outcome === "connected" && values.notes ? { noted: { callId: r.streamId, day: "callAt" in values ? call.draft.when.slice(0, 10) : localDay() } } : {}), about: { person: person && { id: person.id, name: person.name }, company, deal: deal ? { id: deal } : null } });
          }
          announceRecordsSaved(session, [save]);
          if (kind === "task") dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: { ...save, planned: Boolean(values.dueDate) } satisfies TaskSave }));
        }
        onLogged?.({ kind, values });
      } else if (r.status === "invalid") {
        void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      }
    }, (cause) => {
      setSaving(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  return (
    <div className={composer ? "grid record-field-grid" : "mb-3"}>
      {confirmDialog}
      <div className={composer ? "flex flex-wrap record-field-grid" : "flex flex-wrap gap-1"} role={composer ? "group" : undefined} aria-label={composer ? "Log an activity" : undefined}>
        {composer?.before}
        {!next && controls.map(({ kind, label }) => composer
          ? <button key={kind} type="button" aria-pressed={active === kind} className={cn(btn, active === kind && "bg-muted")} disabled={saving || !enabled(kind)} onClick={() => void open(kind)}>{label}</button>
          : <Button key={kind} type="button" size="xs" variant={active === kind ? "secondary" : "outline"} disabled={saving} onClick={() => void open(kind)}>{label}</Button>)}
        {/* Beside Log call: the same call, when its words are at hand. Not where one step leads to the next: it has a dialog of its own. */}
        {!next && source && !composer?.flow && controls.some((control) => control.kind === "call") && <BringCall about={source} className={composer ? btn : buttonVariants({ size: "xs", variant: "outline" })} />}
      </div>
      {active === "email" && composer?.email}
      {active && active !== "email" && (
        <form onSubmit={submit} className={composer ? "grid record-field-grid border border-border record-panel-pad" : "mt-2 grid gap-2 border border-border p-2"}>
          {/* What is typed while it saves would be lost with the draft. */}
          <fieldset disabled={saving} className="contents">
          {kind === "note" ? (
            <textarea aria-label="Note" required autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} className={fieldClass} />
          ) : kind === "call" ? <CallFields call={call} who={callWho} fieldClass={fieldClass} focus={pressed} /> : (
            <input aria-label={kind === "meeting" ? "Title" : "Subject"} placeholder={kind === "meeting" ? plan.titleHint : "Subject"} required={kind === "task"} autoFocus value={text} onChange={(e) => setText(e.target.value)} className={fieldClass} />
          )}
          {kind === "meeting" && <MeetingFields plan={plan} fieldClass={fieldClass} />}
          {stays.note}
          <div className="flex flex-wrap gap-2">
            {kind === "task" && permissions.objects.task?.fields.dueDate === undefined && <input type="date" aria-label="Due date" value={date} onChange={(e) => setDate(e.target.value)} className={cn(fieldClass, "w-auto")} />}
            {kind !== "meeting" && kind !== "call" && contacts.length > 0 && (
              <SelectField aria-label="Contact" className={composer ? "record-value" : undefined} value={contactId} onValueChange={setContactId}
                options={[{ value: "", label: "No contact" }, ...contacts.map((c) => ({ value: c.id, label: c.fullName }))]} />
            )}
            {composer?.onForm ? null : composer ? <button type="submit" disabled={saving || loading} className={cn(btn, "ml-auto self-center")}>Save</button> : <Button type="submit" size="xs" disabled={saving || loading} className="ml-auto self-center">Save</Button>}
          </div>
          </fieldset>
        </form>
      )}
      {next && <div className={composer ? undefined : "mt-2"}><CallNext {...next} onLogged={onLogged} onDone={() => setNext(null)} /></div>}
      {calendar && <div className={composer ? undefined : "mt-2"}><CalendarPanel meeting={calendar} onClose={() => setCalendar(null)} /></div>}
    </div>
  );
}
