"use client";

import { IntegrationGate } from "@/components/integration-gate";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RecordLink, useRecordDraft, useRecordsSaved } from "@/components/records/record-context";
import { btn } from "@/components/records/record-parts";
import { FoundActivity, InView, Marked, useFoundEntry } from "@/components/records/found-entry";
import { waitForList } from "@/components/records/list-operations";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useQuery } from "convex/react";
import { Loader2, Mail } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { DealEmails } from "../../../convex/dealEmails";
import type { Activity, ActivityObject } from "../../../convex/lib/activities";
import { projectedPast } from "../../../convex/lib/objects/views";
import { REPLY_CLASS_LABEL, type ReplyClass } from "../../../convex/lib/email/replies";
import type { LinkedinEvent, TextEvent } from "../../../convex/lib/signals/observations";
import type { MessageText } from "../../../convex/lib/conversations/store";
import { GROWTH_KINDS, GROWTH_LABEL } from "../../../convex/lib/signals/growth";
import { recordTimeline, type CreatedDeal, type FieldChange, type TimelineItem } from "../../../convex/lib/timeline";
import { scoreHistory, type FitAt, type IcpVersion, type ScoreCause } from "../../../convex/lib/scoreHistory";
import { CrmEntryStatuses } from "./crm-entry-status";
import { MeetingCalls } from "./meeting-calls";
import { OfferedTimes } from "./offer-times";
import { LogActivity, optionLabel, type Save } from "./log-activity";
import { RecordConversations } from "./conversations";
import type { Restored, StageMove } from "./deal-email";
import { useAskedToWrite, type Asked } from "./write-to";
import { EmailExtras, SentEmails, UnconfirmedEmails, useDealEmails } from "./email-extras";
import { cameBackFromLink } from "./link-mailbox";
import type { Context, PageSpec } from "../../../recipes";
import { offered, type PageAction } from "../../../recipes/actions";
import { activityComposerOffers } from "../../../recipes/recordActivity";
import { tomorrow } from "@/lib/my-tasks";
import { Button } from "@/components/ui/button";
import { formatRelativeTime } from "@/lib/background-activity";
import { useDeadlinePassed } from "@/lib/use-deadline";
import { useScopedQuery } from "@/lib/use-scoped-query";
import { cn, formatCurrency, getErrorMessage } from "@/lib/utils";
import { SafeExternalLink } from "@/components/ui/safe-external-link";
import { safeInternalPath } from "@/lib/safeUrl";

/** What a received email turned out to be, when Canon could tell: a bounce, an out of office, or a reply's class. */
export function receivedAs(got: { reply?: string; class?: ReplyClass; hardBounce?: boolean; bounceStatus?: string; returnOn?: string }): string | null {
  if (got.reply === "bounce") return `${got.hardBounce !== false ? "Bounced" : got.bounceStatus?.startsWith("4") ? "Delivery delayed" : "Not delivered"}${got.bounceStatus ? ` (${got.bounceStatus})` : ""}`;
  if (got.reply === "auto_reply") return `Out of office${got.returnOn ? ` until ${day(Date.parse(`${got.returnOn}T12:00:00Z`))}` : ""}`;
  return got.class ? REPLY_CLASS_LABEL[got.class] : null;
}

/** Every growth kind, lit when the account shows it. */
function GrowthChips({ growth }: { growth: readonly string[] }) {
  return (
    <div className="mb-3 flex flex-wrap gap-1.5">
      {GROWTH_KINDS.map((kind) => (
        <span key={kind} className={cn("border px-1.5 py-0.5 font-mono text-[11px]", growth.includes(kind) ? "border-foreground/40 text-foreground" : "border-border text-muted-foreground/60 line-through")}>
          {GROWTH_LABEL[kind]}
        </span>
      ))}
    </div>
  );
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

const triggerLabel = (trigger: string) => trigger
  .replace(/^hiring: /, "Hiring: ").replace(/^reposted: /, "Reposted: ")
  .replace(/^site updated: /, "Website updated ").replace(/^blog: /, "Blog post: ")
  .replace(/^social: (\w+)$/, (_, network: string) => `On ${({ instagram: "Instagram", tiktok: "TikTok", linkedin: "LinkedIn", youtube: "YouTube", x: "X" } as Record<string, string>)[network] ?? network}`);
const clip = (quote: string) => (quote.length > 240 ? `${quote.slice(0, 240)}…` : quote);
const day = (at: number) => new Date(at).toLocaleDateString();

const PAGE = 50;
const shown = (value: string | number | null) => ((value ?? "") === "" ? "∅" : String(value));

const LINKEDIN_LABEL: Record<Exclude<LinkedinEvent["kind"], "message">, string> = {
  invite_sent: "LinkedIn invite sent", invite_accepted: "LinkedIn invite accepted", message_sent: "LinkedIn message sent", reply_received: "LinkedIn reply received",
  sent: "LinkedIn message sent", answered: "They answered on LinkedIn",
};

/** The text of LinkedIn messages and emails conversation intake read, by timeline key, as the reader may see it (observations.forContact). */
const MessageTexts = createContext<Readonly<Record<string, MessageText>>>({});

/** Text longer than this shows its start until the reader opens it. */
const LINE_TEXT_PREVIEW = 600;

function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LINE_TEXT_PREVIEW;
  return (
    <>
      <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-xs text-muted-foreground">{long && !open ? `${text.slice(0, LINE_TEXT_PREVIEW)}…` : text}</blockquote>
      {long && <button type="button" className="mt-1 text-xs underline" onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button>}
    </>
  );
}

