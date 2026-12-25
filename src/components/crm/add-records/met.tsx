"use client";

/** After someone was added, or found: what was said and the next step, on the same call and note form their page has. */
import { useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import { LogActivity, type FormState, type Logged } from "@/components/crm/log-activity";
import { RecordDraftContext, RecordLink } from "@/components/records/record-context";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { dayOf } from "@/lib/day-words";
import { tomorrow } from "@/lib/my-tasks";
import { KeptDrafts } from "@/lib/tab-draft";
import { Foot, pad, quiet, textLink } from "./shell";

/** `known`: they were in Canon already. `typed`: something written about them isn't saved yet. */
export type Met = { id: string; name: string; accountId?: string; known?: boolean; typed?: boolean; /** When this started: what was written and left another time isn't brought back. */ at?: number };

const CONTROLS = [
  { kind: "note", label: "Note", disabled: false }, { kind: "call", label: "Log call", disabled: false },
  { kind: "task", label: "Follow up", disabled: false }, { kind: "meeting", label: "Plan meeting", disabled: false },
] as const;
const SAVE = { note: "Save note", call: "Save call", task: "Save follow-up", meeting: "Save meeting" } as const;

export function MetPerson({ met, noun, onTyped, onLeave, onDone }: {
  met: Met; noun: string; onTyped: (typed: boolean) => void;
  /** Close and keep what isn't saved. */
  onLeave: () => void;
  onDone: () => void;
}) {
  const { me, mine } = useViewerSnapshot();
  const drafts = useMemo(() => new KeptDrafts(`canon:met:${me._id}:${mine.scope}:${met.id}:${met.at}`), [me._id, mine.scope, met.id, met.at]);
  const body = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<FormState>({ kind: null, typed: false, saving: false });
  const [saved, setSaved] = useState<string[]>([]);
  const may = !mine.preview && (["note", "call", "task"] as const).some((kind) => mine.objects[kind]?.create);
  const first = met.name.split(/\s+/)[0];
  const done = () => { drafts.clear(); onDone(); };
  const onLogged = ({ kind, values }: Logged) => setSaved((was) => [...was, kind === "task"
    ? values.dueDate ? `Follow-up saved. It is on Home ${dayOf(String(values.dueDate))}.` : "Follow-up saved."
    : { note: "Note saved.", call: "Call saved.", meeting: "Meeting saved." }[kind]]);
  const waiting = form.kind;
  return (
    <>
      <div className={pad} ref={body}>
        <p className={quiet} role="status">{met.known ? `Already in your ${noun}.` : "Added."} <RecordLink object="contact" id={met.id} recordName={met.name} className="font-medium text-primary underline-offset-2 hover:underline" onClick={onLeave}>Open the record</RecordLink></p>
        {saved.map((line, i) => <p key={i} role="status" className="mt-2 flex items-start gap-2 text-sm"><Check className="mt-0.5 size-4 shrink-0" />{line}</p>)}
        {may ? <div className="mt-4">
          <h3 className="mb-2 text-base font-medium">{saved.length ? "What comes next?" : `What did ${first} say?`}</h3>
          <RecordDraftContext.Provider value={drafts}>
            <LogActivity targets={[{ object: "contact", id: met.id }, ...(met.accountId ? [{ object: "account", id: met.accountId }] : [])]} onLogged={onLogged}
              composer={{
                draftKey: `met-${met.at}`, controls: CONTROLS, due: tomorrow, contactId: met.id, start: "note", flow: { then: "task", text: `Call ${met.name}` },
                onForm: (next) => { setForm(next); if (next.typed !== Boolean(met.typed)) onTyped(next.typed); },
              }} />
          </RecordDraftContext.Provider>
        </div> : <p className={`mt-4 ${quiet}`}>Your role can&apos;t write notes or follow-ups.</p>}
      </div>
      {waiting ? <Foot label={SAVE[waiting]} busy={form.saving} onClick={() => body.current?.querySelector("form")?.requestSubmit()}
        note={<button type="button" className={textLink} disabled={form.saving} onClick={done}>{form.typed ? "Leave without saving this" : "Skip, I'm done"}</button>} />
        : <Foot label="Done" onClick={done} />}
    </>
  );
}
