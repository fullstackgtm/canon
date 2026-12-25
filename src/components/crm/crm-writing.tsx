"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { ENTRY_KINDS, entryRequest, HUBSPOT_BODY, KIND_PLURAL, type EntryKind } from "../../../convex/lib/crmEntries";
import { Panel } from "@/components/salesforce-sync/ui";
import { useViewerSession } from "@/components/shell/viewer-session";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

const KIND_LABEL: Record<EntryKind, string> = { call: "Calls", note: "Notes", meeting: "Meetings" };

/** Made-up entries. HubSpot gets of a real one what `entryRequest` makes of these. */
const SAMPLE: Record<EntryKind, Record<string, unknown>> = {
  call: { subject: "Pricing", callAt: Date.UTC(2027, 0, 12, 15, 30), direction: "outbound", durationSeconds: 540, outcome: "connected", notes: "Wants a quote for 40 seats.\nCall back Thursday." },
  note: { body: "Budget is approved. Legal reviews next week." },
  meeting: { title: "Demo", startAt: Date.UTC(2027, 0, 14, 16), endAt: Date.UTC(2027, 0, 14, 16, 45), location: "Zoom", outcome: "completed", notes: "Showed the import. They want SSO." },
};
/** HubSpot's own names for what is written. */
const PROPERTY: Record<string, string> = {
  hs_timestamp: "Activity date", hs_call_title: "Title", hs_call_direction: "Direction", hs_call_duration: "Duration", hs_call_disposition: "Outcome", hs_call_status: "Status", hs_call_body: "Notes",
  hs_meeting_title: "Title", hs_meeting_start_time: "Start", hs_meeting_end_time: "End", hs_meeting_location: "Location", hs_meeting_outcome: "Outcome", hs_meeting_body: "Description", hs_note_body: "Note",
};

function shown(property: string, value: string): string {
  if (property === "hs_call_disposition") return "Connected";
  if (property === "hs_call_duration") return `${Number(value) / 60_000} minutes`;
  if (/^[A-Z_]+$/.test(value)) return value[0] + value.slice(1).toLowerCase().replaceAll("_", " ");
  if (/T.*Z$/.test(value)) return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return Object.values(HUBSPOT_BODY).includes(property) ? value.replaceAll("<br>", "\n") : value;
}

function Example({ kind, by }: { kind: EntryKind; by: string }) {
  const { properties } = entryRequest({ kind, values: SAMPLE[kind], createdAt: Date.UTC(2027, 0, 12, 15, 40), by, ref: "cn4f1c09a27be35d8860a1b2c3", on: [] });
  return (
    <div className="border border-border p-3" data-testid={`crm-writing-example-${kind}`}>
      <p className="mb-2 text-xs font-medium">A {kind} in HubSpot</p>
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {Object.entries(properties).map(([property, value]) => (
          <div key={property} className="contents">
            <dt className="text-muted-foreground">{PROPERTY[property] ?? property}</dt>
            <dd className="whitespace-pre-line break-words">{shown(property, value)}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">Owner</dt>
        <dd>The {kind}’s owner, if they have a HubSpot user with the same email</dd>
        <dt className="text-muted-foreground">On</dt>
        <dd>The company, people and deal it is about, if they are in HubSpot</dd>
      </dl>
    </div>
  );
}

const list = (kinds: readonly EntryKind[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(ENTRY_KINDS.filter((k) => kinds.includes(k)).map((k) => KIND_PLURAL[k]));

/** An admin's switch to have what people log here written to HubSpot too, with what HubSpot gets (docs/crm-activity-writeback.md). */
export function CrmWriting() {
  const now = useQuery(api.crmEntries.writing, {});
  const session = useViewerSession();
  const [picked, setPicked] = useState<readonly EntryKind[] | null>(null);
  const [busy, setBusy] = useState(false);
  if (!now) return null;

  const kinds = picked ?? now.kinds;
  const on = now.kinds.length > 0;
  const changed = ENTRY_KINDS.some((k) => kinds.includes(k) !== now.kinds.includes(k));
  const run = (work: Parameters<typeof session.run<null>>[0], done: string) => {
    setBusy(true);
    void session.run(work, () => {
      setBusy(false);
      setPicked(null);
      void viewerToast(session).success(done);
      return undefined;
    }, (error) => {
      setBusy(false);
      void viewerToast(session).error(getErrorMessage(error));
    });
  };
  const turnOff = () => run((client) => client.mutation(api.crmEntries.turnOff, {}), "Off. Nothing more is written to HubSpot.");

  return (
    <Panel title="Write what people log to HubSpot" testId="crm-writing">
      <div className="space-y-4 text-sm">
        <p>
          {on && !now.stopped ? <>On for {list(now.kinds)}. {now.by ?? "An admin"} allowed it on {new Date(now.at!).toLocaleDateString()}.</>
            : on ? <span className="text-warning">Stopped: {now.stopped}.</span>
            : "Off. Calls, notes and meetings logged in Canon stay in Canon."}
        </p>
        {now.salesforce ? !on && <p className="text-muted-foreground">It stays off while Salesforce is connected too: HubSpot can copy activities there, and Canon would bring them in a second time.</p>
          : now.mayChange ? (
            <>
              <p className="max-w-prose text-muted-foreground">
                HubSpot gets a copy of each one a person logs from then on, five minutes after they save it, or after a planned meeting starts. Nothing logged before is sent, and nothing an agent logs. Editing or deleting it in Canon later doesn’t change the copy.
              </p>
              <fieldset disabled={busy} className="space-y-2">
                <legend className="sr-only">What to write to HubSpot</legend>
                {ENTRY_KINDS.map((kind) => {
                  const role = now.keptBy[kind];
                  return (
                    <label key={kind} className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1" checked={kinds.includes(kind)} disabled={role !== null && !kinds.includes(kind)}
                        onChange={(e) => setPicked(e.target.checked ? [...kinds, kind] : kinds.filter((k) => k !== kind))} />
                      <span>
                        {KIND_LABEL[kind]}
                        {role !== null && <span className="block text-xs text-muted-foreground">Stay in Canon: the role {role} can’t see all of them here, and in HubSpot it could.</span>}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
              {kinds.length > 0 && <div className="grid gap-3 lg:grid-cols-3">{ENTRY_KINDS.filter((k) => kinds.includes(k)).map((kind) => <Example key={kind} kind={kind} by={now.viewer} />)}</div>}
              {kinds.some((k) => k !== "note") && <p className="max-w-prose text-xs text-muted-foreground">If HubSpot already logs calls or meetings itself, from a phone system or a calendar, leave that kind off, or it will be there twice.</p>}
              <div className="flex flex-wrap gap-2">
                {(changed || (on && now.stopped !== null)) && kinds.length > 0 && (
                  <Button size="sm" disabled={busy} onClick={() => run((client) => client.action(api.crmEntryActions.save, { kinds: [...kinds] }), `On for ${list(kinds)}`)}>{busy ? "Checking with HubSpot…" : `Write ${list(kinds)} to HubSpot`}</Button>
                )}
                {on && <Button size="sm" variant="outline" disabled={busy} onClick={turnOff}>Turn off</Button>}
              </div>
            </>
          ) : <p className="text-muted-foreground">An admin can change this.</p>}
        {now.salesforce && on && now.mayChange && <Button size="sm" variant="outline" disabled={busy} onClick={turnOff}>Turn off</Button>}
      </div>
    </Panel>
  );
}