/** A line's text: the one it carries, else what intake read when the reader may see it, else whose it is. */
function LineText({ itemKey, text, userName, missing }: { itemKey: string; text: string | undefined; userName: (id: string) => string; missing?: ReactNode }) {
  const read = useContext(MessageTexts)[itemKey];
  const shown = text || (read && "text" in read ? read.text : undefined);
  return (
    <>
      {shown && <LongText text={shown} />}
      {!shown && read && "hidden" in read && <div className="text-xs text-muted-foreground">Only {userName(read.ownerUserId)} and roles that read their activity see this message</div>}
      {!shown && !read && missing}
    </>
  );
}

/** Why a logged email shows no text. The inbox's owner gets the way to the setting that keeps it (docs/conversation-intake.md). */
function NoTextNote({ address }: { address: string }) {
  const inbox = useQuery(api.emailAccounts.mine)?.accounts.find((a) => a.address === address);
  return (
    <div className="text-xs text-muted-foreground">
      Canon doesn&apos;t have the text of this email; it is in the mailbox.
      {inbox && !inbox.intake.on && <> To see what was written here, turn on <Link href="/dashboard/integrations/gmail" className="underline">Read my messages</Link>.</>}
    </div>
  );
}

function LinkedinLine({ itemKey, event, cadences, userName }: { itemKey: string; event: LinkedinEvent; cadences: Readonly<Record<string, string>>; userName: (id: string) => string }) {
  const text = event.kind === "invite_sent" ? event.note : event.kind === "message_sent" || event.kind === "sent" ? event.body : undefined;
  const step = event.kind === "invite_sent" || event.kind === "message_sent" ? ` · step ${event.step + 1}` : "";
  return (
    <>
      <span className="font-medium">{event.kind === "message" ? (event.direction === "out" ? "LinkedIn message sent" : "LinkedIn message received") : LINKEDIN_LABEL[event.kind]}</span>
      {(event.kind === "sent" || event.kind === "answered") && <span className="ml-2 text-xs text-muted-foreground">{event.kind === "sent" ? "sent by" : "as told by"} {userName(event.userId)}{event.via && ` through ${event.via.name}`}{event.kind === "sent" && ", on LinkedIn themselves"}</span>}
      {"cadenceId" in event && <span className="ml-2 text-xs text-muted-foreground">{cadences[event.cadenceId] ?? "Cadence"}{step}</span>}
      <LineText itemKey={itemKey} text={text} userName={userName} />
    </>
  );
}

/** A text or a WhatsApp message, as a member told Canon of it. */
function TextLine({ itemKey, event, userName }: { itemKey: string; event: TextEvent; userName: (id: string) => string }) {
  const out = event.kind === "sent";
  return (
    <>
      <span className="font-medium">{event.app === "whatsapp" ? "WhatsApp message" : "Text"} {out ? "sent" : "from them"}</span>
      <span className="ml-2 text-xs text-muted-foreground">{out ? "sent by" : "as told by"} {userName(event.userId)}{event.via && ` through ${event.via.name}`}{out && ", from their own phone"}</span>
      <LineText itemKey={itemKey} text={event.body} userName={userName} />
    </>
  );
}

/** The message box downloads when someone first opens it. */
const DealEmail = dynamic(() => import("./deal-email").then((m) => m.DealEmail), { ssr: false });

/** What came of the emails sent on the deal whose timeline is shown, by their key. */
const EmailOutcomes = createContext<DealEmails["answers"]>({});

