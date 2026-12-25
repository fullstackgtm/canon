"use client";

import { IntegrationGate, useIntegrationAvailable } from "@/components/integration-gate";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { Copy, FileText, Loader2, Mail, Send, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeReply } from "../../../convex/buyerReplies";
import { BODY_MAX, SUBJECT_MAX } from "../../../convex/lib/email/compose";
import { answerSubject } from "../../../convex/lib/email/replies";
import { copyText } from "@/lib/clipboard";
import { contactHref } from "@/lib/contact-href";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { SelectField } from "@/components/ui/select";
import { ANSWER_HASH } from "./buyer-replies";
import { FindContactInfo } from "./find-contact-info";
import { LinkMailboxButtons } from "./link-mailbox";
import { offered, type Context, type PageAction } from "../../../recipes";

const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const input = "w-full border border-input bg-background px-2 py-1.5 text-sm";

/** The hosted mailbox sign-in returns to this page with `?gmail=connected` or `failed` (emailActions.startConnect). */
const returnedFromLink = () => new URLSearchParams(window.location.search).get("gmail");

/** Home's Answer opens the person at this box, which sits below the details on a phone. */
function arrive(box: HTMLElement | null) {
  if (box && window.location.hash === ANSWER_HASH) box.scrollIntoView({ block: "center" });
}

/**
 * Write one email to the contact and send it from one of the user's linked Gmail accounts (emailActions.sendToContact), or
 * save it to that Gmail's drafts to finish there (emailActions.draftToContact), as the page offers each. A sent email
 * shows on the timeline. While the person has no address, or the user no mailbox, it says what to do about that here.
 */
