"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Mail, Phone, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Enquiry } from "../../../convex/enquiries";
import { answerSubject } from "../../../convex/lib/email/replies";
import { ConvertLeadDialog } from "@/components/records/convert-lead";
import { PhoneLink } from "@/components/records/fields";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useObjectLabels } from "@/components/records/object-labels";
import { EmailSwitch } from "@/components/shell/email-switch";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { useOutboundAvailable } from "@/hooks/use-outbound-available";
import { formatRelativeTime } from "@/lib/background-activity";
import { contactHref } from "@/lib/contact-href";
import { resolveSubmission } from "@/lib/module-operations";
import { tomorrow } from "@/lib/my-tasks";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { cn } from "@/lib/utils";
import type { ViewerClient } from "@/lib/viewer-session";
import { Words } from "./email-parts";
import { LOG, OpenDeals } from "./buyer-replies";
import { ANSWER_HASH, TextThem } from "./write-to";
import { LogActivity } from "./log-activity";
import { meetingTime } from "./meeting-plan";
import { NewDeal } from "./new-deal";
import { useWaitingRows, WaitingFailed, type WaitingRows } from "./waiting-rows";

export type Enquiries = WaitingRows<Enquiry> & { more: boolean; /** Whether any wait could not be read, which a list shows as none. */ unread: boolean };
type Said = Enquiry["said"][number];

/** A lead has no company or person yet to plan a meeting with. */
const LEAD_LOG = LOG.filter((c) => c.kind !== "meeting");
/** The most of someone's words a mail link carries: mail programs drop a longer one. */
const QUOTE_MAX = 1200;

const idsOf = (row: Enquiry) => row.said.map((s) => s.live);

/** Enquiries from the workspace's website forms that wait (convex/enquiries.ts), or everything one record sent. A new one arrives by itself. */
export function useEnquiries({ contactId, leadId, dealId, submission }: { contactId?: string; leadId?: string; dealId?: string; submission?: string } = {}): Enquiries {
  const [more, setMore] = useState(false);
  const read = useCallback(async (client: ViewerClient) => {
    const out = await client.action(api.enquiries.forHome, { contactId, leadId, dealId, submission });
    setMore(out.more);
    return out;
  }, [contactId, leadId, dealId, submission]);
  const live = useOptionalQuery(api.enquiries.live, { contactId, leadId, dealId, submission });
  return { ...useWaitingRows(live, read, idsOf), more, unread: live === null };
}

/** Under Today, when the enquiry an email led here to isn't in the list. Nothing once it was: answering it takes it off. */
export function AskedEnquiry({ id, enquiries }: { id: string; enquiries: Enquiries }) {
  const listed = enquiries.rows.some((r) => r.said.some((s) => s.id === id));
  const [seen, setSeen] = useState(false);
  if (listed && !seen) setSeen(true);
  if (listed || seen || !enquiries.ready || enquiries.failed) return null;
  return (
    <p role="status" className="mb-2 border-l-2 border-primary pl-2 text-sm">
      {enquiries.unread ? "Couldn’t load the enquiry from your email. Refresh to try again." : enquiries.more ? <>The enquiry from your email isn’t among the newest ones here. <Link className="underline" href="/dashboard/m/inbound/submissions">See every one in Submissions</Link></>
        : "The enquiry from your email doesn’t wait here. Someone answered it or set it aside, or it came to another of your workspaces."}
    </p>
  );
}

/** For whoever came by such an email: the bell, which has this choice too, is gone while nothing is unread. */
export function EnquiryEmailSwitch() {
  const available = useOutboundAvailable();
  const choice = useOptionalQuery(api.enquiryEmail.emailChoice, available ? {} : "skip");
  return choice ? <EmailSwitch choice={choice} about="when someone fills in the website form" className="mt-2" label="Email me when someone fills in the website form" often="" /> : null;
}

/** `dealId`: the deal whose page this is, which a row need not link to again. */
export function EnquiryList({ enquiries, heading, dealId, className }: { enquiries: Enquiries; heading: string; dealId?: string; className?: string }) {
  const rows = enquiries.rows;
  if (!rows.length && !enquiries.failed) return null;
  return (
    <section aria-label={heading} className={cn("min-w-0", className)}>
      <h2 className="text-sm font-medium">{heading}</h2>
      {rows.some((r) => r.ids.length) && <p className="mb-2 mt-1 text-xs text-muted-foreground">On Home until someone here emails them, or marks it answered or set aside.</p>}
      <WaitingFailed waiting={enquiries} what="who wrote" />
      {rows.length > 0 && <ul className="mt-2 divide-y divide-border border border-border">
        {rows.map((row) => <EnquiryRow key={row.contactId ?? row.leadId ?? row.submission} row={row} dealId={dealId} reload={enquiries.reload} />)}
      </ul>}
      {enquiries.more && <p className="mt-2 text-xs"><Link className="underline" href="/dashboard/m/inbound/submissions">See the rest in Submissions</Link></p>}
    </section>
  );
}

