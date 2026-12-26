"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { dealRequest, type DealField } from "../../../convex/lib/crmDeals";
import { ENTRY_KINDS, entryRequest, GRANT_KINDS, HUBSPOT_BODY, KIND_PLURAL, type EntryKind, type GrantKind } from "../../../convex/lib/crmEntries";
import { SALESFORCE_ENTRY, salesforceRequest, USUAL } from "../../../convex/lib/crmEntriesSalesforce";
import { CRM_NAME } from "@/components/records/crm-note";
import { Panel } from "@/components/salesforce-sync/ui";
import { useViewerSession } from "@/components/shell/viewer-session";
import { Button } from "@/components/ui/button";
import { cn, getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

const KIND_LABEL: Record<GrantKind, string> = { call: "Calls", note: "Notes", meeting: "Meetings", deal: "Deals: stage, amount and close date" };
const PLURAL: Record<GrantKind, string> = { ...KIND_PLURAL, deal: "deal changes" };
const FIELD: Record<DealField, string> = { stage: "stage", amount: "amount", closeDate: "close date" };

/** Made-up entries. The CRM gets of a real one what `entryRequest` or `salesforceRequest` makes of these. */
const SAMPLE: Record<EntryKind, Record<string, unknown>> = {
  call: { subject: "Pricing", callAt: Date.UTC(2027, 0, 12, 15, 30), direction: "outbound", durationSeconds: 540, outcome: "connected", notes: "Wants a quote for 40 seats.\nCall back Thursday." },
  note: { body: "Budget is approved. Legal reviews next week." },
  meeting: { title: "Demo", startAt: Date.UTC(2027, 0, 14, 16), endAt: Date.UTC(2027, 0, 14, 16, 45), location: "Zoom", outcome: "completed", notes: "Showed the import. They want SSO." },
};
type Provider = "hubspot" | "salesforce";
/** The CRMs' own names for what is written. */
const PROPERTY: Record<string, string> = {
  hs_timestamp: "Activity date", hs_call_title: "Title", hs_call_direction: "Direction", hs_call_duration: "Duration", hs_call_disposition: "Outcome", hs_call_status: "Status", hs_call_body: "Notes",
  hs_meeting_title: "Title", hs_meeting_start_time: "Start", hs_meeting_end_time: "End", hs_meeting_location: "Location", hs_meeting_outcome: "Outcome", hs_meeting_body: "Description", hs_note_body: "Note",
  pipeline: "Pipeline", dealstage: "Deal stage", amount: "Amount", closedate: "Close date",
  StageName: "Stage", Amount: "Amount", CloseDate: "Close Date",
  ActivityDate: "Due Date", TaskSubtype: "Task Subtype", CallType: "Call Type", CallDurationInSeconds: "Call Duration", CallDisposition: "Call Result", StartDateTime: "Start", EndDateTime: "End", Description: "Comments",
};
const WORDS = {
  hubspot: {
    asA: (kind: EntryKind) => `A ${kind} in HubSpot`,
    on: "The company, people and deal it is about, if they are in HubSpot",
    won: "A deal marked won, in HubSpot",
    only: "to that one deal. Its amount goes in the currency it has in HubSpot. A lost deal’s reason stays in Canon.",
    property: "HubSpot property", other: "Salesforce", copies: "HubSpot can copy activities there",
  },
  salesforce: {
    asA: (kind: EntryKind) => `A ${kind} in Salesforce: ${SALESFORCE_ENTRY[kind] === "Event" ? "an event" : kind === "call" ? "a completed call" : "a completed task"}`,
    on: "One contact, and the opportunity or else the account it is about, if they are in Salesforce",
    won: "A deal marked won, in Salesforce", only: "to that one opportunity. The stage has to be one its sales process has, and the amount goes in the currency it has in Salesforce. A lost deal’s reason stays in Canon.",
    property: "Salesforce field", other: "HubSpot", copies: "HubSpot can copy activities from Salesforce",
  },
} as const;
/** A made-up deal, marked won. The CRM gets of a real one what `dealRequest` makes of this. */
const dealExample = (provider: Provider) => dealRequest(provider, "0", { stage: { id: provider === "hubspot" ? "Closed won" : "Closed Won", pipeline: "Sales Pipeline" }, amount: 24_000, closeDate: "2027-01-14" }).properties;

function shown(property: string, value: string | number | boolean): string {
  if (property === "CallDurationInSeconds") return `${value} seconds`;
  if (property === "ActivityDate") return new Date(String(value)).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });
  if (typeof value !== "string") return String(value);
  if (property === "hs_call_disposition") return "Connected";
  if (property === "hs_call_duration") return `${Number(value) / 60_000} minutes`;
  if (/^[A-Z_]+$/.test(value)) return value[0] + value.slice(1).toLowerCase().replaceAll("_", " ");
  if (/T.*Z$/.test(value)) return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return Object.values(HUBSPOT_BODY).includes(property) ? value.replaceAll("<br>", "\n") : value;
}

