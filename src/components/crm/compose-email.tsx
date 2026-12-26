"use client";

import { IntegrationGate, useCapability, useHydrated } from "@/components/integration-gate";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Check, Copy, ExternalLink, FileText, Loader2, Mail, Send } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeReply } from "../../../convex/buyerReplies";
import type { Enquiry } from "../../../convex/enquiries";
import { MAILBOX_FEATURES } from "../../../convex/lib/integrationsAvailable";
import { BODY_MAX, signed, SUBJECT_MAX, unsigned } from "../../../convex/lib/email/compose";
import { answerSubject } from "../../../convex/lib/email/replies";
import { SILENT_DAYS } from "../../../convex/lib/email/silence";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { noteLimit } from "../../../convex/lib/linkedin/limits";
import type { LastEmail } from "../../../convex/unanswered";
import { copyText } from "@/lib/clipboard";
import { contactHref } from "@/lib/contact-href";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { readRegisterRow } from "@/components/records/list-operations";
import { SelectField } from "@/components/ui/select";
import { useEmailDraft } from "./draft-email";
import { EmailSignature } from "./email-signature";
import { Words } from "./enquiries";
import { BuyersAtAccounts } from "./buyers-at-accounts";
import { FailedAddressBox, TypeAddress, useFailedAddress, useSaveAddress } from "./failed-address";
import { FindContactInfo } from "./find-contact-info";
import { LastNote } from "./last-note";
import { LinkMailbox, mailProgram, useMailboxReturn } from "./link-mailbox";
import { useOfferTimes } from "./offer-times";
import { notRead, sentOn } from "./unanswered";
import { useMayWrite } from "./use-may-write";
import { ANSWER_HASH, LINKEDIN_HASH, useAskedToWrite } from "./write-to";
import type { Context } from "../../../recipes";
import { offered, type PageAction } from "../../../recipes/actions";

const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const input = "w-full border border-input bg-background px-2 py-1.5 text-sm";

/** Home's Answer and Email open the person at this box, which sits below the details on a phone. */
const arrived = () => window.location.hash === ANSWER_HASH;
function arrive(box: HTMLElement | null) {
  if (box && arrived()) box.scrollIntoView({ block: "center" });
}

/** The viewer's latest email, or LinkedIn message, to this person, while it has no answer (convex/unanswered.ts). */
function useLastEmail(contactId: string, channel: LastEmail["channel"] = "email"): [LastEmail | null, () => void] {
  const session = useViewerSession();
  const [answer, setLast] = useState<{ contactId: string; last: LastEmail | null } | null>(null);
  // The page works without it, so a failed first read shows nothing.
  const read = useCallback(() => void session.run((client) => client.action(api.unanswered.last, { contactId }), (last) => { setLast({ contactId, last }); }, () => { setLast((had) => (had?.contactId === contactId ? had : { contactId, last: null })); }), [session, contactId]);
  useEffect(read, [read]);
  // Another person was picked and their answer isn't here yet: never this one's.
  const known = answer?.contactId === contactId;
  return [known && answer.last?.channel === channel ? answer.last : null, read];
}

/** Says who they are about to write to is a customer. Nothing is held back: someone may well mean to. */
function CustomerNote({ accountId }: { accountId: string | null }) {
  const session = useViewerSession();
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    // The box works without it.
    if (accountId) void session.run((client) => readRegisterRow(client, "account", accountId), ({ row }) => { setCustomer(row?.values.isCustomer === true ? { id: accountId, name: row.title } : null); }, () => undefined);
  }, [session, accountId]);
  return customer && customer.id === accountId ? <p className="border-l-2 border-primary pl-2 text-sm" data-testid="compose-email-customer">{customer.name || "Their company"} is a customer already, so write to them as one.</p> : null;
}

/** The earlier email's address failed and they have another one now: the same message goes there. */
const movedOn = (last: LastEmail | null, email: string | null) => Boolean(last?.failed && last.to && email && last.to.toLowerCase() !== email.trim().toLowerCase());

