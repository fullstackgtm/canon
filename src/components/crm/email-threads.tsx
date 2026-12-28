"use client";

/** The member's own emails with the person they write to, to read and go on with (convex/emailThreads.ts). */
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Loader2, Reply } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { EmailThreads, ThreadToAnswer } from "../../../convex/emailThreads";
import { useViewerSession } from "@/components/shell/viewer-session";
import { formatRelativeTime } from "@/lib/background-activity";

const SHOWN = 5;
const FAILED: EmailThreads = { threads: [], problems: ["Canon couldn’t look for your emails right now."] };
const link = "text-xs text-muted-foreground underline hover:text-foreground";
export const threadKey = (t: ThreadToAnswer) => `${t.accountId} ${t.continues.messageId}`;

/** Fetched while `on`, and held nowhere but here; null until they are in. */
export function useEmailThreads(contactId: string, on: boolean): [EmailThreads | null, () => void] {
  const session = useViewerSession();
  const [got, setGot] = useState<{ contactId: string; read: EmailThreads } | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!on) return;
    let latest = true;
    const keep = (read: EmailThreads) => { if (latest) setGot({ contactId, read }); return undefined; };
    void session.run((client) => client.action(api.emailThreads.withPerson, { contactId }), keep, () => { keep(FAILED); });
    return () => { latest = false; };
  }, [session, contactId, on, round]);
  return [got?.contactId === contactId ? got.read : null, () => { setGot(null); setRound((n) => n + 1); }];
}

function Emails({ thread }: { thread: ThreadToAnswer }) {
  return (
    <ol className="max-h-96 space-y-3 overflow-y-auto" aria-label={`Emails in ${thread.subject || "this thread"}, latest first`}>
      {[...thread.emails].reverse().map((e) => (
        <li key={`${e.id} ${e.from.email}`} className={`border-l-2 pl-3 ${e.mine ? "border-primary/40" : "border-border"}`}>
          <p className="break-words text-xs text-muted-foreground"><span className="font-medium text-foreground">{e.mine ? "You" : e.from.name || e.from.email}</span> · {new Date(e.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</p>
          <p className="mt-1 whitespace-pre-wrap break-words">{e.text || "There is no text in this email."}</p>
          {e.cut && <p className="text-xs text-muted-foreground">The rest is in your mailbox.</p>}
        </li>
      ))}
    </ol>
  );
}

/** The threads, latest first. `picked` is the one the box answers. */
export function EmailThreadList({ name, read, again, picked, onPick, disabled }: { name: string; read: EmailThreads | null; again: () => void; picked: ThreadToAnswer | null; onPick: (thread: ThreadToAnswer | null) => void; disabled: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [shown, setShown] = useState(SHOWN);
  const heading = `Your emails with ${name}`;
  if (!read) return <p role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking for your emails with {name}…</p>;
  const { threads, problems } = read;
  const several = new Set(threads.map((t) => t.accountId)).size > 1;
  return (
    <section aria-label={heading} className="space-y-2 text-sm" data-testid="email-threads">
      <h3 className="text-xs font-medium text-muted-foreground">{heading}</h3>
      {threads.length > 0 && <ul className="divide-y divide-border border border-border">
        {threads.slice(0, shown).map((t) => {
          const key = threadKey(t), last = t.emails.at(-1)!, answered = picked !== null && threadKey(picked) === key, expanded = open === key;
          return (
            <li key={key} className={`space-y-2 px-3 py-2 ${answered ? "bg-muted/50" : ""}`}>
              <div className="flex items-start gap-2">
                <button type="button" aria-expanded={expanded} className="flex min-w-0 flex-1 items-start gap-2 text-left" onClick={() => setOpen(expanded ? null : key)}>
                  {expanded ? <ChevronDown aria-hidden className="mt-0.5 size-3.5 shrink-0" /> : <ChevronRight aria-hidden className="mt-0.5 size-3.5 shrink-0" />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{t.subject || "(No subject)"}</span>
                    <span className="block truncate text-xs text-muted-foreground">{last.mine ? "You" : last.from.name || last.from.email}, {formatRelativeTime(last.at)}{t.emails.length > 1 && ` · ${t.emails.length} emails`}{several && ` · ${t.address}`}</span>
                    {!expanded && <span className="block truncate text-xs text-muted-foreground">{last.text.slice(0, 200)}</span>}
                  </span>
                </button>
                {answered ? <span className="shrink-0 py-1 text-xs font-medium">Replying below</span>
                  : <button type="button" className="view-action shrink-0" disabled={disabled} aria-label={`Reply to ${t.subject || "this thread"}`} onClick={() => { setOpen(key); onPick(t); }}><Reply className="size-3" /> Reply</button>}
              </div>
              {expanded && <Emails thread={t} />}
            </li>
          );
        })}
      </ul>}
      {!threads.length && !problems.length && <p className="text-muted-foreground">None found in your linked mailbox.</p>}
      {problems.map((problem) => <p key={problem} role="status" className="break-words text-muted-foreground">{problem} <button type="button" className="underline hover:text-foreground" onClick={again}>Try again</button></p>)}
      <div className="flex flex-wrap gap-x-3 empty:hidden">
        {threads.length > shown && <button type="button" className={link} onClick={() => setShown(threads.length)}>Show {threads.length - shown} more</button>}
        {picked && <button type="button" className={link} disabled={disabled} onClick={() => onPick(null)}>Unpick this thread</button>}
      </div>
    </section>
  );
}
