"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { Check, Loader2 } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { CallBrought, CallLook } from "../../../convex/callImportActions";
import { MAX_TRANSCRIPT_CHARS } from "../../../convex/lib/calls/limits";
import { comeBackOn } from "../../../convex/lib/email/replies";
import type { DayOrder } from "../../../convex/lib/region";
import { useDayOrder } from "@/components/records/money";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useScopedQuery } from "@/lib/use-scoped-query";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select";
import { CALL_ACCEPT, readCallFile } from "@/lib/call-file";
import { dayOf } from "@/lib/day-words";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import { ChatgptConnect } from "@/app/dashboard/integrations/chatgpt-card";
import type { CallAbout } from "./bring-call";
import { CallSuggestions, type Accepted } from "./call-suggestions";
import { LogActivity, NEXT_STEPS } from "./log-activity";
import { localInput, meetingTime } from "./meeting-plan";

type Look = Extract<CallLook, { ok: true }>;
type Source = { text: string; fileName?: string };
const number = (n: number) => n.toLocaleString("en-US");
const input = "min-w-0 border border-border bg-background px-2 py-1.5 text-sm text-foreground";
const field = "grid min-w-0 gap-1 text-xs text-muted-foreground";

/** Paste or drop a call's text, check who it was with and when, then go through what it says. */
export function BringCallDialog({ about, onClose }: { about?: CallAbout; onClose: () => void }) {
  const session = useViewerSession();
  const [source, setSource] = useState<Source>({ text: "" });
  const [look, setLook] = useState<Look | null>(null);
  const [brought, setBrought] = useState<Extract<CallBrought, { ok: true }> | null>(null);
  const [confirm, ask] = useConfirm();

  async function close() {
    if (!brought && source.text.trim() && !(await ask({ title: "Leave without saving?", description: "The text you added is lost.", confirmLabel: "Leave", destructive: true }))) return;
    onClose();
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) void close(); }}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto p-4 sm:max-w-2xl sm:p-6" data-testid="bring-call">
        <div className="grid gap-1 pr-6">
          <DialogTitle>{brought ? "What this call says" : look ? "Check this call" : "Add a call transcript or notes"}</DialogTitle>
          <DialogDescription>
            {brought ? "Nothing is added to your CRM until you accept it." : look ? "Canon filled in what the text says." : "From Zoom, Google Meet, Teams, Fathom, Otter, Fireflies, or your own notes."}
          </DialogDescription>
        </div>
        {confirm}
        {brought ? <BroughtIn callId={brought.callId} already={brought.already} onDone={() => void close()} />
          : look ? <CheckStep about={about} source={source} look={look} onBack={() => setLook(null)} onSaved={(r) => { setBrought(r); announceRecordsSaved(session, r.save ? [r.save] : []); }} />
          : <TextStep about={about} source={source} setSource={setSource} onLook={(r) => { if (r.already) setBrought({ ok: true, callId: r.already.id, already: true, save: null }); else setLook(r); }} />}
      </DialogContent>
    </Dialog>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return <p role="alert" className="break-words text-sm text-destructive">{children}</p>;
}

function TextStep({ about, source, setSource, onLook }: { about?: CallAbout; source: Source; setSource: (s: Source) => void; onLook: (look: Look) => void }) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  async function take(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    if (files.length > 1) return setProblem("Add one call at a time.");
    setProblem(null);
    setBusy(true);
    try {
      const text = await readCallFile(file);
      setSource({ text, fileName: file.name });
      read({ text, fileName: file.name });
    } catch (cause) {
      setBusy(false);
      setProblem(getErrorMessage(cause));
    }
  }
  function read(from: Source) {
    setBusy(true);
    setProblem(null);
    void session.run((client) => client.action(api.callImportActions.look, { ...from, ...(about ? { about } : {}) }), (r) => {
      setBusy(false);
      if (r.ok) onLook(r);
      else setProblem(r.reason);
    }, (cause) => { setBusy(false); setProblem(getErrorMessage(cause)); });
  }
  return (
    <form className="grid min-w-0 gap-3" onSubmit={(event) => { event.preventDefault(); if (source.text.trim()) read(source); }}
      onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(event) => { event.preventDefault(); setOver(false); if (event.dataTransfer.files.length) void take(event.dataTransfer.files); }}>
      <textarea aria-label="Transcript or notes" autoFocus rows={10} disabled={busy} placeholder="Paste the transcript or your notes here, or drop a file."
        value={source.text} onChange={(e) => { setSource({ text: e.target.value }); setProblem(null); }} className={cn(input, "w-full font-mono text-xs leading-relaxed", over && "border-dashed border-foreground bg-muted")} />
      {source.fileName && <p className="break-words text-xs text-muted-foreground">From {source.fileName}</p>}
      {problem && <Problem>{problem}</Problem>}
      <div className="flex flex-wrap items-center gap-2">
        <label className={cn("view-action relative cursor-pointer has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring", busy && "pointer-events-none opacity-50")}>Choose a file
          <input type="file" accept={CALL_ACCEPT} disabled={busy} className="absolute inset-0 cursor-pointer opacity-0" onChange={(e) => { void take(e.target.files); e.target.value = ""; }} />
        </label>
        <button type="submit" className="view-action view-action-primary ml-auto" disabled={busy || !source.text.trim()}>{busy && <Loader2 className="size-3.5 animate-spin" />} Continue</button>
      </div>
      <p className="text-xs text-muted-foreground">
        A .txt, .vtt, .srt or .docx file, up to 25 MB. Canon keeps the first {number(MAX_TRANSCRIPT_CHARS)} characters, about two and a half hours of talk. Only your own ChatGPT plan reads it.
      </p>
    </form>
  );
}

