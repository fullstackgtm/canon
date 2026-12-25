"use client";

import { useCallback, type ReactNode } from "react";
import Link from "next/link";
import { Check, Phone } from "lucide-react";
import { companyWords } from "../../../convex/lib/customers";
import { api } from "../../../convex/_generated/api";
import type { HomeReply } from "../../../convex/buyerReplies";
import { REPLY_CLASS_LABEL } from "../../../convex/lib/email/replies";
import { PhoneLink } from "@/components/records/fields";
import { useObjectLabels } from "@/components/records/object-labels";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { formatRelativeTime } from "@/lib/background-activity";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { dayOf } from "@/lib/day-words";
import { localDay, tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { ConfirmStop, DoNotContact } from "./do-not-contact";
import { LogActivity } from "./log-activity";
import { meetingTime } from "./meeting-plan";
import { NewDeal } from "./new-deal";
import { useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";
import { ANSWER_HASH, LINKEDIN_HASH } from "./write-to";

/** What a listed buyer's row logs. */
export const LOG = [{ kind: "meeting", label: "Plan meeting", disabled: false }, { kind: "call", label: "Log call", disabled: false }, { kind: "task", label: "Follow up", disabled: false }] as const;

/** The day a "not now" comes back when they named none. */
const inAMonth = () => { const day = new Date(); day.setDate(day.getDate() + 30); return localDay(day); };
/** For someone who said not now: the day they come back on Home, with what was said, instead of a bare follow-up. */
const later = (row: HomeReply) => {
  const due = () => (row.backOn && row.backOn > localDay() ? row.backOn : inAMonth());
  return {
    draftKey: `later:${row.contactId}`, due,
    controls: [{ kind: "task" as const, label: row.backOn ? `Come back ${dayOf(due())}` : "Come back later", disabled: false }, LOG[0], LOG[1]],
    text: `Get back to ${row.person.name}. On ${dayOf(localDay(new Date(row.receivedAt)))} they said not now${row.backOn ? `, try ${dayOf(row.backOn)}` : ""}: ${row.subject || "(no subject)"}`.slice(0, 200),
  };
};

/** The box for how a list says someone can be written to. */
export const WRITE_HASH = { email: ANSWER_HASH, linkedin: LINKEDIN_HASH } as const;

/** What takes a reply off Home, as every page says it. */
export const LEAVES = "until you email them, from Canon or your linked mailbox, or press Done";

export type Replies = WaitingRows<HomeReply>;
const idsOf = (row: HomeReply) => row.ids;

/**
 * Buyers who replied to the viewer's linked inbox and still wait (convex/buyerReplies.ts), or one person's (`contactId`).
 * It asks for nothing while none waits, and a new reply arrives by itself.
 */
export function useReplies(contactId?: string): Replies {
  const read = useCallback((client: ViewerClient) => client.action(api.buyerReplies.forHome, contactId ? { contactId } : {}), [contactId]);
  return useWaitingRows(useOptionalQuery(api.buyerReplies.waiting, {}), read, idsOf);
}

/** The replies on their own, on a person's page. */
export function BuyerReplies({ replies, heading, className, askedAbove }: { replies: Replies; heading: string; className?: string; /** The page says at its top whether they may be contacted, and asks what they meant (ContactRules). */ askedAbove?: boolean }) {
  if (!replies.rows.length && !replies.failed) return null;
  return (
    <section aria-label={heading} className={cn("min-w-0", className)}>
      <h2 className="text-sm font-medium">{heading}</h2>
      <p className="mb-2 mt-1 text-xs text-muted-foreground">On Home {LEAVES}.</p>
      <WaitingFailed waiting={replies} what="who replied" />
      {replies.rows.length > 0 && <ul className="divide-y divide-border border border-border">
        {replies.rows.map((row) => <ReplyRow key={row.contactId} row={row} reload={replies.reload} askedAbove={askedAbove} />)}
      </ul>}
    </section>
  );
}

/** The open deals a listed person is on, or their company's. */
export function OpenDeals({ deals }: { deals: HomeReply["deals"] }) {
  const names = useObjectLabels();
  return <>Open {(names("deal")?.label ?? "Deal").toLowerCase()}: {deals.map((d, i) => <span key={d.id}>{i > 0 && ", "}<RecordLink object="deal" id={d.id} className="underline hover:text-foreground">{d.name}</RecordLink></span>)}</>;
}

/** One reply: who, what they said as Canon read it, and what to do next. `place` is its number in Home's Today, and `also` what else is due about them. */
export function ReplyRow({ row, reload, place, also, onBusy, askedAbove }: { row: HomeReply; reload: () => Promise<void>; place?: number; also?: ReactNode; onBusy?: (open: boolean) => void; askedAbove?: boolean }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const { person, company, deals } = row;
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  const optedOut = row.class === "unsubscribe";
  const who = { id: row.contactId, name: person.name };
  const finish = () => void run((client) => client.mutation(api.buyerReplies.done, { ids: row.ids }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });

  return (
    <li className={cn("grid gap-2 px-3 py-3 text-sm sm:gap-3", place === undefined ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]")}>
      {place !== undefined && <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>}
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <RecordLink object="contact" id={row.contactId} className="font-medium hover:underline">{person.name}</RecordLink>
          {(person.title || company) && <span className="text-muted-foreground"> · {[person.title, companyWords(company)].filter(Boolean).join(", ")}</span>}
        </p>
        <p className="break-words">
          Replied {formatRelativeTime(row.receivedAt)}: {row.subject || "(No subject)"}
          {row.class && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">{REPLY_CLASS_LABEL[row.class]}</span>}
        </p>
        <p className="break-words text-xs text-muted-foreground">
          In {row.inbox}{deals.length > 0 && <> · <OpenDeals deals={deals} /></>}
        </p>
        {row.meetingAt !== null && <p>Meeting planned: {meetingTime(row.meetingAt)}</p>}
        {optedOut && !askedAbove && <>
          <p>Canon read that they want to be left alone, so nobody here contacts them until you say if that is right.</p>
          <ConfirmStop person={who} seen={row.toldAt} onDone={() => void reload()} />
        </>}
        {also}
        {!optedOut && <div className="flex flex-wrap items-start gap-2 pt-1">
          <Link className="view-action" href={recordHref("contact", row.contactId) + ANSWER_HASH}>Answer</Link>
          {deals.length > 0
            ? <Link className="view-action" href={recordHref("deal", deals[0].id)}>Open {deal}</Link>
            : <NewDeal person={{ id: row.contactId, name: person.name }} company={company} onCreated={() => void reload()} />}
          <LogActivity
            targets={[{ object: "contact", id: row.contactId }, ...(company ? [{ object: "account", id: company.id }] : [])]}
            onLogged={({ kind }) => { if (row.class === "not_now" && kind === "task") finish(); }}
            onBusy={onBusy} composer={row.class === "not_now" ? later(row) : { draftKey: `reply:${row.contactId}`, controls: LOG, due: tomorrow }} />
          {!askedAbove && <DoNotContact person={who} onDone={() => void reload()} />}
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone && !optedOut && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone} className="font-medium tabular-nums" />
        </span>}
        {!mine.preview && !optedOut && <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Done with ${person.name}'s reply`}
          onClick={finish}>
          <Check className="size-3" /> Done
        </button>}
      </div>
    </li>
  );
}
