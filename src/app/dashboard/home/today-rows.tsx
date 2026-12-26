"use client";

/** The rows of Home's Today (today.tsx): one per buyer, with why, the number or the email box, and what else is due about them. */
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Phone } from "lucide-react";
import type { AccountsToStart } from "../../../../convex/accountHandovers";
import type { HomeReply } from "../../../../convex/buyerReplies";
import type { CallRow as Call } from "../../../../convex/callList";
import type { ReviewRow } from "../../../../convex/dealReview";
import type { Enquiry } from "../../../../convex/enquiries";
import type { HomeFirstEmail } from "../../../../convex/firstEmails";
import type { FollowUp } from "../../../../convex/followUps";
import type { WriteBy } from "../../../../convex/lib/contactRules";
import { companyWords } from "../../../../convex/lib/customers";
import { personIn, type HomeItem } from "../../../../convex/lib/homeOrder";
import type { LostBuyer } from "../../../../convex/lostBuyers";
import type { HomeMeeting } from "../../../../convex/meetings";
import type { Renewal } from "../../../../convex/renewals";
import type { HomeUnanswered } from "../../../../convex/unanswered";
import { IntegrationGate } from "@/components/integration-gate";
import { askToWrite, TextThem, WRITE_HASH } from "@/components/crm/write-to";
import { LOG, ReplyRow } from "@/components/crm/buyer-replies";
import { EnquiryRow } from "@/components/crm/enquiries";
import { FirstEmailRow } from "@/components/crm/first-emails";
import { LogActivity } from "@/components/crm/log-activity";
import { LostActions, LostReason } from "@/components/crm/lost-buyers";
import { meetingTime } from "@/components/crm/meeting-plan";
import { RenewalActions, RenewalReason } from "@/components/crm/renewals";
import { UnansweredRow } from "@/components/crm/unanswered";
import { PhoneLink } from "@/components/records/fields";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { PlannedAction } from "@/components/modules/planned-tasks";
import { useViewerSession } from "@/components/shell/viewer-session";
import { ago, agoDay, dayOf } from "@/lib/day-words";
import { formatDealAmount } from "@/lib/deal-money";
import { tomorrow } from "@/lib/my-tasks";
import { openRecordBrief } from "@/lib/open-ask-canon";
import { useClickPlan } from "@/lib/use-click-plan";
import { cn } from "@/lib/utils";
import { MeetingBody, type SayHow } from "./meetings";
import { AccountRow } from "./your-accounts";

export type Item = HomeItem<Enquiry, HomeReply, HomeFirstEmail, HomeMeeting, FollowUp, HomeUnanswered, AccountsToStart["rows"][number], Call, ReviewRow, Renewal, LostBuyer>;
/** What every row needs of the page. */
export type Day = {
  today: string;
  /** What a stage is called here. */
  stageOf: (stage: string) => string;
  /** The viewer's role shows phone numbers. Without it, nobody can say there is none. */
  seesPhones: boolean;
  /** A CRM's history is not all in, so nobody can say someone was never contacted. */
  noHistory: boolean;
  /** Finishes this follow-up; null when the viewer may not. */
  finish: (task: FollowUp) => (() => Promise<void>) | null;
  say: SayHow;
  /** A customer whose next sale was taken care of here. */
  renewed: (id: string) => void;
  /** A lost buyer answered for here. */
  lostDone: (id: string) => void;
  /** The lost deal to go back to this person about, on whichever row they are. */
  lostWith: (personId: string) => string | undefined;
  /** An answer was taken back. */
  lostBack: () => void;
  /** The enquiry an email led here to. */
  asked: string | null;
  reload: { enquiries: () => Promise<void>; replies: () => Promise<void>; accounts: () => Promise<void> };
};

