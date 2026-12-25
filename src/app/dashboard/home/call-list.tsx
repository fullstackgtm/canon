"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Phone, RefreshCw } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { CallList as Calls, CallRow } from "../../../../convex/callList";
import { companyWords } from "../../../../convex/lib/customers";
import { homeOrder } from "../../../../convex/lib/homeOrder";
import { LoadingRows } from "@/components/dashboard";
import { FIND_BUYERS_HREF, useBuyerSearch } from "@/components/icps/find-buyers";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { IntegrationGate } from "@/components/integration-gate";
import { useClickPlan } from "@/lib/use-click-plan";
import { BuyerReplies, LEAVES, LOG, ReplyRow, useReplies, WRITE_HASH } from "@/components/crm/buyer-replies";
import { MissingHistory, useMissingHistory } from "@/components/crm/crm-history";
import { useKeptCall } from "@/components/crm/call-form";
import { LogActivity, type Save } from "@/components/crm/log-activity";
import { meetingTime } from "@/components/crm/meeting-plan";
import { Unanswered, UnansweredRow, useUnanswered, whoIsSilent } from "@/components/crm/unanswered";
import { useHeld, WaitingFailed } from "@/components/crm/waiting-rows";
import { PhoneLink } from "@/components/records/fields";
import { useObjectLabels } from "@/components/records/object-labels";
import { isCurrentSave, RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useProjectedRead } from "@/components/records/use-projected-read";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { TASKS_CHANGED } from "@/components/tasks/due-count";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { ago, dayOf } from "@/lib/day-words";
import { formatDealAmount } from "@/lib/deal-money";
import { tomorrow } from "@/lib/my-tasks";
import { openRecordBrief } from "@/lib/open-ask-canon";
import { cn } from "@/lib/utils";
import { OnlyCustomers, YourAccounts, type YourAccountsState } from "./your-accounts";

/** Shown before "Show more". */
const FIRST = 5;
const FIRST_SILENT = 3;

/** Who already stands above, under the enquiries from the website. */
type Enquired = ReadonlyArray<{ contactId: string | null }>;

const CHANNEL: Record<string, string> = { call: "call", meeting: "meeting", email: "email", linkedin: "LinkedIn" };

/** Open deals, or people when there are none, in the order to call them, each with why, the number and a follow-up (convex/callList.ts), after the viewer's own accounts to start, the buyers who replied (convex/buyerReplies.ts) and the people who never answered (convex/unanswered.ts). It needs no AI plan. */
export function CallList(props: { deals?: string; people?: string; accounts?: YourAccountsState; enquired: Enquired }) {
  return <WhoFirst key={useViewerSnapshot().mine.scope} {...props} />;
}

function WhoFirst({ deals, people, accounts, enquired }: { deals?: string; people?: string; accounts?: YourAccountsState; enquired: Enquired }) {
  const { mine } = useViewerSnapshot();
  const replies = useReplies();
  const unanswered = useUnanswered();
  const first = homeOrder({ replies: replies.rows, enquiries: enquired, unanswered: unanswered.rows, accounts: accounts?.list?.rows });
  const emails: Emails = { enquired, replies, unanswered: { ...unanswered, rows: first.unanswered } };
  const reads = (object: "deal" | "contact", field: string) => !!mine.objects[object]?.read && mine.objects[object].fields[field] !== "hidden";
  const seesDeals = reads("deal", "isClosed");
  const href = (seesDeals && deals) || people;
  return <>
    {accounts && <YourAccounts accounts={accounts} rows={first.accounts} />}
    {!href || (!seesDeals && !reads("contact", "phone")) ? <OnlyEmails {...emails} />
      : <OpenCalls href={href} people={people} object={href === deals ? "deal" : "contact"} seesDeals={seesDeals} hasAccounts={Boolean(accounts?.list?.rows.length || accounts?.list?.customers)} emails={emails} />}
  </>;
}

type Emails = { enquired: Enquired; replies: ReturnType<typeof useReplies>; unanswered: ReturnType<typeof useUnanswered> };

/** Home for someone with no call list still says who replied and who never did. */
function OnlyEmails({ replies, unanswered }: Omit<Emails, "enquired">) {
  return <>
    <BuyerReplies replies={replies} heading="They replied" />
    <Unanswered unanswered={unanswered} />
  </>;
}