function TimelineEntry({ item, userName, cadences }: { item: TimelineItem; userName: (id: string) => string; cadences: Readonly<Record<string, string>> }) {
  const outcomes = useContext(EmailOutcomes);
  switch (item.kind) {
    case "field_changed":
      return (
        <>
          <span className="font-mono text-xs">{item.field}</span>{" "}
          <span className="text-muted-foreground line-through">{shown(item.from)}</span> → <span>{shown(item.to)}</span>
          <div className="text-xs text-muted-foreground">{item.source === `ledger:${item.actorId}` ? (item.actorId === "enrichment" ? "Company data lookup" : item.actorId) : `${userName(item.actorId)}${item.source ? ` · ${item.source}` : ""}`}</div>
        </>
      );
    case "signal_started":
    case "signal_quote_changed":
      return (
        <>
          <span className="font-medium">{triggerLabel(item.trigger)}</span>
          <span className="ml-2 text-xs text-muted-foreground">{item.kind === "signal_started" ? "signal started" : "quote changed"}</span>
          <blockquote className="mt-1 border-l-2 border-border pl-3 text-xs text-muted-foreground">
            {item.kind === "signal_quote_changed" && <div className="line-through">&ldquo;{clip(item.previousQuote)}&rdquo;</div>}
            &ldquo;{clip(item.quote)}&rdquo;{" "}
            <SafeExternalLink href={item.url} className="underline" fallback={hostOf(item.url)}>{hostOf(item.url)}</SafeExternalLink>
          </blockquote>
        </>
      );
    case "signal_ended":
      return (
        <>
          <span className="font-medium">{triggerLabel(item.trigger)}</span>
          <span className="ml-2 text-xs text-muted-foreground">signal ended, live since {day(item.startedAt)}</span>
        </>
      );
    case "linkedin":
      return <LinkedinLine itemKey={item.key} event={item.event} cadences={cadences} userName={userName} />;
    case "text":
      return <TextLine itemKey={item.key} event={item.event} userName={userName} />;
    case "hot_lead":
      return (
        <>
          <span className="font-medium">Hot lead</span>
          <span className="ml-2 text-xs text-muted-foreground">replied with interest · {item.provider === "explee" ? "Explee" : item.provider === "gmail" ? "Email" : item.provider}</span>
          {item.reply && <blockquote className="mt-1 whitespace-pre-wrap border-l-2 border-border pl-3 text-xs text-muted-foreground">{item.reply}</blockquote>}
        </>
      );
    case "email": {
      const got = item.event.kind === "received" || (item.event.kind === "message" && item.event.direction === "in") ? item.event : null;
      const via = item.event.kind === "sent" && item.event.via;
      const member = item.event.userId && userName(item.event.userId);
      const what = got && receivedAs(got);
      // The member's side of an email Canon keeps no text of.
      const inbox = got ? got.reply !== "bounce" && got.to : item.event.kind === "message" && item.event.from;
      return (
        <>
          <span className="font-medium">{item.event.kind === "received" || (item.event.kind === "logged" && item.event.direction === "inbound") || (item.event.kind === "message" && item.event.direction === "in") ? "Email received" : "Email sent"}: {item.event.subject || "(no subject)"}</span>
          {what && <span className="ml-2 border border-border px-1.5 py-0.5 text-xs">{what}</span>}
          <span className="ml-2 text-xs text-muted-foreground">
            {[via ? `${member || "A teammate"}, through ${via.name}` : member, item.event.kind === "sent" && item.event.own ? "sent from their own mail program" : `from ${item.event.from}`, item.event.to && `to ${item.event.to}`, item.event.kind === "logged" && `logged in ${item.event.provider === "hubspot" ? "HubSpot" : "Salesforce"}`].filter(Boolean).join(" · ")}
          </span>
          <EmailExtras event={item.event} outcome={outcomes[item.key]} />
          <LineText itemKey={item.key} text={"body" in item.event ? item.event.body : undefined} userName={userName} missing={inbox ? <NoTextNote address={inbox} /> : null} />
        </>
      );
    }
    case "deal_created": {
      const { deal } = item;
      const title = `Deal created: ${deal.name}`;
      return (
        <>
          {deal.streamId ? <RecordLink object="deal" id={deal.streamId} className="font-medium hover:underline">{title}</RecordLink> : <span className="font-medium">{title}</span>}
          <span className="ml-2 text-xs text-muted-foreground">{[deal.stage, deal.amount !== null && formatCurrency(deal.amount, deal.currency)].filter(Boolean).join(" · ")}</span>
        </>
      );
    }
    case "note":
      return <NoteLine item={item} userName={userName} />;
    case "task":
      return <ActivityLine item={item} title={item.subject} detail={["task", item.dueDate && `due ${item.dueDate}`, item.status && optionLabel("task", "status", item.status)].filter(Boolean).join(" · ")} userName={userName} />;
    case "call":
      return <ActivityLine item={item} title={item.subject ?? "Call"} detail={["call", item.outcome && optionLabel("call", "outcome", item.outcome)].filter(Boolean).join(" · ")} userName={userName}><CallNotes call={item} /></ActivityLine>;
    case "meeting":
      return <ActivityLine item={item} title={item.title} detail={["meeting", new Date(item.startAt).toLocaleString(), item.outcome && optionLabel("meeting", "outcome", item.outcome)].filter(Boolean).join(" · ")} userName={userName}>{item.outcome === "completed" && <MeetingCalls id={item.id} title={item.title} />}</ActivityLine>;
    case "module":
      return <ActivityLine item={item} title={item.subject} detail={[item.activityKind, item.dueDate && `due ${item.dueDate}`, item.status].filter(Boolean).join(" · ")} userName={userName} />;
    default: {
      const unhandled: never = item;
      return unhandled;
    }
  }
}

