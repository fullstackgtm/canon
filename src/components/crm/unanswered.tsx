"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Clock, Phone } from "lucide-react";
import { companyWords } from "../../../convex/lib/customers";
import { api } from "../../../convex/_generated/api";
import type { HomeUnanswered } from "../../../convex/unanswered";
import type { Unread } from "../../../convex/lib/connectionStops";
import { SILENT_DAYS } from "../../../convex/lib/email/silence";
import { useCapability } from "@/components/integration-gate";
import { PhoneLink } from "@/components/records/fields";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import type { ViewerClient } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { LOG, OpenDeals, WRITE_HASH } from "./buyer-replies";
import { OtherWays } from "./failed-address";
import { FindContactInfo } from "./find-contact-info";
import { LogActivity } from "./log-activity";
import { useHeld, useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";
import { DealNext } from "./what-next";

const idsOf = (row: HomeUnanswered) => [row.id];
const read = async (client: ViewerClient) => {
  const next = await client.action(api.unanswered.forHome, {});
  // Nobody to look up: there is no save to wait for.
  return { rows: next.rows, projectedThrough: Object.keys(next.projectedThrough).length ? next.projectedThrough : null };
};
/** How often an open page checks whether someone came due. */
const DUE_CHECK_MS = 60_000;
/** How often it reads who is still listed: someone met, written to, unsubscribed or back from leave changes no id it watches. */
const STILL_LISTED_MS = 5 * 60_000;

export type UnansweredRows = WaitingRows<HomeUnanswered> & Pick<ReturnType<typeof useHeld<HomeUnanswered>>, "hold">;

/** People the viewer emailed, or wrote to on LinkedIn, by hand and heard nothing from (convex/unanswered.ts). */
export function useUnanswered(): UnansweredRows {
  const { keep, hold } = useHeld<HomeUnanswered>();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), DUE_CHECK_MS);
    return () => clearInterval(timer);
  }, []);
  const waiting = useOptionalQuery(api.unanswered.waiting, {}) ?? [];
  const listed = waiting.filter((w) => w.showAt <= now);
  const ids = listed.map((w) => w.id);
  const unread = listed.map((w) => w.unread ?? "").join();
  const rows = useWaitingRows(ids, read, idsOf);
  const { reload } = rows;
  const due = ids.length > 0;
  // What Canon could not read changed for the same emails: what the rows say about a reply changed with it.
  const seen = useRef({ ids: "", unread: "" });
  const key = ids.join();
  useEffect(() => {
    const changed = key !== "" && seen.current.ids === key && seen.current.unread !== unread;
    seen.current = { ids: key, unread };
    if (changed) void reload();
  }, [key, unread, reload]);
  useEffect(() => {
    if (!due) return;
    const again = () => { if (document.visibilityState === "visible") void reload(); };
    const timer = setInterval(again, STILL_LISTED_MS);
    document.addEventListener("visibilitychange", again);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", again); };
  }, [due, reload]);
  return { ...rows, rows: keep(rows.rows), hold };
}

/** Who is listed, as Home says it. */
export const whoIsSilent = (rows: ReadonlyArray<Pick<HomeUnanswered, "unread">>) => `people you wrote to ${SILENT_DAYS} or more days ago ${rows.some((r) => r.unread) ? "whose reply Canon has not seen or could not read" : "with no reply seen"}, and any whose address failed`;

export const sentOn = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** Why Canon can't say that someone is silent: mail it has not read. */
export const notRead = ({ address, from, until }: Unread) => until === null
  ? `Canon has not read ${address} since ${sentOn(from)}, so a reply may be waiting there.`
  : `Canon has not read what reached ${address} ${sentOn(from) === sentOn(until) ? `on ${sentOn(from)}` : `from ${sentOn(from)} to ${sentOn(until)}`}, so a reply may be among it.`;

/** On their own, for someone who has no call list to put them in. */
export function Unanswered({ unanswered }: { unanswered: UnansweredRows }) {
  if (!unanswered.rows.length && !unanswered.failed) return null;
  const heading = unanswered.rows.some((r) => r.unread) ? "Replies not seen or not read" : "No reply seen";
  return (
    <section aria-label={heading} className="min-w-0">
      <h2 className="text-sm font-medium">{heading}</h2>
      <p className="mb-2 mt-1 text-xs text-muted-foreground">These are {whoIsSilent(unanswered.rows)}.</p>
      <WaitingFailed waiting={unanswered} what="who hasn’t answered" />
      {unanswered.rows.length > 0 && <ul className="divide-y divide-border border border-border">
        {unanswered.rows.map((row, i) => <UnansweredRow key={row.id} row={row} onBusy={unanswered.hold(row, i)} />)}
      </ul>}
    </section>
  );
}

/**
 * One person who never answered: what was sent and when, and what to do about it. `place` is its number in Home's call
 * list. Canon can't see an answer on LinkedIn, so it asks. The row stays after "They answered", for what comes next.
 */
