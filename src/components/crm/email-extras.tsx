"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { DealEmails } from "../../../convex/dealEmails";
import type { EmailEvent } from "../../../convex/lib/signals/observations";
import { dispatchSaveEvent, isCurrentSave } from "@/components/records/record-context";
import { btn } from "@/components/records/record-parts";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import type { ViewerSession } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { useScopedQuery } from "@/lib/use-scoped-query";
import type { Restored } from "./deal-email";
import { sentOn } from "./unanswered";

const DEAL_EMAILED = "canon:deal-emailed";
/** Say that an email was written on a deal, or that one to a person was settled or not confirmed, for a role whose reads don't follow it by themselves. */
export const announceDealEmail = (session: ViewerSession) => dispatchSaveEvent(session, new CustomEvent(DEAL_EMAILED));

/** Goes up each time an email's end changed on this page, for a read that doesn't follow it by itself. */
function useEmailed(): number {
  const session = useViewerSession();
  const [sent, setSent] = useState(0);
  const read = useCallback((event: Event) => { if (isCurrentSave(session, event)) setSent((n) => n + 1); }, [session]);
  useEffect(() => {
    window.addEventListener(DEAL_EMAILED, read);
    return () => window.removeEventListener(DEAL_EMAILED, read);
  }, [read]);
  return sent;
}

/** The emails sent on a deal and what came of them, for its timeline; nothing without a deal. */
export function useDealEmails(dealId: string | undefined): DealEmails | undefined {
  const sent = useEmailed();
  return useScopedQuery(api.dealEmails.forDeal, api.dealEmails.forDealScoped, dealId ? { dealId } : "skip", sent) ?? undefined;
}

const OUTCOME = { answered: "They replied", failed: "Not delivered", waiting: "No reply seen yet", unread: "The mailbox was not read since, so a reply may be waiting there" } as const;

export const fileSize = (bytes: number) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** Under a sent email: who was in copy, the files that went with it, each to open again, and what came of it. */
export function EmailExtras({ event, outcome }: { event: EmailEvent; outcome?: DealEmails["answers"][string] }) {
  const { busy, run } = useViewerTask();
  if (event.kind !== "sent" || (!event.cc?.length && !event.files?.length && !outcome)) return null;
  // The answer is a download, so the page stays.
  const open = (fileId: NonNullable<typeof event.files>[number]["id"]) => void run((client) => client.action(api.dealEmails.openFile, { fileId }), ({ url }) => { window.location.assign(url); });
  return (
    <div className="mt-1 space-y-1 break-words text-xs text-muted-foreground">
      {(event.cc?.length || outcome) && <p>{[event.cc?.length && `In copy: ${event.cc.join(", ")}`, outcome && OUTCOME[outcome]].filter(Boolean).join(" · ")}</p>}
      {event.files?.map((file) => (
        <button key={file.id} type="button" disabled={busy} onClick={() => open(file.id)} title={`Download ${file.name}`}
          className="flex max-w-full items-center gap-1 text-left text-foreground underline underline-offset-2 hover:no-underline disabled:opacity-50">
          <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden /> <span className="min-w-0 break-all">{file.name}</span> <span className="shrink-0 text-muted-foreground">{fileSize(file.bytes)}</span>
        </button>
      ))}
    </div>
  );
}

/** The newest emails sent on a deal, where its page has no timeline to show them. The rest are a press away. */
export function SentEmails({ emails }: { emails: DealEmails }) {
  const [all, setAll] = useState(false);
  const sent = emails.log.flatMap((o) => (o.body.type === "email" && o.body.event.kind === "sent" ? [{ at: o.occurredAt ?? o.observedAt, key: o.body.key, event: o.body.event }] : []));
  if (!sent.length) return null;
  return (
    <section aria-label="Emails sent from this deal" className="border border-border p-3" data-testid="deal-emails-sent">
      <h2 className="text-xs font-medium text-muted-foreground">Emails sent from this deal</h2>
      <ul className="divide-y divide-border">
        {(all ? sent : sent.slice(0, 2)).map(({ at, key, event }) => (
          <li key={key} className="py-2 text-sm last:pb-0">
            <details>
              <summary className="cursor-pointer break-words"><span className="font-medium">{event.subject || "(No subject)"}</span> <span className="text-xs text-muted-foreground">to {event.to || "them"} · <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></span></summary>
              <p className="mt-2 whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs text-muted-foreground">{event.body}</p>
            </details>
            <EmailExtras event={event} outcome={emails.answers[key]} />
          </li>
        ))}
      </ul>
      {sent.length > 2 && !all && <button type="button" className="mt-2 text-xs underline underline-offset-2" onClick={() => setAll(true)}>Show {sent.length - 2} more</button>}
    </section>
  );
}

/** Their mailbox never said whether these went: only the person can, and until then nothing more goes to that buyer from here. */
export function UnconfirmedEmails({ on, onAgain }: { on: { dealId: string } | { contactId: string }; onAgain: (draft: Restored) => void }) {
  const waiting = useScopedQuery(api.dealEmails.unconfirmed, api.dealEmails.unconfirmedScoped, on, useEmailed());
  const { busy, run, session } = useViewerTask();
  if (!waiting?.length) return null;
  return (
    <ul className="divide-y divide-border border border-border" aria-label="Did these go out?" data-testid="deal-email-unconfirmed">
      {waiting.map((send) => {
        const settle = (went: boolean) => void run((client) => client.mutation(api.dealEmails.settle, { sendId: send.sendId, went }), ({ draft, went: did }) => {
          announceDealEmail(session);
          if (draft) onAgain(draft);
          else if (!went && did) void viewerToast(session).success("It did go: your mailbox has it. Nothing to send again.");
        });
        return (
          <li key={send.sendId} className="space-y-2 p-3 text-sm">
            <p className="break-words">Did “{send.subject}” reach {send.to}? Your mailbox didn’t confirm it on {sentOn(send.at)}. Look in its Sent folder.</p>
            {(send.cc.length > 0 || send.files.length > 0) && <p className="break-words text-xs text-muted-foreground">{[send.cc.length && `In copy: ${send.cc.join(", ")}`, send.files.length && `With ${send.files.join(", ")}`].filter(Boolean).join(" · ")}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={btn} disabled={busy} onClick={() => settle(true)}>It went</button>
              <button type="button" className={btn} disabled={busy} onClick={() => settle(false)}>{send.invitation ? "It didn’t" : "It didn’t, write it again"}</button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