/** A note's line is its text, unless search opened the page for it: then all of it follows (FoundActivity). */
function NoteLine({ item, userName }: { item: Extract<Activity, { kind: "note" }>; userName: (id: string) => string }) {
  const { entry } = useFoundEntry();
  return entry === item.id ? <ActivityLine item={item} title="Note" detail="" userName={userName} /> : <ActivityLine item={item} title={clip(item.body)} detail="note" userName={userName} />;
}

/** The record whose timeline is shown, so an activity can name the other records it was about. */
const TimelineRecord = createContext("");


/** What was said on a call. Search opening the page for the call shows its words marked instead (FoundActivity). */
export function CallNotes({ call }: { call: Extract<Activity, { kind: "call" }> }) {
  const { entry } = useFoundEntry();
  return call.notes && entry !== call.id ? <LongText text={call.notes} /> : null;
}

function ActivityLine({ item, title: plain, detail, userName, children }: { item: Activity; title: string; detail: string; userName: (id: string) => string; children?: ReactNode }) {
  const { entry, words } = useFoundEntry();
  const title = entry === item.id ? <Marked text={plain} q={words} /> : plain;
  const here = useContext(TimelineRecord);
  const elsewhere = (item.targets ?? []).filter((t) => t.id !== here);
  const line = (
    <>
      {item.kind === "module" ? (safeInternalPath(item.source.href) ? <Link href={item.source.href} className="font-medium hover:underline">{title}</Link> : <span className="font-medium">{title}</span>) : <RecordLink object={item.kind} id={item.id} className="font-medium hover:underline">{title}</RecordLink>}
      <span className="ml-2 text-xs text-muted-foreground">{detail}</span>
      {children}
      {elsewhere.length > 0 && (
        <div className="text-xs text-muted-foreground">
          on{" "}
          {elsewhere.map((t, i) => (
            <span key={t.id}>{i > 0 && ", "}<RecordLink object={t.object} id={t.id} className="hover:underline">{t.name}</RecordLink></span>
          ))}
        </div>
      )}
      {item.ownerId && <div className="text-xs text-muted-foreground">{userName(item.ownerId)}</div>}
    </>
  );
  return item.kind === "module" ? line : <FoundActivity id={item.id} kind={item.kind}>{line}</FoundActivity>;
}

const CATCH_UP_MS = 10_000;