function OpenCalls({ href, people, object, seesDeals, hasAccounts, emails: { enquired, replies, unanswered } }: { href: string; people?: string; object: "deal" | "contact"; seesDeals: boolean; hasAccounts: boolean; emails: Emails }) {
  const session = useViewerSession();
  const today = useLocalDay();
  const labels = useObjectLabels();
  const description = useQuery(api.objects.describe, { object, includeMethods: false });
  // A call half written up on a row further down is in sight again on coming back.
  const [all, setAll] = useState(useKeptCall("call-list:", "unanswered:"));
  const held = useHeld<CallRow>();
  const { value: list, failed, load } = useProjectedRead<Calls>(useCallback((client) => client.action(api.callList.forHome, { today }), [today]));
  // A task finished or moved in My work above.
  useEffect(() => {
    const onTask = (event: Event) => { if (isCurrentSave(session, event)) void load([(event as CustomEvent<Save>).detail]); };
    window.addEventListener(TASKS_CHANGED, onTask);
    return () => window.removeEventListener(TASKS_CHANGED, onTask);
  }, [session, load]);
  // What a CRM brings in changes who comes first.
  const missing = useMissingHistory();
  const notIn = missing?.length;
  const hadMissing = useRef(notIn);
  useEffect(() => {
    if (hadMissing.current && notIn !== undefined && notIn < hadMissing.current) void load();
    hadMissing.current = notIn;
  }, [notIn, load]);

  if (!description?.readable || list === null) return <OnlyEmails replies={replies} unanswered={unanswered} />;
  const { unanswered: silent, calls: toCall } = homeOrder({ replies: replies.rows, enquiries: enquired, unanswered: unanswered.rows, calls: list?.rows });
  // With nobody to call, their own accounts above are the next step, not adding records.
  if (hasAccounts && list && !list.rows.length && !replies.rows.length && !replies.failed && !silent.length && !unanswered.failed && !failed) return null;
  const plural = description.pluralLabel.toLowerCase();
  const showsPeople = list?.of === "people" && object === "deal" && !!people;
  const stages = description.fields.find((f) => f.apiName === "stage");
  const stageOf = (value: string) => (stages && "options" in stages ? stages.options.find((o) => o.value === value)?.label : undefined) ?? value;
  const calls = held.keep(toCall);
  const shown = calls.slice(0, all ? undefined : FIRST);
  const shownSilent = silent.slice(0, all ? undefined : FIRST_SILENT);
  const more = calls.length - shown.length + silent.length - shownSilent.length;
  const before = replies.rows.length + shownSilent.length;
  return (
    <section aria-label="Who to call first" className="min-w-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Who to call first</h2>
        <Link className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline" href={showsPeople ? people! : href}>
          All {showsPeople ? labels("contact")?.pluralLabel.toLowerCase() : plural} <ArrowRight className="size-3.5" />
        </Link>
      </div>
      {failed && (
        <div className="mb-2 flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
          Couldn’t load who to call.
          <button type="button" className="view-action" onClick={() => void load()}><RefreshCw className="size-3" /> Retry</button>
        </div>
      )}
      {missing && <MissingHistory missing={missing} />}
      <WaitingFailed waiting={replies} what="who replied" />
      <WaitingFailed waiting={unanswered} what="who hasn’t answered" />
      {(before > 0 || calls.length > 0) && (
        <>
          <p className="mb-2 text-xs text-muted-foreground">
            {replies.rows.length > 0 && `Buyers who replied come first, and stay ${LEAVES}. `}
            {silent.length > 0 && `${replies.rows.length ? "Then come" : "First come"} ${whoIsSilent(silent)}. `}
            {list && calls.length > 0 && <>
              {list.of === "people" ? `${seesDeals && object === "deal" ? list.deals ? `None of the ${list.deals} open ${plural} checked has a number to call, so these are people with one.` : `No open ${plural}, so these are people with a phone number.` : "People with a phone number."} Follow-ups due come first, then people nobody has called or written to yet, then the longest since anyone did.`
                : `${before ? "Then follow-ups" : "Follow-ups"} due and notes that ask for a call${before ? "" : " come first"}, then the largest amount for its stage. Ones with a meeting planned, and ones with no number to call, come after.`}
              {list.whose === "everyone" && ` These are everyone’s you can see.`}
              {list.partial && ` Ranked from ${list.ranked} of them.`}
            </>}
          </p>
          <ol className="divide-y divide-border border border-border">
            {replies.rows.map((row, i) => <ReplyRow key={row.contactId} row={row} place={i + 1} reload={replies.reload} />)}
            {shownSilent.map((row, i) => <UnansweredRow key={row.id} row={row} place={replies.rows.length + i + 1} onBusy={unanswered.hold(row, i)} />)}
            {shown.map((row, i) => <Row key={row.id} row={row} place={before + i + 1} today={today} noHistory={Boolean(notIn)} stage={row.stage && stageOf(row.stage)} onBusy={held.hold(row, i)} />)}
          </ol>
          {more > 0 && <button type="button" className="view-action mt-2" onClick={() => setAll(true)}>Show {more} more</button>}
        </>
      )}
      {!list ? failed ? null : <LoadingRows count={3} /> : !list.rows.length && !before && (list.startFrom ? <NobodyToCall from={list.startFrom} writeTo={list.writeTo} /> : (
        <p className="border border-border p-4 text-sm text-muted-foreground">{object === "deal" ? `No open ${plural}, and no one of yours with a phone number. Add or import ${plural} or people to see who to call.` : "No one of yours has a phone number yet. Add or import people with one to see who to call."} <Link className="underline" href={href}>Go to {plural}</Link></p>
      ))}
    </section>
  );
}

