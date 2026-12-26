"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { waitOf, WAIT_MONTHS } from "../../../convex/lib/lostDeals";
import { contractEnd, later, saidFrom } from "../../../convex/lib/renewals";
import { COME_BACK, saveCompany } from "@/components/crm/renewals";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { TASKS_CHANGED } from "@/components/tasks/due-count";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select";
import { formatExactDealAmount } from "@/lib/deal-money";
import { isDone } from "@/lib/my-tasks";
import { viewerToast } from "@/lib/viewer-toast";
import type { ViewerClient, ViewerSession } from "@/lib/viewer-session";
import { getErrorMessage } from "@/lib/utils";
import type { Save } from "./board-move";
import { FieldInput, type CellValue, type FieldDescription } from "./fields";
import { readRegisterRow } from "./list-operations";
import { announceRecordsSaved, dispatchSaveEvent } from "./record-context";

export type ClosedDeal = NonNullable<FunctionReturnType<typeof api.dealClosing.asked>>;
type Item = FunctionArgs<typeof api.dealClosing.finish>["items"][number];
type OpenItem = Item & { name: string; when: string | null; ownerId: string | null };
type Done = FunctionArgs<typeof api.dealClosing.undo>["done"];

const OWN_WORDS = "own";
const input = "h-9 w-full border border-border bg-background px-2 text-sm";
const AMOUNT = { apiName: "amount", fieldId: "amount", label: "Amount", type: "currency" } as FieldDescription;

const showDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" });
/** What is still planned on the deal: its unfinished tasks and the meetings yet to come. */
async function openItems(client: ViewerClient, streamId: string): Promise<OpenItem[]> {
  const { activities } = await client.action(api.activityTargets.forRecord, { object: "deal", id: streamId });
  const now = Date.now();
  return activities.flatMap((a): OpenItem[] => {
    if ((a.kind !== "task" && a.kind !== "meeting") || a.version === undefined) return [];
    const common = { id: a.id as Id<"canonEntities">, version: a.version, ownerId: a.ownerId };
    if (a.kind === "task") return isDone(a.status) ? [] : [{ ...common, object: "task", was: a.status, name: a.subject, when: a.dueDate && `due ${showDay(a.dueDate)}` }];
    return a.startAt > now && (a.outcome ?? "scheduled") === "scheduled"
      ? [{ ...common, object: "meeting", was: a.outcome ?? null, name: a.title, when: new Date(a.startAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) }] : [];
  });
}

function announce(session: ViewerSession, saves: Save[]) {
  if (!saves.length) return;
  announceRecordsSaved(session, saves, ["deal", "task", "meeting"]);
  dispatchSaveEvent(session, new CustomEvent(TASKS_CHANGED, { detail: saves.at(-1) }));
}

const changedSince = (deal: ClosedDeal) => `${deal.name} has changed since. Open it to see how it stands.`;
const mayUndo = ({ may, from }: ClosedDeal) => Boolean((may.stage && from.stage) || (may.forecastCategory && from.forecastCategory));