/** The earlier email in view above the box, and what the new one is to it. */
function EarlierEmail({ last, email, children, onUse, onCameBack }: { last: LastEmail; /** The address they have now. */ email: string | null; children: string; onUse?: () => void; /** They said it came back, so its address is marked. */ onCameBack: () => void }) {
  const { busy, run, session } = useViewerTask();
  // Only the address they have now can be marked.
  const mayReport = !last.failed && Boolean(last.to) && last.to.toLowerCase() === email?.trim().toLowerCase();
  return (
    <div className="space-y-2 border border-border bg-muted/30 p-3 text-sm" data-testid="compose-email-earlier">
      <p>{last.failed ? <span className="text-destructive">Your email of {sentOn(last.sentAt)} was not delivered{last.to && ` to ${last.to}`}: the address failed.</span>
        : last.returned ? <><span className="text-destructive">Your email of {sentOn(last.sentAt)} was not delivered: their mail system turned it away.</span> Their mailbox may be full, a rule there may have stopped it, or the address may be wrong.</>
        : last.channel === "linkedin" ? <>You wrote on LinkedIn on {sentOn(last.sentAt)}. No answer seen.</>
        : <>You wrote on {sentOn(last.sentAt)}. {last.unread ? notRead(last.unread) : <>No reply seen{last.own ? ", and Canon can’t see your mail program" : ""}.</>}</>}</p>
      <blockquote className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs text-muted-foreground">
        {last.channel === "email" && <span className="font-medium">{last.subject || "(No subject)"}{last.body && "\n"}</span>}{last.body}
      </blockquote>
      <p className="text-xs text-muted-foreground">{children}</p>
      {(onUse || mayReport) && <div className="flex flex-wrap gap-2">
        {onUse && <button type="button" className={btn} onClick={onUse}>Use this message again</button>}
        {mayReport && <button type="button" className={btn} disabled={busy} data-testid="compose-email-came-back"
          onClick={() => void run((client) => client.action(api.failedEmails.cameBack, { id: last.id, sentAt: last.sentAt }), () => { onCameBack(); }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); })}>It came back: the address doesn’t work</button>}
      </div>}
    </div>
  );
}

