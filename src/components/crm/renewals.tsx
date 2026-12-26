"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Renewal } from "../../../convex/renewals";
import { later, RENEWAL_LEAD_DAYS } from "../../../convex/lib/renewals";
import { saveProblem } from "@/components/records/board-move";
import { readRegisterRow } from "@/components/records/list-operations";
import { editParty, type Patch } from "@/components/records/party-edit";
import { announceRecordsSaved } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { dayOf } from "@/lib/day-words";
import { formatDealAmount } from "@/lib/deal-money";
import { getErrorMessage } from "@/lib/utils";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { NewDeal } from "./new-deal";

/** When to come back to a customer, in one press. */
export const COME_BACK = [["3 months", 3], ["6 months", 6], ["12 months", 12]] as const;

/** Saves a company's fields. A refusal is an error to show; `expectedVersion` refuses a company changed since. */
export async function saveCompany(client: ViewerClient, id: string, values: Patch, { key = crypto.randomUUID() as string, expectedVersion }: { key?: string; expectedVersion?: number } = {}) {
  const out = await editParty({ write: (args) => client.action(api.objects.writeScoped, args) }, { object: "account", id, values, idempotencyKey: key, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
  if (out.status === "invalid" || out.status === "conflict") throw new Error(saveProblem(out) ?? out.status);
  return out;
}

/** Puts a company's fields back as they were, unless it changed since. */
function restoreCompany(session: ViewerSession, { id, name, was, version }: { id: string; name: string; was: Patch; version: number }) {
  return session.run((client) => saveCompany(client, id, was, { expectedVersion: version }), ({ saves }) => {
    announceRecordsSaved(session, saves, ["account"]);
    void viewerToast(session).success(`${name} is back as it was`);
  }, () => { void viewerToast(session).error(`${name} has changed since, so it stays as it is. Open it to change it.`); });
}

/** Why a customer is listed: what they bought, when, and when it ends, as far as the viewer may see it. */
export function RenewalReason({ row, today }: { row: Renewal; today: string }) {
  const { bought, date } = row;
  const money = bought && formatDealAmount({ amount: bought.amount ?? undefined, currency: bought.currency ?? undefined });
  const past = date < today;
  return (
    <p className="break-words">
      {bought ? <>Bought {bought.name}{money ? ` (${money})` : ""}{bought.closeDate ? ` on ${dayOf(bought.closeDate)}` : ""}. </> : null}
      <span className={past ? "text-destructive" : undefined}>{row.from === "contract" ? `The contract ${past ? "ended" : "ends"} ${dayOf(date)}` : `Renewal date ${past ? "was " : ""}${dayOf(date)}`}.</span>
    </p>
  );
}

/** What takes a customer off the list: the next deal, a later day, or that they are not coming back. `onDone` as soon as it is saved. */
export function RenewalActions({ row, today, onDone }: { row: Renewal; today: string; onDone: () => void }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const description = useQuery(api.objects.describe, { object: "account", includeMethods: false });
  const [picking, setPicking] = useState(false);
  const [day, setDay] = useState("");
  const [saving, setSaving] = useState(false);
  const sets = (field: string) => Boolean(description?.writable && !description.readOnlyFields.includes(field) && !mine.preview);
  const { id, name } = row.company;
  const first = later(today, { days: RENEWAL_LEAD_DAYS + 1 });

  function save(values: Patch, said: string) {
    setSaving(true);
    void session.run(async (client) => {
      const { row: company, binned } = await readRegisterRow(client, "account", id);
      if (!company || binned) throw new Error(`${name} is not here any more`);
      const was = Object.fromEntries(Object.keys(values).map((f) => [f, (company.values[f] ?? null) as Patch[string]]));
      return { was, ...await saveCompany(client, id, values, { expectedVersion: company.version }) };
    }, ({ was, version, saves }) => {
      setSaving(false);
      setPicking(false);
      announceRecordsSaved(session, saves, ["account"]);
      void viewerToast(session).success(said, { duration: 12_000, action: { label: "Undo", onClick: () => void restoreCompany(session, { id, name, was, version }) } });
      onDone();
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }
  const comeBack = (day: string) => save({ renewalDate: day }, `${name} comes up again ${dayOf(day)}. Home shows them a month before.`);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <NewDeal label="Open renewal" dealType="renewal" person={row.person} company={row.company} onCreated={onDone} />
        <NewDeal label="Sell them more" dealType="expansion" person={row.person} company={row.company} onCreated={onDone} />
        {sets("renewalDate") && <button type="button" className="view-action" aria-expanded={picking} disabled={saving} onClick={() => setPicking(!picking)}>Set a later date</button>}
        {sets("customerStatus") && <button type="button" className="view-action" disabled={saving} aria-label={`${name} is not coming back`}
          onClick={() => save({ customerStatus: "not_customer", ...(sets("status") ? { status: "disqualified" } : {}) }, `${name} is marked not a customer`)}>Not coming back</button>}
      </div>
      {picking && <div role="group" aria-label={`When ${name} comes up again`} className="flex flex-wrap items-center gap-2">
        {COME_BACK.map(([label, months]) => <button key={label} type="button" className="view-action" disabled={saving} onClick={() => comeBack(later(today, { months }))}>In {label}</button>)}
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); comeBack(day); }}>
          <input type="date" aria-label="Another day" required min={first} value={day} onChange={(e) => setDay(e.target.value)} className="border border-border bg-background px-2 py-1 text-sm" />
          <button type="submit" className="view-action" disabled={saving || !day}>Set</button>
        </form>
        <span className="text-xs text-muted-foreground">For a day before {dayOf(first)}, plan a follow-up.</span>
      </div>}
    </div>
  );
}
