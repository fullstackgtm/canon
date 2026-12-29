"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Check, Mail, Phone } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { AccountsToStart, StartAccount } from "../../../../convex/accountHandovers";
import { LOG } from "@/components/crm/buyer-replies";
import { ANSWER_HASH, LINKEDIN_HASH, TextThem } from "@/components/crm/write-to";
import { LogActivity } from "@/components/crm/log-activity";
import { meetingTime } from "@/components/crm/meeting-plan";
import { saveProblem } from "@/components/records/board-move";
import { PhoneLink } from "@/components/records/fields";
import { changeSelection } from "@/components/records/list-operations";
import { RecordLink, useRecordsSaved } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useVisibleRefresh } from "@/components/records/use-visible-refresh";
import { useHandover } from "@/components/shell/use-handover";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { tomorrow } from "@/lib/my-tasks";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

export type YourAccountsState = { list: AccountsToStart | null | undefined; failed: boolean; reload: () => Promise<void> };

/** How often accounts on screen are read again: a call, or a teammate's message, recorded elsewhere tells this page nothing. */
const READ_AGAIN_MS = 60_000;

/** The viewer's own accounts nobody started yet (convex/accountHandovers.ts toStart). Read again when they are given more, and not at all unless `on`. */
export function useYourAccounts(on: boolean): YourAccountsState {
  const session = useViewerSession();
  const handover = useHandover();
  const [list, setList] = useState<AccountsToStart | null>();
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const read = useCallback(async (settle: boolean) => {
    if (!on) return;
    const id = ++latest.current;
    await session.run((client) => client.action(api.accountHandovers.toStart, { settle }),
      (next) => { if (id === latest.current) { setList(next); setFailed(false); } },
      () => { if (id === latest.current) setFailed(true); });
  }, [session, on]);
  const reload = useCallback(() => read(true), [read]);
  const told = handover?.message;
  useEffect(() => { void read(told !== undefined); }, [read, told]);
  useRecordsSaved((saves) => { if (!saves.provisional) void reload(); });
  useVisibleRefresh(on && list?.rows.length ? "accounts" : null, reload, READ_AGAIN_MS);
  return { list: on ? list : null, failed, reload };
}

/** An account nobody started yet: who to call or write to there, and the button that takes it off Home. */
export function AccountRow({ row, place, reload, also, onBusy }: { row: StartAccount; place: number; reload: () => Promise<void>; also?: ReactNode; onBusy?: (open: boolean) => void }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const description = useQuery(api.objects.describe, { object: "account", includeMethods: false });
  const [busy, setBusy] = useState(false);
  const { person } = row;
  const setsStatus = Boolean(description?.writable && !description.readOnlyFields.includes("status") && !mine.preview);

  async function working() {
    setBusy(true);
    await changeSelection(session, [row.id], { register: true, object: "account", op: "update", values: { status: "working" } }, (out) => {
      const result = out.results.get(row.id);
      const problem = out.failed.get(row.id) ?? (result && saveProblem(result));
      if (problem) void viewerToast(session).error(`${row.name}: ${problem}`);
    }, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); });
    await reload();
    if (session.isActive()) setBusy(false);
  }

  return (
    <li className="grid gap-2 px-3 py-3 text-sm sm:grid-cols-[1.25rem_minmax(0,1fr)_auto] sm:gap-3">
      <span aria-hidden className="hidden text-xs tabular-nums text-muted-foreground sm:block sm:pt-0.5">{place}</span>
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          <RecordLink object="account" id={row.id} recordName={row.name} className="font-medium hover:underline">{row.name}</RecordLink>
          <span className="text-muted-foreground"> · {row.domain}</span>
        </p>
        <p className="break-words">
          {person ? <><RecordLink object="contact" id={person.id} recordName={person.name} className="hover:underline">{person.name}</RecordLink>{person.title && <span className="text-muted-foreground">, {person.title}</span>}</>
            : <span className="text-muted-foreground">Nobody here yet. Open it to add someone.</span>}
        </p>
        {row.meetingAt !== null && <p>Meeting planned: {meetingTime(row.meetingAt)}</p>}
        {also}
        <LogActivity onBusy={onBusy}
          targets={[...(person ? [{ object: "contact", id: person.id }] : []), { object: "account", id: row.id }]}
          composer={{ draftKey: `start:${row.id}`, controls: LOG, due: tomorrow }} />
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {person?.phone && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={person.phone} className="font-medium tabular-nums" />
        </span>}
        {person?.mayText && <TextThem person={person} />}
        {person?.canEmail && <Link className="view-action" href={recordHref("contact", person.id) + ANSWER_HASH} aria-label={`Email ${person.name}`}><Mail className="size-3" /> Email</Link>}
        {person?.canLinkedin && !person.canEmail && !person.phone && <Link className="view-action" href={recordHref("contact", person.id) + LINKEDIN_HASH} aria-label={`Write to ${person.name} on LinkedIn`}>Write on LinkedIn</Link>}
        {setsStatus && <button type="button" className="view-action" disabled={busy} aria-label={`Mark working: ${row.name}`} onClick={() => void working()}><Check className="size-3" /> Mark working</button>}
      </div>
    </li>
  );
}
