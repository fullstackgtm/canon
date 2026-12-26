"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { LostBuyer } from "../../../convex/lostBuyers";
import { later } from "../../../convex/lib/renewals";
import { RecordLink } from "@/components/records/record-context";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { dayOf } from "@/lib/day-words";
import { formatDealAmount } from "@/lib/deal-money";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { SourceLine } from "./last-note";
import { NewDeal } from "./new-deal";
import { COME_BACK } from "./renewals";

/** What a lost buyer was going to buy, when and why they didn't, who else was on it and what was said last, as recorded. */
export function LostReason({ row }: { row: LostBuyer }) {
  const { deal, reason, back, person, people, said } = row;
  const money = formatDealAmount({ amount: deal.amount ?? undefined, currency: deal.currency ?? undefined });
  const others = people.filter((p) => p.id !== person?.id);
  return <>
    <p className="break-words">
      Lost <RecordLink object="deal" id={deal.id} recordName={deal.name} className="underline">{deal.name}</RecordLink>{money ? ` (${money})` : ""} on {dayOf(deal.lostOn)}{reason ? `: ${reason}` : ""}.
      {!reason && (row.reasonHidden ? " Your role doesn’t show why." : " No reason was recorded.")}
      {back.said && ` Set to come back ${dayOf(back.on)}.`}
    </p>
    {deal.about && <p className="line-clamp-2 break-words text-xs text-muted-foreground">On the deal: {deal.about}</p>}
    {others.length > 0 && <p className="break-words text-xs text-muted-foreground">Also on it: {others.map((p, i) => <span key={p.id}>{i > 0 && ", "}<RecordLink object="contact" id={p.id} recordName={p.name} className="hover:underline">{p.name}</RecordLink>{p.title ? ` (${p.title})` : ""}</span>)}</p>}
    <p className="line-clamp-3 break-words text-xs text-muted-foreground">{said ? <>Last: <SourceLine source={said} /></> : "Nothing that was said with them is on record."}</p>
  </>;
}

/**
 * When to try a lost deal again: a later day, or never. Only the deal is answered for, so its company keeps its status and
 * can still be sold something else, unlike a customer's "Not coming back" (renewals.tsx). `onDone` as soon as it is saved.
 */
function WhenAgain({ id, name, today, onDone, onUndone }: { id: string; name: string; today: string; onDone?: () => void; onUndone?: () => void }) {
  const session = useViewerSession();
  const [picking, setPicking] = useState(false);
  const [day, setDay] = useState("");
  const [saving, setSaving] = useState(false);
  const dealId = id as Id<"canonEntities">;

  function save(on: string | null) {
    setSaving(true);
    void session.run((client) => client.mutation(api.lostBuyers.tryAgain, { id: dealId, on }), ({ at }) => {
      setSaving(false);
      setPicking(false);
      const undo = () => void session.run((client) => client.mutation(api.lostBuyers.takeBack, { id: dealId, at }), (back) => {
        if (back) void viewerToast(session).success(`${name} is back as it was`);
        else void viewerToast(session).error(`${name} has changed since, so it stays as it is. Open the deal to change it.`);
        onUndone?.();
      }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
      void viewerToast(session).success(on ? `${name} comes up again ${dayOf(on)}` : `Home won’t bring ${name} up again`, { duration: 12_000, action: { label: "Undo", onClick: undo } });
      onDone?.();
    }, (cause) => { setSaving(false); void viewerToast(session).error(getErrorMessage(cause)); });
  }

  return <>
    <button type="button" className="view-action" aria-expanded={picking} disabled={saving} onClick={() => setPicking(!picking)}>Set a later date</button>
    <button type="button" className="view-action" disabled={saving} aria-label={`${name} is not coming back`} onClick={() => save(null)}>Not coming back</button>
    {picking && <div role="group" aria-label={`When ${name} comes up again`} className="flex basis-full flex-wrap items-center gap-2">
      {COME_BACK.map(([label, months]) => <button key={label} type="button" className="view-action" disabled={saving} onClick={() => save(later(today, { months }))}>In {label}</button>)}
      <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); save(day); }}>
        <input type="date" aria-label="Another day" required min={later(today, { days: 1 })} value={day} onChange={(e) => setDay(e.target.value)} className="border border-border bg-background px-2 py-1 text-sm" />
        <button type="submit" className="view-action" disabled={saving || !day}>Set</button>
      </form>
    </div>}
  </>;
}

/** What takes a lost buyer off the list: a new deal, which leaves the loss in every report, a later day, or that they are not coming back. */
export function LostActions({ row, today, onDone, onUndone }: { row: LostBuyer; today: string; onDone: () => void; onUndone: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <NewDeal label="Start again" person={row.person} company={row.company} onCreated={onDone} />
      {row.mayAnswer && <WhenAgain id={row.id} name={row.company?.name ?? row.deal.name} today={today} onDone={onDone} onUndone={onUndone} />}
    </div>
  );
}

/** On a lost deal's page: when it comes up again, as someone said, and the same choice. Nothing on any other deal. */
export function LostDealAgain({ id, name }: { id: Id<"canonEntities">; name: string }) {
  const today = useLocalDay();
  const lost = useQuery(api.lostBuyers.answer, { id });
  if (!lost || (!lost.said && !lost.mayAnswer)) return null;
  const { said } = lost, by = said?.by ? `, as ${said.by} said` : "";
  return (
    <div className="flex flex-wrap items-center gap-2 border border-border p-3 text-sm" data-testid="lost-deal-again">
      <p className="min-w-0 flex-1 basis-64">{!said ? "Home brings a lost buyer back when it is time to try again." : said.on ? `Comes up again on Home ${dayOf(said.on)}${by}.` : `Not coming back${by}. Home won’t bring this deal up again.`}</p>
      {lost.mayAnswer && <WhenAgain id={id} name={name} today={today} />}
    </div>
  );
}
