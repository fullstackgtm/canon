"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { DealEmails } from "../../../convex/dealEmails";
import { BODY_MAX, SUBJECT_MAX } from "../../../convex/lib/email/compose";
import { recordTimeline } from "../../../convex/lib/timeline";
import { activityComposerKinds, pageKind } from "../../../recipes/catalog";
import type { Context } from "../../../recipes/conditions";
import { ACTIVITY_LABELS, activityComposerOffers, activityKind, activityOwner, activityTimeline, type ActivityItem } from "../../../recipes/recordActivity";
import { LogActivity, optionLabel } from "@/components/crm/log-activity";
import { CrmEntryStatuses } from "@/components/crm/crm-entry-status";
import { EmailExtras, useDealEmails } from "@/components/crm/email-extras";
import { CallNotes, receivedAs, useActivities, useCompanyPeople } from "@/components/crm/signals-ui";
import { MeetingCalls } from "@/components/crm/meeting-calls";
import { useScopedQuery } from "@/lib/use-scoped-query";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";
import { SelectField } from "@/components/ui/select";
import { RecordLink, useRecordDraft } from "./record-context";
import { btn } from "./record-parts";
import { FoundActivity, useFoundEntry } from "./found-entry";
import { RecordSummary } from "./record-summary";
import type { SectionOf } from "./page-sections";
import type { TeamMember } from "./fields";

type Mailbox = NonNullable<NonNullable<ReturnType<typeof useMailboxes>>["accounts"]>[number];
const useMailboxes = (enabled: boolean) => useQuery(api.emailAccounts.mine, enabled ? {} : "skip");
const input = "min-w-0 w-full border border-border bg-background px-2 record-field-row record-value";
const ranges = [{ value: "all", label: "All activity" }, { value: "upcoming", label: "Upcoming & overdue" }, { value: "past", label: "Past activity" }];

function EmailDraft({ id, email, accounts, disabled, label, draftKey }: {
  id: string; email: string; accounts: readonly Mailbox[]; disabled: boolean; label: string; draftKey: string;
}) {
  const session = useViewerSession();
  const [from, setFrom] = useRecordDraft(`${draftKey}-email-from`, "");
  const [subject, setSubject] = useRecordDraft(`${draftKey}-email-subject`, "");
  const [body, setBody] = useRecordDraft(`${draftKey}-email-body`, "");
  const [saving, setSaving] = useState(false);
  const sender = accounts.find((account) => account._id === from) ?? accounts[0];
  const canSave = sender && !disabled && !saving && subject.trim() && body.trim();
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave || !session.isActive()) return;
    setSaving(true);
    void session.run((client) => client.action(api.emailActions.draftToContact, { accountId: sender._id, contactId: id, subject, body }), (result) => {
      setSaving(false);
      setSubject("");
      setBody("");
      void viewerToast(session).success(`Saved to ${result.address} drafts`);
    }, (cause) => {
      setSaving(false);
      void viewerToast(session).error(getErrorMessage(cause));
    });
  }
  return <form onSubmit={submit} className="grid min-w-0 record-field-grid border border-border record-panel-pad">
    <p className="break-words record-value"><span className="record-label">To</span> {email}</p>
    <SelectField aria-label="Draft from" className="w-fit record-value" value={sender?._id ?? ""} onValueChange={setFrom}
      options={accounts.map(({ _id, address }) => ({ value: _id, label: address }))} />
    <input className={input} placeholder="Subject" aria-label="Subject" value={subject} required maxLength={SUBJECT_MAX} onChange={(event) => setSubject(event.target.value)} />
    <textarea className={input} placeholder="Message" aria-label="Message" value={body} required rows={4} maxLength={BODY_MAX} onChange={(event) => setBody(event.target.value)} />
    <button className={`${btn} justify-self-end`} type="submit" disabled={!canSave}>{label}</button>
  </form>;
}

