"use client";

import { IntegrationGate, useCapability, useHydrated } from "@/components/integration-gate";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { Check, Copy, ExternalLink, FileText, Loader2, Mail, MessageSquare, Send } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeReply } from "../../../convex/buyerReplies";
import type { Enquiry } from "../../../convex/enquiries";
import { MAILBOX_FEATURES } from "../../../convex/lib/integrationsAvailable";
import { BODY_MAX, signed, SUBJECT_MAX, unsigned } from "../../../convex/lib/email/compose";
import { CC_MAX } from "../../../convex/lib/email/deal";
import { keepsThread } from "../../../convex/lib/email/threads";
import type { ThreadToAnswer } from "../../../convex/emailThreads";
import { answerSubject } from "../../../convex/lib/email/replies";
import { SILENT_DAYS } from "../../../convex/lib/email/silence";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { noteLimit } from "../../../convex/lib/linkedin/limits";
import { TEXT_APP_LABEL, TEXT_APPS, TEXT_COUNTRIES, textHref, type TextApp } from "../../../convex/lib/textNumbers";
import type { TextWay } from "../../../convex/suppressions";
import type { LastEmail } from "../../../convex/unanswered";
import { copyText } from "@/lib/clipboard";
import { contactHref } from "@/lib/contact-href";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { readRegisterRow } from "@/components/records/list-operations";
import { SelectField } from "@/components/ui/select";
import { useEmailDraft } from "./draft-email";
import type { Restored } from "./deal-email";
import { announceDealEmail } from "./email-extras";
import { useEmailFiles, type EmailFiles } from "./email-files";
import { EmailSignature } from "./email-signature";
import { CopyList, Words } from "./email-parts";
import { BuyersAtAccounts } from "./buyers-at-accounts";
import { FailedAddressBox, TypeAddress, useFailedAddress, useSaveAddress } from "./failed-address";
import { FindContactInfo } from "./find-contact-info";
import { LastNote } from "./last-note";
import { LinkMailbox, mailProgram, useMailboxReturn } from "./link-mailbox";
import { calendarSignInOf, NotLinked, OfferCalendar } from "./link-sign-in";
import { useOfferTimes } from "./offer-times";
import { CallWays, LookForWays, useReach, type Reaching } from "./reach-person";
import { PhoneLink } from "@/components/records/fields";
import { EmailThreadList, threadKey, useEmailThreads } from "./email-threads";
import { answersInThread, AnswerThread, useTheirEmail, type PickedThread } from "./their-email";
import { notRead, sentOn } from "./unanswered";
import { useMayWrite, useTextWay } from "./use-may-write";
import { ANSWER_HASH, LINKEDIN_HASH, nextWayLabel, TEXT_HASH, useAskedToWrite, WRITE_HASH } from "./write-to";
import type { Context } from "../../../recipes";
import { offered, type PageAction } from "../../../recipes/actions";

const btn = "inline-flex items-center gap-1 border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50";
const input = "w-full border border-input bg-background px-2 py-1.5 text-sm";

/** Home's Answer and Email open the person at this box, which sits below the details on a phone. */
const arrived = () => window.location.hash === ANSWER_HASH;
function arrive(box: HTMLElement | null) {
  if (box && arrived()) box.scrollIntoView({ block: "center" });
}

/** The viewer's latest email, LinkedIn message or text to this person, while it has no answer (convex/unanswered.ts). */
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
        : last.channel === "linkedin" || last.channel === "text" ? <>{last.channel === "linkedin" ? "You wrote on LinkedIn" : last.app === "whatsapp" ? "You wrote on WhatsApp" : "You texted them"} on {sentOn(last.sentAt)}. No answer seen.</>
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
  /** Who is in copy, drawn under the person. */
  copy: (label: string) => ReactNode;
  files: EmailFiles;
  cc: string[];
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
/** What goes with the email: the deal it is on, who is in copy, such as the others on the one it answers, and its files. */
const withArgs = (deal: OnDeal | undefined, cc: string[], { ids: files }: EmailFiles) => (deal ? { deal: { id: deal.id, cc, files } } : { ...(cc.length ? { cc } : {}), ...(files.length ? { files } : {}) });
/** The email it answers, and who is in copy: the others on that one, whoever was added on the deal, and until it is out, whoever was on an email written again. */
function useCopies(deal: OnDeal | undefined, reply: HomeReply | undefined, name: string, restored: Restored | undefined, thread?: PickedThread): { theirs: ReturnType<typeof useTheirEmail>; cc: string[]; rows: ReactNode; held: string | null; /** The email is out. */ out: () => void } {
  const [wereOn, setWereOn] = useState<readonly string[] | null>(restored?.cc ?? null);
  const theirs = useTheirEmail(reply, name, Boolean(restored && wereOn), thread);
  const kept = deal ? [] : wereOn ?? [];
  const cc = [...new Set([...theirs.cc, ...deal?.cc ?? kept])];
  const label = theirs.copy ? "Also" : "Cc";
  return {
    theirs, cc, held: cc.length > CC_MAX ? `Copy at most ${CC_MAX} people. Take ${cc.length - CC_MAX} out.` : null, out: () => setWereOn(null),
    rows: <>
      {theirs.copy}
      {deal?.copy(label)}
      {kept.length > 0 && <><span className="self-start pt-0.5 text-muted-foreground">{label}</span><CopyList cc={kept} nameOf={() => undefined} onOut={(address) => setWereOn(kept.filter((a) => a !== address))} /></>}
    </>,
  };
}