export function TodayRow({ item, place, day, onBusy }: { item: Item; place: number; day: Day; onBusy: (open: boolean) => void }) {
  const also = <Also item={item} day={day} onBusy={onBusy} />;
  switch (item.kind) {
    case "enquiry": return <EnquiryRow row={item.row} place={place} also={also} asked={item.row.said.some((s) => s.id === day.asked)} reload={day.reload.enquiries} onBusy={onBusy} />;
    case "reply": return <ReplyRow row={item.row} place={place} also={also} reload={day.reload.replies} onBusy={onBusy} />;
    case "first_email": return <FirstEmailRow row={item.row} place={place} also={also} />;
    case "no_reply": return <UnansweredRow row={item.row} place={place} also={also} onBusy={onBusy} />;
    case "account": return <AccountRow row={item.row} place={place} also={also} reload={day.reload.accounts} onBusy={onBusy} />;
    case "meeting": case "meeting_over": {
      const { person, phone, mayText, write } = item.row, [call] = item.calls;
      return <Row place={place} aside={person ? <Reach day={day} phone={phone ? { number: phone, of: "person", ...(mayText && { text: mayText }) } : null} write={write} person={person} /> : call?.person && <Reach day={day} phone={call.phone} write={call.write} person={call.person} />}>
        {!person && call?.person && <Who person={call.person} company={call.company} />}
        <MeetingBody meeting={item.row} say={day.say} onBusy={onBusy} />
        {also}
      </Row>;
    }
    case "renewal": return <RenewalRow item={item} place={place} day={day} also={also} onBusy={onBusy} />;
    case "lost": return <LostRow item={item} place={place} day={day} also={also} onBusy={onBusy} />;
    case "task": return <TaskRow item={item} place={place} day={day} also={also} onBusy={onBusy} />;
    case "call": return <CallRow item={item} place={place} day={day} also={also} onBusy={onBusy} />;
  }
}