/** Nobody to call, but records to go on from: people to write to, companies whose people come next, or customers to find more like. */
function NobodyToCall({ from, writeTo }: { from: NonNullable<Calls["startFrom"]>; writeTo: Calls["writeTo"] }) {
  const search = useBuyerSearch();
  if (from === "customers") return <OnlyCustomers>Every company you have is a customer already, so there is nobody new to call. A customer is listed here once they reply or something is planned with them.</OnlyCustomers>;
  if (from === "people") return (
    <div className="flex flex-wrap items-center gap-3 border border-border p-4 text-sm">
      <p className="min-w-0 flex-1 basis-64">There is nobody to call with a phone number yet. {writeTo ? `Start with ${writeTo.name}${writeTo.by === "linkedin" ? ", whose LinkedIn profile is on record: write to them there yourself, and Canon follows up with you" : ", who has an email address"}.` : "Write to them instead, or add their numbers."}</p>
      {writeTo && <Link className="view-action view-action-primary" href={recordHref("contact", writeTo.id) + WRITE_HASH[writeTo.by]}>{writeTo.by === "linkedin" ? `Write to ${writeTo.name} on LinkedIn` : `Write to ${writeTo.name}`}</Link>}
      <Link className={cn("view-action", !writeTo && "view-action-primary")} href="/dashboard/contacts">Open people</Link>
    </div>
  );
  return (
    <div className="flex flex-wrap items-center gap-3 border border-border p-4 text-sm">
      <p className="min-w-0 flex-1 basis-64">You have companies to win, but nobody to call there yet. {search.mayRun ? "Pick the ones you most want to reach, and Canon looks for the people to contact there."
        : search.on ? WHO_CAN_SEARCH : "Add the people you know there, with their phone numbers or emails."}</p>
      {(search.mayRun || (!search.on && search.mayAdd)) && <Link className="view-action view-action-primary" href={FIND_BUYERS_HREF}>{search.mayRun ? "Find their buyers" : "Add their people"}</Link>}
    </div>
  );
}