/** Whom the person says someone is: a person on record, someone new, or their own side. */
type Said = { ours: boolean; contactId: string | null };

function CheckStep({ about, source, look, onBack, onSaved }: { about?: CallAbout; source: Source; look: Look; onBack: () => void; onSaved: (r: Extract<CallBrought, { ok: true }>) => void }) {
  const session = useViewerSession();
  const [people, setPeople] = useState(look.people);
  const [said, setSaid] = useState<ReadonlyMap<number, Said>>(new Map());
  const [who, setWho] = useState({ name: "", email: "" });
  const [title, setTitle] = useState(look.title ?? "");
  const { when } = look;
  const given = when?.at ? localInput(when.at) : null;
  const [day, setDay] = useState(given?.slice(0, 10) ?? when?.day ?? localDay());
  const [time, setTime] = useState(given?.slice(11) ?? (when?.minutes != null ? `${String(Math.floor(when.minutes / 60)).padStart(2, "0")}:${String(when.minutes % 60).padStart(2, "0")}` : ""));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const of = (i: number): Said => said.get(i) ?? { ours: people[i]!.ours, contactId: people[i]!.contact?.id ?? null };
  const theirs = people.filter((_, i) => !of(i).ours);
  // The one thing asked, and only when neither the text nor the page says it.
  const asks = !look.known && !theirs.length;
  const say = (i: number, next: Partial<Said>) => setSaid((held) => new Map(held).set(i, { ...of(i), ...next }));

  const failed = (cause: unknown): undefined => { setBusy(false); setProblem(getErrorMessage(cause)); };
  function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    const from = { ...source, ...(about ? { about } : {}) };
    const named = { ...(who.name.trim() ? { name: who.name.trim() } : {}), ...(who.email.trim() ? { email: who.email.trim() } : {}) };
    const listed = people.map((p, i) => { const s = of(i); return { ...(p.name ? { name: p.name } : {}), ...(p.email ? { email: p.email } : {}), ours: s.ours, ...(s.contactId && !s.ours ? { contactId: s.contactId } : {}) }; });
    const start = time ? new Date(`${day}T${time}`).getTime() : Math.min(new Date(`${day}T12:00`).getTime(), Date.now());
    void session.run(async (client) => {
      if (asks) {
        // Someone on record goes by that name more than once: the person says which before anything is saved.
        const again = await client.action(api.callImportActions.look, { ...from, people: [named] });
        if (again.ok && again.people.some((p) => p.choices.length > 1)) return { choose: again.people };
      }
      return client.action(api.callImportActions.bring, {
        ...from, people: [...listed, ...(asks ? [named] : [])], ...(title.trim() ? { title: title.trim() } : {}),
        ...(look.meeting ? {} : { startAt: start, ...(time ? {} : { dayStart: new Date(`${day}T00:00`).getTime() }) }),
      });
    }, (r) => {
      setBusy(false);
      if ("choose" in r) { setPeople(r.choose); setSaid(new Map()); }
      else if (r.ok) onSaved(r);
      else setProblem(r.reason);
    }, failed);
  }
  return (
    <form className="grid min-w-0 gap-4 text-sm" onSubmit={save}>
      <fieldset disabled={busy} className="contents">
        {look.meeting
          ? <p className="break-words">Goes with the meeting <span className="font-medium">{look.meeting.title ?? "Meeting"}</span>{look.meeting.startAt && <>, {meetingTime(look.meeting.startAt)}</>}.</p>
          : <div className="flex flex-wrap items-start gap-3">
            <label className={field}>Date
              <input type="date" required max={localDay()} value={day} onChange={(e) => setDay(e.target.value)} className={input} />
            </label>
            <label className={field}>Time, if you know it
              <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={input} />
            </label>
            <label className={cn(field, "flex-1 basis-56")}>Title
              <input value={title} maxLength={200} placeholder="Canon names it after who it was with" onChange={(e) => setTitle(e.target.value)} className={input} />
            </label>
            {!when && <p className="basis-full text-xs text-muted-foreground">The text doesn’t say when it was, so this is today. Change it if it was another day.</p>}
          </div>}
        {people.length > 0 && (
          <div className="grid gap-1">
            <h3 className="text-xs text-muted-foreground">Who was on it</h3>
            <ul className="divide-y divide-border border-y border-border">
              {people.map((p, i) => {
                const s = of(i);
                const name = p.name ?? p.email ?? "Someone";
                return (
                  <li key={`${p.name}-${p.email}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                    <span className="min-w-0 break-words"><span className="font-medium">{name}</span>{p.name && p.email && <span className="text-muted-foreground"> · {p.email}</span>}
                      <span className="block text-xs text-muted-foreground">{s.ours ? "Your side" : p.contact ? ["In Canon", p.contact.title].filter(Boolean).join(": ") : p.choices.length > 1 ? "" : "Not in Canon yet"}</span></span>
                    <span className="flex flex-wrap items-center gap-3">
                      {!s.ours && p.choices.length > 1 && <SelectField aria-label={`Which ${name}?`} value={s.contactId ?? ""} onValueChange={(id) => say(i, { contactId: id || null })}
                        options={[{ value: "", label: "Someone new" }, ...p.choices.map((c) => ({ value: c.id, label: [c.name, c.title, c.email].filter(Boolean).join(", ") }))]} />}
                      <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={s.ours} aria-label={`${name} is on our side`} onChange={(e) => say(i, { ours: e.target.checked })} /> On our side</label>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {asks && (
          <fieldset className="grid gap-2 border border-border p-3">
            <legend className="px-1 font-medium">Who was it with?</legend>
            <p className="text-xs text-muted-foreground">The text doesn’t name anyone on their side.</p>
            <div className="flex flex-wrap gap-3">
              <label className={cn(field, "flex-1 basis-44")}>Name
                <input required value={who.name} onChange={(e) => setWho({ ...who, name: e.target.value })} className={input} />
              </label>
              <label className={cn(field, "flex-1 basis-56")}>Work email, if you have it
                <input type="email" value={who.email} onChange={(e) => setWho({ ...who, email: e.target.value })} className={input} />
              </label>
            </div>
          </fieldset>
        )}
      </fieldset>
      {look.kept < look.characters && <p className="text-xs">This call has {number(look.characters)} characters. Canon keeps and reads the first {number(look.kept)}; the rest is left out.</p>}
      {problem && <Problem>{problem}</Problem>}
      <div className="flex flex-wrap justify-between gap-2">
        <button type="button" className="view-action" disabled={busy} onClick={onBack}>Back</button>
        <button type="submit" className="view-action view-action-primary" disabled={busy}>{busy && <Loader2 className="size-3.5 animate-spin" />} {look.plan ? "Save and read it" : "Save"}</button>
      </div>
    </form>
  );
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
/** The day a next step names, counted from the day it was said, when it is still ahead; else tomorrow. */
function dueFrom(nextStep: string, saidAt: number, order: DayOrder | null): string {
  const weekday = DAYS.findIndex((d) => new RegExp(`\\b${d}\\b`, "i").test(nextStep));
  const said = new Date(saidAt);
  const named = weekday >= 0 ? localDay(new Date(said.getFullYear(), said.getMonth(), said.getDate() + ((weekday - said.getDay() + 7) % 7 || 7))) : comeBackOn(nextStep, saidAt, order);
  return named && named >= localDay() ? named : tomorrow();
}

/** What Canon read in a saved call, for the person to accept or leave out, and then the follow-up. */
function BroughtIn({ callId, already, onDone }: { callId: string; already: boolean; onDone: () => void }) {
  const session = useViewerSession();
  const status = useScopedQuery(api.callImports.status, api.callImports.statusScoped, { callId });
  const plan = useQuery(api.chatgptAuth.status)?.status === "connected";
  const [accepted, setAccepted] = useState<Accepted | null>(null);
  const [followUp, setFollowUp] = useState<string | null>(null);
  const order = useDayOrder();
  const [problem, setProblem] = useState<string | null>(null);
  if (status === undefined) return <p role="status" className="text-sm text-muted-foreground">Loading the call…</p>;
  if (!status) return <Problem>This call is not here any more.</Problem>;
  const { reading, suggestions, about, deal } = status;
  const again = () => void session.run((client) => client.action(api.callImportActions.readAgain, { callId }), () => { setProblem(null); }, (cause) => { setProblem(getErrorMessage(cause)); });
  const over = !suggestions && reading !== "reading";
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <div className="grid gap-1">
        <p className="break-words">{already ? "This call is in Canon already, so nothing was added." : <><Check className="mr-1 inline size-3.5" />Saved <span className="font-medium">{status.title}</span>.</>} {about.length > 0 && <>
          It is on {about.map(({ object, id }, i) => <span key={id}>{i > 0 && (i === about.length - 1 ? " and " : ", ")}<RecordLink object={object} id={id} className="underline" onClick={onDone}>{object === "deal" && deal ? deal.name : object === "contact" ? "the person" : object === "account" ? "the company" : "the deal"}</RecordLink></span>)}.</>}</p>
        {status.kept < status.characters && <p className="text-xs text-muted-foreground">Kept and read: the first {number(status.kept)} of {number(status.characters)} characters.</p>}
      </div>
      {reading === "reading" && <p role="status" className="flex items-center gap-2"><Loader2 className="size-3.5 shrink-0 animate-spin" /> <span>Reading the call. This can take a minute. You can close this: what Canon finds waits in <Link href="/dashboard/conversations" className="underline">From your conversations</Link>.</span></p>}
      {suggestions > 0 && reading !== "reading" && <CallSuggestions callId={callId} onAccepted={(t) => { setAccepted(t); }} />}
      {status.mine && reading === "no_plan" && !accepted && (plan
        ? <div className="flex flex-wrap items-center gap-2 border border-border p-3"><span>Your ChatGPT plan is connected.</span><button type="button" className="view-action view-action-primary" onClick={again}>Read it now</button></div>
        : <div className="grid gap-3 border border-border p-3" data-testid="bring-call-no-plan">
          <p>The text is saved, and you can search it. With your ChatGPT plan connected, Canon also reads it: the next step, dates, job titles, the company, and a new deal, each with the words it came from.</p>
          <ChatgptConnect />
        </div>)}
      {status.mine && reading === "failed" && <div className="flex flex-wrap items-center gap-2 border border-border p-3" role="alert"><span>Canon couldn’t read it this time. The text is saved.</span><button type="button" className="view-action" onClick={again}>Try again</button></div>}
      {problem && <Problem>{problem}</Problem>}
      {over && !accepted && reading === "read" && <p>{already ? "Nothing in it is waiting for you." : "Canon found nothing to add or change."}</p>}
      {over && about.length > 0 && (followUp === null
        ? <section aria-label="What comes next" className="grid gap-2 border-t border-border pt-3">
          <h3 className="font-medium">What comes next?</h3>
          <LogActivity key={accepted?.nextStep ?? ""} targets={about} onLogged={({ kind, values }) => { if (kind === "task") setFollowUp(typeof values.dueDate === "string" ? values.dueDate : ""); }}
            composer={{ draftKey: `brought:${callId}:${accepted?.nextStep ? "next" : ""}`, controls: NEXT_STEPS, due: () => (accepted?.nextStep ? dueFrom(accepted.nextStep, status.at, order) : tomorrow()),
              ...(accepted?.nextStep ? { text: accepted.nextStep, start: "task" as const } : {}) }} />
        </section>
        : <p role="status"><Check className="mr-1 inline size-3.5" />Follow-up saved.{followUp && <> It is on <Link href="/dashboard/home" className="underline">Home</Link> {dayOf(followUp)}.</>}</p>)}
      <div className="flex justify-end"><button type="button" className={cn("view-action", over && (followUp !== null || !about.length) && "view-action-primary")} onClick={onDone}>Done</button></div>
    </div>
  );
}