function ComposeEmailEnabled({ contactId, name, accountId, email, mayFillEmail, onFound, actions, ctx, title = "Email", reply: waiting }: {
  /** Their reply that waits for an answer. */
  reply?: HomeReply;
  contactId: string; name: string; accountId: string | null; email: string | null;
  /** Whether the viewer may write the person's address, by a lookup or by hand. */
  mayFillEmail: boolean;
  onFound: () => unknown;
  actions: readonly PageAction[]; ctx: Context; title?: string;
}) {
  const mine = useQuery(api.emailAccounts.mine);
  const canLookUp = useIntegrationAvailable("treg");
  const { busy: sending, run, session } = useViewerTask();
  // Drawn only after hydration (IntegrationGate), so the first render may read the address bar.
  const [returned] = useState(returnedFromLink);
  // Their reply waits for an answer: the message box is open on it, until the person closes the box or it is sent.
  const reply = waiting?.class === "unsubscribe" ? undefined : waiting;
  const [opened, setOpen] = useState<boolean | null>(returned !== null ? true : null);
  const open = opened ?? Boolean(reply);
  const [from, setFrom] = useState<Id<"emailAccounts"> | "">("");
  const [typed, setSubject] = useState<string | null>(null);
  const subject = typed ?? (reply ? answerSubject(reply.subject) : "");
  const [body, setBody] = useState("");

  useEffect(() => {
    if (!returnedFromLink()) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("gmail");
    window.history.replaceState(null, "", url);
    if (returned === "failed") void viewerToast(session).error("The mailbox wasn't linked. Try again.");
  }, [returned, session]);

  if (!mine?.configured || !actions.some((a) => a.runs === "kernel.sendEmail" || a.runs === "kernel.saveGmailDraft")) return null;
  if (!email) {
    if (ctx.deleted) return null;
    return (
      <section className="border border-border bg-card p-4 text-sm" data-testid="compose-email-no-address">
        <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
        <p className="text-muted-foreground">
          {name} has no email address yet, so you can&apos;t write to them. {!mayFillEmail ? "Ask someone who can edit this person to add one."
            : !canLookUp ? "Type it in Details if you know it."
              : accountId ? "Look it up, or type it in Details if you know it."
                : "Type it in Details, or add their company under Companies so Canon can look it up."}
        </p>
        {mayFillEmail && canLookUp && accountId && <div className="mt-3"><FindContactInfo kind="email" accountId={accountId} contactId={contactId} name={name} className="py-1.5" onFound={onFound} /></div>}
      </section>
    );
  }
  const accounts = mine.accounts.filter((a) => a.status === "ok");
  const sender = accounts.find((a) => a._id === from) ?? accounts.find((a) => a.address === reply?.inbox) ?? accounts[0];
  const offers = offered(actions, "composeEmail", ["kernel.saveGmailDraft", "kernel.sendEmail"], { ...ctx, "gmail.linked": Boolean(sender) }, {}, "contact");
  if (!offers.length) return null;
  // A mailbox that needs a new sign-in, or that stopped, can't send until it is linked again.
  const stopped = accounts.length ? undefined : mine.accounts[0];
  const sendOffer = offers.find((o) => o.action.runs === "kernel.sendEmail");

  if (!open) {
    return (
      <section className="border border-border bg-card p-4">
        <button type="button" className={btn} onClick={() => setOpen(true)} data-testid="compose-email-open">
          <Mail className="h-3.5 w-3.5" /> Email {email}
        </button>
      </section>
    );
  }

  function submit(asDraft = false) {
    if (!sender) return;
    const args = { accountId: sender._id, contactId, subject, body };
    void run((client) => asDraft
      ? client.action(api.emailActions.draftToContact, args)
      : client.action(api.emailActions.sendToContact, args), () => {
      void viewerToast(session).success(asDraft ? `Saved to ${sender.address} drafts. Send it from ${sender.provider === "microsoft" ? "Outlook" : "Gmail"}.` : `Sent to ${email} from ${sender.address}. When they reply, Canon tells you on Home.`);
      setSubject(null);
      setBody("");
      setOpen(false);
    });
  }

  return (
    <section ref={arrive} id={ANSWER_HASH.slice(1)} className="border border-border bg-card p-4" data-testid="compose-email">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      {!sender ? (
        <div className="space-y-3 text-sm text-muted-foreground">
          <p aria-live="polite">
            {returned === "connected" ? <>Waiting for your mailbox to be confirmed. The message box opens here by itself, usually within a minute. If it doesn&apos;t, link it again.</>
              : stopped ? <>{stopped.address} can&apos;t send right now. {stopped.statusReason} Link it again to write to {email}.</>
                : <>To write to {email}, link the mailbox you send from. You come back here after signing in, and nothing is sent until you press Send.</>}
          </p>
          <LinkMailboxButtons contactId={contactId} />
        </div>
      ) : (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (sendOffer && !sendOffer.disabled) void submit(); }}>
          <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm">
            <span className="text-muted-foreground">From</span>
            {accounts.length > 1 ? (
              <SelectField aria-label="Send from" className="w-full" value={sender._id} onValueChange={(v) => setFrom(v as Id<"emailAccounts">)}
                options={accounts.map((a) => ({ value: a._id, label: a.address }))} />
            ) : (
              <span className="break-words">{sender.address}</span>
            )}
            <span className="text-muted-foreground">To</span>
            <span className="break-words">{email}</span>
          </div>
          <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
          <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{sender.sentLastDay} of {mine.dailyCap} sent from {sender.address} in the last 24 hours</span>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={btn} onClick={() => setOpen(false)} disabled={sending}>Cancel</button>
              {offers.map((o) => o.action.runs === "kernel.saveGmailDraft" ? (
                <button key={o.action.id} type="button" className={btn} disabled={sending || o.disabled || !subject.trim() || !body.trim()} onClick={() => void submit(true)} data-testid="compose-email-draft">
                  <FileText className="h-3.5 w-3.5" /> {o.label}
                </button>
              ) : (
                <button key={o.action.id} type="submit" className={btn} disabled={sending || o.disabled || !subject.trim() || !body.trim()} data-testid="compose-email-send">
                  {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} {o.label}
                </button>
              ))}
            </div>
          </div>
        </form>
      )}
    </section>
  );
}