function Example({ provider, kind, by }: { provider: Provider; kind: EntryKind; by: string }) {
  const crm = CRM_NAME[provider];
  const entry = { kind, values: SAMPLE[kind], createdAt: Date.UTC(2027, 0, 12, 15, 40), by, ref: "cn4f1c09a27be35d8860a1b2c3", on: [] };
  const properties: Record<string, string | number | boolean> = provider === "hubspot" ? entryRequest(entry).properties : salesforceRequest({ ...entry, takes: USUAL }).properties;
  return (
    <div className="border border-border p-3" data-testid={`crm-writing-example-${kind}`}>
      <p className="mb-2 text-xs font-medium">{WORDS[provider].asA(kind)}</p>
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {Object.entries(properties).map(([property, value]) => (
          <div key={property} className="contents">
            <dt className="text-muted-foreground">{PROPERTY[property] ?? property}</dt>
            <dd className="whitespace-pre-line break-words">{shown(property, value)}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">Owner</dt>
        <dd>The {kind}’s owner, if they have a {crm} user with the same email{provider === "salesforce" && ", else the user Canon connects as"}</dd>
        <dt className="text-muted-foreground">On</dt>
        <dd>{WORDS[provider].on}</dd>
      </dl>
    </div>
  );
}

function DealExample({ provider }: { provider: Provider }) {
  return (
    <div className="border border-border p-3" data-testid="crm-writing-example-deal">
      <p className="mb-2 text-xs font-medium">{WORDS[provider].won}</p>
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {Object.entries(dealExample(provider)).map(([property, value]) => (
          <div key={property} className="contents">
            <dt className="text-muted-foreground">{PROPERTY[property] ?? property}</dt>
            <dd className="break-words">{property.toLowerCase() === "closedate" ? new Date(value!).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" }) : property.toLowerCase() === "amount" ? Number(value).toLocaleString() : value}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">Nothing else</dt>
        <dd>Only what the person changed is sent, {WORDS[provider].only}</dd>
      </dl>
    </div>
  );
}

const and = new Intl.ListFormat("en", { type: "conjunction" });
const list = (kinds: readonly GrantKind[]) => and.format(GRANT_KINDS.filter((k) => kinds.includes(k)).map((k) => PLURAL[k]));

/** An admin's switch to have what people log here, and how they move deals, written to a CRM too, with what it gets (docs/crm-activity-writeback.md, docs/crm-deal-writeback.md). */
export function CrmWriting({ provider }: { provider: Provider }) {
  const crm = CRM_NAME[provider];
  const now = useQuery(api.crmEntries.writing, { provider });
  const session = useViewerSession();
  const [picked, setPicked] = useState<readonly GrantKind[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!now) return null;

  const kinds = picked ?? now.kinds;
  const on = now.kinds.length > 0;
  const entries = ENTRY_KINDS.filter((k) => kinds.includes(k));
  const changed = GRANT_KINDS.some((k) => kinds.includes(k) !== now.kinds.includes(k));
  const save = (client: Parameters<Parameters<typeof session.run<null>>[0]>[0]) => client.action(api.crmEntryActions.save, { provider, kinds: [...kinds] });
  const run = (work: Parameters<typeof session.run<null>>[0], done: string) => {
    setBusy(true);
    setProblem(null);
    void session.run(work, () => {
      setBusy(false);
      setPicked(null);
      void viewerToast(session).success(done);
      return undefined;
    }, (error) => {
      setBusy(false);
      setProblem(getErrorMessage(error));
    });
  };
  const turnOff = () => run((client) => client.mutation(api.crmEntries.turnOff, { provider }), `Off. Nothing more is written to ${crm}.`);

  return (
    <Panel title={`Write what people do here to ${crm}`} testId="crm-writing">
      <div className="space-y-4 text-sm">
        <p>
          {on && !now.stopped ? <>On for {list(now.kinds)}. {now.by ?? "An admin"} allowed it on {new Date(now.at!).toLocaleDateString()}.</>
            : on ? <span className="text-warning">Stopped: {now.stopped}.</span>
            : "Off. Calls, notes and meetings logged in Canon, and deals moved in it, stay in Canon."}
        </p>
        {now.bothConnected ? !on && <p className="text-muted-foreground">It stays off while {WORDS[provider].other} is connected too: {WORDS[provider].copies}, and Canon would bring them in a second time.</p>
          : now.mayChange ? (
            <>
              <p className="max-w-prose text-muted-foreground">
                Only what a person does from then on, five minutes after they do it. Nothing from before is sent, and nothing an agent, a rule or an import does.{kinds.includes("deal") && " Where a deal differs, a person can send what Canon has then, whoever set it."}
              </p>
              <fieldset disabled={busy} className="space-y-2">
                <legend className="sr-only">What to write to {crm}</legend>
                {GRANT_KINDS.map((kind) => {
                  const role = now.keptBy[kind];
                  return (
                    <label key={kind} className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1" checked={kinds.includes(kind)} disabled={role !== null && !kinds.includes(kind)}
                        onChange={(e) => setPicked(e.target.checked ? [...kinds, kind] : kinds.filter((k) => k !== kind))} />
                      <span>
                        {KIND_LABEL[kind]}
                        {role !== null && <span className="block text-xs text-muted-foreground">Stay in Canon: the role {role} can’t see all of them here, and in {crm} it could.</span>}
                        {kind === "deal" && now.mapped.length > 0 && <span className="block text-xs text-muted-foreground">The {and.format(now.mapped.map((f) => FIELD[f]))} {now.mapped.length > 1 ? "stay" : "stays"} in Canon: this workspace reads {now.mapped.length > 1 ? "them" : "it"} from another {WORDS[provider].property}.</span>}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
              {kinds.length > 0 && <div className={cn("grid gap-3", kinds.length === 4 ? "lg:grid-cols-2" : "lg:grid-cols-3")}>{entries.map((kind) => <Example key={kind} provider={provider} kind={kind} by={now.viewer} />)}{kinds.includes("deal") && <DealExample provider={provider} />}</div>}
              {entries.length > 0 && <p className="max-w-prose text-xs text-muted-foreground">Calls, notes and meetings go once, as a copy: a planned meeting after it starts. Editing or deleting one in Canon later doesn’t change the copy.</p>}
              {kinds.includes("deal") && <p className="max-w-prose text-xs text-muted-foreground">Canon looks at the deal in {crm} first. If someone changed the same field there, nothing is overwritten: the deal in Canon shows both, and the person chooses.</p>}
              {provider === "salesforce" && entries.length > 0 && <p className="max-w-prose text-xs text-muted-foreground">{kinds.includes("note") && "Salesforce’s reports count a note as a completed task. "}Customers who sign in to a Salesforce portal aren’t shown any of them.</p>}
              {entries.some((k) => k !== "note") && <p className="max-w-prose text-xs text-muted-foreground">If {provider === "hubspot" ? "HubSpot already logs calls or meetings itself, from a phone system or a calendar" : "something else already logs calls or meetings there, such as Einstein Activity Capture, a phone system or a call recorder"}, leave that kind off, or it will be there twice.</p>}
              {problem && <p role="alert" className="max-w-prose text-warning">{problem}</p>}
              <div className="flex flex-wrap gap-2">
                {(changed || (on && now.stopped !== null)) && kinds.length > 0 ? (
                  <Button size="sm" disabled={busy} onClick={() => run(save, `On for ${list(kinds)}`)}>{busy ? `Checking with ${crm}…` : `Write ${list(kinds)} to ${crm}`}</Button>
                ) : on && provider === "salesforce" && (
                  // What Salesforce no longer lets Canon write sends the admin here: this names what is missing.
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => run(save, `Canon may write ${list(kinds)} to ${crm}`)}>{busy ? `Checking with ${crm}…` : "Check permissions"}</Button>
                )}
                {on && <Button size="sm" variant="outline" disabled={busy} onClick={turnOff}>Turn off</Button>}
              </div>
            </>
          ) : <p className="text-muted-foreground">An admin can change this.</p>}
        {now.bothConnected && on && now.mayChange && <Button size="sm" variant="outline" disabled={busy} onClick={turnOff}>Turn off</Button>}
      </div>
    </Panel>
  );
}
