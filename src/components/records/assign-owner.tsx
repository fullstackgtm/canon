"use client";

import { useRef, useState } from "react";
import { useQuery } from "convex/react";
import { UserRound, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { ContactRow } from "../../../convex/lib/recordContract";
import type { BulkOutcome } from "../../../convex/lib/objects/views";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectField } from "@/components/ui/select";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { saveProblem, type SaveResult } from "./board-move";
import { changeSelection } from "./list-operations";
import { useObjectLabels } from "./object-labels";

/** Accounts whose people one read asks for: the record service takes at most 200. */
const ACCOUNTS_PER_READ = 100;
const PEOPLE_PER_READ = 200;
/** Accounts that did not change, named before "and N more". */
const NAMED = 5;
/** Choosing nobody, which is not the same as not having chosen. */
const NOBODY = "nobody";

export type Assignable = { id: string; name: string; ownerId?: string };
type Moved = { id: string; name: string; was: string | null };
type Report = {
  /** Undefined once undone: there is nothing left to undo. */
  undo?: { to: string | null; accounts: Moved[]; people: Moved[] };
  text: string;
  /** What did not change, and why. */
  problems: { name: string; reason: string }[];
};

/** Whether the viewer may set the owner of an account or a person. */
function useSetsOwner(object: "account" | "contact") {
  const d = useQuery(api.objects.describe, { object, includeMethods: false });
  return Boolean(d?.writable && d.fields.some((f) => f.apiName === "ownerId") && !d.readOnlyFields.includes("ownerId"));
}

/**
 * Give the selected accounts to one person: `control` picks who, `report` says how many changed, which did not and why,
 * with an Undo that stays until it is dismissed. The page places each, as the report must outlive a list the change
 * emptied. The people at those accounts go along unless someone else owns them, so a member limited to their own records
 * can still see who to call.
 */