/** One person's enquiry. `place` is its number in Home's Today, and `also` what else is due about them. `asked`: the link the viewer came by leads to it. */
export function EnquiryRow({ row, dealId, reload, place, also, asked = false, onBusy }: { row: Enquiry; dealId?: string; reload: () => Promise<void>; place?: number; also?: ReactNode; asked?: boolean; onBusy?: (open: boolean) => void }) {
  const { busy, run } = useViewerTask();
  const { mine } = useViewerSnapshot();
  const { person, company, contactId, leadId, email, deals, review } = row;
  const waits = row.ids.length > 0 || review !== null;
  const others = deals.filter((d) => d.id !== dealId);
  const about = contactId ? { object: "contact", id: contactId } : leadId ? { object: "lead", id: leadId } : null;
  const close = (as: "answered" | "set_aside") => void run((client) => client.action(api.enquiries.close, { ids: row.ids, as }), () => undefined);

  const here = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!asked) return;
    here.current?.scrollIntoView({ block: "nearest" });
    here.current?.focus({ preventScroll: true });
  }, [asked]);

  return (
    <li ref={here} tabIndex={asked ? -1 : undefined} className={cn("grid gap-2 px-3 py-3 text-sm sm:gap-3", asked && "scroll-my-4 outline-2 -outline-offset-2 outline-primary", place === undefined ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "sm:grid-cols-[1.25rem_minmax(0,1fr)_auto]")}>
      {place !== undefined && <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>}
      <div className="min-w-0 space-y-2">
        <p className="break-words">
          {about ? <RecordLink {...about} className="font-medium hover:underline">{person.name}</RecordLink> : <span className="font-medium">{person.name}</span>}
          {person.title && <span className="text-muted-foreground"> · {person.title}</span>}
          {company && <span className="text-muted-foreground"> · {company.id ? <RecordLink object="account" id={company.id} className="hover:underline">{company.name}</RecordLink> : company.name}{company.customer && " (customer)"}</span>}
          {email && email !== person.name && <span className="block text-xs text-muted-foreground">{email}</span>}
        </p>
        {row.said.map((said) => (
          <div key={said.id} className="space-y-1">
            <p className="text-xs text-muted-foreground">
              Sent {formatRelativeTime(said.at)} from {said.form}{(said.state === "answered" || said.state === "set_aside") && ` · ${said.state === "answered" ? "Answered" : "Set aside"}`}
            </p>
            <Words said={said} />
          </div>
        ))}
        {others.length > 0 && <p className="text-xs text-muted-foreground"><OpenDeals deals={others} /></p>}
        {row.meetingAt !== null && <p>Meeting planned: {meetingTime(row.meetingAt)}</p>}
        {also}
        {waits && !mine.preview && (review ? <WhoIsIt review={review} busy={busy} run={run} /> : <NextSteps row={row} onDeal={dealId !== undefined} busy={busy} run={run} reload={reload} onBusy={onBusy} />)}
      </div>
      {(row.phone || waits) && <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {row.phone && <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><Phone aria-hidden className="size-3.5" /><PhoneLink number={row.phone} className="font-medium tabular-nums" /></span>}
        {row.mayText && row.contactId && <TextThem person={{ id: row.contactId, name: person.name }} />}
        {waits && !mine.preview && !review && <>
          <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`${person.name} is answered`} onClick={() => close("answered")}><Check className="size-3" /> Answered</button>
          <button type="button" className="view-action shrink-0" disabled={busy} aria-label={`Set ${person.name}'s enquiry aside`} onClick={() => close("set_aside")}><X className="size-3" /> Set aside</button>
        </>}
      </div>}
    </li>
  );
}

type Run = ReturnType<typeof useViewerTask>["run"];