/**
 * Where the deployment can't link a mailbox: write the email here, by hand or drafted on the member's ChatGPT plan, then
 * copy it or open it in their own mail program. Canon doesn't send it or see it go.
 */
function HandOffEmail({ contactId, name, email, mayFillEmail, actions, ctx, title = "Email" }: React.ComponentProps<typeof ComposeEmailEnabled>) {
  const chatgpt = useQuery(api.chatgptAuth.status);
  const { busy, run, session } = useViewerTask();
  const [drafting, setDrafting] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [basis, setBasis] = useState<{ read: string | null; quote: string | null } | null>(null);

  if (ctx.deleted || !actions.some((a) => a.runs === "kernel.sendEmail")) return null;
  const mailto = email ? contactHref("emails", email) : null;
  const written = Boolean(body.trim());
  const done = () => { void session.run((client) => client.mutation(api.onboarding.emailHandedOff, {}), () => undefined, () => undefined); };

  function draft() {
    setDrafting(true);
    void run((client) => client.action(api.emailDraftActions.firstEmail, { contactId }), (made) => {
      setDrafting(false);
      setSubject(made.subject);
      setBody(made.body);
      setBasis(made);
    }, (cause) => {
      setDrafting(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }
  function copy() {
    const text = subject.trim() ? `Subject: ${subject.trim()}\n\n${body.trim()}` : body.trim();
    void run((client) => client.step(() => copyText(text, { success: null, failure: null })), (ok) => {
      if (!ok) { void viewerToast(session).error("Couldn't copy. Select the text and copy it by hand."); return; }
      void viewerToast(session).success("Copied");
      done();
    });
  }

  return (
    <section className="border border-border bg-card p-4" data-testid="compose-email-handoff">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {mailto ? <>Write to {email} here, then send it from your own mail program.</>
            : <>{name} has no email address yet. {mayFillEmail ? "Type it in Details if you know it." : "Ask someone who can edit this person to add one."} You can still write the message and copy it.</>}
        </p>
        {chatgpt && chatgpt.status !== "connected" && (
          <p className="text-sm text-muted-foreground"><Link href="/dashboard/integrations/chatgpt" className="underline underline-offset-2 hover:text-foreground">Connect your ChatGPT plan</Link> to have it draft the message.</p>
        )}
        <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
        <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
        {basis && written && <p className="text-xs text-muted-foreground">
          {!basis.read ? "Drafted from this record alone: their website couldn't be read."
            : basis.quote ? <>Drafted from this record and {basis.read}, which says “{basis.quote}”</>
              : `Drafted from this record and ${basis.read}, with no sentence from it to check against.`} Check it before you send it.
        </p>}
        <div className="flex flex-wrap justify-end gap-2">
          {chatgpt?.status === "connected" && (
            <button type="button" className={btn} disabled={busy} onClick={draft}>
              {drafting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />} {drafting ? "Drafting…" : written ? "Draft again" : "Draft with ChatGPT"}
            </button>
          )}
          <button type="button" className={btn} disabled={!written || busy} onClick={copy}>
            <Copy className="h-3.5 w-3.5" /> Copy
          </button>
          {mailto && written && !drafting && (
            <a className={btn} href={`${mailto}?subject=${encodeURIComponent(subject.trim())}&body=${encodeURIComponent(body.trim().replace(/\n/g, "\r\n"))}`} onClick={done}>
              <Mail className="h-3.5 w-3.5" /> Open in your mail program
            </a>
          )}
        </div>
      </div>
    </section>
  );
}

export function ComposeEmail(props: React.ComponentProps<typeof ComposeEmailEnabled>) {
  return <IntegrationGate feature="unipile" otherwise={<HandOffEmail {...props} />}><ComposeEmailEnabled {...props} /></IntegrationGate>;
}