/** What a second email is about: the first one, or the same email once more when it was not delivered. */
const nextSubject = (last: LastEmail | null) => (!last?.subject ? "" : last.failed || last.returned ? last.subject : answerSubject(last.subject));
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
  onSent: (subject: string) => void;
  onDrafted: () => void;
};
/** A message to start from. `thread`: it goes on from the last email, whose subject it takes. */
type Start = { subject: string; body: string; thread?: boolean };
const subjectOf = (start: Start | undefined) => (start && !start.thread ? start.subject : null);
/** Why a message can't go yet: a draft's `{{...}}` that nothing filled. */
const blanks = (start: Start | undefined, subject: string, body: string) => (start && /\{\{|\{\$/.test(subject + body) ? "Fill in what is still in braces." : null);
const dealArgs = (deal: OnDeal | undefined) => (deal ? { deal: { id: deal.id, cc: deal.cc, files: deal.fileIds } } : {});

/** Someone with no address: what to do about it. `written`: they can be written to on LinkedIn, in the box above. */
function NoAddress({ contactId, name, accountId, mayFillEmail, onFound, title = "Email", written = false }: Pick<React.ComponentProps<typeof ComposeEmailEnabled>, "contactId" | "name" | "accountId" | "mayFillEmail" | "onFound" | "title"> & { written?: boolean }) {
  const canLookUp = useCapability("email.find") === true;
  const { busy, save } = useSaveAddress(contactId, onFound);
  return (
    <section {...(written ? {} : { ref: arrive, id: ANSWER_HASH.slice(1) })} className="border border-border bg-card p-4 text-sm" data-testid="compose-email-no-address">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <p className="text-muted-foreground">
        {written ? "No email address yet." : <>{name} has no email address yet, so you can&apos;t write to them.</>} {!mayFillEmail ? "Ask someone who can edit this person to add one."
          : canLookUp && !accountId ? "Add their company under Companies so Canon can look it up." : null}
      </p>
      {mayFillEmail && <div className="mt-3 space-y-3">
        {canLookUp && accountId && <FindContactInfo kind="email" accountId={accountId} contactId={contactId} name={name} className="py-1.5" onFound={onFound} />}
        <TypeAddress contactId={contactId} busy={busy} save={save} />
      </div>}
      {accountId && <div className="mt-3"><BuyersAtAccounts ids={[accountId]} label="Find buyers at their company" /></div>}
    </section>
  );
}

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
  /** Not known yet that they may be emailed: a box for their own mail program waits for it. */
  barred?: boolean;
  /** The box opens on it. */
  start?: Start;
  /** The call or meeting they came from to write about. */
  about?: string;
  /** The lost deal they came from to go back about. */
  lost?: string;
  /** A message to them went, or they say it did. */
  onSent?: () => void;
  /** Goes up each time someone asks on this page to write to them. */
  asked?: number;
}) {
  const { contactId, name, accountId, email, onFound, actions, ctx, title = "Email", reply: waiting, enquiry, deal, start, about, lost, asked = 0, onSent } = props;
  const mine = useQuery(api.emailAccounts.mine);
  const { busy: sending, run, session } = useViewerTask();
  // Drawn only after hydration (IntegrationGate), so the first render may read the address bar.
  const returned = useMailboxReturn();
  // The message box is open for someone sent here to write, or on a reply that waits, until the person closes the box or it is sent.
  const reply = waiting?.class === "unsubscribe" ? undefined : waiting;
  const [unanswered, readLast] = useLastEmail(contactId);
  const [opened, setOpen] = useState<boolean | null>(returned !== null ? true : null);
  const open = Boolean(deal) || (opened ?? (Boolean(reply ?? enquiry ?? start) || arrived() || movedOn(unanswered, email)));
  const [seen, setSeen] = useState(asked);
  if (asked !== seen) { setSeen(asked); setOpen(true); }
  const [from, setFrom] = useState<Id<"emailAccounts"> | "">("");
  const [typed, setSubject] = useState<string | null>(subjectOf(start));
  const last = reply || enquiry ? null : unanswered;
  const subject = typed ?? (firstSubject(reply, enquiry, last) || start?.subject || "");
  const [typedBody, setBody] = useState<string | null>(start?.body ?? null);
  const accounts = mine?.accounts.filter((a) => a.status === "ok") ?? [];
  const sender = accounts.find((a) => a._id === from) ?? accounts.find((a) => a.address === reply?.inbox) ?? accounts.find((a) => a._id === last?.sent?.accountId) ?? accounts[0];
  const again = last && movedOn(last, email) ? unsigned(last.body, sender?.signature) : "";
  const body = typedBody ?? again;
  const [failedAddress, readAddress] = useFailedAddress(contactId, email);
  const [signing, setSigning] = useState(false);
  const times = useOfferTimes({ contactId, name, body, edit: (change) => setBody((was) => change(was ?? again)), className: btn, disabled: sending });
  const drafted = useEmailDraft({ contactId, dealId: deal?.id ?? lost, about, answers: reply?.receivedAt ?? null, written: Boolean(typedBody?.trim()), className: btn, disabled: sending, onDraft: (made) => { setSubject(made.subject); setBody(times.redrafted(made.body)); } });
  if (drafted.stale) { drafted.clear(); times.clear(); setSubject(null); setBody(""); }
  /** Whether they write from their own mail program: as they chose here, else when a message is written for them to read, else as they did last time. */
  const [ownMail, setOwnMail] = useState<boolean | null>(null);

  if (!mine?.configured || !actions.some((a) => a.runs === "kernel.sendEmail" || a.runs === "kernel.saveGmailDraft")) return null;
  if (!email) return ctx.deleted ? null : <NoAddress {...props} />;
  if (failedAddress) return <FailedAddressBox ref={arrive} id={ANSWER_HASH.slice(1)} title={title} contactId={contactId} name={name} failed={failedAddress} onDeal={Boolean(deal)} onFixed={onFound} onWorks={() => { readAddress(); readLast(); }} />;
  const held = deal?.held ?? blanks(start, subject, body);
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

  if (!sender && returned !== "connected" && (ownMail ?? (start ? true : last?.own))) return <HandOff {...props} onLink={() => setOwnMail(false)} />;

  // As the server decides it (convex/lib/unanswered.ts threadOf).
  const sameThread = Boolean(last?.sent && sender?._id === last.sent.accountId && last.to === email.trim().toLowerCase() && [last.subject, answerSubject(last.subject)].includes(subject.trim()));

  function submit(asDraft = false) {
    if (!sender) return;
    const args = { accountId: sender._id, contactId, subject, body: signed(body, sender.signature), ...dealArgs(deal), ...(last?.sent ? { after: last.sent.id } : {}), ...times.offer };
    void run(async (client) => asDraft
      ? { ...await client.action(api.emailActions.draftToContact, args), threaded: sameThread }
      : client.action(api.emailActions.sendToContact, args), ({ threaded }) => {
      void viewerToast(session).success(asDraft ? `Saved to ${sender.address} drafts. Send it from ${mailProgram(sender.provider)}, and it goes on ${deal ? `${name}’s timeline, without its files and not on this deal. To have it here, send it from this box.` : "the timeline here."}` : `Sent to ${email} from ${sender.address}${sameThread && !threaded ? " as a new email, because your mailbox couldn’t find the earlier one" : ""}. When they reply, Canon tells you on Home. If they don’t, ${start && !deal ? "your planned follow-ups go on" : `Home brings them up in ${SILENT_DAYS} days`}.`);
      setSubject(null);
      setBody("");
      drafted.clear();
      times.clear();
      setOpen(false);
      readLast();
      if (asDraft) deal?.onDrafted();
      else { deal?.onSent(subject.trim()); onSent?.(); }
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
                : <>To write to {email}, link the mailbox you send from. {mine.link === "hosted" ? "You come back here after signing in, and nothing" : "Nothing"} is sent{mine.link === "hosted" ? "" : ` to ${name}`} until you press Send.</>}
          </p>
          <LinkMailbox contactId={contactId} dealId={deal?.id} address={stopped?.own ? stopped.address : undefined} />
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
          {!deal && <CustomerNote accountId={accountId} />}
          {!reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
          {last && <EarlierEmail last={last} email={email} onCameBack={() => { readAddress(); readLast(); }} onUse={(last.failed || last.returned) && last.body && !body.trim() ? () => setBody(unsigned(last.body, sender.signature)) : undefined}>
            {last.failed ? `This one goes to ${email}.`
              : sameThread ? "What you write now goes out in the same email thread." : `What you write now goes out as a new email, not in the same thread. ${last.sent ? "The same thread needs the same mailbox, address and subject." : "Canon can only continue a thread it sent the last email in."}`}
          </EarlierEmail>}
          <LastNote contactId={contactId} dealId={deal?.id ?? lost} about={about} />
          <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} readOnly={drafted.drafting} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
          <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} readOnly={drafted.drafting} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
          {times.panel}
          {drafted.connect}
          {drafted.note}
          <EmailSignature key={sender._id} account={sender} editing={signing} onEditing={setSigning} />
          {deal?.files(false)}
          {signing ? <p className="text-xs text-muted-foreground">Save or cancel your signature before you send.</p> : held && <p className="text-xs text-muted-foreground">{held}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{sender.sentLastDay} of {mine.dailyCap} sent from {sender.address} in the last 24 hours</span>
            <div className="flex flex-wrap gap-2">
              {!deal && <button type="button" className={btn} onClick={() => setOpen(false)} disabled={sending}>Cancel</button>}
              {times.button}
              {drafted.button}
              {offers.map((o) => o.action.runs === "kernel.saveGmailDraft" ? (
                <button key={o.action.id} type="button" className={btn} disabled={sending || signing || drafted.drafting || Boolean(held) || o.disabled || !subject.trim() || !body.trim()} onClick={() => void submit(true)} data-testid="compose-email-draft">
                  <FileText className="h-3.5 w-3.5" /> {sender.provider === "imap" ? "Save to drafts" : o.label}
                </button>
              ) : (
                <button key={o.action.id} type="submit" className={btn} disabled={sending || signing || drafted.drafting || Boolean(held) || o.disabled || !subject.trim() || !body.trim()} data-testid="compose-email-send">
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
 * Where the deployment can't link a mailbox, or the member would rather not: write the email here, by hand or drafted on the member's own AI plan, then
 * copy it or open it in their own mail program. Canon doesn't send it or see it go, so they say themselves that they did
 * (convex/unanswered.ts recordSent). With `profile` it is a LinkedIn message or an invitation's note instead, which they
 * paste there themselves.
 */
function HandOff({ contactId, name, accountId, email, mayFillEmail, onFound, actions, ctx, title = "Email", reply: waiting, enquiry: asked, deal, start, about, lost, onSent, onLink, profile, barred, onClose }: React.ComponentProps<typeof ComposeEmailEnabled> & {
  /** Back to linking a mailbox, where one can be linked. */ onLink?: () => void;
  profile?: string; onClose?: () => void;
}) {
  const { busy, run, session } = useViewerTask();
  const reply = profile || waiting?.class === "unsubscribe" ? undefined : waiting;
  const enquiry = profile ? undefined : asked;
  const [unanswered, readLast] = useLastEmail(contactId, profile ? "linkedin" : "email");
  const last = reply || enquiry ? null : unanswered;
  const [typed, setSubject] = useState<string | null>(subjectOf(start));
  const subject = profile ? "" : typed ?? (firstSubject(reply, enquiry, last) || start?.subject || "");
  const [typedBody, setBody] = useState<string | null>(start?.body ?? null);
  const again = last && movedOn(last, email) ? last.body : "";
  const body = typedBody ?? again;
  const why = deal?.held ?? blanks(start, subject, body);
  const [failedAddress, readAddress] = useFailedAddress(contactId, profile ? null : email);
  /** The message as it last left this page, so it may have been sent. */
  const [handed, setHanded] = useState<{ contactId: string; to?: string; subject: string; body: string; cc: string[]; times: ReturnType<typeof useOfferTimes>["offer"] } | null>(null);
  const written = Boolean(body.trim());
  // A send from Canon refuses these; one from their own mail program goes past it.
  const inCopy = useQuery(api.suppressions.barredCopies, !profile && deal?.cc.length ? { addresses: deal.cc } : "skip");
  const times = useOfferTimes({ contactId, name, body, edit: (change) => setBody((was) => change(was ?? again)), className: btn, disabled: busy });
  const drafted = useEmailDraft({ contactId, dealId: deal?.id ?? lost, about, ...(profile && { channel: "linkedin" as const }), answers: reply?.receivedAt ?? null, written, className: btn, disabled: busy, onDraft: (made) => { setSubject(made.subject); setBody(times.redrafted(made.body)); } });
  if (drafted.stale) { drafted.clear(); times.clear(); setSubject(null); setBody(""); }

  if (ctx.deleted || !actions.some((a) => a.runs === "kernel.sendEmail")) return null;
  if (failedAddress) return <FailedAddressBox ref={arrive} id={ANSWER_HASH.slice(1)} title={title} contactId={contactId} name={name} failed={failedAddress} onDeal={Boolean(deal)} onFixed={onFound} onWorks={() => { readAddress(); readLast(); }} />;
  const mailto = email && !profile ? contactHref("emails", email) : null;
  const held = Boolean(why) || barred || Boolean(!profile && deal?.cc.length && inCopy?.length !== 0);
  const done = () => { setHanded({ contactId, ...(email && !profile ? { to: email } : {}), subject, body, cc: deal?.cc ?? [], times: times.offer }); if (!profile) void session.run((client) => client.mutation(api.onboarding.emailHandedOff, {}), () => undefined, () => undefined); };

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
    void run((client) => client.action(api.unanswered.recordSent, profile ? { contactId, channel: "linkedin", body: message.body, ...message.times }
      : { contactId, ...(message.to ? { to: message.to } : {}), subject: message.subject, body: message.body, ...dealArgs(deal && { ...deal, cc: message.cc }), ...message.times }), () => {
      void viewerToast(session).success(profile ? `On ${name}’s timeline. Home asks you in ${SILENT_DAYS} days whether they answered.` : `On ${name}’s timeline. Canon can’t see a reply to it, ${start && !deal ? "so choose They answered when they do, and their follow-ups stop" : `so Home asks you in ${SILENT_DAYS} days`}.`);
      setHanded(null);
      setSubject(null);
      setBody("");
      drafted.clear();
      times.clear();
      readLast();
      deal?.onSent(message.subject.trim());
      onSent?.();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  }

  return (
    <section ref={profile ? arriveOnLinkedin(!email) : arrive} id={(profile ? LINKEDIN_HASH : ANSWER_HASH).slice(1)} className="border border-border bg-card p-4" data-testid={profile ? "write-linkedin" : "compose-email-handoff"}>
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {profile ? <>Write to {name} here, then paste it on LinkedIn and send it yourself. Canon sends nothing there.</>
            : mailto ? <>Write to {email} here, then send it from your own mail program.</>
            : <>{name} has no email address yet. {mayFillEmail ? "Type it in Details if you know it." : "Ask someone who can edit this person to add one."} You can still write the message and copy it.</>}
        </p>
        {drafted.connect}
        {deal && <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm">{deal.copy}</div>}
        {!deal && <CustomerNote accountId={accountId} />}
        {!reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
        {last && <EarlierEmail last={last} email={email} onCameBack={() => { readAddress(); readLast(); }}>{profile ? "What you write now goes under it in the same LinkedIn conversation." : last.failed && email ? `This one goes to ${email}.` : "To keep one thread, answer your own email in your mail program and paste this message there."}</EarlierEmail>}
        <LastNote contactId={contactId} dealId={deal?.id ?? lost} about={about} />
        {!profile && <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} readOnly={drafted.drafting} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />}
        <textarea className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} readOnly={drafted.drafting} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
        {times.panel}
        {profile && <p className="text-xs text-muted-foreground" data-testid="linkedin-length">
          {body.trim().length} characters. A note with an invitation holds {noteLimit("premium")}, or {noteLimit("free")} on a free LinkedIn account. A message to someone you are connected with can be longer.
        </p>}
        {deal?.files(true)}
        {why && <p className="text-xs text-muted-foreground">{why}</p>}
        {inCopy && inCopy.length > 0 && <p role="alert" className="break-words text-sm text-destructive">{inCopy.join(", ")} {inCopy.length > 1 ? "are" : "is"} on your workspace’s do-not-contact list. Take {inCopy.length > 1 ? "them" : "it"} out of copy.</p>}
        {drafted.note}
        <div className="flex flex-wrap justify-end gap-2">
          {onLink && <button type="button" className={btn} disabled={busy} onClick={onLink}>Link a mailbox instead</button>}
          {onClose && <button type="button" className={btn} disabled={busy} onClick={onClose}>Cancel</button>}
          {times.button}
          {drafted.button}
          <button type="button" className={btn} disabled={!written || busy || held} onClick={copy}>
            <Copy className="h-3.5 w-3.5" /> Copy
          </button>
          {profile && !barred && <a className={btn} href={profile} target="_blank" rel="noopener noreferrer" onClick={() => { if (written) done(); }}>
            <ExternalLink className="h-3.5 w-3.5" /> Open their profile
          </a>}
          {mailto && written && !drafted.drafting && !held && (
            <a className={btn} href={`${mailto}?${deal?.cc.length ? `cc=${deal.cc.map(encodeURIComponent).join(",")}&` : ""}subject=${encodeURIComponent(subject.trim())}&body=${encodeURIComponent(body.trim().replace(/\n/g, "\r\n"))}`} onClick={done}>
              <Mail className="h-3.5 w-3.5" /> Open in your mail program
            </a>
          )}
        </div>
        {/* Written to someone else since: the question comes back with them. */}
        {handed?.contactId === contactId && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-sm">
          <p>Did you send it? Canon can’t see {profile ? "LinkedIn" : "your mail program"}.{(handed.subject !== subject || handed.body !== body) && " It keeps the message as you last copied or opened it."}</p>
          <button type="button" className={btn} disabled={busy || held} onClick={() => sent(handed)} data-testid="compose-email-own-sent"><Check className="h-3.5 w-3.5" /> I sent it</button>
        </div>}
      </div>
    </section>
  );
}

/** As `arrive`, for the LinkedIn box: Answer lands there too when it is the only one. */
const arriveOnLinkedin = (alone: boolean) => (box: HTMLElement | null) => {
  if (box && (window.location.hash === LINKEDIN_HASH || (alone && arrived()))) box.scrollIntoView({ block: "center" });
};

/**
 * Write to the person's LinkedIn profile by hand. It needs no linked account: the member sends it there themselves. Someone
 * with no address is written to here first, so the box is open; else it waits behind a button.
 */
function WriteOnLinkedin(props: React.ComponentProps<typeof ComposeEmailEnabled> & { profile: string; version: number }) {
  const { contactId, name, email, profile, version } = props;
  const [opened, setOpen] = useState<boolean | null>(null);
  const hydrated = useHydrated();
  const open = hydrated && (!email || (opened ?? window.location.hash === LINKEDIN_HASH));
  const [may, check] = useMayWrite(contactId, hydrated ? profile : null, version);
  if (!hydrated) return null;
  if (may === "barred") return (
    <section className="border border-border bg-card p-4 text-sm" data-testid="write-linkedin-barred">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">LinkedIn</h2>
      <p>{name} is on your workspace’s do-not-contact list, so don’t write to them on LinkedIn.</p>
    </section>
  );
  if (!open) return (
    <section className="border border-border bg-card p-4">
      <button type="button" className={btn} onClick={() => setOpen(true)} data-testid="write-linkedin-open"><ExternalLink className="h-3.5 w-3.5" /> Write on LinkedIn</button>
    </section>
  );
  return <>
    {may === "failed" && <div role="alert" className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm">
      Couldn’t check whether {name} may be written to. <button type="button" className={btn} onClick={check}>Try again</button>
    </div>}
    <HandOff {...props} start={undefined} title="LinkedIn" barred={may !== "open"} onClose={email ? () => setOpen(false) : undefined} />
  </>;
}

/** The profile the page's message section offers to write to, null where it doesn't. */
function writableProfile(linkedinUrl: string | null | undefined, actions: readonly PageAction[], ctx: Context): string | null {
  const slug = ctx.deleted || !actions.some((a) => a.runs === "kernel.sendEmail") ? null : publicIdentifierOf(linkedinUrl);
  return slug && `https://www.linkedin.com/in/${encodeURIComponent(slug)}`;
}

/** At the top of the page of someone with only a profile: the box itself is under the details, far down on a phone. */
export function LinkedinLead({ contactId, name, linkedinUrl, version, actions, ctx }: { contactId: string; name: string; linkedinUrl: string | null; version: number; actions: readonly PageAction[]; ctx: Context }) {
  const profile = writableProfile(linkedinUrl, actions, ctx);
  const [may] = useMayWrite(contactId, profile, version);
  if (!profile || may === null || may === "barred") return null;
  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 border border-border bg-card p-4 text-sm">
      <p className="min-w-0 flex-1 basis-64">No email address for {name} yet, but you can write to them on LinkedIn.</p>
      <a className="view-action view-action-primary" href={LINKEDIN_HASH}>Write on LinkedIn</a>
    </div>
  );
}

/** The email box, unless the person is not to be emailed. One sent from their own mail program is checked nowhere else. */
function EmailBox(props: React.ComponentProps<typeof ComposeEmailEnabled> & { version: number }) {
  const { contactId, name, email, title = "Email", version } = props;
  const [may, check] = useMayWrite(contactId, email, version, "email");
  if (may === "barred") return (
    <section className="border border-border bg-card p-4 text-sm" data-testid="compose-email-barred">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <p className="break-words">{name} is on your workspace’s do-not-contact list, so don’t email them.</p>
    </section>
  );
  const own = <>
    {may === "failed" && <div role="alert" className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm">
      Couldn’t check whether {name} may be emailed. <button type="button" className={btn} onClick={check}>Try again</button>
    </div>}
    <HandOff {...props} barred={Boolean(email) && may !== "open" && may !== "asked"} />
  </>;
  return <>
    {may === "asked" && <p className="border border-border p-4 text-sm">{name} unsubscribed from your workspace’s email. Write only if they would want you to.</p>}
    <IntegrationGate feature={MAILBOX_FEATURES} otherwise={own}><ComposeEmailEnabled {...props} barred={Boolean(email) && may !== "open" && may !== "asked"} /></IntegrationGate>
  </>;
}

/** Everything a person can be written to with from their page: by email, and on LinkedIn by hand when their profile is on record. */
export function ComposeEmail({ linkedinUrl, version = 0, noEmail, ...given }: React.ComponentProps<typeof ComposeEmailEnabled> & { linkedinUrl?: string | null; version?: number; /** Their role hides addresses, so nothing is said about one. */ noEmail?: boolean }) {
  const { contactId, deal, onSent } = given;
  const [asked, on, wrote] = useAskedToWrite((to) => !deal && to.contactId === contactId, { contactId });
  const props = { ...given, asked, about: deal ? given.about : on.about, lost: on.lost, onSent: () => { wrote(); onSent?.(); } };
  const profile = writableProfile(linkedinUrl, props.actions, props.ctx);
  const linkedin = profile && <WriteOnLinkedin {...props} onSent={wrote} profile={profile} version={version} />;
  if (noEmail) return linkedin;
  const email = <EmailBox {...props} version={version} />;
  if (!linkedin) return email;
  return <div className="space-y-3">{props.email ? <>{email}{linkedin}</> : <>{linkedin}<NoAddress {...props} written /></>}</div>;
}