/** Put the deal back as it was before it closed, and what the step did with it. `nameOf`: a task or meeting it left as it is. */
function undo(session: ViewerSession, streamId: Id<"canonEntities">, deal: ClosedDeal, done: Done, nameOf: (id: string) => string) {
  void session.run((client) => client.mutation(api.dealClosing.undo, { streamId, closing: deal.closing, done }), (out) => {
    announce(session, out?.saves ?? []);
    if (!out) void viewerToast(session).error(changedSince(deal));
    else if (out.left.length) void viewerToast(session).error(`${deal.name} is back as it was, but not ${out.left.map(nameOf).join(", ")}: changed since.`);
    else void viewerToast(session).success(`${deal.name} is back as it was`);
  }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
}

function Row({ label, hint, children }: { label: string; hint?: string | null; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <span className="text-sm font-medium" aria-hidden="true">{label}</span>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** The company of a won deal, for whoever may see and change what is said of it as a customer. */
type Company = { id: string; name: string; status: string | null; renewalDate: string | null; ownerId: string | null };
function useWonCompany(companyId: string | null) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const [company, setCompany] = useState<Company | null>(null);
  const rules = mine.objects.account, may = Boolean(companyId && rules && rules.fields.customerStatus !== "hidden" && !mine.preview);
  useEffect(() => {
    const text = (x: unknown) => (typeof x === "string" && x ? x : null);
    if (may) void session.run((client) => readRegisterRow(client, "account", companyId!), ({ row, binned }) => {
      setCompany(row && !binned ? { id: companyId!, name: row.title || "The company", status: text(row.values.customerStatus), renewalDate: text(row.values.renewalDate), ownerId: text(row.values.ownerId) } : null);
    }, () => undefined);
  }, [session, companyId, may]);
  return { company, setCompany, mayMark: Boolean(rules?.edit && !rules.fields.customerStatus), mayRenew: company !== null && !rules?.fields.renewalDate };
}

/** A won deal makes its company a customer, unless someone said it is not one: that stands until a person changes it, so ask. */
function StillNotCustomer({ company, onMarked }: { company: Company; onMarked: () => void }) {
  const session = useViewerSession();
  const { name } = company;
  const mark = () => void session.run((client) => saveCompany(client, company.id, { customerStatus: "customer" }), ({ saves }) => {
    onMarked();
    announceRecordsSaved(session, saves, ["account"]);
    void viewerToast(session).success(`${name} is a customer`);
  }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border border-border p-3 text-sm">
      <p className="min-w-0 flex-1 basis-48">{name} is marked “Not a customer”, so this win alone doesn’t change that.</p>
      <Button type="button" size="sm" variant="outline" onClick={mark}>Mark as customer</Button>
    </div>
  );
}

/** Asked once a deal is closed. The deal is saved already: every field here has an answer, and closing it changes nothing. */
export function DealClosedDialog({ streamId, deal, onClose }: { streamId: Id<"canonEntities">; deal: ClosedDeal; onClose: () => void }) {
  const session = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const team = useQuery(api.users.list, {});
  const { may } = deal;
  const [closeDate, setCloseDate] = useState(deal.closeDate ?? "");
  const [amount, setAmount] = useState<CellValue>(deal.amount);
  const listed = deal.lossReason === null || deal.reasons.includes(deal.lossReason);
  const [reason, setReason] = useState(listed ? deal.lossReason ?? "" : OWN_WORDS);
  const [ownWords, setOwnWords] = useState(listed ? "" : deal.lossReason ?? "");
  const [nextOn, setNextOn] = useState("");
  // When to come back to them. Until the person says, it is the day they had, else their contract's end.
  const { company, setCompany, mayMark, mayRenew } = useWonCompany(deal.won ? deal.companyId : null);
  const [renewOn, setRenewOn] = useState<string | null>(null);
  const [items, setItems] = useState<OpenItem[]>([]);
  const [finish, setFinish] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The last Save sent and its key: the same one sent again after a lost answer is one save, not two.
  const sent = useRef({ body: "", key: "" });

  const list = useCallback((again?: true) => {
    void session.run((client) => openItems(client, streamId), (found) => {
      const mayFinish = found.filter((i) => mine.objects[i.object]?.edit && !mine.objects[i.object]?.fields[i.object === "task" ? "status" : "outcome"] && !mine.preview);
      setItems(mayFinish);
      // A lost deal's plans are over; a won one's may be the start of the work. Read again, what the person ticked stands.
      setFinish((ticked) => new Set(mayFinish.filter((i) => (again ? ticked.has(i.id) : !deal.won)).map((i) => i.id)));
    }, () => undefined);
  }, [session, streamId, deal.won, mine]);
  useEffect(() => list(), [list]);

  const canPlan = Boolean(mine.objects.task?.create) && !mine.preview;
  const nextStep = deal.won ? `Kick off ${deal.name}` : `Try ${deal.name} again`;
  const picks = deal.won ? [["Tomorrow", { days: 1 }], ["Next week", { days: 7 }]] as const : [["1 month", { months: 1 }], ["3 months", { months: 3 }], ["6 months", { months: 6 }]] as const;
  // With no day, Home goes by the words of the reason (lib/lostDeals.ts).
  const wait = deal.won ? null : waitOf((reason === OWN_WORDS ? ownWords.trim() : reason) || null);
  const comesBack = deal.won ? null : wait ? `With no day, Home brings them back after ${WAIT_MONTHS[wait]} months, unless something is planned or going on with them.` : "With this reason, Home doesn’t bring them back unless you pick a day.";
  const asksRenewal = mayRenew && !deal.oneTime && Object.values(may).some(Boolean);
  const contract = asksRenewal ? contractEnd({ isWon: true, dealType: null, revenueType: null, closeDate: closeDate || null, contractLengthMonths: deal.contractLengthMonths }) : null;
  // A contract that is over already is no day to choose.
  const ends = contract && contract >= deal.today ? contract : null;
  // A day that was said stands until it is near, or this deal is the renewal it was for (lib/renewals.ts).
  const had = company?.renewalDate && !deal.renewal && saidFrom(company.renewalDate) > deal.today ? company.renewalDate : null;
  const renews = renewOn ?? had ?? ends ?? "";
  // Kept on the deal with the rest of the step, so undoing or reopening the win takes it back. The others need no saving.
  const comesUpOn = asksRenewal && renewOn ? renewOn : null;
  const owner = (id: string | null) => (id && id !== me._id ? team?.find((u) => u._id === id)?.name ?? null : null);

  function close(done: Done) {
    onClose();
    const money = deal.won ? formatExactDealAmount({ amount: done.amount ? amount : deal.amount, currency: deal.currency }, "symbol") : null;
    void viewerToast(session).success(`${deal.name} is ${deal.won ? "won" : "lost"}${money ? `: ${money}` : ""}`, {
      ...(done.task || comesUpOn ? { description: [done.task && `${nextStep} is on your tasks for ${showDay(nextOn)}.`, comesUpOn && `${company!.name} comes up again ${showDay(comesUpOn)}.`].filter(Boolean).join(" ") } : {}),
      duration: 12_000,
      ...(mayUndo(deal) ? { action: { label: "Undo", onClick: () => undo(session, streamId, deal, done, nameOf) } } : {}),
    });
  }
  const nameOf = (id: string) => items.find((i) => i.id === id)?.name ?? "the follow-up task";
  const nothing: Done = { version: deal.version, amount: false, items: [], task: null };
  // Once told the deal has moved on, leaving says nothing more about how it closed.
  const skip = () => (problem === changedSince(deal) ? onClose() : close(nothing));

  async function save() {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    const lossReason = (reason === OWN_WORDS ? ownWords.trim() : reason) || null;
    const args = {
      streamId, seen: { closing: deal.closing, closeDate: deal.closeDate, amount: deal.amount, lossReason: deal.lossReason },
      values: {
        ...(may.closeDate && closeDate && closeDate !== deal.closeDate ? { closeDate } : {}),
        ...(deal.won && may.amount && amount !== deal.amount ? { amount: amount as number | null } : {}),
        ...(!deal.won && may.lossReason && lossReason !== deal.lossReason ? { lossReason } : {}),
      },
      items: items.filter((i) => finish.has(i.id)).map(({ object, id, version, was }) => ({ object, id, version, was })),
      ...(nextOn ? { next: { subject: nextStep, dueDate: nextOn } } : {}),
      ...(comesUpOn ? { comesUpOn } : {}),
    };
    const body = JSON.stringify(args);
    if (sent.current.body !== body) sent.current = { body, key: crypto.randomUUID() };
    await session.run((client) => client.mutation(api.dealClosing.finish, { ...args, key: sent.current.key }), (out) => {
      setSaving(false);
      if (!out) { setProblem(changedSince(deal)); return; }
      announce(session, out.saves);
      close(out.done);
    }, (cause) => {
      setSaving(false);
      setProblem(getErrorMessage(cause));
      list(true);
    });
  }

  const moved = deal.openCloseDate && deal.openCloseDate !== closeDate ? `It was expected ${showDay(deal.openCloseDate)}.` : null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) skip(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-none sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-6 text-base leading-snug">{deal.name} is {deal.won ? "won" : "lost"}</DialogTitle>
          <DialogDescription>{deal.won ? may.amount || may.closeDate ? "Saved. Check what it closed at." : "Saved." : may.lossReason ? "Saved. Say why, if you know." : "Saved."}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {!deal.won && may.lossReason && (
            <Row label="Reason">
              <SelectField aria-label="Reason" className="w-full" value={reason} onValueChange={setReason}
                options={[{ value: "", label: "Not given" }, ...deal.reasons.map((r) => ({ value: r, label: r })), { value: OWN_WORDS, label: "Something else" }]} />
              {reason === OWN_WORDS && <input aria-label="The reason in your words" placeholder="In your words" autoFocus maxLength={200} value={ownWords} onChange={(e) => setOwnWords(e.target.value)} className={input} />}
            </Row>
          )}
          {(may.closeDate || (deal.won && may.amount)) && (
            <div className="grid items-start gap-4 sm:grid-cols-2">
              {may.closeDate && (
                <Row label="Closed on" hint={moved}>
                  <input type="date" aria-label="Closed on" required max={deal.closeDate && deal.closeDate > deal.today ? deal.closeDate : deal.today} value={closeDate} onChange={(e) => setCloseDate(e.target.value)} className={input} />
                </Row>
              )}
              {deal.won && may.amount && <Row label={deal.currency ? `Amount (${deal.currency})` : "Amount"}><FieldInput field={AMOUNT} value={amount} onChange={setAmount} /></Row>}
            </div>
          )}
          {mayMark && company?.status === "not_customer" && <StillNotCustomer company={company} onMarked={() => setCompany({ ...company, status: "customer" })} />}
          {items.length > 0 && (
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-sm font-medium">Still open on this deal</legend>
              <ul className="max-h-40 overflow-y-auto border border-border">
                {items.map((i) => (
                  <li key={i.id} className="border-b border-border last:border-b-0">
                    <label className="flex items-start gap-2 px-2 py-2 text-sm">
                      <input type="checkbox" className="mt-0.5" checked={finish.has(i.id)} onChange={() => setFinish((cur) => {
                        const next = new Set(cur);
                        if (!next.delete(i.id)) next.add(i.id);
                        return next;
                      })} />
                      <span className="min-w-0 break-words">{i.name}<span className="block text-xs text-muted-foreground">{[i.object === "meeting" ? "Meeting" : "Task", i.when, owner(i.ownerId)].filter(Boolean).join(" · ")}</span></span>
                    </label>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">Ticked ones are finished; the rest stay.{items.some((i) => i.object === "meeting") ? " A meeting is marked canceled here; its calendar invite is not touched." : ""}</p>
            </fieldset>
          )}
          {canPlan && (
            <Row label={deal.won ? "Plan the kickoff" : "Try again"} hint={nextOn ? `Adds “${nextStep}” to your tasks for ${showDay(nextOn)}.` : comesBack}>
              <div className="flex flex-wrap items-center gap-2">
                <input type="date" aria-label={deal.won ? "Plan the kickoff on" : "Try again on"} min={deal.today} value={nextOn} onChange={(e) => setNextOn(e.target.value)} className={`${input} w-auto`} />
                {picks.map(([label, by]) => {
                  const day = later(deal.today, by);
                  return <Button key={label} type="button" size="sm" variant={nextOn === day ? "secondary" : "outline"} aria-pressed={nextOn === day} onClick={() => setNextOn(nextOn === day ? "" : day)}>{label}</Button>;
                })}
              </div>
            </Row>
          )}
          {asksRenewal && (
            <Row label="Comes up again" hint={!renews && ends ? `The contract ends ${showDay(ends)}, so Home still shows them a month before.` : !renews ? "To renew or sell them more. Home brings them back a month before." : company!.status === "not_customer" ? "Home shows only customers: mark them as one first."
              : `${renews === ends ? `The contract ends ${showDay(renews)}. ` : ""}Home shows them ${owner(company!.ownerId) ? `to ${owner(company!.ownerId)} ` : ""}${saidFrom(renews) > deal.today ? `from ${showDay(saidFrom(renews))}` : "right away"}.`}>
              <div className="flex flex-wrap items-center gap-2">
                <input type="date" aria-label="Comes up again on" min={deal.today} value={renews} onChange={(e) => setRenewOn(e.target.value)} className={`${input} w-auto`} />
                {ends && <Button type="button" size="sm" variant={renews === ends ? "secondary" : "outline"} aria-pressed={renews === ends} onClick={() => setRenewOn(ends)}>Contract end</Button>}
                {COME_BACK.map(([label, months]) => {
                  const day = later(deal.today, { months });
                  return day === ends ? null : <Button key={label} type="button" size="sm" variant={renews === day ? "secondary" : "outline"} aria-pressed={renews === day} onClick={() => setRenewOn(renews === day ? null : day)}>{label}</Button>;
                })}
              </div>
            </Row>
          )}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <DialogFooter className="flex-row items-center justify-end">
            {mayUndo(deal) && <Button type="button" variant="ghost" className="mr-auto" disabled={saving} onClick={() => { onClose(); undo(session, streamId, deal, nothing, nameOf); }}>Undo</Button>}
            <Button type="button" variant="outline" disabled={saving} onClick={skip}>Skip</Button>
            <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