function NextSteps({ row, onDeal, busy, run, reload, onBusy }: { row: Enquiry; onDeal: boolean; busy: boolean; run: Run; reload: () => Promise<void>; onBusy?: (open: boolean) => void }) {
  const router = useRouter();
  const names = useObjectLabels();
  const [adding, setAdding] = useState(false);
  const { person, company, contactId, leadId, email, deals, domain } = row;
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  const people = names("contact")?.pluralLabel ?? "People";
  const onLead = !contactId && leadId !== null;
  const addable = onLead && row.mayAdd;
  // Canon writes to people, so a lead with a work address becomes one first. Any other is answered from the viewer's own mail program.
  const joins = addable && domain !== null;
  const mailto = email && !contactId && !joins ? contactHref("emails", email) : null;
  const latest = row.said.find((s) => s.state === "waiting") ?? row.said[0];
  const quoted = latest.words.map((w) => w.value).join("\n\n").slice(0, QUOTE_MAX).split("\n").map((line) => `> ${line}`).join("\r\n");

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-start gap-2">
        {contactId && email && <Link className="view-action" href={recordHref("contact", contactId) + ANSWER_HASH}><Mail className="size-3" /> Answer</Link>}
        {joins && <button type="button" className="view-action" disabled={busy}
          onClick={() => void run((client) => client.action(api.leadConversion.convert, { leadId: leadId!, domain, ...(company ? { companyName: company.name } : {}) }),
            (made) => { router.push(recordHref("contact", made.person.id) + ANSWER_HASH); })}><Mail className="size-3" /> {busy ? "Opening…" : "Answer"}</button>}
        {mailto && <a className="view-action" href={`${mailto}?subject=${encodeURIComponent(answerSubject(latest.form))}&body=${encodeURIComponent(`\r\n\r\n${quoted}`)}`}><Mail className="size-3" /> Answer in your mail program</a>}
        {addable && <button type="button" className="view-action" onClick={() => setAdding(true)}>Add company or {deal}</button>}
        {contactId && !onDeal && (deals.length > 0
          ? <Link className="view-action" href={recordHref("deal", deals[0].id)}>Open {deal}</Link>
          : <NewDeal person={{ id: contactId, name: person.name }} company={company?.id ? { id: company.id, name: company.name } : null} onCreated={() => void reload()} />)}
        {(contactId || leadId) && <LogActivity
          targets={contactId ? [{ object: "contact", id: contactId }, ...(company?.id ? [{ object: "account", id: company.id }] : [])] : [{ object: "lead", id: leadId! }]}
          onBusy={onBusy} composer={{ draftKey: `enquiry:${contactId ?? leadId}`, controls: contactId ? LOG : LEAD_LOG, due: tomorrow }} />}
      </div>
      {joins && <p className="text-xs text-muted-foreground">Answer adds them to {people}, with their company, and opens the email.</p>}
      {mailto && <p className="text-xs text-muted-foreground">Canon can’t see an email sent from there. Press Answered when it’s gone.</p>}
      {addable && <ConvertLeadDialog leadId={leadId!} open={adding} onClose={() => { setAdding(false); void reload(); }} onConverted={() => undefined} />}
    </div>
  );
}

const WHAT = { person: "person", lead: "lead", company: "company" } as const;

/** Canon found more than one record this could be from, so a manager says who it is before anything is saved. */
function WhoIsIt({ review, busy, run }: { review: NonNullable<Enquiry["review"]>; busy: boolean; run: Run }) {
  const resolve = (action: "link" | "create" | "dismiss", candidateId?: string) => void run((client) => resolveSubmission(client, review, action, candidateId), () => undefined);
  return (
    <div className="space-y-2">
      <p>{review.candidates.some((c) => c.object !== "company") ? "More than one record has this address. Who is it?" : "More than one company has this website. Which one is it?"}</p>
      <div className="flex flex-wrap items-center gap-2">
        {review.candidates.map((c) => (
          <button key={c.id} type="button" className="view-action" disabled={busy} onClick={() => resolve(c.object === "company" ? "create" : "link", c.id)}>
            {c.object === "company" ? `Someone at ${c.name}` : `${c.name} (${WHAT[c.object]})`}
          </button>
        ))}
        <button type="button" className="view-action" disabled={busy} onClick={() => resolve("create")}>Someone new</button>
        <button type="button" className="view-action" disabled={busy} onClick={() => resolve("dismiss")}><X className="size-3" /> Set aside</button>
      </div>
    </div>
  );
}

/** One submission, on its own page in Inbound. */
export function SubmissionEnquiry({ submission }: { submission: string }) {
  return <EnquiryList enquiries={useEnquiries({ submission })} heading="What they sent" />;
}

/** The enquiries of whoever a deal is about, or a lead's own, on its page. */
export function RecordEnquiries({ object, id }: { object: string; id: string }) {
  return object === "deal" || object === "lead" ? <OneRecord key={id} about={object === "deal" ? { dealId: id } : { leadId: id }} /> : null;
}
function OneRecord({ about }: { about: { dealId: string } | { leadId: string } }) {
  return <EnquiryList enquiries={useEnquiries(about)} heading="From your website form" dealId={"dealId" in about ? about.dealId : undefined} className="mb-6" />;
}