function ActivityEntry({ item, outcome }: { item: ActivityItem; outcome?: DealEmails["answers"][string] }) {
  const { entry } = useFoundEntry();
  if (item.kind === "email") return <><span className="font-medium">{item.event.subject || "(No subject)"}</span><EmailExtras event={item.event} outcome={outcome} />
    {item.event.kind === "sent" && item.event.dealId && item.event.body && <details><RecordSummary className="record-meta">Message</RecordSummary><p className="whitespace-pre-wrap break-words record-value">{item.event.body}</p></details>}</>;
  if (item.kind === "module") return <Link href={item.source.href} className="record-link font-medium hover:underline">{item.subject}</Link>;
  const label = ACTIVITY_LABELS[item.kind];
  const title = item.kind === "note" ? entry === item.id ? label : item.body : item.kind === "meeting" ? item.title : item.subject;
  return <FoundActivity id={item.id} kind={item.kind}><RecordLink object={item.kind} id={item.id} className="line-clamp-3 record-link font-medium hover:underline">{title || label}</RecordLink>{item.kind === "call" && <CallNotes call={item} />}{item.kind === "meeting" && item.outcome === "completed" && <MeetingCalls id={item.id} title={item.title} />}</FoundActivity>;
}

function activityDetail(item: ActivityItem): string | null {
  if (item.kind === "task" && item.status) return optionLabel("task", "status", item.status);
  if (item.kind === "call" && item.outcome) return optionLabel("call", "outcome", item.outcome);
  if (item.kind === "meeting" && item.outcome) return optionLabel("meeting", "outcome", item.outcome);
  if (item.kind === "module") return item.status;
  if (item.kind === "email") {
    const event = item.event;
    if (event.kind === "received") return ["Received", receivedAs(event)].filter(Boolean).join(" · ");
    if (event.kind === "sent" && event.to) return `Sent to ${event.to}`;
    return (event.kind === "message" && event.direction === "in") ||
      (event.kind === "logged" && event.direction === "inbound") ? "Received" : "Sent";
  }
  return null;
}

