"use client";

import { IntegrationGate, useCapability } from "@/components/integration-gate";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { Check, Copy, FileText, Loader2, Mail, Send, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeReply } from "../../../convex/buyerReplies";
import type { Enquiry } from "../../../convex/enquiries";
import { BODY_MAX, signed, SUBJECT_MAX, unsigned } from "../../../convex/lib/email/compose";
import { answerSubject } from "../../../convex/lib/email/replies";
import { SILENT_DAYS } from "../../../convex/lib/email/silence";
import type { LastEmail } from "../../../convex/unanswered";
import { copyText } from "@/lib/clipboard";
import { contactHref } from "@/lib/contact-href";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { SelectField } from "@/components/ui/select";
import { ANSWER_HASH } from "./buyer-replies";
import { EmailSignature } from "./email-signature";
import { Words } from "./enquiries";
import { FindContactInfo } from "./find-contact-info";
import { LinkMailboxButtons, useMailboxReturn } from "./link-mailbox";
import { notRead, sentOn } from "./unanswered";
import type { Context } from "../../../recipes";
import { offered, type PageAction } from "../../../recipes/actions";

const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const input = "w-full border border-input bg-background px-2 py-1.5 text-sm";

/** Home's Answer and Email open the person at this box, which sits below the details on a phone. */
const arrived = () => window.location.hash === ANSWER_HASH;
function arrive(box: HTMLElement | null) {
  if (box && arrived()) box.scrollIntoView({ block: "center" });
}

/** The viewer's latest email to this person, while it has no answer (convex/unanswered.ts). */
function useLastEmail(contactId: string): [LastEmail | null, () => void] {
  const session = useViewerSession();
  const [answer, setLast] = useState<{ contactId: string; last: LastEmail | null } | null>(null);
  // The page works without it, so a failed read shows nothing.
  const read = useCallback(() => void session.run((client) => client.action(api.unanswered.last, { contactId }), (last) => { setLast({ contactId, last }); }, () => undefined), [session, contactId]);
  useEffect(read, [read]);
  // Another person was picked and their answer isn't here yet: never this one's.
  return [answer?.contactId === contactId ? answer.last : null, read];
}

/** The earlier email in view above the box, and what the new one is to it. */
function EarlierEmail({ last, children, onUse }: { last: LastEmail; children: string; onUse?: () => void }) {
  return (
    <div className="space-y-2 border border-border bg-muted/30 p-3 text-sm" data-testid="compose-email-earlier">
      <p>{last.failed ? <span className="text-destructive">Your email of {sentOn(last.sentAt)} was not delivered{last.to && ` to ${last.to}`}: the address failed.</span>
        : <>You wrote on {sentOn(last.sentAt)}. {last.unread ? notRead(last.unread) : <>No reply seen{last.own ? ", and Canon can’t see your mail program" : ""}.</>}</>}</p>
      <blockquote className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs text-muted-foreground">
        <span className="font-medium">{last.subject || "(No subject)"}</span>{last.body && `\n${last.body}`}
      </blockquote>
      <p className="text-xs text-muted-foreground">{children}</p>
      {onUse && <button type="button" className={btn} onClick={onUse}>Use this message again</button>}
    </div>
  );
}

/** What a second email is about: the first one, or the same email once more when its address failed. */
const nextSubject = (last: LastEmail | null) => (!last?.subject ? "" : last.failed ? last.subject : answerSubject(last.subject));
/** The subject the box starts with: an answer to what they wrote, else a second email. */
const firstSubject = (reply: HomeReply | undefined, enquiry: { form: string } | undefined, last: LastEmail | null) =>
  (reply ? answerSubject(reply.subject) : enquiry ? answerSubject(enquiry.form) : nextSubject(last));

/** What an email written on a deal has besides its text (deal-email.tsx). */
export type OnDeal = {
  id: string;
  /** Who is in copy, drawn under the person, and the files, drawn under the message; `own`: it goes from their own mail program. */
  copy: ReactNode;
  files: (own: boolean) => ReactNode;
  cc: string[];
  fileIds: Id<"emailFiles">[];
  /** Why it can't go yet, or null. */
  held: string | null;
  start?: { subject: string; body: string };
  onSent: (subject: string) => void;
  onDrafted: () => void;
};
const dealArgs = (deal: OnDeal | undefined) => (deal ? { deal: { id: deal.id, cc: deal.cc, files: deal.fileIds } } : {});