/** Someone with no address: whom to call instead, and what to do about it. `written`: they can be written to on LinkedIn or by text, in the box above. */
function NoAddress({ contactId, name, accountId, mayFillEmail, onFound, title = "Email", written = false, deal, reaching }: Pick<React.ComponentProps<typeof ComposeEmailEnabled>, "contactId" | "name" | "accountId" | "mayFillEmail" | "onFound" | "title" | "deal" | "reaching"> & { written?: boolean }) {
  const canLookUp = useCapability("email.find") === true;
  const own = useReach(contactId, 0, !reaching), { reach, look, failed, read } = reaching ?? own;
  const { busy, save } = useSaveAddress(contactId, onFound);
  return (
    <section {...(written ? {} : { ref: arrive, id: ANSWER_HASH.slice(1) })} className="border border-border bg-card p-4 text-sm" data-testid="compose-email-no-address">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <p className="text-muted-foreground">
        {written ? "No email address yet." : <>{name} has no email address yet, so you can&apos;t write to them.</>} {reach?.alone ? "They are on your workspace’s do-not-contact list." : !mayFillEmail ? "Ask someone who can edit this person to add one."
          : canLookUp && !accountId ? "Add their company under Companies so Canon can look it up." : null}
      </p>
      {reach && <div className="mt-3 space-y-3 empty:hidden">
        <CallWays name={name} reach={reach} />
        {/* What it finds goes on their record, which a deal's box doesn't show. */}
        {!deal && <LookForWays contactId={contactId} name={name} reach={reach} look={look} onFound={onFound} />}
      </div>}
      {failed && <p role="alert" className="mt-3">Couldn’t read how else to reach {name}. <button type="button" className={btn} onClick={read}>Try again</button></p>}
      {mayFillEmail && <div className="mt-3 space-y-3">
        {canLookUp && accountId && <FindContactInfo kind="email" accountId={accountId} contactId={contactId} name={name} className="py-1.5" onFound={onFound} />}
        <TypeAddress contactId={contactId} busy={busy} save={save} />
      </div>}
      {accountId && <div className="mt-3"><BuyersAtAccounts ids={[accountId]} label="Find buyers at their company" /></div>}
    </section>
  );
}