/** A record's activities. After an activity is saved anywhere on the page, re-read until the projection shows it, or show what there is after CATCH_UP_MS. */
export function useActivities({ object, id }: { object: string; id: string }) {
  const session = useViewerSession();
  // An entry search opened the page for is read however old it is.
  const { entry } = useFoundEntry();
  const [activities, setActivities] = useState<Activity[] | undefined>(undefined);
  const [moduleActivityUnavailable, setModuleActivityUnavailable] = useState(false);
  // What the page asks for now: an answer to an earlier question, which may arrive later, is dropped.
  const asked = useRef({});
  const refresh = useCallback(async (saves?: readonly Save[]) => {
    const question = asked.current;
    await session.run(async (client) => {
      const started = Date.now();
      for (;;) {
        const page = await client.action(api.activityTargets.forRecord, { object, id, ...(entry && !entry.includes(":") ? { entry } : {}) });
        if (!saves?.length || projectedPast(page.projectedThrough, saves) || Date.now() - started > CATCH_UP_MS) return page;
        await waitForList(client, 500);
      }
    }, (page) => {
      if (asked.current !== question) return;
      setModuleActivityUnavailable(page.moduleActivityUnavailable ?? false);
      setActivities(page.activities);
    }, (cause) => {
      if (asked.current !== question) return;
      setActivities([]);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }, [session, object, id, entry]);
  useEffect(() => {
    asked.current = {};
    void refresh();
  }, [refresh]);
  // Every composer's save, and a task changed in its own dialog. Saves that name only other objects are skipped.
  useRecordsSaved((saves) => void refresh(saves), { object: "task" });
  return { activities, moduleActivityUnavailable };
}

/** How a record page names each kind of activity it logs, or null when the page logs none. */
type LogLabel = ((kind: ActivityObject) => string) | null;

/** The account's field changes, signal events, activities (useActivities) and deal creations, newest first, with the page's control to log an activity. */
export function AccountTimeline({ accountId, domain, stream, contacts, fieldHistory, activities, moduleActivityUnavailable, userName, log: logLabel, title }: {
  accountId: string;
  domain: string;
  stream?: string;
  contacts: ReadonlyArray<{ id: string; fullName: string }>;
  fieldHistory: readonly FieldChange[];
  activities: Activity[] | undefined;
  moduleActivityUnavailable?: boolean;
  userName: (id: string) => string;
  log: LogLabel;
  title?: string;
}) {
  // A role that sees only some companies or people reads these through their action twins (CP14).
  const log = useScopedQuery(api.signals.log, api.signals.logScoped, { domain });
  // The same query/action twin as the Deals section (CompanyDeals), so Convex serves both from one subscription when unrestricted.
  const deals = useScopedQuery(api.deals.forCompany, api.deals.forCompanyScoped, { companyId: accountId, domain, ...(stream ? { stream } : {}) });
  const desc = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const created = useMemo((): CreatedDeal[] => {
    const stageField = desc?.fields.find((f) => f.apiName === "stage");
    const stageLabel = (value: string) => (stageField && "options" in stageField ? stageField.options.find((o) => o.value === value)?.label : undefined) ?? value;
    return (deals ?? []).map((d) => ({
      streamId: d.streamId, name: d.name, amount: d.amount, currency: d.currency, createdAt: d.createdAt,
      stage: d.isClosed ? (d.isWon ? "Closed won" : "Closed lost") : d.stage && stageLabel(d.stage),
    }));
  }, [deals, desc]);
  const items = useMemo(() => recordTimeline(fieldHistory, log ?? [], activities ?? [], created), [fieldHistory, log, activities, created]);
  return (
    <WithConversations object="account" id={accountId} activities={activities} userName={userName}>
      <TimelineSection moduleActivityUnavailable={moduleActivityUnavailable} here={accountId} items={items} loaded={Boolean(log && activities && deals)} userName={userName} cadences={{}} title={title}>
        {logLabel && <LogActivity targets={[{ object: "account", id: accountId }]} contacts={contacts} label={logLabel} />}
      </TimelineSection>
    </WithConversations>
  );
}

/** The contact's LinkedIn events, hot-lead replies and activities, newest first, with the page's control to log one about the contact and its company. */
export function ContactTimeline({ contactId, accountId, userName, log, title }: { contactId: string; accountId?: string | null; userName: (id: string) => string; log: LogLabel; title?: string }) {
  const data = useScopedQuery(api.observations.forContact, api.observations.forContactScoped, { contactId });
  const { activities, moduleActivityUnavailable } = useActivities({ object: "contact", id: contactId });
  const items = useMemo(() => recordTimeline([], data?.log ?? [], activities ?? []), [data, activities]);
  return (
    <WithConversations object="contact" id={contactId} activities={activities} userName={userName}>
      <MessageTexts.Provider value={data?.texts ?? {}}>
        <TimelineSection moduleActivityUnavailable={moduleActivityUnavailable} here={contactId} items={items} loaded={Boolean(data && activities)} userName={userName} cadences={data?.cadences ?? {}} title={title}>
          {log && <LogActivity targets={[{ object: "contact", id: contactId }, ...(accountId ? [{ object: "account" as const, id: accountId }] : [])]} label={log} />}
        </TimelineSection>
      </MessageTexts.Provider>
    </WithConversations>
  );
}

/** The deal's activities and the emails sent on it, newest first, with a control to log one about the deal, its company and one of the company's people. */
export function DealTimeline({ dealId, companyId, userName }: { dealId: string; companyId?: string | null; userName: (id: string) => string }) {
  const { activities, moduleActivityUnavailable } = useActivities({ object: "deal", id: dealId });
  const people = useCompanyPeople(companyId);
  const emails = useDealEmails(dealId);
  const items = useMemo(() => recordTimeline([], emails?.log ?? [], activities ?? []), [emails, activities]);
  return (
    <WithConversations object="deal" id={dealId} activities={activities} userName={userName}>
      <EmailOutcomes.Provider value={emails?.answers ?? {}}>
        <TimelineSection moduleActivityUnavailable={moduleActivityUnavailable} here={dealId} items={items} loaded={Boolean(activities)} userName={userName} cadences={{}}>
          <LogActivity targets={[{ object: "deal", id: dealId }, ...(companyId ? [{ object: "account" as const, id: companyId }] : [])]} contacts={people} />
        </TimelineSection>
      </EmailOutcomes.Provider>
    </WithConversations>
  );
}

/**
 * An email to a buyer, a task, a call or a meeting about the deal, from the top of its page: the timeline that also logs them can be screens below
 * on a phone. A task is offered when `sections`, the page's sections showing now, log tasks, and is due tomorrow
 * unless changed, since Home shows a task only once it is due. A call or a meeting is offered at every stage of a page that logs
 * them at one: a buyer can call, or agree to meet, while the stage's page still hides the log.
 */
export function DealFollowUp({ dealId, companyId, sections, page, context, stages }: { dealId: string; companyId?: string | null; sections: PageSpec; page: PageSpec; context: Context; stages: StageMove | null }) {
  const { mine: permissions } = useViewerSnapshot();
  // Kept with the draft, so a quick view reopened on an open form still offers the people.
  const [opened, setOpened] = useRecordDraft(`follow-up:${dealId}-opened`, false);
  const people = useCompanyPeople(opened ? companyId : null);
  // Closing the box only hides it, so the text and files wait there. Linking a mailbox from it comes back to it.
  const [email, setEmail] = useState<{ open: boolean; n: number; restored?: Restored; asked?: Asked } | null>(() => (cameBackFromLink() ? { open: true, n: 0 } : null));
  const logs = (kind: "task" | "meeting" | "call", within: PageSpec) => Boolean(permissions?.objects[kind]?.create) && within.some((s) => s.component === "timeline" || s.component === "fieldGrid" ||
    (s.component === "activity" && activityComposerOffers("deal", s.props.composer, s.actions, context).some((offer) => offer.kind === kind && !offer.disabled)));
  const controls = [
    ...(logs("task", sections) ? [{ kind: "task" as const, label: "Follow up", disabled: false }] : []),
    ...(logs("call", page) ? [{ kind: "call" as const, label: "Log call", disabled: false }] : []),
    ...(logs("meeting", page) ? [{ kind: "meeting" as const, label: "Plan meeting", disabled: false }] : []),
  ];
  // The page's own timeline has the emails; a stage's page without one shows them here.
  const emails = useDealEmails(sections.some((s) => s.component === "timeline" || s.component === "activity" || (s.component === "fieldGrid" && !s.collapsed)) ? undefined : dealId);
  // Writing to a buyer needs sight of the deal, as from the person's page, not the right to edit it.
  const writes = !context.deleted;
  const box = useRef<HTMLDivElement>(null);
  const writingTo = useRef<string | null>(null);
  const onWriting = useCallback((contactId: string | null) => { writingTo.current = contactId; }, []);
  useAskedToWrite((asked) => {
    // A text is written on the person's page.
    if (asked.text || asked.dealId !== dealId || !writes || permissions?.preview) return false;
    // Someone else gets a box of their own: never the text, copies and files meant for the person before.
    const same = writingTo.current === asked.contactId;
    setEmail((was) => (was && same ? { ...was, open: true, asked } : { open: true, n: (was?.n ?? 0) + 1, asked }));
    return true;
  }, { box: () => box.current });
  if (permissions?.preview || (!controls.length && !writes && !emails?.log.length)) return null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <LogActivity targets={[{ object: "deal", id: dealId }, ...(companyId ? [{ object: "account" as const, id: companyId }] : [])]} contacts={people}
        composer={{ draftKey: `follow-up:${dealId}`, controls, due: tomorrow, onOpen: () => setOpened(true),
          before: writes && <button type="button" aria-expanded={Boolean(email?.open)} className={cn(btn, email?.open && "bg-muted")} data-testid="deal-email-open"
            onClick={() => setEmail((was) => (was ? { ...was, open: !was.open } : { open: true, n: 0 }))}><Mail className="h-3 w-3" /> Email</button> }} />
      {writes && <OfferedTimes to={{ dealId }} />}
      {writes && <UnconfirmedEmails on={{ dealId }} onAgain={(restored) => setEmail((was) => ({ open: true, n: (was?.n ?? 0) + 1, restored }))} />}
      {writes && email && <div ref={box} className="scroll-mt-20" hidden={!email.open}><DealEmail key={email.n} dealId={dealId} companyId={companyId} stages={stages} restored={email.restored} asked={email.asked} onWriting={onWriting} onClose={() => setEmail(null)} /></div>}
      {emails && <SentEmails emails={emails} />}
    </div>
  );
}

/** A record's Conversations section above its timeline, sharing the timeline's read of its calls and meetings. */
function WithConversations({ children, ...record }: Parameters<typeof RecordConversations>[0] & { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] content-start gap-6">
      <RecordConversations {...record} />
      {children}
    </div>
  );
}