export function UnansweredRow({ row, place, onBusy }: { row: HomeUnanswered; place?: number; onBusy: (open: boolean) => void }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const { person, company, deals } = row;
  const subject = row.subject || "(No subject)";
  const router = useRouter();
  const canLookUp = useCapability("email.find") === true && company !== null && !mine.preview;
  const [ways, setWays] = useState(false);
  const [missed, setMissed] = useState(false);
  // At the message box, which has the earlier message ready for the new address.
  const write = recordHref("contact", row.contactId) + WRITE_HASH[row.channel];
  const linkedin = row.channel === "linkedin";
  const [answered, setAnswered] = useState(false);
  const failed = (cause: unknown): undefined => { void viewerToast(session).error(getErrorMessage(cause)); };
  return (
    <li className={cn("grid gap-2 px-3 py-3 text-sm sm:gap-3", place === undefined ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]")}>
      {place !== undefined && <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>}
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <RecordLink object="contact" id={row.contactId} className="font-medium hover:underline">{person.name}</RecordLink>
          {(person.title || company) && <span className="text-muted-foreground"> · {[person.title, companyWords(company)].filter(Boolean).join(", ")}</span>}
        </p>
        <p className="break-words">
          {answered ? <>They answered on LinkedIn. What’s next?</>
            : linkedin ? <>You wrote to them on LinkedIn on {sentOn(row.sentAt)}. Did they answer, or accept your invitation?</>
            : row.failed ? <><span className="text-destructive">Not delivered: their address failed.</span> You emailed them on {sentOn(row.sentAt)}: {subject}</>
            : row.returned ? <><span className="text-destructive">Not delivered: their mail system turned it away.</span> You emailed them on {sentOn(row.sentAt)}: {subject}</>
            : row.endedAt !== null ? <>Your follow-ups ended {sentOn(row.endedAt)} without an answer.{row.subject !== null && <> Your last email: {subject}</>}{row.unread && <> {notRead(row.unread)}</>}</>
            : row.unread ? <>You emailed them on {sentOn(row.sentAt)}: {subject}. {notRead(row.unread)}</>
            : <>You emailed them on {sentOn(row.sentAt)}, no reply seen since: {subject}</>}
        </p>
        <p className="break-words text-xs text-muted-foreground">
          {[linkedin ? !answered && "You sent it yourself, so Canon may not see an answer." : row.failed ? row.newAddress && !row.addressFailed && "They have another address now." : row.returned ? "Their mailbox may be full, a rule there may have stopped it, or the address may be wrong." : row.own ? "You sent it from your own mail program, where Canon can’t see an answer. Press Done if they replied." : "Press Done if they answered somewhere else.",
            row.backOn && `Their auto-reply said they were back ${sentOn(Date.parse(`${row.backOn}T00:00:00`))}.`].filter(Boolean).join(" ")}
          {!answered && deals.length > 0 && <> <OpenDeals deals={deals} /></>}
        </p>
        <div className="flex flex-wrap items-start gap-2 pt-1">
          {!row.addressFailed ? <Link className="view-action" href={write}>{answered ? "Write back" : "Write again"}</Link> : <>
            {canLookUp && !missed && <FindContactInfo kind="email" label="Find another address" className="view-action border-0" accountId={company.id} contactId={row.contactId} name={person.name} onFound={() => router.push(write)} onMiss={() => { setMissed(true); setWays(true); }} />}
            <button type="button" className="view-action" aria-expanded={ways} onClick={() => setWays(!ways)}>Other ways to reach them</button>
          </>}
          <LogActivity
            targets={[{ object: "contact", id: row.contactId }, ...(company ? [{ object: "account", id: company.id }] : [])]}
            onBusy={onBusy}
            composer={{ draftKey: `unanswered:${row.contactId}`, controls: LOG, due: tomorrow }} />
        </div>
        {ways && row.addressFailed && <OtherWays missed={missed} contactId={row.contactId} name={person.name} onFixed={() => router.push(write)} onWorks={() => router.push(write)} />}
        {answered && <DealNext person={{ id: row.contactId, name: person.name }} company={company} deal={null} />}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone} className="font-medium tabular-nums" />
        </span>}
        {answered ? <button type="button" className="view-action shrink-0" aria-label={`Done with ${person.name}`} onClick={() => onBusy(false)}><Check className="size-3" /> Done</button> : !mine.preview && <>
          {linkedin && <button type="button" className="view-action view-action-primary shrink-0" disabled={busy} aria-label={`${person.name} answered`}
            onClick={() => {
              // Kept in place: nothing waits for an answer now, so the list would drop them.
              onBusy(true);
              void run((client) => client.action(api.unanswered.answered, { id: row.id, sentAt: row.sentAt }), () => { setAnswered(true); }, (cause) => { onBusy(false); return failed(cause); });
            }}>
            They answered
          </button>}
          <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Put off ${person.name} for ${SILENT_DAYS} days`}
            onClick={() => void run((client) => client.mutation(api.unanswered.putOff, { id: row.id }), () => { void viewerToast(session).success(`${person.name} comes back in ${SILENT_DAYS} days`); }, failed)}>
            <Clock className="size-3" /> In {SILENT_DAYS} days
          </button>
          <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Done with ${person.name}`}
            onClick={() => void run((client) => client.mutation(api.unanswered.done, { id: row.id }), () => undefined, failed)}>
            <Check className="size-3" /> Done
          </button>
        </>}
      </div>
    </li>
  );
}