/**
 * Write one email to the contact and send it from one of the user's linked mailboxes (emailActions.sendToContact), or
 * save it to that mailbox's drafts to finish there (emailActions.draftToContact), as the page offers each. A sent email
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
  /** Or on this one, which they said never went. */
  restored?: Restored;
  /** The call or meeting they came from to write about. */
  about?: string;
  /** The lost deal they came from to go back about. */
  lost?: string;
  /** A message to them went, or they say it did. */
  onSent?: () => void;
  /** Goes up each time someone asks on this page to write to them. */
  asked?: number;
  /** How to reach them without an address, where the page read it already. */
  reaching?: Reaching;
}) {
  const { contactId, name, accountId, email, onFound, actions, ctx, title = "Email", reply: waiting, enquiry, deal, start, restored, about, lost, asked = 0, onSent } = props;
  const mine = useQuery(api.emailAccounts.mine);
  const { busy: sending, run, session } = useViewerTask();
  // Drawn only after hydration (IntegrationGate), so the first render may read the address bar.
  const { returned, why } = useMailboxReturn();
  // The message box is open for someone sent here to write, or on a reply that waits, until the person closes the box or it is sent.
  const waits = waiting?.class === "unsubscribe" ? undefined : waiting;
  /** The thread they chose to go on with, instead of the reply that waits or a new email. */
  const [picked, setPicked] = useState<ThreadToAnswer | null>(null);
  const reply = picked ? undefined : waits;
  const [unanswered, readLast] = useLastEmail(contactId);
  const [opened, setOpen] = useState<boolean | null>(returned !== null ? true : null);
  const open = Boolean(deal) || (opened ?? (Boolean(waits ?? enquiry ?? start ?? restored) || arrived() || movedOn(unanswered, email)));
  const [seen, setSeen] = useState(asked);
  if (asked !== seen) { setSeen(asked); setOpen(true); }
  const [from, setFrom] = useState<Id<"emailAccounts"> | "">("");
  const [typed, setSubject] = useState<string | null>(restored?.subject ?? subjectOf(start));
  const last = picked || reply || enquiry ? null : unanswered;
  const subject = typed ?? (picked ? answerSubject(picked.subject) : firstSubject(reply, enquiry, last) || start?.subject || "");
  const [typedBody, setBody] = useState<string | null>((restored ?? start)?.body ?? null);
  const accounts = mine?.accounts.filter((a) => a.status === "ok") ?? [];
  const sender = accounts.find((a) => a._id === from) ?? accounts.find((a) => a._id === picked?.accountId) ?? accounts.find((a) => a.address === reply?.inbox) ?? accounts.find((a) => a._id === last?.sent?.accountId) ?? accounts[0];
  const again = last && movedOn(last, email) ? unsigned(last.body, sender?.signature) : "";
  const body = typedBody ?? again;
  const [failedAddress, readAddress] = useFailedAddress(contactId, email);
  const [signing, setSigning] = useState(false);
  const times = useOfferTimes({ contactId, name, body, edit: (change) => setBody((was) => change(was ?? again)), className: btn, disabled: sending });
  const copies = useCopies(deal, open && sender && email ? reply : undefined, name, restored, picked ? { key: threadKey(picked), answer: picked.answer, theirs: picked.theirs } : undefined), { theirs, cc } = copies;
  const { mine: viewer } = useViewerSnapshot();
  const [threads, readThreads] = useEmailThreads(contactId, open && Boolean(sender && email) && !deal && !viewer.preview);
  const writing = useRef<HTMLTextAreaElement>(null);
  function pick(thread: ThreadToAnswer | null) {
    setPicked(thread);
    // The subject and the mailbox are the thread's. What they wrote stays.
    setSubject(null);
    setFrom("");
    if (thread) writing.current?.focus();
  }
  const ownFiles = useEmailFiles({ contactId }, restored?.files), files = deal?.files ?? ownFiles;
  const drafted = useEmailDraft({ contactId, dealId: deal?.id ?? lost, about, answers: picked ? picked.theirs?.at ?? null : reply?.receivedAt ?? null, thread: picked ? { subject: picked.subject, inbox: picked.address } : undefined, shown: theirs.shown, written: Boolean(typedBody?.trim()), className: btn, disabled: sending || theirs.opening, onDraft: (made) => { if (!picked) setSubject(made.subject); setBody(times.redrafted(made.body)); } });
  if (drafted.stale) { drafted.clear(); times.clear(); setSubject(null); setBody(""); }
  /** Whether they write from their own mail program: as they chose here, else when a message is written for them to read, else as they did last time. */
  const [ownMail, setOwnMail] = useState<boolean | null>(null);

  if (!mine?.configured || !actions.some((a) => a.runs === "kernel.sendEmail" || a.runs === "kernel.saveGmailDraft")) return null;
  if (!email) return ctx.deleted ? null : <NoAddress {...props} />;
  if (failedAddress) return <FailedAddressBox ref={arrive} id={ANSWER_HASH.slice(1)} title={title} contactId={contactId} name={name} failed={failedAddress} onDeal={Boolean(deal)} onFixed={onFound} onWorks={() => { readAddress(); readLast(); }} />;
  const held = files.held ?? deal?.held ?? theirs.held ?? copies.held ?? blanks(start, subject, body);
  const offers = offered(actions, "composeEmail", ["kernel.saveGmailDraft", "kernel.sendEmail"], { ...ctx, "gmail.linked": Boolean(sender) }, {}, "contact");
  if (!offers.length) return null;
  // A mailbox that stopped can't send until it is linked again, or until an admin acts (`fix`).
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

  if (!sender && returned !== "connected" && (ownMail ?? (!why && (start ? true : last?.own)))) return <HandOff {...props} onLink={() => setOwnMail(false)} />;

  // As the server decides it (convex/lib/unanswered.ts threadOf).
  const sameThread = picked ? sender?._id === picked.accountId && keepsThread(picked.subject, subject) : reply ? answersInThread(reply, sender, subject) : Boolean(last?.sent && sender?._id === last.sent.accountId && last.to === email.trim().toLowerCase() && [last.subject, answerSubject(last.subject)].includes(subject.trim()));

  const calendarFrom = sender && calendarSignInOf(sender);
  function submit(asDraft = false) {
    if (!sender) return;
    const args = { accountId: sender._id, contactId, subject, body: signed(body, sender.signature), ...withArgs(deal, cc, files), ...(last?.sent ? { after: last.sent.id } : {}), reply: picked ? (sameThread ? picked.continues : null) : reply?.ids[0] ?? null, ...times.offer };
    void run((client): Promise<{ threaded: boolean }> => asDraft ? client.action(api.emailActions.draftToContact, args) : client.action(api.emailActions.sendToContact, args), ({ threaded }) => {
      const asNew = sameThread && !threaded ? ` as a new email, because your mailbox couldn’t find ${picked ? "the one you picked" : reply ? "theirs" : "the earlier one"}` : "";
      void viewerToast(session).success(asDraft ? `Saved to ${sender.address} drafts${asNew}. Send it from ${mailProgram(sender.provider)}, and it goes on ${deal ? `${name}’s timeline, without its files and not on this deal. To have it here, send it from this box.` : files.ids.length ? "the timeline here, without its files. To have those here too, send it from this box." : "the timeline here."}` : `Sent to ${email}${!deal && cc.length ? `, with ${cc.join(", ")} in copy,` : ""} from ${sender.address}${asNew}. When they reply, Canon tells you on Home. If they don’t, ${start && !deal ? "your planned follow-ups go on" : `Home brings them up in ${SILENT_DAYS} days`}.`);
      setPicked(null);
      setSubject(null);
      setBody("");
      drafted.clear();
      times.clear();
      copies.out();
      ownFiles.clear();
      setOpen(false);
      readLast();
      readThreads();
      if (asDraft) deal?.onDrafted();
      else { deal?.onSent(subject.trim()); onSent?.(); }
    }, (cause) => {
      // It may be one the mailbox didn't confirm, which the page then asks about.
      announceDealEmail(session);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }

  return (
    <section ref={arrive} id={ANSWER_HASH.slice(1)} className="border border-border bg-card p-4" data-testid="compose-email">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      {!sender ? (
        <div className="space-y-3 text-sm text-muted-foreground">
          <NotLinked why={why} />
          <p aria-live="polite">
            {returned === "connected" ? <>Waiting for your mailbox to be confirmed. The message box opens here by itself, usually within a minute. If it doesn&apos;t, link it again, and sign in with your whole email address.</>
              : stopped ? <>{stopped.address} can&apos;t send right now. {stopped.statusReason}{!stopped.fix && ` Link it again to write to ${email}.`}</>
                : <>To write to {email}, link the mailbox you send from. {mine.link === "hosted" ? "You come back here after signing in, and nothing" : "Nothing"} is sent{mine.link === "hosted" ? "" : ` to ${name}`} until you press Send.</>}
          </p>
          {!stopped?.fix ? <LinkMailbox contactId={contactId} dealId={deal?.id} again={stopped?.own ? stopped : undefined} />
            : stopped.fix === "app" && <Link href="/dashboard/integrations/gmail" className="block underline underline-offset-2">Enter a new secret</Link>}
          {returned !== "connected" && <button type="button" className={btn} onClick={() => setOwnMail(true)} data-testid="compose-email-own"><Mail className="h-3.5 w-3.5" /> Use my own mail program instead</button>}
        </div>
      ) : <>
        {returned === "connected" && calendarFrom && <OfferCalendar provider={calendarFrom} address={sender.address} />}
        {!deal && !viewer.preview && <div className="mb-4"><EmailThreadList name={name} read={threads} again={readThreads} picked={picked} onPick={pick} disabled={sending || drafted.drafting} /></div>}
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
            {copies.rows}
          </div>
          {theirs.email}
          {picked && <p className="break-words text-xs text-muted-foreground" data-testid="answer-thread">{sameThread ? "Your answer goes out in the thread you picked." : `Your answer goes out as a new email, not in the thread you picked. The same thread needs ${picked.address} and its subject.`}</p>}
          {reply && !theirs.opening && <AnswerThread reply={reply} joins={sameThread} found={theirs.found} />}
          {!deal && <CustomerNote accountId={accountId} />}
          {!picked && !reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
          {last && <EarlierEmail last={last} email={email} onCameBack={() => { readAddress(); readLast(); }} onUse={(last.failed || last.returned) && last.body && !body.trim() ? () => setBody(unsigned(last.body, sender.signature)) : undefined}>
            {last.failed ? `This one goes to ${email}.`
              : sameThread ? "What you write now goes out in the same email thread." : `What you write now goes out as a new email, not in the same thread. ${last.sent ? "The same thread needs the same mailbox, address and subject." : "Canon can only continue a thread it sent the last email in."}`}
          </EarlierEmail>}
          <LastNote contactId={contactId} dealId={deal?.id ?? lost} about={about} />
          <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} readOnly={drafted.drafting} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
          <textarea ref={writing} className={`${input} min-h-40`} placeholder="Message" value={body} maxLength={BODY_MAX} readOnly={drafted.drafting} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
          {times.panel}
          {drafted.connect}
          {drafted.note}
          <EmailSignature key={sender._id} account={sender} editing={signing} onEditing={setSigning} />
          {files.draw(false)}
          {signing ? <p className="text-xs text-muted-foreground">Save or cancel your signature before you send.</p> : held && <p className="text-xs text-muted-foreground">{held}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{sender.sentLastDay} of {mine.dailyCap} sent from {sender.address} in the last 24 hours</span>
            <div className="flex flex-wrap gap-2">
              {!deal && <button type="button" className={btn} onClick={() => setOpen(false)} disabled={sending}>Cancel</button>}
              {times.button}
              {drafted.button}
              {offers.map((o) => o.action.runs === "kernel.saveGmailDraft" ? (
                <button key={o.action.id} type="button" className={btn} disabled={sending || signing || drafted.drafting || Boolean(held) || o.disabled || !subject.trim() || !body.trim()} onClick={() => void submit(true)} data-testid="compose-email-draft">
                  <FileText className="h-3.5 w-3.5" /> {sender.provider === "google" ? o.label : "Save to drafts"}
                </button>
              ) : (
                <button key={o.action.id} type="submit" className={btn} disabled={sending || signing || drafted.drafting || Boolean(held) || o.disabled || !subject.trim() || !body.trim()} data-testid="compose-email-send">
                  {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} {o.label}
                </button>
              ))}
            </div>
          </div>
        </form>
      </>}
    </section>
  );
}

/**
 * Where the deployment can't link a mailbox, or the member would rather not: write the email here, by hand or drafted on the member's own AI plan, then
 * copy it or open it in their own mail program. Canon doesn't send it or see it go, so they say themselves that they did
 * (convex/unanswered.ts recordSent). `hand`: it is no email but a LinkedIn message or an invitation's note, which they
 * paste there themselves, or a text or WhatsApp message, which goes from their own phone.
 */
type Hand = { way: "linkedin"; profile: string } | { way: "text"; /** The number on their record. */ phone: string; /** It in full, null while nothing says its country. */ to: string | null; /** The country someone chose for it here, "" for none. */ country: string; /** With that country it is on the do-not-contact list. */ listed: boolean; onCountry: (country: string) => void; /** Whether the viewer may write it on the record. */ mayFill: boolean };
const HAND = {
  linkedin: { where: "LinkedIn", under: "What you write now goes under it in the same LinkedIn conversation." },
  text: { where: "your phone", under: "What you write now goes under it in the same conversation on your phone." },
} as const;
function HandOff({ contactId, name, accountId, email, mayFillEmail, onFound, actions, ctx, title = "Email", reply: waiting, enquiry: asked, deal, start, restored: again0, about, lost, onSent, onLink, hand, barred, onClose }: React.ComponentProps<typeof ComposeEmailEnabled> & {
  /** Back to linking a mailbox, where one can be linked. */ onLink?: () => void;
  hand?: Hand; onClose?: () => void;
}) {
  const { busy, run, session } = useViewerTask();
  const reply = hand || waiting?.class === "unsubscribe" ? undefined : waiting;
  const enquiry = hand ? undefined : asked, restored = hand ? undefined : again0;
  const [unanswered, readLast] = useLastEmail(contactId, hand?.way ?? "email");
  const last = reply || enquiry ? null : unanswered;
  const [typed, setSubject] = useState<string | null>(restored?.subject ?? subjectOf(start));
  const subject = hand ? "" : typed ?? (firstSubject(reply, enquiry, last) || start?.subject || "");
  const [typedBody, setBody] = useState<string | null>((restored ?? start)?.body ?? null);
  const again = last && movedOn(last, email) ? last.body : "";
  const body = typedBody ?? again;
  const copies = useCopies(deal, !hand && email ? reply : undefined, name, restored), { theirs, cc } = copies;
  const ownFiles = useEmailFiles({ contactId }, restored?.files), files = deal?.files ?? ownFiles;
  const why = files.held ?? deal?.held ?? theirs.held ?? copies.held ?? blanks(start, subject, body);
  const [failedAddress, readAddress] = useFailedAddress(contactId, hand ? null : email);
  const number = hand?.way === "text" ? hand.to : null;
  // The page follows the save by itself. Its own reload would take the message being written.
  const { busy: keeping, save: keepNumber } = useSaveAddress(contactId, () => viewerToast(session).success("Saved"), "phone");
  /** The message as it last left this page, so it may have been sent. */
  const [handed, setHanded] = useState<{ contactId: string; to?: string; subject: string; body: string; cc: string[]; times: ReturnType<typeof useOfferTimes>["offer"] } | null>(null);
  const written = Boolean(body.trim());
  // A send from Canon refuses these; one from their own mail program goes past it.
  const inCopy = useQuery(api.suppressions.barredCopies, !hand && cc.length ? { addresses: cc } : "skip");
  const times = useOfferTimes({ contactId, name, body, edit: (change) => setBody((was) => change(was ?? again)), className: btn, disabled: busy });
  const drafted = useEmailDraft({ contactId, dealId: deal?.id ?? lost, about, ...(hand && { channel: hand.way }), answers: reply?.receivedAt ?? null, shown: theirs.shown, written, className: btn, disabled: busy || theirs.opening, onDraft: (made) => { setSubject(made.subject); setBody(times.redrafted(made.body)); } });
  if (drafted.stale) { drafted.clear(); times.clear(); setSubject(null); setBody(""); }

  if (ctx.deleted || !actions.some((a) => a.runs === "kernel.sendEmail")) return null;
  if (failedAddress) return <FailedAddressBox ref={arrive} id={ANSWER_HASH.slice(1)} title={title} contactId={contactId} name={name} failed={failedAddress} onDeal={Boolean(deal)} onFixed={onFound} onWorks={() => { readAddress(); readLast(); }} />;
  const mailto = email && !hand ? contactHref("emails", email) : null;
  const held = Boolean(why) || barred || Boolean(!hand && cc.length && inCopy?.length !== 0);
  const done = () => { setHanded({ contactId, ...(email && !hand ? { to: email } : {}), subject, body, cc, times: times.offer }); if (!hand) void session.run((client) => client.mutation(api.onboarding.emailHandedOff, {}), () => undefined, () => undefined); };

  function copy() {
    const heads = [subject.trim() && `Subject: ${subject.trim()}`, !hand && cc.length > 0 && `Cc: ${cc.join(", ")}`].filter(Boolean).join("\n");
    const text = heads ? `${heads}\n\n${body.trim()}` : body.trim();
    void run((client) => client.step(() => copyText(text, { success: null, failure: null })), (ok) => {
      if (!ok) { void viewerToast(session).error("Couldn't copy. Select the text and copy it by hand."); return; }
      void viewerToast(session).success("Copied");
      done();
    });
  }

  function sent(message: NonNullable<typeof handed>, app?: TextApp) {
    void run((client) => client.action(api.unanswered.recordSent, hand ? { contactId, channel: hand.way, ...(app && { app }), body: message.body, ...message.times }
      : { contactId, ...(message.to ? { to: message.to } : {}), subject: message.subject, body: message.body, ...withArgs(deal, message.cc, files), ...message.times }), () => {
      void viewerToast(session).success(hand ? `On ${name}’s timeline. Home asks you in ${SILENT_DAYS} days whether they answered.` : `On ${name}’s timeline. Canon can’t see a reply to it, ${start && !deal ? "so choose They answered when they do, and their follow-ups stop" : `so Home asks you in ${SILENT_DAYS} days`}.`);
      setHanded(null);
      setSubject(null);
      setBody("");
      drafted.clear();
      times.clear();
      copies.out();
      ownFiles.clear();
      readLast();
      deal?.onSent(message.subject.trim());
      onSent?.();
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  }

  return (
    <section ref={hand ? arriveOn(WRITE_HASH[hand.way], !onClose) : arrive} id={WRITE_HASH[hand?.way ?? "email"].slice(1)} className="scroll-mt-20 border border-border bg-card p-4" data-testid={hand ? `write-${hand.way}` : "compose-email-handoff"}>
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {hand?.way === "linkedin" ? <>Write to {name} here, then paste it on LinkedIn and send it yourself. Canon sends nothing there.</>
            : hand ? <>Write to {name} on <span className="whitespace-nowrap tabular-nums">{number ?? hand.phone}</span> here, then send it from your own phone, as a text or on WhatsApp. Canon sends nothing. No messages app on this device? Copy it.</>
            : mailto ? <>Write to {email} here, then send it from your own mail program.</>
            : <>{name} has no email address yet. {mayFillEmail ? "Type it in Details if you know it." : "Ask someone who can edit this person to add one."} You can still write the message and copy it.</>}
        </p>
        {hand?.way === "text" && (!hand.to || hand.country) && <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="text-country">
          <span className="basis-full">Which country is {hand.phone} in? It isn’t written with one, and the wrong one would open someone else’s chat.</span>
          <SelectField aria-label={`Country of ${hand.phone}`} placeholder="Choose the country" value={hand.country} onValueChange={hand.onCountry} options={TEXT_COUNTRIES.map((c) => ({ value: c.code, label: `${c.name} (+${c.dial})` }))} />
          {number && hand.mayFill && <button type="button" className={btn} disabled={keeping} onClick={() => keepNumber(number)}>Save {number} on their record</button>}
          <span className="basis-full text-xs text-muted-foreground">{hand.listed ? `That number is on your workspace’s do-not-contact list, so don’t text ${name} there.` : hand.country && !number && !barred ? "That doesn’t read as a mobile number there. Check it in Details." : !number && "Not in the list? Write the number with + and its country code in Details. You can copy the message either way."}</span>
        </div>}
        {drafted.connect}
        <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-sm empty:hidden">{copies.rows}</div>
        {theirs.email}
        {!deal && <CustomerNote accountId={accountId} />}
        {!reply && enquiry && <div className="py-1 text-sm"><Words said={enquiry} /></div>}
        {last && <EarlierEmail last={last} email={email} onCameBack={() => { readAddress(); readLast(); }}>{hand ? HAND[hand.way].under : last.failed && email ? `This one goes to ${email}.` : "To keep one thread, answer your own email in your mail program and paste this message there."}</EarlierEmail>}
        <LastNote contactId={contactId} dealId={deal?.id ?? lost} about={about} />
        {!hand && <input className={input} placeholder="Subject" value={subject} maxLength={SUBJECT_MAX} readOnly={drafted.drafting} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />}
        <textarea className={`${input} ${hand?.way === "text" ? "min-h-24" : "min-h-40"}`} placeholder="Message" value={body} maxLength={BODY_MAX} readOnly={drafted.drafting} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
        {times.panel}
        {hand?.way === "linkedin" && <p className="text-xs text-muted-foreground" data-testid="linkedin-length">
          {body.trim().length} characters. A note with an invitation holds {noteLimit("premium")}, or {noteLimit("free")} on a free LinkedIn account. A message to someone you are connected with can be longer.
        </p>}
        {!hand && files.draw(true)}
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
          {hand?.way === "linkedin" && !barred && <a className={btn} href={hand.profile} target="_blank" rel="noopener noreferrer" onClick={() => { if (written) done(); }}>
            <ExternalLink className="h-3.5 w-3.5" /> Open their profile
          </a>}
          {number && written && !drafted.drafting && !held && TEXT_APPS.map((app) => (
            <a key={app} className={btn} href={textHref(app, number, body.trim())} {...(app === "whatsapp" && { target: "_blank", rel: "noopener noreferrer" })} onClick={done} data-testid={`text-open-${app}`}>
              <MessageSquare className="h-3.5 w-3.5" /> {app === "whatsapp" ? "Open in WhatsApp" : "Open in your messages app"}
            </a>
          ))}
          {mailto && written && !drafted.drafting && !held && (
            <a className={btn} href={`${mailto}?${cc.length ? `cc=${cc.map(encodeURIComponent).join(",")}&` : ""}subject=${encodeURIComponent(subject.trim())}&body=${encodeURIComponent(body.trim().replace(/\n/g, "\r\n"))}`} onClick={done}>
              <Mail className="h-3.5 w-3.5" /> Open in your mail program
            </a>
          )}
        </div>
        {/* Written to someone else since: the question comes back with them. */}
        {handed?.contactId === contactId && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-sm">
          <p>Did you send it? Canon can’t see {hand ? HAND[hand.way].where : "your mail program"}.{(handed.subject !== subject || handed.body !== body) && " It keeps the message as you last copied or opened it."}</p>
          {hand?.way === "text" ? <WhichApp words={{ sms: "I sent it as a text", whatsapp: "I sent it on WhatsApp" }} disabled={busy || held} onPick={(app) => sent(handed, app)} />
            : <button type="button" className={btn} disabled={busy || held} onClick={() => sent(handed)} data-testid="compose-email-own-sent"><Check className="h-3.5 w-3.5" /> I sent it</button>}
        </div>}
        {hand?.way === "text" && <TheyTexted contactId={contactId} name={name} onSaved={readLast} />}
      </div>
    </section>
  );
}

function WhichApp({ words, disabled, onPick }: { words: Record<TextApp, string>; disabled: boolean; onPick: (app: TextApp) => void }) {
  return <div className="flex flex-wrap gap-2">{TEXT_APPS.map((app) => <button key={app} type="button" className={btn} disabled={disabled} onClick={() => onPick(app)} data-testid={`text-by-${app}`}><Check className="h-3.5 w-3.5" /> {words[app]}</button>)}</div>;
}

/** They wrote from their phone, first or in answer: the caller writes down what they said (convex/unanswered.ts recordReceived). */
function TheyTexted({ contactId, name, onSaved }: { contactId: string; name: string; onSaved: () => void }) {
  const { busy, run, session } = useViewerTask();
  const [said, setSaid] = useState<string | null>(null);
  if (said === null) return <div className="border-t border-border pt-2"><button type="button" className="text-xs text-muted-foreground underline underline-offset-2" onClick={() => setSaid("")}>They wrote to you? Write down what they said</button></div>;
  const save = (app: TextApp) => void run((client) => client.action(api.unanswered.recordReceived, { contactId, app, body: said }), () => {
    void viewerToast(session).success(`On ${name}’s timeline, as told by you.`);
    setSaid(null);
    onSaved();
  }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  return (
    <div className="space-y-2 border-t border-border pt-2" data-testid="they-texted">
      <textarea className={`${input} min-h-20`} aria-label={`What ${name} wrote`} placeholder={`What ${name} wrote`} value={said} maxLength={BODY_MAX} onChange={(e) => setSaid(e.target.value)} />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={btn} disabled={busy} onClick={() => setSaid(null)}>Cancel</button>
        <WhichApp words={{ sms: `They wrote a ${TEXT_APP_LABEL.sms.toLowerCase()}`, whatsapp: `They wrote on ${TEXT_APP_LABEL.whatsapp}` }} disabled={busy || !said.trim()} onPick={save} />
      </div>
    </div>
  );
}

/** As `arrive`, for the box of another way: Answer lands there too when it is the first one. */
const arriveOn = (hash: string, alone: boolean) => (box: HTMLElement | null) => {
  if (box && (window.location.hash === hash || (alone && arrived()))) box.scrollIntoView({ block: "center" });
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
    <HandOff {...props} start={undefined} title="LinkedIn" hand={{ way: "linkedin", profile }} barred={may !== "open"} onClose={email ? () => setOpen(false) : undefined} />
  </>;
}

/** Whether the text box has something to offer. */
const texts = (way: TextWay | "failed" | null) => way !== null && way !== "failed" && (way.may === "open" || way.may === "person") && (!way.problem || way.problem === "country");
const NOT_TO_TEXT = {
  line: "That number takes calls only, or rings at a desk, so there is nothing to text. Add their mobile number in Details.",
  company: "The number on their record is their company’s own, so a text there would not reach them. Add their mobile number in Details.",
} as const;

/**
 * Write a text or a WhatsApp message to the person, which goes from the member's own phone. As on LinkedIn, `first`: they
 * can't be written to another way, so the box is open. A number that is nobody's to text is mentioned only to someone who came here to do it.
 */
function WriteText({ way: now, check, first, phone, mayFillPhone, country, onCountry, ...props }: React.ComponentProps<typeof ComposeEmailEnabled> & { way: TextWay | "failed" | null; check: () => void; first: boolean; phone: string; mayFillPhone: boolean; country: string; onCountry: (country: string) => void }) {
  const { name, asked = 0 } = props;
  // Asked again after an edit: the message being written stays, and waits for the answer.
  const [known, setKnown] = useState(now);
  if (now !== null && now !== known) setKnown(now);
  const way = now ?? known;
  const [opened, setOpen] = useState<boolean | null>(null);
  const [seen, setSeen] = useState(asked);
  if (asked !== seen) { setSeen(asked); setOpen(true); }
  const hydrated = useHydrated();
  if (!hydrated || way === null) return null;
  const sentHere = opened ?? window.location.hash === TEXT_HASH;
  const say = (words: ReactNode) => sentHere ? <section ref={arriveOn(TEXT_HASH, false)} id={TEXT_HASH.slice(1)} className="border border-border bg-card p-4 text-sm" data-testid="write-text-not">
    <h2 className="mb-2 text-xs font-medium text-muted-foreground">Text or WhatsApp</h2>
    {words}
  </section> : null;
  if (way === "failed") return say(<div role="alert" className="flex flex-wrap items-center gap-2">Couldn’t check whether {name} may be texted. <button type="button" className={btn} onClick={check}>Try again</button></div>);
  // Barred for the country chosen here, which may be the wrong one: the box stays, with the message and the choice.
  const listed = way.may === "barred" && country !== "";
  if (way.may === "barred" && !listed) return say(<p>{name} is on your workspace’s do-not-contact list, so don’t text them.</p>);
  if (!listed && !texts(way)) return way.problem === "line" || way.problem === "company" ? say(<p>{NOT_TO_TEXT[way.problem]}</p>) : null;
  if (!first && !sentHere) return (
    <section className="border border-border bg-card p-4">
      <button type="button" className={btn} onClick={() => setOpen(true)} data-testid="write-text-open"><MessageSquare className="h-3.5 w-3.5" /> Text or WhatsApp</button>
    </section>
  );
  return <HandOff {...props} start={undefined} title="Text or WhatsApp" hand={{ way: "text", phone, to: way.to, country, onCountry, listed, mayFill: mayFillPhone }} barred={now === null || listed} onClose={first ? undefined : () => setOpen(false)} />;
}

/** Whether the page's message section offers to write to them. */
const writable = (actions: readonly PageAction[], ctx: Context) => !ctx.deleted && actions.some((a) => a.runs === "kernel.sendEmail");
/** The profile it offers to write to, null where it doesn't. */
function writableProfile(linkedinUrl: string | null | undefined, actions: readonly PageAction[], ctx: Context): string | null {
  const slug = writable(actions, ctx) ? publicIdentifierOf(linkedinUrl) : null;
  return slug && `https://www.linkedin.com/in/${encodeURIComponent(slug)}`;
}

/** At the top of the page of someone with no address: the best way to reach them. The boxes themselves are under the details, far down on a phone. */
export function WriteLead({ contactId, name, linkedinUrl, phone, version, actions, ctx, reach }: { contactId: string; name: string; linkedinUrl: string | null; phone: string | null; version: number; actions: readonly PageAction[]; ctx: Context; reach: Reaching["reach"] }) {
  const profile = writableProfile(linkedinUrl, actions, ctx);
  const [may] = useMayWrite(contactId, profile, version);
  const [text] = useTextWay(contactId, writable(actions, ctx) ? phone : null, version);
  const onLinkedin = profile !== null && may !== null && may !== "barred", byText = texts(text);
  const boxed = writable(actions, ctx);
  if (!onLinkedin && !byText) {
    const { next } = reach ?? {};
    if (!reach || !next || next === "email" || next === "linkedin" || next === "text") return null;
    const calls = next === "phone" ? reach.phone : next === "office" ? reach.office!.number : null;
    if (!calls && !boxed) return null;
    return (
      <div className="mb-6 flex flex-wrap items-center gap-3 border border-border bg-card p-4 text-sm" data-testid="reach-lead">
        <p className="min-w-0 flex-1 basis-64">{next === "phone" ? <>No email address for {name} yet, but you can call them.</> : next === "office" ? <>No way to reach {name} directly yet, but you can call {reach.office!.company} and ask for them.</>
          : reach.office ? <>No email address for {name} yet. Canon can look for one, or you can call {reach.office.company} and ask for them.</> : <>Canon {reach.last?.state === "done" && "looked and "}has no way to reach {name} yet.</>}</p>
        {calls ? <PhoneLink number={calls} className="view-action view-action-primary no-underline" /> : <a className="view-action view-action-primary" href={ANSWER_HASH}>{nextWayLabel(next, name)}</a>}
        {calls && boxed && reach.look && <a className="underline underline-offset-2" href={ANSWER_HASH}>Look for another way</a>}
      </div>
    );
  }
  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 border border-border bg-card p-4 text-sm">
      <p className="min-w-0 flex-1 basis-64">No email address for {name} yet, but you can {[onLinkedin && "write to them on LinkedIn", byText && "text them from your own phone", !onLinkedin && reach?.phone && "call them"].filter(Boolean).join(" or ")}.</p>
      {onLinkedin && <a className="view-action view-action-primary" href={LINKEDIN_HASH}>Write on LinkedIn</a>}
      {!onLinkedin && reach?.phone && <PhoneLink number={reach.phone} className="view-action view-action-primary no-underline" />}
      {byText && <a className={`view-action ${onLinkedin || reach?.phone ? "" : "view-action-primary"}`} href={TEXT_HASH}>Text or WhatsApp</a>}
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

/** Everything a person can be written to with from their page: by email, and by hand on LinkedIn or from the member's phone, when their profile or number is on record. */
export function ComposeEmail({ linkedinUrl, phone = null, mayFillPhone = false, version = 0, noEmail, ...given }: React.ComponentProps<typeof ComposeEmailEnabled> & { linkedinUrl?: string | null; phone?: string | null; mayFillPhone?: boolean; version?: number; /** Their role hides addresses, so nothing is said about one. */ noEmail?: boolean }) {
  const { contactId, deal, onSent } = given;
  const [asked, on, wrote] = useAskedToWrite((to) => !deal && !to.text && to.contactId === contactId, { contactId });
  const [askedText, onText, texted] = useAskedToWrite((to) => !deal && Boolean(to.text) && to.contactId === contactId, { contactId, box: () => document.getElementById(TEXT_HASH.slice(1)) });
  const props = { ...given, asked, about: deal ? given.about : on.about, lost: on.lost, onSent: () => { wrote(); onSent?.(); } };
  const profile = writableProfile(linkedinUrl, props.actions, props.ctx);
  const linkedin = profile && <WriteOnLinkedin {...props} onSent={wrote} profile={profile} version={version} />;
  // Said of this number only: another one written in Details may be anywhere.
  const [chosen, setChosen] = useState({ phone, country: "" });
  const country = chosen.phone === phone ? chosen.country : "";
  const [way, check] = useTextWay(contactId, writable(props.actions, props.ctx) ? phone : null, version, country);
  // Until it is known, nothing says that they can't be written to.
  const maybe = phone !== null && way === null && writable(props.actions, props.ctx);
  const text = phone !== null && <WriteText {...props} asked={askedText} about={deal ? given.about : onText.about} lost={onText.lost} onSent={texted} way={way} check={check} first={!props.email && !linkedin} phone={phone} mayFillPhone={mayFillPhone} country={country} onCountry={(country) => setChosen({ phone, country })} />;
  if (noEmail) return <div className="space-y-3">{linkedin}{text}</div>;
  if (props.email) return <div className="space-y-3"><EmailBox {...props} version={version} />{linkedin}{text}</div>;
  return <div className="space-y-3">{linkedin}{text}{linkedin || maybe || country || texts(way) ? <NoAddress {...props} written /> : <EmailBox {...props} version={version} />}</div>;
}