/** The lead's activities, newest first, with a control to log one about the lead. A conversion makes them the person's too. */
export function LeadTimeline({ leadId, userName }: { leadId: string; userName: (id: string) => string }) {
  const { activities, moduleActivityUnavailable } = useActivities({ object: "lead", id: leadId });
  const items = useMemo(() => recordTimeline([], [], activities ?? []), [activities]);
  return (
    <TimelineSection moduleActivityUnavailable={moduleActivityUnavailable} here={leadId} items={items} loaded={Boolean(activities)} userName={userName} cadences={{}}>
      <LogActivity targets={[{ object: "lead", id: leadId }]} />
    </TimelineSection>
  );
}

const NO_PEOPLE: ReadonlyArray<{ id: string; fullName: string }> = [];

/** The people on a company, for choosing who an activity was with. */
export function useCompanyPeople(companyId: string | null | undefined) {
  const session = useViewerSession();
  const [found, setFound] = useState<{ companyId: string; people: Array<{ id: string; fullName: string }> } | null>(null);
  useEffect(() => {
    if (!companyId) return;
    let live = true;
    void session.run((client) => client.action(api.associations.related, { object: "account", id: companyId }), (r) => {
      if (live && r?.object === "account") setFound({ companyId, people: r.people.map((p) => ({ id: p.id, fullName: p.name })) });
    }, () => undefined);
    return () => { live = false; };
  }, [session, companyId]);
  // Never another company's people, once the record is linked elsewhere or to none.
  return found && found.companyId === companyId ? found.people : NO_PEOPLE;
}