export function useAssignOwner({ selected, onDone }: { selected: readonly Assignable[]; onDone: (stillSelected: string[]) => void }) {
  const session = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const labels = useObjectLabels();
  const team = useQuery(api.users.list);
  const canAssign = useSetsOwner("account") && !mine.preview;
  const setsPeople = useSetsOwner("contact");
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState("");
  const [withPeople, setWithPeople] = useState(true);
  const [busy, setBusyState] = useState(false);
  /** A second click lands before the button is drawn disabled, and its save would report the first one's changes as someone else's. */
  const running = useRef(false);
  const setBusy = (on: boolean) => { running.current = on; setBusyState(on); };
  const [report, setReport] = useState<Report | null>(null);

  const count = (object: "account" | "contact", n: number) => {
    const { label, pluralLabel } = labels(object)!;
    return `${n.toLocaleString()} ${(n === 1 ? label : pluralLabel).toLowerCase()}`;
  };

  /** Save one owner on records that all still have the owner `was`. */
  async function save(object: "account" | "contact", records: readonly Moved[], ownerId: string | null, was: string | null, undo: boolean) {
    let out: BulkOutcome<SaveResult> | undefined;
    let failure = "";
    await changeSelection(session, records.map((r) => r.id), { register: true, object, op: "update", values: { ownerId }, expect: { ownerId: was }, ...(undo ? { undo } : {}) },
      (result) => { out = result; }, (cause) => { failure = getErrorMessage(cause); });
    const problems = records.flatMap((r) => {
      const result = out?.results.get(r.id);
      const reason = failure || out?.failed.get(r.id) || (result ? saveProblem(result) : "Could not save");
      return reason ? [{ ...r, reason }] : [];
    });
    const failed = new Set(problems.map((p) => p.id));
    return { saved: records.filter((r) => !failed.has(r.id)), problems };
  }

  /** Save an owner on records held by several people, those of each together, only where nobody changed the owner since. */
  async function saveByOwner(object: "account" | "contact", records: readonly Moved[], ownerOf: (was: string | null) => { from: string | null; to: string | null }, undo = false) {
    const saved: Moved[] = [], problems: Array<Moved & { reason: string }> = [];
    for (const was of new Set(records.map((r) => r.was))) {
      const { from, to } = ownerOf(was);
      const out = await save(object, records.filter((r) => r.was === was), to, from, undo);
      saved.push(...out.saved);
      problems.push(...out.problems);
    }
    return { saved, problems };
  }

  /** The people at these accounts who have no owner, or the owner the account had. */
  async function peopleAt(accounts: readonly Moved[], ownerId: string | null): Promise<Moved[]> {
    const wasOf = new Map(accounts.map((a) => [a.id, a.was]));
    const people: Moved[] = [];
    await session.run(async (client) => {
      const rows: ContactRow[] = [];
      for (let i = 0; i < accounts.length; i += ACCOUNTS_PER_READ) {
        const accountIds = accounts.slice(i, i + ACCOUNTS_PER_READ).map((a) => a.id);
        let cursor: string | null | undefined;
        do {
          const page = await client.action(api.records.listContacts, { accountIds, limit: PEOPLE_PER_READ, ...(cursor ? { cursor } : {}) });
          rows.push(...page.rows);
          cursor = page.nextCursor;
        } while (cursor);
      }
      return rows;
    }, (rows) => {
      for (const p of rows) {
        const was = p.ownerId ?? null;
        if (was !== ownerId && (was === null || was === wasOf.get(p.accountId))) people.push({ id: p.id, name: p.fullName, was });
      }
    }, (cause) => { void viewerToast(session).error(`The owner changed, but the people there could not be read: ${getErrorMessage(cause)}`); });
    return people;
  }

  async function assign() {
    if (running.current) return;
    const ownerId = to === NOBODY ? null : to;
    const theirs = selected.filter((a) => (a.ownerId ?? null) === ownerId).length;
    const accounts = selected.map((a) => ({ id: a.id, name: a.name, was: a.ownerId ?? null })).filter((a) => a.was !== ownerId);
    setBusy(true);
    const give = (was: string | null) => ({ from: was, to: ownerId });
    const done = await saveByOwner("account", accounts, give);
    const found = withPeople && setsPeople && done.saved.length ? await peopleAt(done.saved, ownerId) : [];
    const people = await saveByOwner("contact", found, give);
    if (!session.isActive()) return;
    const owner = ownerId === null ? null : ownerId === me?._id ? "you" : team?.find((u) => u._id === ownerId)?.name ?? "them";
    setReport({
      text: [
        `${owner ? `Gave ${count("account", done.saved.length)}` : `Took the owner off ${count("account", done.saved.length)}`}${people.saved.length ? ` and ${count("contact", people.saved.length)} there` : ""}${owner ? ` to ${owner}` : ""}.`,
        theirs && (owner ? `${theirs.toLocaleString()} already ${theirs === 1 ? "was" : "were"} ${owner === "you" ? "yours" : "theirs"}.` : `${theirs.toLocaleString()} had no owner.`),
      ].filter(Boolean).join(" "),
      problems: [...done.problems, ...people.problems],
      ...(done.saved.length ? { undo: { to: ownerId, accounts: done.saved, people: people.saved } } : {}),
    });
    setBusy(false);
    setOpen(false);
    setTo("");
    onDone(done.problems.map((p) => p.id));
  }

  async function undo({ to: from, accounts, people }: NonNullable<Report["undo"]>) {
    if (running.current) return;
    setBusy(true);
    const back = (was: string | null) => ({ from, to: was });
    const a = await saveByOwner("account", accounts, back, true);
    const p = await saveByOwner("contact", people, back, true);
    if (!session.isActive()) return;
    setReport({ text: `Undone: ${count("account", a.saved.length)}${people.length ? ` and ${count("contact", p.saved.length)}` : ""} back as before.`, problems: [...a.problems, ...p.problems] });
    setBusy(false);
    onDone([]);
  }

  const n = selected.length;
  const control = canAssign && n > 0 && (
    <Popover open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
      <PopoverTrigger asChild>
        <button type="button" className="inline-flex items-center gap-1 border border-border px-2.5 py-1 text-xs hover:bg-muted">
          <UserRound className="h-3 w-3" /> Give {n} an owner
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(20rem,calc(100vw-2rem))] space-y-3 rounded-none p-3 text-xs">
        <label className="block space-y-1">
          <span className="font-medium">Owner</span>
          <SelectField aria-label="New owner" className="w-full" placeholder="Choose who" value={to} onValueChange={setTo} disabled={busy} options={[
            ...(me ? [{ value: me._id as string, label: `Me (${me.name})` }] : []),
            ...(team ?? []).filter((u) => u._id !== me?._id && u.isActive).map((u) => ({ value: u._id as string, label: u.name })),
            { value: NOBODY, label: "Unassigned" },
          ]} />
        </label>
        {setsPeople && <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5" checked={withPeople} disabled={busy} onChange={(e) => setWithPeople(e.target.checked)} />
          <span>The people there too, except anyone a different person owns</span>
        </label>}
        <button type="button" disabled={!to || busy} onClick={() => void assign()} className="w-full bg-primary px-3 py-2 font-medium text-primary-foreground disabled:opacity-50">
          {busy ? "Saving…" : to === NOBODY ? `Take the owner off ${count("account", n)}` : `Give ${count("account", n)}`}
        </button>
      </PopoverContent>
    </Popover>
  );

  const more = (report?.problems.length ?? 0) - NAMED;
  const reportNode = report && (
    <div role="status" className="mb-3 flex items-start gap-3 border border-border bg-card px-3 py-2 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        <p>{report.text}</p>
        {report.problems.length > 0 && <>
          <p className="font-medium">{report.problems.length.toLocaleString()} did not change:</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {report.problems.slice(0, NAMED).map((p) => <li key={p.name + p.reason} className="break-words">{p.name}: {p.reason}</li>)}
            {more > 0 && <li>and {more.toLocaleString()} more</li>}
          </ul>
        </>}
      </div>
      {report.undo && <button type="button" className="view-action shrink-0" disabled={busy} onClick={() => void undo(report.undo!)}>{busy ? "Undoing…" : "Undo"}</button>}
      <button type="button" aria-label="Dismiss" className="shrink-0 p-1 text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => setReport(null)}><X className="size-3.5" /></button>
    </div>
  );
  return { canAssign, control, report: reportNode };
}