/**
 * Write one email to the contact and send it from one of the user's linked Gmail accounts (emailActions.sendToContact), or
 * save it to that Gmail's drafts to finish there (emailActions.draftToContact), as the page offers each. A sent email
 * shows on the timeline. While the person has no address, or the user no mailbox, it says what to do about that here.
 */
function ComposeEmailEnabled(props: {
  /** Their reply that waits for an answer. */
  reply?: HomeReply;
  /** What they sent in a website form, while nobody has answered it. */
  enquiry?: Enquiry["said"][number];
  contactId: string; name: string; accountId: string | null; email: string | null;
  /** Whether the viewer may write the person's address, by a lookup or by hand. */
  mayFillEmail: boolean;
  onFound: () => unknown;
  actions: readonly PageAction[]; ctx: Context; title?: string;
  deal?: OnDeal;
}) {
  const { contactId, name, accountId, email, mayFillEmail, onFound, actions, ctx, title = "Email", reply: waiting, enquiry, deal } = props;
  const mine = useQuery(api.emailAccounts.mine);
  const canLookUp = useCapability("email.find") === true;
  const { busy: sending, run, session } = useViewerTask();
  // Drawn only after hydration (IntegrationGate), so the first render may read the address bar.
  const returned = useMailboxReturn();
  // The message box is open for someone sent here to write, or on a reply that waits, until the person closes the box or it is sent.
  const reply = waiting?.class === "unsubscribe" ? undefined : waiting;
  const [opened, setOpen] = useState<boolean | null>(returned !== null ? true : null);
  const open = Boolean(deal) || (opened ?? (Boolean(reply ?? enquiry) || arrived()));
  const [from, setFrom] = useState<Id<"emailAccounts"> | "">("");
  const [typed, setSubject] = useState<string | null>(deal?.start?.subject ?? null);
  const [unanswered, readLast] = useLastEmail(contactId);
  const last = reply || enquiry ? null : unanswered;
  const subject = typed ?? firstSubject(reply, enquiry, last);
  const [body, setBody] = useState(deal?.start?.body ?? "");
  const [signing, setSigning] = useState(false);
  /** Whether they write from their own mail program: as they chose here, else as they did last time. */
  const [ownMail, setOwnMail] = useState<boolean | null>(null);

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
  const sender = accounts.find((a) => a._id === from) ?? accounts.find((a) => a.address === reply?.inbox) ?? accounts.find((a) => a._id === last?.sent?.accountId) ?? accounts[0];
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

  if (!sender && returned !== "connected" && (ownMail ?? last?.own)) return <HandOffEmail {...props} onLink={() => setOwnMail(false)} />;

  // As the server decides it (convex/lib/unanswered.ts threadOf).
  const sameThread = Boolean(last?.sent && sender?._id === last.sent.accountId && last.to === email.trim().toLowerCase() && [last.subject, answerSubject(last.subject)].includes(subject.trim()));

  function submit(asDraft = false) {
    if (!sender) return;
    const args = { accountId: sender._id, contactId, subject, body: signed(body, sender.signature), ...dealArgs(deal), ...(last?.sent ? { after: last.sent.id } : {}) };
    void run(async (client) => asDraft
      ? { ...await client.action(api.emailActions.draftToContact, args), threaded: sameThread }
      : client.action(api.emailActions.sendToContact, args), ({ threaded }) => {
      void viewerToast(session).success(asDraft ? `Saved to ${sender.address} drafts. Send it from ${sender.provider === "microsoft" ? "Outlook" : "Gmail"}, and it goes on ${deal ? `${name}’s timeline, without its files and not on this deal. To have it here, send it from this box.` : "the timeline here."}` : `Sent to ${email} from ${sender.address}${sameThread && !threaded ? " as a new email, because your mailbox couldn’t find the earlier one" : ""}. When they reply, Canon tells you on Home. If they don’t, Home brings them up in ${SILENT_DAYS} days.`);
      setSubject(null);
      setBody("");
      setOpen(false);
      readLast();
      if (asDraft) deal?.onDrafted();
      else deal?.onSent(subject.trim());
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
          <LinkMailboxButtons contactId={contactId} dealId={deal?.id} />
          {returned !== "connected" && <button type="button" className={btn} onClick={() => setOwnMail(true)} data-testid="compose-email-own"><Mail className="h-3.5 w-3.5" /> Use my own mail program instead</button>}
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
            {deal?.copy}
          </div>
          {!reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
          {last && <EarlierEmail last={last} onUse={last.failed && last.body ? () => setBody(unsigned(last.body, sender.signature)) : undefined}>
            {last.failed ? last.to === email.trim().toLowerCase() ? "Their record still has that address. Put a working one in Details before you write again." : `This one goes to ${email}.`
              : sameThread ? "What you write now goes out in the same email thread." : `What you write now goes out as a new email, not in the same thread. ${last.sent ? "The same thread needs the same mailbox, address and subject." : "Canon can only continue a thread it sent the last email in."}`}
          </EarlierEmail>}
          <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
          <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
          <EmailSignature key={sender._id} account={sender} editing={signing} onEditing={setSigning} />
          {deal?.files(false)}
          {signing ? <p className="text-xs text-muted-foreground">Save or cancel your signature before you send.</p> : deal?.held && <p className="text-xs text-muted-foreground">{deal.held}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{sender.sentLastDay} of {mine.dailyCap} sent from {sender.address} in the last 24 hours</span>
            <div className="flex flex-wrap gap-2">
              {!deal && <button type="button" className={btn} onClick={() => setOpen(false)} disabled={sending}>Cancel</button>}
              {offers.map((o) => o.action.runs === "kernel.saveGmailDraft" ? (
                <button key={o.action.id} type="button" className={btn} disabled={sending || signing || Boolean(deal?.held) || o.disabled || !subject.trim() || !body.trim()} onClick={() => void submit(true)} data-testid="compose-email-draft">
                  <FileText className="h-3.5 w-3.5" /> {o.label}
                </button>
              ) : (
                <button key={o.action.id} type="submit" className={btn} disabled={sending || signing || Boolean(deal?.held) || o.disabled || !subject.trim() || !body.trim()} data-testid="compose-email-send">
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
 * Where the deployment can't link a mailbox, or the member would rather not: write the email here, by hand or drafted on the member's ChatGPT plan, then
 * copy it or open it in their own mail program. Canon doesn't send it or see it go, so they say themselves that they did
 * (convex/unanswered.ts recordSent).
 */
function HandOffEmail({ contactId, name, email, mayFillEmail, actions, ctx, title = "Email", reply: waiting, enquiry, deal, onLink }: React.ComponentProps<typeof ComposeEmailEnabled> & { /** Back to linking a mailbox, where one can be linked. */ onLink?: () => void }) {
  const chatgpt = useQuery(api.chatgptAuth.status);
  const { busy, run, session } = useViewerTask();
  const [drafting, setDrafting] = useState(false);
  const reply = waiting?.class === "unsubscribe" ? undefined : waiting;
  const [unanswered, readLast] = useLastEmail(contactId);
  const last = reply || enquiry ? null : unanswered;
  const [typed, setSubject] = useState<string | null>(deal?.start?.subject ?? null);
  const subject = typed ?? firstSubject(reply, enquiry, last);
  const [body, setBody] = useState(deal?.start?.body ?? "");
  /** The message as it last left this page, so it may have been sent. */
  const [handed, setHanded] = useState<{ contactId: string; to?: string; subject: string; body: string; cc: string[] } | null>(null);
  const [basis, setBasis] = useState<{ read: string | null; quote: string | null } | null>(null);

  if (ctx.deleted || !actions.some((a) => a.runs === "kernel.sendEmail")) return null;
  const mailto = email ? contactHref("emails", email) : null;
  const written = Boolean(body.trim());
  const done = () => { setHanded({ contactId, ...(email ? { to: email } : {}), subject, body, cc: deal?.cc ?? [] }); void session.run((client) => client.mutation(api.onboarding.emailHandedOff, {}), () => undefined, () => undefined); };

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
    const heads = [subject.trim() && `Subject: ${subject.trim()}`, deal?.cc.length && `Cc: ${deal.cc.join(", ")}`].filter(Boolean).join("\n");
    const text = heads ? `${heads}\n\n${body.trim()}` : body.trim();
    void run((client) => client.step(() => copyText(text, { success: null, failure: null })), (ok) => {
      if (!ok) { void viewerToast(session).error("Couldn't copy. Select the text and copy it by hand."); return; }
      void viewerToast(session).success("Copied");
      done();
    });
  }

  function sent(message: NonNullable<typeof handed>) {
    void run((client) => client.action(api.unanswered.recordSent, { contactId, ...(message.to ? { to: message.to } : {}), subject: message.subject, body: message.body, ...dealArgs(deal && { ...deal, cc: message.cc }) }), () => {
      void viewerToast(session).success(`On ${name}’s timeline. Canon can’t see a reply to it, so Home asks you in ${SILENT_DAYS} days.`);
      setHanded(null);
      setSubject(null);
      setBody("");
      setBasis(null);
      readLast();
      deal?.onSent(message.subject.trim());
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  }

  return (
    <section ref={arrive} id={ANSWER_HASH.slice(1)} className="border border-border bg-card p-4" data-testid="compose-email-handoff">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {mailto ? <>Write to {email} here, then send it from your own mail program.</>
            : <>{name} has no email address yet. {mayFillEmail ? "Type it in Details if you know it." : "Ask someone who can edit this person to add one."} You can still write the message and copy it.</>}
        </p>
        {chatgpt && chatgpt.status !== "connected" && (
          <p className="text-sm text-muted-foreground"><Link href="/dashboard/integrations/chatgpt" className="underline underline-offset-2 hover:text-foreground">Connect your ChatGPT plan</Link> to have it draft the message.</p>
        )}
        {deal && <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm">{deal.copy}</div>}
        {!reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
        {last && <EarlierEmail last={last}>To keep one thread, answer your own email in your mail program and paste this message there.</EarlierEmail>}
        <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
        <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
        {deal?.files(true)}
        {deal?.held && <p className="text-xs text-muted-foreground">{deal.held}</p>}
        {basis && written && <p className="text-xs text-muted-foreground">
          {!basis.read ? "Drafted from this record alone: their website couldn't be read."
            : basis.quote ? <>Drafted from this record and {basis.read}, which says “{basis.quote}”</>
              : `Drafted from this record and ${basis.read}, with no sentence from it to check against.`} Check it before you send it.
        </p>}
        <div className="flex flex-wrap justify-end gap-2">
          {onLink && <button type="button" className={btn} disabled={busy} onClick={onLink}>Link a mailbox instead</button>}
          {chatgpt?.status === "connected" && (
            <button type="button" className={btn} disabled={busy} onClick={draft}>
              {drafting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />} {drafting ? "Drafting…" : written ? "Draft again" : "Draft with ChatGPT"}
            </button>
          )}
          <button type="button" className={btn} disabled={!written || busy || Boolean(deal?.held)} onClick={copy}>
            <Copy className="h-3.5 w-3.5" /> Copy
          </button>
          {mailto && written && !drafting && !deal?.held && (
            <a className={btn} href={`${mailto}?${deal?.cc.length ? `cc=${deal.cc.map(encodeURIComponent).join(",")}&` : ""}subject=${encodeURIComponent(subject.trim())}&body=${encodeURIComponent(body.trim().replace(/\n/g, "\r\n"))}`} onClick={done}>
              <Mail className="h-3.5 w-3.5" /> Open in your mail program
            </a>
          )}
        </div>
        {/* Written to someone else since: the question comes back with them. */}
        {handed?.contactId === contactId && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-sm">
          <p>Did you send it? Canon can’t see your mail program.{(handed.subject !== subject || handed.body !== body) && " It keeps the message as you last copied or opened it."}</p>
          <button type="button" className={btn} disabled={busy || Boolean(deal?.held)} onClick={() => sent(handed)} data-testid="compose-email-own-sent"><Check className="h-3.5 w-3.5" /> I sent it</button>
        </div>}
      </div>
    </section>
  );
}

export function ComposeEmail(props: React.ComponentProps<typeof ComposeEmailEnabled>) {
  return <IntegrationGate feature="unipile" otherwise={<HandOffEmail {...props} />}><ComposeEmailEnabled {...props} /></IntegrationGate>;
}
