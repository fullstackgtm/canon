"use client";

import Link from "next/link";
import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import { Loader2, Plus, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { BriefDeal, BriefEntry, BriefPerson, MeetingBrief as Brief } from "../../../convex/meetingBrief";
import { ROLE_LABEL } from "../../../convex/lib/committee";
import type { SuggestedQuestion } from "../../../convex/lib/meetingQuestions";
import { ConnectPlanLink } from "@/components/connect-plan";
import { useIntegrationAvailable } from "@/components/integration-gate";
import { RecordPicker } from "@/components/records/lookup-field";
import { useObjectLabels } from "@/components/records/object-labels";
import { announceRecordsSaved, RecordLink } from "@/components/records/record-context";
import { entryHref } from "@/components/records/record-target";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { useTaskWrite } from "@/components/tasks/use-task-write";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { dayOf } from "@/lib/day-words";
import { useClickPlan } from "@/lib/use-click-plan";
import { cn, formatCurrency, getErrorMessage } from "@/lib/utils";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { titleCase } from "./crm-ui";
import { MeetingCalls } from "./meeting-calls";

/** Words shown of one entry before "Show all". */
const PREVIEW = 280;
const external = "underline underline-offset-2 hover:text-foreground";

/** "Dec 22", with the year when it is another one. */
const on = (at: number) => { const d = new Date(at); return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) }); };

/**
 * What to have in view before and during a meeting, on one screen (convex/meetingBrief.ts). It reads when it is drawn:
 * Home draws it on a press, the meeting's own page at once.
 */
export function MeetingBrief({ id }: { id: string }) {
  const read = useCallback((client: ViewerClient) => client.action(api.meetingBrief.forMeeting, { meetingId: id }), [id]);
  const { value: brief, failed, load } = useProjectedRead(read);
  if (failed && !brief) return <p role="alert" className="text-sm">Canon couldn’t read what it has for this meeting. <button type="button" className="underline" onClick={() => void load()}>Try again</button></p>;
  if (brief === undefined) return <p role="status" className="text-sm text-muted-foreground">Reading what Canon has…</p>;
  // Gone, or not theirs to see: the page it stands on says so.
  if (!brief) return null;
  return <Sections brief={brief} reload={() => void load()} />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className="min-w-0 space-y-1"><h3 className="text-xs font-medium text-muted-foreground">{title}</h3>{children}</section>;
}