export function RecordActivity({ object, id, companyId, email, team, section, context, draftKey }: {
  object: string; id: string; companyId?: string; email?: string; team?: readonly TeamMember[];
  section: SectionOf<"activity">; context: Context; draftKey: string;
}) {
  const { composer, filter: initialFilter = {}, group = "none", limit = 10 } = section.props;
  const { entry } = useFoundEntry();
  // The page's own filter, or one the reader set, could leave out the entry search opened it for.
  const [filter, setFilter] = useState(entry ? {} : initialFilter);
  const [openedFor, setOpenedFor] = useState(entry);
  if (entry !== openedFor) {
    setOpenedFor(entry);
    if (entry) setFilter({});
  }
  const [paged, setVisible] = useState(limit);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const { me, mine: permissions } = useViewerSnapshot();
  const canEdit = context.canEdit === true && Boolean(permissions && !permissions.preview);
  const mail = useMailboxes(object === "contact" && canEdit && Boolean(email) && (composer?.includes("email") ?? true));
  const accounts = mail?.configured ? mail.accounts.filter((account) => account.status === "ok") : [];
  const kind = pageKind(object);
  const offers = activityComposerOffers(kind, composer, section.actions, {
    ...context, canEdit, "contact.email": Boolean(email), "gmail.linked": accounts.length > 0,
  });
  const emailOffer = offers.find((offer) => offer.kind === "email");
  const contacts = useCompanyPeople(object === "account" ? id : object === "deal" ? companyId : undefined);
  const { activities, moduleActivityUnavailable } = useActivities({ object, id });
  const observations = useScopedQuery(api.observations.forContact, api.observations.forContactScoped, object === "contact" ? { contactId: id } : "skip");
  const dealEmails = useDealEmails(object === "deal" ? id : undefined);
  const items: ActivityItem[] = [
    ...(activities ?? []),
    ...recordTimeline([], observations?.log ?? dealEmails?.log ?? [], []).filter((item) => item.kind === "email"),
  ];
  const kinds = [...new Set([...activityComposerKinds(kind), ...items.map(activityKind), ...(filter.kinds ?? [])])].sort();
  const groups = activityTimeline(items, filter, group, now, me?._id);
  const count = groups.reduce((sum, { rows }) => sum + rows.length, 0);
  const visible = Math.max(paged, groups.flatMap(({ rows }) => rows).findIndex(({ item }) => "id" in item && item.id === entry) + 1);
  const page = [];
  let remaining = visible;
  for (const { label, rows } of groups) {
    if (remaining <= 0) break;
    if (rows.length) page.push({ label, rows: rows.slice(0, remaining) });
    remaining -= rows.length;
  }
  const kindLabel = (kind: string) => Object.hasOwn(ACTIVITY_LABELS, kind) ? ACTIVITY_LABELS[kind as keyof typeof ACTIVITY_LABELS] : kind;
  const set = (next: typeof filter) => { setFilter(next); setVisible(limit); };

  return <section aria-label={section.title} className="record-panel record-panel-pad grid record-field-grid">
    <h2 className="record-block-heading record-section-title">{section.title}</h2>
    {offers.length > 0 && <LogActivity targets={[{ object, id }, ...(companyId ? [{ object: "account", id: companyId }] : [])]} contacts={contacts}
      composer={{ draftKey, controls: offers.map((offer) => offer.kind === "email" ? { ...offer, label: ACTIVITY_LABELS.email } : offer),
        email: email && emailOffer && <EmailDraft id={id} email={email} accounts={accounts} disabled={emailOffer.disabled} label={emailOffer.label} draftKey={draftKey} /> }}
      onLogged={() => setNow(Date.now())} />}
    <div className="flex flex-wrap items-center record-field-grid" aria-label="Activity filters" role="group">
      <SelectField aria-label="Activity range" value={filter.range ?? "all"} options={ranges} className="record-value"
        onValueChange={(range) => set({ ...filter, range: range as typeof filter.range })} />
      <label className="flex items-center gap-1 record-value">
        <input type="checkbox" checked={filter.mine ?? false} onChange={(event) => set({ ...filter, mine: event.target.checked })} /> Only mine
      </label>
    </div>
    {kinds.length > 0 && <details>
      <RecordSummary className="record-value">Activity types{filter.kinds && ` (${filter.kinds.length})`}</RecordSummary>
      <div className="flex flex-wrap record-field-grid record-field-row">
        <button type="button" className={btn} onClick={() => set({ ...filter, kinds: undefined })}>All types</button>
        {kinds.map((kind) => <label key={kind} className="flex items-center gap-1 record-value">
          <input type="checkbox" checked={filter.kinds?.includes(kind) ?? true} onChange={(event) => {
            const shown = filter.kinds ?? kinds;
            set({ ...filter, kinds: event.target.checked ? [...shown, kind] : shown.filter((value) => value !== kind) });
          }} /> {kindLabel(kind)}
        </label>)}
      </div>
    </details>}
    {moduleActivityUnavailable && <p role="status" className="record-meta">Module activities are unavailable. Open the module to view its records.</p>}
    {!count && <p className="record-meta">{activities ? "No matching activities." : "Loading activities…"}</p>}
    <CrmEntryStatuses items={page.flatMap(({ rows }) => rows.map(({ item }) => item))}>
    {page.map(({ label, rows }) => (
      <div key={label} className="record-panel-divider-top record-field-row">
        {label && <h3 className="record-section-title">{label}</h3>}
        <ul>
          {rows.map(({ item, at, date }) => {
            const owner = activityOwner(item);
            const member = owner && (team?.find((m) => m._id === owner)?.name ?? "A teammate");
            const via = item.kind === "email" && item.event.kind === "sent" && item.event.via;
            const details = [kindLabel(activityKind(item)), activityDetail(item), via ? `${member || "A teammate"}, through ${via.name}` : member];
            const when = new Date(at);
            return <li key={item.kind === "email" ? item.key : item.id} className="flex flex-wrap justify-between gap-x-3 record-field-row border-b border-border last:border-b-0">
              <div className="min-w-0 break-words record-value">
                <ActivityEntry item={item} outcome={item.kind === "email" ? dealEmails?.answers[item.key] : undefined} />
                <div className="record-meta">{details.filter(Boolean).join(" · ")}</div>
              </div>
              <time className="record-meta" dateTime={date ?? when.toISOString()}>{date ? when.toLocaleDateString() : when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
            </li>;
          })}
        </ul>
      </div>
    ))}
    </CrmEntryStatuses>
    {count > visible && <button type="button" className={`${btn} justify-self-start`} onClick={() => setVisible(visible + limit)}>Show more</button>}
  </section>;
}
