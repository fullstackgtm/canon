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
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { formatRelativeTime } from "@/lib/background-activity";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { tomorrow } from "@/lib/my-tasks";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { LogActivity } from "./log-activity";
import { meetingTime } from "./meeting-plan";
import { NewDeal } from "./new-deal";
import { useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";

/** What a listed buyer's row logs. */
export const LOG = [{ kind: "meeting", label: "Plan meeting", disabled: false }, { kind: "call", label: "Log call", disabled: false }, { kind: "task", label: "Follow up", disabled: false }] as const;

/** Where Answer, and Email on Home, land on the person's page: the message box, open, on the reply if one waits (compose-email.tsx). */
export const ANSWER_HASH = "#answer";
/** Where a list sends someone to write on LinkedIn: that box, open. Answer lands there too for someone with no address. */
export const LINKEDIN_HASH = "#linkedin";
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
export function BuyerReplies({ replies, heading, className }: { replies: Replies; heading: string; className?: string }) {
  if (!replies.rows.length && !replies.failed) return null;
  return (
    <section aria-label={heading} className={cn("min-w-0", className)}>
      <h2 className="text-sm font-medium">{heading}</h2>
      <p className="mb-2 mt-1 text-xs text-muted-foreground">On Home {LEAVES}.</p>
      <WaitingFailed waiting={replies} what="who replied" />
      {replies.rows.length > 0 && <ul className="divide-y divide-border border border-border">
        {replies.rows.map((row) => <ReplyRow key={row.contactId} row={row} reload={replies.reload} />)}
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
export function ReplyRow({ row, reload, place, also, onBusy }: { row: HomeReply; reload: () => Promise<void>; place?: number; also?: ReactNode; onBusy?: (open: boolean) => void }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const { person, company, deals } = row;
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  const optedOut = row.class === "unsubscribe";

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
        {also}
        {!optedOut && <div className="flex flex-wrap items-start gap-2 pt-1">
          <Link className="view-action" href={recordHref("contact", row.contactId) + ANSWER_HASH}>Answer</Link>
          {deals.length > 0
            ? <Link className="view-action" href={recordHref("deal", deals[0].id)}>Open {deal}</Link>
            : <NewDeal person={{ id: row.contactId, name: person.name }} company={company} onCreated={() => void reload()} />}
          <LogActivity
            targets={[{ object: "contact", id: row.contactId }, ...(company ? [{ object: "account", id: company.id }] : [])]}
            onBusy={onBusy} composer={{ draftKey: `reply:${row.contactId}`, controls: LOG, due: tomorrow }} />
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone && !optedOut && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone} className="font-medium tabular-nums" />
        </span>}
        {!mine.preview && <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Done with ${person.name}'s reply`}
          onClick={() => void run((client) => client.mutation(api.buyerReplies.done, { ids: row.ids }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); })}>
          <Check className="size-3" /> Done
        </button>}
      </div>
    </li>
  );
}