function Sections({ brief, reload }: { brief: Brief; reload: () => void }) {
  const today = useLocalDay();
  const deal = useObjectLabels()("deal")?.label ?? "Deal";
  const { meeting, person, company, deals, others, open, said, more } = brief;
  const waiting = said.find((e) => e.unanswered);
  const about = person ? { object: "contact", id: person.id, name: person.name } : deals.length === 1 ? { object: "deal", id: deals[0].id, name: deals[0].name } : company ? { object: "account", id: company.id, name: company.name } : null;
  return (
    <div data-testid="meeting-brief" className="@container grid min-w-0 gap-4 border border-border p-3 text-sm">
      <Section title="Who it is with">
        {person && <p className="break-words"><Person person={person} deals={deals} strong />{person.linkedinUrl && <> · <SafeExternalLink href={person.linkedinUrl} className={external}>LinkedIn</SafeExternalLink></>}</p>}
        {company && <Company company={company} />}
        {brief.maySayWho ? <SayWho meeting={meeting} company={Boolean(company)} reload={reload} /> : !person && !company && <p className="text-muted-foreground">No person or company to show for this meeting.</p>}
      </Section>
      <ToRaise key={meeting.id} brief={brief} reload={reload} />
      <div className="grid min-w-0 gap-4 @xl:grid-cols-2">
        <div className="min-w-0 space-y-4">
          {(waiting || open.length > 0) && <Section title="Still open">
            <ul className="space-y-1">
              {waiting && <li className="break-words">{waiting.others ?? person?.name ?? "They"} wrote on {on(waiting.at)}, and Canon has no answer since: <EntryLink entry={waiting} /></li>}
              {open.map((t) => <li key={t.id} className="break-words"><RecordLink object="task" id={t.id} className="hover:underline">{t.subject}</RecordLink><span className="text-muted-foreground">{!t.mine && " · a teammate’s"}{t.dueDate && <span className={cn(t.dueDate < today && "text-destructive")}> · due {t.dueDate === today ? "today" : dayOf(t.dueDate)}</span>}</span></li>)}
            </ul>
          </Section>}
          {deals.length > 0 && <Section title={brief.dealOfMeeting ? deal : "Open with them"}>{deals.map((d) => <Deal key={d.id} deal={d} />)}</Section>}
          {others.length > 0 && <Section title={others.some((p) => p.role) ? "Who else is involved" : `Others at ${company?.name ?? "their company"}`}>
            <ul className="space-y-1">{others.map((p) => <li key={p.id} className="break-words"><Person person={p} deals={deals} /></li>)}</ul>
          </Section>}
        </div>
        {about && <Section title="What was said last">
          {said.length ? <ul className="space-y-3">{said.map((e) => <Entry key={`${e.link.object}${e.link.id}${e.link.entry ?? ""}${e.at}`} entry={e} />)}</ul>
            : <p className="break-words">Nothing on record yet with {about.name}. {company ? <>To find out more, <RecordLink object="account" id={company.id} className={external}>open {company.name}</RecordLink>, where Canon can read their website.</>
              : person && <>To find out more, <RecordLink object="contact" id={person.id} className={external}>open {person.name}</RecordLink> and add their company.</>}</p>}
          {more > 0 && <p className="text-xs text-muted-foreground"><RecordLink object={about.object} id={about.id} className={external}>See {more} older</RecordLink></p>}
        </Section>}
      </div>
    </div>
  );
}

function Person({ person: { id, name, title, role }, deals, strong }: { person: BriefPerson; deals: readonly BriefDeal[]; strong?: boolean }) {
  const part = role && (role === "involved" ? "on" : `${ROLE_LABEL[role]} on`);
  return <><RecordLink object="contact" id={id} className={cn("hover:underline", strong && "font-medium")}>{name}</RecordLink>{title && <span className="text-muted-foreground"> · {title}</span>}
    {part && <span className="text-muted-foreground"> · {part} {deals.length === 1 ? deals[0].name : "one of the deals below"}</span>}</>;
}

function Company({ company: { id, name, customer, description, industry, employees, place, domain } }: { company: NonNullable<Brief["company"]> }) {
  const facts = [customer && "Customer", industry && titleCase(industry), employees !== null && `${employees.toLocaleString()} employees`, place && titleCase(place)].filter(Boolean);
  return <div className="space-y-1">
    <p className="break-words"><RecordLink object="account" id={id} className="font-medium hover:underline">{name}</RecordLink>{facts.length > 0 && <span className="text-muted-foreground"> · {facts.join(" · ")}</span>}{domain && <> · <SafeExternalLink href={`https://${domain}`} className={external}>{domain}</SafeExternalLink></>}</p>
    {description ? <Words text={description} /> : <p className="text-muted-foreground">Canon has no description of what they do{domain ? "; their website says." : "."}</p>}
  </div>;
}

function Deal({ deal: { id, name, stage, amount, currency, closeDate, nextStep } }: { deal: BriefDeal }) {
  const facts = [stage, amount !== null && formatCurrency(amount, currency ?? undefined), closeDate && `closes ${dayOf(closeDate)}`].filter(Boolean);
  return <div className="space-y-1">
    <p className="break-words"><RecordLink object="deal" id={id} className="font-medium hover:underline">{name}</RecordLink>{facts.length > 0 && <span className="text-muted-foreground"> · {facts.join(" · ")}</span>}</p>
    <p className="break-words">{nextStep ? <>Next step: {nextStep}</> : <span className="text-muted-foreground">No next step written down.</span>}</p>
  </div>;
}

