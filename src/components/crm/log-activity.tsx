"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

import { useState, type FormEvent, type ReactNode } from "react";
import { api } from "../../../convex/_generated/api";
import { ACTIVITY_OBJECTS, type ActivityComposerKind, type ActivityObject } from "../../../convex/lib/activities";
import { ACTIVITY_LABELS } from "../../../recipes/recordActivity";
import { STANDARD_OBJECTS, type PicklistOption } from "../../../convex/lib/objects/registry";
import { Button } from "@/components/ui/button";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";
import { btn } from "@/components/records/record-parts";
import { announceRecordsSaved, dispatchSaveEvent, useRecordDraft } from "@/components/records/record-context";
import { useCommands } from "@/components/shell/command-palette";
import { TASKS_CHANGED } from "@/components/tasks/due-count";
import { SelectField } from "@/components/ui/select";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { CalendarPanel, localInput, MeetingFields, useMeetingPlan, type SavedMeeting } from "./meeting-plan";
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

const nowLocal = () => localInput(Date.now());

/** Log a note, task, call or meeting about `targets` (this record and the ones it implies, such as its company), and optionally one of `contacts`. */
export function LogActivity({ targets, contacts = [], onLogged, onCalendar, label = (kind) => KIND_LABEL[kind], composer }: {
  targets: ReadonlyArray<{ object: string; id: string }>;
  /** Each kind's button, as the page names it. */
  label?: (kind: ActivityObject) => string;
  contacts?: ReadonlyArray<{ id: string; fullName: string }>;
  /** After a save. The record's timeline re-reads by itself (useActivities). */
  onLogged?: (saved: Logged) => void;
  /** A meeting was planned here and its calendar options are open, or they were closed: a list keeps the row in place meanwhile. */
  onCalendar?: (open: boolean) => void;
  composer?: {
    draftKey: string;
    controls: ReadonlyArray<{ kind: ActivityComposerKind; label: string; disabled: boolean }>;
    email?: ReactNode;
    /** The due date a new task starts with; blank without it. */
    due?: () => string;
    /** The words a new activity starts with; blank without it. */
    text?: string;
    /** A button before the others, for what isn't an activity. */
    before?: ReactNode;
    /** Who a new activity is with, one of `contacts`, until the person picks someone else. */
    contactId?: string;
    onOpen?: () => void;
  };
}) {
  // Through the action, which admits the companies and people for a role that sees only some (CP14).
  const session = useViewerSession();
  const { me, mine: permissions } = useViewerSnapshot();
  const available = ACTIVITY_OBJECTS.filter((object) => !permissions?.preview && permissions?.objects[object]?.create);
  const prefix = composer?.draftKey ?? "activity";
  const [kind, setKind] = useRecordDraft<ActivityComposerKind | null>(`${prefix}-kind`, null);
  // The kind last folded: its button opens it again on the same draft.
  const [folded, setFolded] = useRecordDraft<ActivityComposerKind | null>(`${prefix}-folded`, null);
  const [text, setText] = useRecordDraft(`${prefix}-text`, "");
  const [date, setDate] = useRecordDraft(`${prefix}-date`, "");
  const [when, setWhen] = useRecordDraft(`${prefix}-when`, nowLocal());
  const [outcome, setOutcome] = useRecordDraft(`${prefix}-outcome`, "");
  const [contactId, setContactId] = useRecordDraft(`${prefix}-contact`, "");
  const [calendar, setCalendar] = useRecordDraft<SavedMeeting | null>(`${prefix}-calendar`, null);
  const [saving, setSaving] = useState(false);
  const [confirmDialog, ask] = useConfirm();
  const controls = composer?.controls ?? available.map((kind) => ({ kind, label: label(kind), disabled: false }));
  const enabled = (kind: ActivityComposerKind) => controls.some((control) => control.kind === kind && !control.disabled) &&
    (kind === "email" ? Boolean(composer?.email) : available.includes(kind));
  const active = kind !== null && enabled(kind) ? kind : null;
  const about = (["contact", "deal", "account"] as const).flatMap((object) => { const t = targets.find((x) => x.object === object); return t ? [{ object, id: t.id }] : []; });
  // A deal's own row knows more than its company's.
  const source = targets[0]?.object === "deal" ? about.find((t) => t.object === "deal") : about[0];
  const plan = useMeetingPlan({ draftKey: prefix, source, open: active === "meeting", contactId: contactId || undefined, title: text });
  const typed = Boolean(text.trim() && text !== composer?.text) || ((kind ?? folded) === "meeting" && plan.typed);
  const fieldClass = composer ? "w-full min-w-0 max-w-full border border-border bg-background px-2 record-field-row record-value" : input;

  function closeCalendar() {
    if (!calendar) return;
    setCalendar(null);
    onCalendar?.(false);
  }

  async function open(next: ActivityComposerKind) {
    if (!session.isActive() || saving || !enabled(next)) return;
    const resumes = kind === null && next === folded && typed;
    if (next !== kind && typed && !resumes && !(await ask({ title: "Discard the activity draft?", description: "The draft is lost and another activity starts.", confirmLabel: "Discard draft", destructive: true }))) return;
    if (!session.isActive()) return;
    setFolded(kind);
    setKind(next === kind ? null : next);
    if (next !== kind) {
      composer?.onOpen?.();
      if (resumes) return;
      setText(composer?.text ?? ""); setDate(composer?.due?.() ?? ""); setWhen(nowLocal()); setOutcome(""); plan.reset(); closeCalendar();
      if (composer?.contactId) setContactId(composer.contactId);
    }
  }

  useCommands(composer ? [] : available.map((object) => ({ id: `activity-${object}`, label: label(object), run: () => void open(object), disabled: saving, group: "This record" })), "record");

  function valuesFor(object: ActivityObject): Record<string, string | number | null> {
    const at = new Date(when).getTime();
    switch (object) {
      case "note": return { body: text };
      case "task": return { subject: text, dueDate: date || null, status: "not_started" };
      case "call": return { subject: text || null, outcome: outcome || null, callAt: at };
      case "meeting": return plan.values();
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!session.isActive() || !kind || kind === "email" || !enabled(kind) || saving || plan.loading) return;
    setSaving(true);
    const values = { ...valuesFor(kind), ownerId: me._id };
    const planned = kind === "meeting" ? plan.targets : contacts.some((contact) => contact.id === contactId) ? [{ object: "contact", id: contactId }] : [];
    const about = [...targets, ...planned.filter((t) => !targets.some((x) => x.id === t.id))];
    await session.run((client) => client.action(api.activityTargets.logScoped, { object: kind, values, targets: about }), (r) => {
      setSaving(false);
      if (r.status === "applied" || r.status === "proposed") {
        setKind(null);
        setText("");
        const save = { shard: r.shard, seq: r.seq };
        if (r.status === "proposed") void viewerToast(session).success(`${KIND_LABEL[kind]} proposed for review`);
        else {
          void viewerToast(session).success(`${KIND_LABEL[kind]} saved`);
          const meeting = kind === "meeting" ? plan.saved(r.streamId, r.version) : null;
          if (meeting) {
            setCalendar(meeting);
            onCalendar?.(true);
          }
          announceRecordsSaved(session, [save]);
          if (kind === "task") dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: save }));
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
      <div className={composer ? "flex flex-wrap record-field-grid" : "flex gap-1"} role={composer ? "group" : undefined} aria-label={composer ? "Log an activity" : undefined}>
        {composer?.before}
        {controls.map(({ kind, label }) => composer
          ? <button key={kind} type="button" aria-pressed={active === kind} className={cn(btn, active === kind && "bg-muted")} disabled={saving || !enabled(kind)} onClick={() => void open(kind)}>{label}</button>
          : <Button key={kind} type="button" size="xs" variant={active === kind ? "secondary" : "outline"} disabled={saving} onClick={() => void open(kind)}>{label}</Button>)}
      </div>
      {active === "email" && composer?.email}
      {active && active !== "email" && (
        <form onSubmit={submit} className={composer ? "grid record-field-grid border border-border record-panel-pad" : "mt-2 grid gap-2 border border-border p-2"}>
          {kind === "note" ? (
            <textarea aria-label="Note" required autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} className={fieldClass} />
          ) : (
            <input aria-label={kind === "meeting" ? "Title" : "Subject"} placeholder={kind === "meeting" ? plan.titleHint : "Subject"} required={kind === "task"} autoFocus value={text} onChange={(e) => setText(e.target.value)} className={fieldClass} />
          )}
          {kind === "meeting" && <MeetingFields plan={plan} fieldClass={fieldClass} />}
          <div className="flex flex-wrap gap-2">
            {kind === "task" && <input type="date" aria-label="Due date" value={date} onChange={(e) => setDate(e.target.value)} className={cn(fieldClass, "w-auto")} />}
            {kind === "call" && (
              <SelectField aria-label="Outcome" className={composer ? "record-value" : undefined} value={outcome} onValueChange={setOutcome}
                options={[{ value: "", label: "Outcome" }, ...optionsOf("call", "outcome").map((o) => ({ value: o.value, label: o.label }))]} />
            )}
            {kind === "call" && (
              <input type="datetime-local" aria-label="Call time" required value={when} onChange={(e) => setWhen(e.target.value)} className={cn(fieldClass, "w-auto")} />
            )}
            {kind !== "meeting" && contacts.length > 0 && (
              <SelectField aria-label="Contact" className={composer ? "record-value" : undefined} value={contactId} onValueChange={setContactId}
                options={[{ value: "", label: "No contact" }, ...contacts.map((c) => ({ value: c.id, label: c.fullName }))]} />
            )}
            {composer ? <button type="submit" disabled={saving || plan.loading} className={cn(btn, "ml-auto self-center")}>Save</button> : <Button type="submit" size="xs" disabled={saving || plan.loading} className="ml-auto self-center">Save</Button>}
          </div>
        </form>
      )}
      {calendar && <div className={composer ? undefined : "mt-2"}><CalendarPanel meeting={calendar} onClose={closeCalendar} /></div>}
    </div>
  );
}