function Row({ place, aside, children }: { place: number; aside: ReactNode; children: ReactNode }) {
  return (
    <li className="grid gap-2 px-3 py-3 text-sm sm:grid-cols-[1.25rem_minmax(0,1fr)_auto] sm:gap-3">
      <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>
      <div className="min-w-0 space-y-1">{children}</div>
      {aside && <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">{aside}</div>}
    </li>
  );
}

/** Their number, or with none how to write to them. */
function Reach({ phone, write, person, doNotCall, day }: { day: Day; phone: Call["phone"]; write?: WriteBy; person: { id: string; name: string } | null; doNotCall?: boolean }) {
  const lost = person && day.lostWith(person.id);
  return <>
    {phone ? (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <Phone aria-hidden className="size-3.5" /><PhoneLink number={phone.number} className="font-medium tabular-nums" />
        {phone.of === "company" && <span className="text-xs text-muted-foreground">company number</span>}
      </span>
    ) : day.seesPhones && write !== "text" && <span className="text-xs text-muted-foreground">{doNotCall ? "On your do-not-call list" : "No phone number"}</span>}
    {person && (phone?.text || write === "text") && <TextThem person={person} lost={lost || undefined} />}
    {write && write !== "text" && person && <Link className="view-action" href={recordHref("contact", person.id) + WRITE_HASH[write]} onClick={lost ? askToWrite({ contactId: person.id, lost }) : undefined} aria-label={`Write to ${person.name}${write === "linkedin" ? " on LinkedIn" : ""}`}>{write === "linkedin" ? "Write on LinkedIn" : "Email"}</Link>}
  </>;
}

/** Who to reach: the person, or the company where nobody is on record. */
function Who({ person, company }: Pick<Call, "person" | "company">) {
  const rest = [person?.title, companyWords(company)].filter(Boolean).join(", ");
  return (
    <p className="break-words">
      {person ? <RecordLink object="contact" id={person.id} recordName={person.name} className="font-medium hover:underline">{person.name}</RecordLink>
        : company ? <RecordLink object="account" id={company.id} recordName={company.name} className="font-medium hover:underline">{companyWords(company)}</RecordLink> : <span className="text-muted-foreground">No person or company linked</span>}
      {person && rest && <span className="text-muted-foreground"> · {rest}</span>}
    </p>
  );
}

const dueWords = (due: string, today: string) => `Follow-up due ${due === today ? "today" : dayOf(due)}: `;

/** A follow-up of the viewer's own, to tick off right here. */
function Due({ task, day: { today, finish: finishOf } }: { task: FollowUp; day: Day }) {
  const [saving, setSaving] = useState(false);
  const finish = finishOf(task), { planned } = task;
  return (
    <div className="flex items-start gap-2">
      {finish && <input type="checkbox" className="mt-1 shrink-0 accent-primary" aria-label={`Complete ${task.subject}`} checked={saving} disabled={saving}
        onChange={() => { setSaving(true); void finish().finally(() => setSaving(false)); }} />}
      <p className={cn("min-w-0 break-words", task.dueDate < today && "text-destructive", saving && "line-through")}>
        {dueWords(task.dueDate, today)}{planned ? task.subject : <RecordLink object="task" id={task.id} recordName={task.subject} className="hover:underline">{task.subject}</RecordLink>}
        {planned?.plan && <span className="text-muted-foreground"> · {planned.plan}</span>}
      </p>
      <PlannedAction task={task} />
    </div>
  );
}

const CHANNEL: Record<string, string> = { call: "call", meeting: "meeting", email: "email", linkedin: "LinkedIn", text: "text" };

/** The deal a call is about and where it stands. */
function Facts({ row, day: { today, stageOf }, settled }: { row: Call; day: Day; /** Another line says its close date passed. */ settled: boolean }) {
  const { lastContact: last, tried } = row;
  const how = last && [last.channel && CHANNEL[last.channel], last.with ? `with ${last.with}` : last.onDeal && "on this deal"].filter(Boolean).join(" ");
  const facts = [
    formatDealAmount({ amount: row.amount ?? undefined, currency: row.currency ?? undefined }), row.stage && stageOf(row.stage),
    last && `Last contact ${ago(last.at, today)}${how ? ` (${how})` : ""}`,
    tried && `${tried.onDeal ? "Call on this deal" : ["Called", tried.with].filter(Boolean).join(" ")} ${ago(tried.at, today)}, not reached`,
  ].filter(Boolean).join(" · ");
  const deal = row.object === "deal";
  if (!deal && !facts) return null;
  return (
    <p className="break-words text-xs text-muted-foreground">
      {deal && <RecordLink object="deal" id={row.id} recordName={row.title} className="underline hover:text-foreground">{row.title}</RecordLink>}
      {facts && (deal ? ` · ${facts}` : facts)}
      {!settled && row.closeDate && row.closeDate < today && <> · <span className="text-destructive">Close date passed {dayOf(row.closeDate)}</span></>}
    </p>
  );
}

/** The deals a row says itself. */
const dealsIn = ({ kind, row }: Item): string[] => (kind === "enquiry" || kind === "reply" || kind === "no_reply" ? row.deals.map((d) => d.id) : kind === "call" || kind === "lost" ? [row.id] : kind === "renewal" ? (row.bought?.id ? [row.bought.id] : []) : kind === "account" || kind === "first_email" ? [] : row.deal ? [row.deal.id] : []);

/** What else is due about the buyer a row is about. */
function Also({ item, day, onBusy }: { item: Item; day: Day; onBusy: (open: boolean) => void }) {
  const mine = new Set([...item.tasks.map((t) => t.id), ...(item.kind === "task" ? [item.row.id] : [])]);
  // A follow-up someone else has on a deal of the same buyer.
  const due = item.calls.flatMap(({ id, reason, task }) => (reason === "due" && task?.dueDate && !mine.has(task.id) ? [{ id, subject: task.subject, on: task.dueDate }] : []));
  const quotes = item.calls.flatMap(({ id, reason, quote }) => (reason === "asked" && quote ? [{ id, quote }] : []));
  const said = dealsIn(item);
  const more = item.calls.filter((c) => c.object === "deal" && !said.includes(c.id));
  const lines = item.tasks.length + item.meetings.length + due.length + quotes.length + item.settle.length + more.length + item.renewals.length + item.lost.length;
  return lines > 0 && <div className="space-y-1">
    {item.meetings.map((m) => <MeetingBody key={m.id} meeting={m} say={day.say} inRow onBusy={onBusy} />)}
    {item.tasks.map((t) => <Due key={t.id} task={t} day={day} />)}
    {due.map((t) => <p key={t.id} className={cn("break-words", t.on < day.today && "text-destructive")}>{dueWords(t.on, day.today)}{t.subject}</p>)}
    {quotes.map(({ id, quote }) => <p key={id} className="line-clamp-2 break-words">Note: “{quote}”</p>)}
    {item.renewals.map((r) => <div key={r.id} className="space-y-1">
      {r.person && r.person.id !== personIn(item) && <div className="flex flex-wrap items-center gap-2"><Who person={r.person} company={null} /><Reach day={day} phone={r.phone} write={r.write} person={r.person} doNotCall={r.doNotCall} /></div>}
      <RenewalReason row={r} today={day.today} /><RenewalActions row={r} today={day.today} onDone={() => day.renewed(r.id)} /></div>)}
    {item.lost.map((r) => <div key={r.id} className="space-y-1">
      {r.person && r.person.id !== personIn(item) && <div className="flex flex-wrap items-center gap-2"><Who person={r.person} company={null} /><Reach day={day} phone={r.phone} write={r.write} person={r.person} doNotCall={r.doNotCall} /></div>}
      <LostReason row={r} /><LostActions row={r} today={day.today} onDone={() => day.lostDone(r.id)} onUndone={day.lostBack} /></div>)}
    {item.settle.map((d) => <Settle key={d.id} deal={d} />)}
    {more.map((c) => <Facts key={c.id} row={c} day={day} settled={item.settle.some((d) => d.id === c.id)} />)}
  </div>;
}

function Settle({ deal }: { deal: ReviewRow }) {
  const late = deal.reasons.includes("past-close-date") && deal.closeDate;
  return (
    <p className="break-words">
      {deal.name} needs a decision: {late ? <span className="text-destructive">close date passed {dayOf(deal.closeDate!)}</span> : "nothing is planned"}. <Link className="underline" href="/dashboard/deals/review" aria-label={`Settle ${deal.name}`}>Settle it</Link>
    </p>
  );
}

function Brief({ about, title, place }: { about: { object: "deal" | "contact"; id: string }; title: string; place: number }) {
  const session = useViewerSession();
  const { plan } = useClickPlan();
  return plan && <IntegrationGate feature="chatgpt">
    <button type="button" aria-label={`Brief me on ${title}, number ${place}`} className="view-action shrink-0" onClick={() => openRecordBrief(session, { ...about, title })}>Brief me</button>
  </IntegrationGate>;
}

function TaskRow({ item, place, day, also, onBusy }: { item: Extract<Item, { kind: "task" }>; place: number; day: Day; also: ReactNode; onBusy: (open: boolean) => void }) {
  const { row, calls, settle } = item;
  const { company, deal } = row;
  // One that names nobody is about whoever is called there.
  const other = row.person ? undefined : calls.find((c) => c.person);
  const person = row.person ?? other?.person ?? null, reach = other ?? row;
  const writes = row.planned?.kind === "manual_email" || row.planned?.kind === "linkedin_task";
  const call = calls.find((c) => c.id === deal?.id);
  const targets = [...(deal ? [{ object: "deal", id: deal.id }] : []), ...(person ? [{ object: "contact", id: person.id }] : []), ...(company ? [{ object: "account", id: company.id }] : [])];
  // A task about nobody is a line of its own.
  if (!targets.length) return <Row place={place} aside={null}><Due task={row} day={day} /></Row>;
  return (
    <Row place={place} aside={<>
      {/* A planned message has its own button, so only a number is left to offer. */}
      {writes ? reach.phone && <Reach day={day} phone={reach.phone} person={person} /> : <Reach day={day} phone={reach.phone} write={reach.write} person={person} doNotCall={row.doNotCall} />}
      {deal ? <Brief about={{ object: "deal", id: deal.id }} title={deal.name} place={place} /> : person && <Brief about={{ object: "contact", id: person.id }} title={person.name} place={place} />}
    </>}>
      <Who person={person} company={company} />
      <Due task={row} day={day} />
      {also}
      {call ? <Facts row={call} day={day} settled={settle.some((d) => d.id === call.id)} /> : deal && <p className="text-xs text-muted-foreground"><RecordLink object="deal" id={deal.id} recordName={deal.name} className="underline hover:text-foreground">{deal.name}</RecordLink></p>}
      <LogActivity targets={targets} onBusy={onBusy} composer={{ draftKey: `follow-up:${row.id}`, controls: LOG, due: tomorrow }} />
    </Row>
  );
}

/** A customer to talk to about the next sale. */
function RenewalRow({ item: { row }, place, day, also, onBusy }: { item: Extract<Item, { kind: "renewal" }>; place: number; day: Day; also: ReactNode; onBusy: (open: boolean) => void }) {
  const { person, company } = row;
  return (
    <Row place={place} aside={<Reach day={day} phone={row.phone} write={row.write} person={person} doNotCall={row.doNotCall} />}>
      <Who person={person} company={company} />
      <RenewalReason row={row} today={day.today} />
      {also}
      <RenewalActions row={row} today={day.today} onDone={() => day.renewed(row.id)} />
      <LogActivity targets={[...(person ? [{ object: "contact", id: person.id }] : []), { object: "account", id: company.id }]} onBusy={onBusy} composer={{ draftKey: `renewal:${row.id}`, controls: LOG, due: tomorrow }} />
    </Row>
  );
}

/** A buyer who was lost, to try again. */
function LostRow({ item: { row }, place, day, also, onBusy }: { item: Extract<Item, { kind: "lost" }>; place: number; day: Day; also: ReactNode; onBusy: (open: boolean) => void }) {
  const { person, company } = row;
  return (
    <Row place={place} aside={<Reach day={day} phone={row.phone} write={row.write} person={person} doNotCall={row.doNotCall} />}>
      <Who person={person} company={company} />
      <LostReason row={row} />
      {also}
      <LostActions row={row} today={day.today} onDone={() => day.lostDone(row.id)} onUndone={day.lostBack} />
      <LogActivity targets={[{ object: "deal", id: row.id }, ...(company ? [{ object: "account", id: company.id }] : [])]} onBusy={onBusy} contacts={person ? [{ id: person.id, fullName: person.name }] : []}
        composer={{ draftKey: `lost:${row.id}`, controls: LOG, due: tomorrow, contactId: person?.id }} />
    </Row>
  );
}

/** "Lead made 3 days ago, from Web, status Open - Not Contacted, company Birch Ltd", as far as Salesforce says. */
const leadWords = ({ status, source, company, madeOn }: NonNullable<Call["lead"]>, today: string) =>
  [madeOn ? `Lead made ${agoDay(madeOn, today)}` : "Lead", source && `from ${source}`, status && `status ${status}`, company && `company ${company}`].filter(Boolean).join(", ") + ".";

function CallRow({ item, place, day, also, onBusy }: { item: Extract<Item, { kind: "call" }>; place: number; day: Day; also: ReactNode; onBusy: (open: boolean) => void }) {
  const { row, tasks, settle } = item;
  const { today, noHistory } = day;
  const { person, company, task } = row;
  const deal = row.object === "deal";
  return (
    <Row place={place} aside={<><Reach day={day} phone={row.phone} write={row.write} person={person} /><Brief about={{ object: row.object, id: row.id }} title={row.title} place={place} /></>}>
      <Who person={person} company={company} />
      {row.reason === "due" && task?.dueDate && !tasks.some((t) => t.id === task.id) && <p className={task.dueDate < today ? "text-destructive" : undefined}>{dueWords(task.dueDate, today)}{task.subject}</p>}
      {also}
      {row.meeting && <p>{[`Meeting planned: ${meetingTime(row.meeting.at)}`, row.meeting.with && `with ${row.meeting.with}`].filter(Boolean).join(", ")}</p>}
      {task && !task.dueDate && <p className="text-muted-foreground">Open follow-up: {task.subject}</p>}
      {row.quote && <p className="line-clamp-2 break-words">Note: “{row.quote}”</p>}
      {row.lead && <p className="break-words">{leadWords(row.lead, today)}</p>}
      {row.lead && row.reason === "none" && !row.tried && !noHistory && <p className="text-muted-foreground">Nobody has contacted them yet.</p>}
      {row.reason === "none" && !row.tried && !row.lead && <p className="text-muted-foreground">{deal ? `No amount${noHistory ? " or note" : ", note or contact"}` : noHistory ? "No follow-up" : "No follow-up or contact"} recorded yet, so nothing says when to call.</p>}
      <Facts row={row} day={day} settled={settle.some((d) => d.id === row.id)} />
      <LogActivity targets={[{ object: row.object, id: row.id }, ...(company ? [{ object: "account", id: company.id }] : [])]} onBusy={onBusy}
        contacts={person && deal ? [{ id: person.id, fullName: person.name }] : []}
        composer={{ draftKey: `call-list:${row.id}`, controls: LOG, due: tomorrow, contactId: deal ? person?.id : undefined }} />
    </Row>
  );
}