function Words({ text, cut }: { text: string; cut?: boolean }) {
  const [all, setAll] = useState(false);
  const long = text.length > PREVIEW;
  return <div className="min-w-0"><p className="whitespace-pre-wrap break-words">{long && !all ? `${text.slice(0, PREVIEW).trimEnd()}…` : text}{all && cut && "…"}</p>
    {long && <button type="button" className="text-xs text-muted-foreground underline" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : "Show more"}</button>}</div>;
}

const EntryLink = ({ entry: { label, link } }: { entry: BriefEntry }) => link.entry
  ? <Link href={entryHref(link.object, link.id, link.entry)} className="font-medium hover:underline">{label}</Link>
  : <RecordLink object={link.object} id={link.id} className="font-medium hover:underline">{label}</RecordLink>;

function Entry({ entry }: { entry: BriefEntry }) {
  const { at, label, words, others, cut, transcript, kind } = entry;
  return <li className="min-w-0 space-y-1 border-l-2 border-border pl-3">
    <p className="break-words"><EntryLink entry={entry} /><span className="text-muted-foreground"> · {on(at)}{others && ` · with ${others}`}</span></p>
    {words ? <Words text={words} cut={cut} /> : !transcript && <p className="text-xs text-muted-foreground">{kind === "email" || kind === "linkedin" || kind === "text" ? "Canon has no text of it that you can read." : "Nothing was written down."}</p>}
    {transcript && <MeetingCalls id={transcript} title={label} />}
  </li>;
}

type Saved = { version: number; notes: string | null };

/** Save fields of the meeting. `then` gets its new version. */
function useMeetingSave(id: string, reload: () => void) {
  const session = useViewerSession();
  const write = useTaskWrite();
  const [busy, setBusy] = useState(false);
  return { busy, save: (version: number, values: Record<string, string | null>, then: (version: number) => void) => {
    if (busy) return;
    setBusy(true);
    void write({ object: "meeting", streamId: id as Id<"canonEntities">, expectedVersion: version, values }, (r) => {
      setBusy(false);
      if (r.status === "invalid") return void viewerToast(session).error(r.errors.map((e) => e.message).join("; "));
      if (r.status === "applied" || r.status === "unchanged") {
        then(r.version);
        if (r.status === "applied") announceRecordsSaved(session, [{ shard: r.shard, seq: r.seq }]);
      } else if (r.status === "proposed") void viewerToast(session).success("Meeting change proposed for review");
      else { void viewerToast(session).error("That meeting changed elsewhere. Look at it again, then save."); reload(); }
    }, (cause) => { setBusy(false); void viewerToast(session).error(getErrorMessage(cause)); });
  } };
}

/** Nobody is named on the meeting yet: say who, or at least which company. */
function SayWho({ meeting, company, reload }: { meeting: Brief["meeting"]; company: boolean; reload: () => void }) {
  const [object, setObject] = useState<"contact" | "account">("contact");
  const { busy, save } = useMeetingSave(meeting.id, reload);
  const pick = (record: { id: string }) => save(meeting.version, { [object === "contact" ? "contactId" : "accountId"]: record.id }, reload);
  return <div className="max-w-md space-y-1">
    <p>{company ? "No person is named on this meeting." : "Canon doesn’t know who this meeting is with."}</p>
    <fieldset disabled={busy}><RecordPicker key={object} object={object} allowAdd label={object === "contact" ? "Who is it with?" : "Which company is it with?"} onPick={pick} /></fieldset>
    {!company && <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setObject(object === "contact" ? "account" : "contact")}>{object === "contact" ? "I only know the company" : "I know the person"}</button>}
  </div>;
}