function TimelineSection({ here, items, loaded, userName, cadences, children, moduleActivityUnavailable, title = "Timeline" }: {
  here: string; items: readonly TimelineItem[]; loaded: boolean; userName: (id: string) => string; cadences: Readonly<Record<string, string>>; children?: ReactNode; title?: string; moduleActivityUnavailable?: boolean;
}) {
  const [paged, setLimit] = useState(PAGE);
  const { entry } = useFoundEntry();
  // An activity is found by its id and opens itself (FoundActivity); a message by its key.
  const found = entry === null ? -1 : items.findIndex((item) => ("id" in item && item.id === entry) || ("key" in item && item.key === entry));
  const limit = Math.max(paged, found + 1);
  return (
    <TimelineRecord.Provider value={here}>
    <section className="record-panel record-panel-pad">
      <h2 className="record-block-heading record-section-title mb-2">{title}</h2>
      {children}
      {moduleActivityUnavailable && <p role="status" className="mb-2 record-value text-muted-foreground">Module activities are unavailable. Open the module to view its records.</p>}
      {items.length === 0 ? (
        <p className="record-value text-muted-foreground">{loaded ? "Nothing yet." : "Loading…"}</p>
      ) : (
        <CrmEntryStatuses items={items.slice(0, limit)}>
        <ul className="space-y-2 record-value">
          {items.slice(0, limit).map((item, index) => (
            <li key={`${item.kind}-${item.at}-${index}`} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 border-b border-border pb-2 last:border-b-0">
              <time className="record-meta" title={item.kind === "module" && item.date ? item.date : new Date(item.at).toLocaleString()}>{item.kind === "module" && item.date ? new Date(item.at).toLocaleDateString(undefined, { timeZone: "UTC" }) : day(item.at)}</time>
              <div className="break-words">{index === found && "key" in item ? <InView><TimelineEntry item={item} userName={userName} cadences={cadences} /></InView> : <TimelineEntry item={item} userName={userName} cadences={cadences} />}</div>
            </li>
          ))}
        </ul>
        </CrmEntryStatuses>
      )}
      {items.length > limit && (
        <Button size="xs" variant="ghost" className="mt-2" onClick={() => setLimit(limit + PAGE)}>Show more</Button>
      )}
    </section>
    </TimelineRecord.Provider>
  );
}

function causeLabel(cause: ScoreCause): string {
  switch (cause.kind) {
    case "weights":
      return cause.from === null ? `weights v${cause.to}` : `weights v${cause.from} → v${cause.to}`;
    case "field":
      return `${cause.field} ${shown(cause.from)} → ${shown(cause.to)}`;
    case "signal_started":
      return `signal started: ${triggerLabel(cause.trigger)}`;
    case "signal_ended":
      return `signal ended: ${triggerLabel(cause.trigger)}`;
    case "first_contact":
      return "first contact";
    default: {
      const unhandled: never = cause;
      return unhandled;
    }
  }
}

const fitLabel = (fit: FitAt) => (fit.known ? `fit ${fit.fit}` : "fit —");

