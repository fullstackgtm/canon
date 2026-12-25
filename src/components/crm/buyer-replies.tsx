"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { Check, Phone } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { HomeReply } from "../../../convex/buyerReplies";
import { REPLY_CLASS_LABEL } from "../../../convex/lib/email/replies";
import { DealCreateDialog, type DealCreated } from "@/components/records/deal-create";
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
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { LogActivity } from "./log-activity";
import { tomorrow } from "./signals-ui";
import { useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";

export const LOG = [{ kind: "call", label: "Log call", disabled: false }, { kind: "task", label: "Follow up", disabled: false }] as const;

/** Where Answer, and Email on Home, land on the person's page: the message box, open, on the reply if one waits (compose-email.tsx). */
export const ANSWER_HASH = "#answer";

/** What takes a reply off Home, as every page says it. */
export const LEAVES = "until you email them from Canon or press Done";

export type Replies = WaitingRows<HomeReply>;
const idsOf = (row: HomeReply) => row.ids;

/**
 * Buyers who replied to the viewer's linked inbox and still wait (convex/buyerReplies.ts), or one person's (`contactId`).
 * It asks for nothing while none waits, and a new reply arrives by itself.
 */
export function useReplies(contactId?: string): Replies {
  const read = useCallback((client: ViewerClient) => client.action(api.buyerReplies.forHome, contactId ? { contactId } : {}), [contactId]);
  return useWaitingRows(useOptionalQuery(api.buyerReplies.waiting, {}) ?? [], read, idsOf);
}

/** The replies on their own: a person's page, or Home for someone who has no call list to put them in. */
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

/** One reply: who, what they said as Canon read it, and what to do next. `place` is its number in Home's call list. */
export function ReplyRow({ row, reload, place }: { row: HomeReply; reload: () => Promise<void>; place?: number }) {
  const { busy, run, session } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const description = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const [creating, setCreating] = useState(false);
  const { person, company, deals } = row;
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  const optedOut = row.class === "unsubscribe";
  const mayCreate = Boolean(description?.canCreate && description.writable && !mine.preview);

  const setsCompany = Boolean(description?.fields.some((f) => f.apiName === "companyId") && !description.readOnlyFields.includes("companyId"));

  function created({ streamId }: DealCreated) {
    setCreating(false);
    void viewerToast(session).success(`Created the ${deal}`, { description: <Link className="underline" href={recordHref("deal", streamId)}>Open</Link> });
    void reload();
  }

  return (
    <li className={cn("grid gap-2 px-3 py-3 text-sm sm:gap-3", place === undefined ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]")}>
      {place !== undefined && <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>}
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <RecordLink object="contact" id={row.contactId} className="font-medium hover:underline">{person.name}</RecordLink>
          {(person.title || company) && <span className="text-muted-foreground"> · {[person.title, company?.name].filter(Boolean).join(", ")}</span>}
        </p>
        <p className="break-words">
          Replied {formatRelativeTime(row.receivedAt)}: {row.subject || "(No subject)"}
          {row.class && <span className="ml-2 whitespace-nowrap border border-border px-1.5 py-0.5 text-xs">{REPLY_CLASS_LABEL[row.class]}</span>}
        </p>
        <p className="break-words text-xs text-muted-foreground">
          In {row.inbox}{deals.length > 0 && <> · <OpenDeals deals={deals} /></>}
        </p>
        {!optedOut && <div className="flex flex-wrap items-start gap-2 pt-1">
          <Link className="view-action" href={recordHref("contact", row.contactId) + ANSWER_HASH}>Answer</Link>
          {deals.length > 0
            ? <Link className="view-action" href={recordHref("deal", deals[0].id)}>Open {deal}</Link>
            : mayCreate && <button type="button" className="view-action" onClick={() => setCreating(true)}>New {deal}</button>}
          <LogActivity
            targets={[{ object: "contact", id: row.contactId }, ...(company ? [{ object: "account", id: company.id }] : [])]}
            composer={{ draftKey: `reply:${row.contactId}`, controls: LOG, due: tomorrow }} />
        </div>}
        {creating && description && <DealCreateDialog desc={description} open company={company && setsCompany ? { id: company.id, title: company.name } : undefined}
          buyer={{ id: row.contactId, title: person.name }} onClose={() => setCreating(false)} onCreated={created} />}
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