function Row({ row, place, today, noHistory, stage, onBusy }: { row: CallRow; place: number; today: string; noHistory: boolean; stage: string | null; onBusy: (open: boolean) => void }) {
  const session = useViewerSession();
  const { plan } = useClickPlan();
  const amount = formatDealAmount({ amount: row.amount ?? undefined, currency: row.currency ?? undefined });
  const due = row.task?.dueDate;
  const late = row.closeDate && row.closeDate < today;
  const how = row.lastContact && [CHANNEL[row.lastContact.channel], row.lastContact.with ? `with ${row.lastContact.with}` : row.lastContact.onDeal && "on this deal"].filter(Boolean).join(" ");
  const facts = [
    amount, stage,
    row.lastContact && `Last contact ${ago(row.lastContact.at, today)} ${how ? ` (${how})` : ""}`,
    row.tried && `${row.tried.onDeal ? "Call on this deal" : ["Called", row.tried.with].filter(Boolean).join(" ")} ${ago(row.tried.at, today)}, not reached`,
  ].filter(Boolean).join(" · ");
  const who = [row.person?.title, companyWords(row.company)].filter(Boolean).join(", ");
  return (
    <li className="grid gap-2 px-3 py-3 text-sm sm:grid-cols-[1.25rem_minmax(0,1fr)_auto] sm:gap-3">
      <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          {row.person ? <RecordLink object="contact" id={row.person.id} recordName={row.person.name} className="font-medium hover:underline">{row.person.name}</RecordLink>
            : row.company ? <RecordLink object="account" id={row.company.id} recordName={row.company.name} className="font-medium hover:underline">{companyWords(row.company)}</RecordLink> : <span className="text-muted-foreground">No person or company linked</span>}
          {row.person && who && <span className="text-muted-foreground"> · {who}</span>}
        </p>
        {row.reason === "due" && due && <p className={due < today ? "text-destructive" : undefined}>Follow-up due {due === today ? "today" : dayOf(due)}: {row.task!.subject}</p>}
        {row.meeting && <p>{[`Meeting planned: ${meetingTime(row.meeting.at)}`, row.meeting.with && `with ${row.meeting.with}`].filter(Boolean).join(", ")}</p>}
        {row.reason === "handled" && due && <p className="text-muted-foreground">Follow-up planned for {dayOf(due)}: {row.task!.subject}</p>}
        {row.task && !due && <p className="text-muted-foreground">Open follow-up: {row.task.subject}</p>}
        {row.quote && <p className="line-clamp-2 break-words">Note: “{row.quote}”</p>}
        {row.reason === "none" && !row.tried && <p className="text-muted-foreground">{row.object === "deal" ? `No amount${noHistory ? " or note" : ", note or contact"}` : noHistory ? "No follow-up" : "No follow-up or contact"} recorded yet, so nothing says when to call.</p>}
        {(row.object === "deal" || facts) && <p className="break-words text-xs text-muted-foreground">
            {row.object === "deal" && <RecordLink object="deal" id={row.id} recordName={row.title} className="underline hover:text-foreground">{row.title}</RecordLink>}
            {facts && (row.object === "deal" ? ` · ${facts}` : facts)}
            {late && <> · <span className="text-destructive">Close date passed {dayOf(row.closeDate!)}</span></>}
          </p>}
        <LogActivity targets={[{ object: row.object, id: row.id }, ...(row.company ? [{ object: "account", id: row.company.id }] : [])]}
          onBusy={onBusy}
          contacts={row.person && row.object === "deal" ? [{ id: row.person.id, fullName: row.person.name }] : []}
          composer={{ draftKey: `call-list:${row.id}`, controls: LOG, due: tomorrow, contactId: row.object === "deal" ? row.person?.id : undefined }} />
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone ? (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone.number} className="font-medium tabular-nums" />
            {row.phone.of === "company" && <span className="text-xs text-muted-foreground">company number</span>}
          </span>
        ) : <span className="text-xs text-muted-foreground">{row.reason === "blocked" ? "On your do-not-call list" : "No phone number"}</span>}
        {row.write && row.person && <Link className="view-action" href={recordHref("contact", row.person.id) + WRITE_HASH[row.write]} aria-label={`Write to ${row.person.name}${row.write === "linkedin" ? " on LinkedIn" : ""}`}>{row.write === "linkedin" ? "Write on LinkedIn" : "Email"}</Link>}
        {plan && <IntegrationGate feature="chatgpt">
          <button type="button" aria-label={`Brief me on ${row.title}, number ${place}`} className="view-action shrink-0"
            onClick={() => openRecordBrief(session, { object: row.object, id: row.id, title: row.title })}>Brief me</button>
        </IntegrationGate>}
      </div>
    </li>
  );
}