/** Fit and heat now and at each earlier change, named by its cause (convex/lib/scoreHistory.ts). */
export function ScoreHistory({ account, fieldHistory, activities, contactIds, versions, title = "Score history" }: {
  title?: string;
  account: Parameters<typeof scoreHistory>[0]["account"] & { domain: string; fit: number };
  fieldHistory: readonly FieldChange[];
  activities: Activity[] | undefined;
  contactIds: string[];
  versions: IcpVersion[] | null | undefined;
}) {
  const log = useScopedQuery(api.signals.log, api.signals.logScoped, { domain: account.domain });
  const linkedin = useScopedQuery(api.observations.firstLinkedin, api.observations.firstLinkedinScoped, { contactIds });
  const current = useScopedQuery(api.signals.forAccount, api.signals.forAccountScoped, { domain: account.domain });
  const result = useMemo(() => {
    if (!log || !current || !versions || linkedin === undefined || !activities) return null;
    const contacts = [...activities.map((a) => a.at), ...(linkedin?.first == null ? [] : [linkedin.first])];
    const firstContactAt = contacts.length ? Math.min(...contacts) : null;
    return { heat: current.heat.score, points: scoreHistory({ account, history: fieldHistory, log, versions, firstContactAt, heat: current.model }) };
  }, [account, fieldHistory, log, current, versions, linkedin, activities]);
  const row = "grid grid-cols-[5.5rem_9.5rem_1fr] gap-2";
  return (
    <div className="mt-4 border-t border-border pt-3">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {!result ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : (
        <ul className="space-y-1 text-xs">
          <li className={row}><span className="text-muted-foreground">Now</span><span className="font-mono">fit {Math.round(account.fit * 100)} · heat {result.heat}</span></li>
          {result.points.map((p) => (
            <li key={p.at} className={row}>
              <time className="text-muted-foreground" title={new Date(p.at).toLocaleString()}>{day(p.at)}</time>
              <span className="font-mono" title={p.fit.known ? undefined : "Not on record then"}>{fitLabel(p.fit)} · heat {p.heat}</span>
              <span>{p.causes.map(causeLabel).join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The record page's "Top signals" panel: what changed at the account lately, each linking the posting it came from. */
export function TopSignals({ domain, title = "Top signals", children }: { domain: string; title?: string; children?: ReactNode }) {
  const data = useScopedQuery(api.signals.forAccount, api.signals.forAccountScoped, { domain });
  return (
    <section className="border border-border bg-card p-4">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">
        {title}{data?.heat.label !== "none" && data ? <span className="ml-2 normal-case tracking-normal">heat {data.heat.score}</span> : null}
      </h2>
      {children}
      {data && <GrowthChips growth={data.growth} />}
      {!data || data.signals.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {data ? `No signals in the last ${data.windowDays} days. Canon reads the account's public job board (Greenhouse, Lever or Ashby) and its website's sitemap, blog feed and social links.` : "Loading…"}
        </p>
      ) : (
        <ul className="space-y-3 text-sm">
          {data.signals.map((s) => (
            <li key={s.id}>
              <div className="font-medium">{triggerLabel(s.trigger)}</div>
              <blockquote className="mt-1 border-l-2 border-border pl-3 text-xs text-muted-foreground">
                &ldquo;{clip(s.quote)}&rdquo;{" "}
                <SafeExternalLink href={s.sourceUrl} className="underline" fallback={hostOf(s.sourceUrl)}>{hostOf(s.sourceUrl)}</SafeExternalLink>
                <span className="ml-2">{new Date(s.observedAt).toLocaleDateString()}</span>
              </blockquote>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Where the workspace's signal check stands: last run, next run, accounts checked, with the page's actions to check
 * now or switch the daily check (an admin or manager's).
 */
function SignalsStatusEnabled({ actions, ctx }: { actions: readonly PageAction[]; ctx: Context }) {
  const status = useQuery(api.signals.status);
  const session = useViewerSession();
  // A run that stops reporting is shown as stalled once stallMs passes, even on a page left open.
  const stalled = useDeadlinePassed(status?.run?.status === "running" ? status.run.updatedAt + status.stallMs : null);
  if (!status) return null;
  const run = status.run && stalled ? { ...status.run, status: "failed" as const, error: "The check stopped reporting." } : status.run;
  const running = run?.status === "running";
  const fail = (cause: unknown): undefined => { void viewerToast(session).error(getErrorMessage(cause)); };
  const here = { ...ctx, "signals.canManage": status.canManage, "signals.enabled": status.enabled, "signals.running": running };
  const offers = offered(actions, "topSignals", ["kernel.checkSignals", "kernel.toggleSignals"], here, {}, "account");
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
      <span className=" ">Signals</span>
      {running && <span className="inline-flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" /> Checking job boards and websites… {run.checked} of {status.maxAccounts} accounts</span>}
      {run && !running && (
        <span>
          {run.status === "failed" ? `Last check failed (${run.error ?? "unknown error"})` : `Last check ${formatRelativeTime(run.updatedAt)}`}
          {" · "}{run.checked} accounts checked, {run.withBoard} with a job board, {run.newSignals} new signal{run.newSignals === 1 ? "" : "s"}
        </span>
      )}
      {!run && <span>Not checked yet.</span>}
      <span>{status.enabled && status.nextRunAt ? `Next check ${formatNext(status.nextRunAt)}` : "Daily check is off"}</span>
      {offers.length > 0 && (
        <span className="ml-auto flex gap-2">
          {offers.map((o) => o.action.runs === "kernel.checkSignals" ? (
            <Button key={o.action.id} size="xs" variant="outline" disabled={o.disabled} onClick={() => void session.run(
              (client) => client.mutation(api.signals.checkNow, {}),
              (started) => { if (!started) void viewerToast(session).error("A check is already running."); }, fail,
            )}>{o.label}</Button>
          ) : (
            <Button key={o.action.id} size="xs" variant="ghost" disabled={o.disabled} onClick={() => void session.run(
              (client) => client.mutation(api.signals.setEnabled, { enabled: !status.enabled }), () => {}, fail,
            )}>{o.label}</Button>
          ))}
        </span>
      )}
    </div>
  );
}

function formatNext(at: number) {
  const hours = Math.max(0, Math.round((at - Date.now()) / 3_600_000));
  return hours < 1 ? "within the hour" : hours < 48 ? `in about ${hours} h` : `in ${Math.round(hours / 24)} d`;
}

export function SignalsStatus(props: React.ComponentProps<typeof SignalsStatusEnabled>) {
  return <IntegrationGate feature="treg"><SignalsStatusEnabled {...props} /></IntegrationGate>;
}