/** The meeting's own notes, to write before it and have at hand during it, and questions a plan suggests for them. */
function ToRaise({ brief: { meeting, mayNote, person, company }, reload }: { brief: Brief; reload: () => void }) {
  const field = useId();
  const { busy, save } = useMeetingSave(meeting.id, reload);
  /** What this box saved last, until the list shows it. */
  const [mine, setMine] = useState<Saved | null>(null);
  const now: Saved = mine && mine.version > meeting.version ? mine : meeting;
  /** What is typed and not saved, and the notes it was typed over. */
  const [draft, setDraft] = useState<{ text: string; over: string | null } | null>(null);
  const latest = useRef(draft);
  const type = (text: string) => { latest.current = { text, over: latest.current ? latest.current.over : now.notes }; setDraft(latest.current); };
  const { text, over } = draft ?? { text: now.notes ?? "", over: now.notes };
  const changed = draft !== null && text.trim() !== (now.notes ?? "").trim();
  function keep() {
    const typed = text.trim() || null;
    save(now.version, { notes: typed }, (version) => {
      setMine({ version, notes: typed });
      // Typed on while it was saving: that stays, over what was saved.
      latest.current = latest.current && (latest.current.text.trim() || null) !== typed ? { ...latest.current, over: typed } : null;
      setDraft(latest.current);
    });
  }
  if (!mayNote) return meeting.notes && <Section title="To know or raise"><Words text={meeting.notes} /></Section>;
  return (
    <section aria-labelledby={field} className="min-w-0 space-y-2">
      <label id={field} className="grid gap-1 text-xs font-medium text-muted-foreground">To know or raise
        <textarea className="min-h-20 w-full border border-input bg-background px-2 py-1.5 text-base font-normal text-foreground sm:text-sm" value={text} placeholder="What you want to bring up or ask" onChange={(e) => type(e.target.value)} />
      </label>
      {changed && over !== now.notes && <p role="status" className="break-words text-xs">These notes changed while you were writing. They now say: {now.notes ? `“${now.notes}”` : "nothing"}. Saving replaces that.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {changed && <button type="button" className="view-action view-action-primary" disabled={busy} onClick={keep}>{busy ? "Saving…" : "Save"}</button>}
        {!changed && mine && <span role="status" className="text-xs text-muted-foreground">Saved. It shows with the meeting on Home, too.</span>}
      </div>
      {(person || company) && <Questions id={meeting.id} onAdd={(question) => type([text.trimEnd(), `- ${question}`].filter(Boolean).join("\n"))} />}
    </section>
  );
}

/** Questions the person's own plan suggests, on a press, each with what it came from. */
function Questions({ id, onAdd }: { id: string; onAdd: (question: string) => void }) {
  const { mine: { preview } } = useViewerSnapshot();
  const available = useIntegrationAvailable("chatgpt");
  const { plan, loading, name, click } = useClickPlan();
  const { busy, run } = useViewerTask();
  const [found, setFound] = useState<SuggestedQuestion[] | null>(null);
  const [added, setAdded] = useState<readonly string[]>([]);
  const [problem, setProblem] = useState("");
  if (preview || !available || loading) return null;
  if (!plan) return <p className="text-xs text-muted-foreground"><ConnectPlanLink /> to have it suggest questions to ask.</p>;
  function suggest() {
    setProblem("");
    void run((client) => client.action(api.meetingBriefActions.questions, { meetingId: id, ...click, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      (questions) => { setFound(questions); setAdded([]); }, (cause) => { setProblem(getErrorMessage(cause)); });
  }
  return <div className="space-y-2">
    <button type="button" className="view-action" disabled={busy} onClick={suggest}>{busy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />} {busy ? "Reading…" : `Suggest questions with ${name}`}</button>
    {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    {found && (found.length ? <ul aria-label="Suggested questions" className="space-y-2">{found.map(({ question, source }) => <li key={question} className="min-w-0 space-y-1 border-l-2 border-border pl-3">
      <p className="break-words">{question}</p>
      <p className="break-words text-xs text-muted-foreground">From {source.label}{source.at !== null && `, ${on(source.at)}`}: “{source.quote}”</p>
      {added.includes(question) ? <span role="status" className="text-xs text-muted-foreground">Added above</span> : <button type="button" className="view-action" aria-label={`Add to your notes: ${question}`} onClick={() => { onAdd(question); setAdded([...added, question]); }}><Plus className="size-3" /> Add to notes</button>}
    </li>)}</ul> : <p role="status" className="text-xs text-muted-foreground">{plan === "key" ? "Canon" : name} found nothing on record that calls for a question.</p>)}
  </div>;
}
