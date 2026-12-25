"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, Mail, Phone, RefreshCw } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import type { AccountsToStart, StartAccount } from "../../../../convex/accountHandovers";
import { BuyersAtAccounts } from "@/components/crm/buyers-at-accounts";
import { ANSWER_HASH, LINKEDIN_HASH } from "@/components/crm/buyer-replies";
import { LogActivity } from "@/components/crm/log-activity";
import { meetingTime } from "@/components/crm/meeting-plan";
import { saveProblem } from "@/components/records/board-move";
import { PhoneLink } from "@/components/records/fields";
import { changeSelection } from "@/components/records/list-operations";
import { buyerSearchHref, useBuyerSearch } from "@/components/icps/find-buyers";
import { useObjectLabels } from "@/components/records/object-labels";
import { RecordLink, useRecordsSaved } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useHandover } from "@/components/shell/use-handover";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { tomorrow } from "@/lib/my-tasks";
import { useOptionalQuery } from "@/lib/use-optional-query";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";

const MINE_HREF = "/dashboard/accounts?owner=me";
const LOG = [{ kind: "meeting", label: "Plan meeting", disabled: false }, { kind: "call", label: "Log call", disabled: false }, { kind: "task", label: "Follow up", disabled: false }] as const;

export type YourAccountsState = { list: AccountsToStart | null | undefined; failed: boolean; reload: () => Promise<void> };

/** The viewer's own accounts nobody started yet (convex/accountHandovers.ts toStart). Read again when they are given more. */
export function useYourAccounts(): YourAccountsState {
  const session = useViewerSession();
  const handover = useHandover();
  const [list, setList] = useState<AccountsToStart | null>();
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const read = useCallback(async (settle: boolean) => {
    const id = ++latest.current;
    await session.run((client) => client.action(api.accountHandovers.toStart, { settle }),
      (next) => { if (id === latest.current) { setList(next); setFailed(false); } },
      () => { if (id === latest.current) setFailed(true); });
  }, [session]);
  const reload = useCallback(() => read(true), [read]);
  const told = handover?.message;
  useEffect(() => { void read(told !== undefined); }, [read, told]);
  useRecordsSaved((saves) => { if (!saves.provisional) void reload(); });
  return { list, failed, reload };
}

/** Home's first thing to do for someone with accounts: who to call or write to at each. Someone with none to start sees only what a teammate just gave them. `rows` leaves out accounts whose person Home already lists for an email (lib/homeOrder.ts). */
export function YourAccounts({ accounts: { list, failed, reload }, rows }: { accounts: YourAccountsState; rows: readonly StartAccount[] }) {
  const labels = useObjectLabels();
  const handover = useHandover();
  if (failed) {
    return (
      <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
        Couldn’t load your accounts.
        <button type="button" className="view-action" onClick={() => void reload()}><RefreshCw className="size-3" /> Retry</button>
      </div>
    );
  }
  const customers = list && !list.rows.length ? list.customers ?? 0 : 0;
  if (!rows.length && !handover && !customers) return null;
  const plural = labels("account")!.pluralLabel.toLowerCase();
  const start = list && rows.length ? { rows, total: list.total - list.rows.length + rows.length } : null;
  return (
    <section aria-label={`Your ${plural}`} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Your {plural}{start && ` to start · ${start.total.toLocaleString()}`}</h2>
        <Link className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline" href={MINE_HREF} onClick={handover?.read}>
          All your {plural} <ArrowRight className="size-3.5" />
        </Link>
      </div>
      {handover && <p className="mb-2 border-l-2 border-primary pl-2 text-sm">{handover.from}</p>}
      {start ? <>
        {start.rows.some((row) => !row.person) && <div className="mb-2"><BuyersAtAccounts ids={start.rows.filter((row) => !row.person).map((row) => row.id)} /></div>}
        <p className="mb-2 text-xs text-muted-foreground">Best fit first. Call or write to someone at the first one, then mark it working to take it off this list.</p>
        <ol className="divide-y divide-border border border-border">
          {start.rows.map((row, i) => <Row key={row.id} row={row} place={i + 1} reload={reload} />)}
        </ol>
      </> : customers ? <OnlyCustomers>{`Nothing to start. ${customers === 1 ? `One of your ${plural} is a customer already` : `${customers.toLocaleString()} of your ${plural} are customers already`}, and no other is marked New.`}</OnlyCustomers> : list && !list.rows.length && <p className="text-xs text-muted-foreground">None is still marked New. Open all your {plural} to pick up where they stand.</p>}
    </section>
  );
}

/** Why a list of who to start is empty for someone whose companies buy already, and the way to more like them. */
export function OnlyCustomers({ children }: { children: ReactNode }) {
  const search = useBuyerSearch();
  const icp = useOptionalQuery(api.addRecords.context)?.icps.find((i) => i.active);
  return (
    <div className="flex flex-wrap items-center gap-3 border border-border p-4 text-sm">
      <p className="min-w-0 flex-1 basis-64">{children} {icp ? "Look for more companies like the ones who buy from you." : "Say which companies are like the ones who buy from you, to look for more of them."}</p>
      <Link className="view-action view-action-primary" href={icp && search.mayRun ? buyerSearchHref(icp.key) : "/dashboard/icps"}>Find more like them</Link>
    </div>
  );
}

function Row({ row, place, reload }: { row: StartAccount; place: number; reload: () => Promise<void> }) {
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
        <LogActivity
          targets={[...(person ? [{ object: "contact", id: person.id }] : []), { object: "account", id: row.id }]}
          composer={{ draftKey: `start:${row.id}`, controls: LOG, due: tomorrow }} />
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
        {person?.phone && <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Phone aria-hidden className="size-3.5" /><PhoneLink number={person.phone} className="font-medium tabular-nums" />
        </span>}
        {person?.canEmail && <Link className="view-action" href={recordHref("contact", person.id) + ANSWER_HASH} aria-label={`Email ${person.name}`}><Mail className="size-3" /> Email</Link>}
        {person?.canLinkedin && !person.canEmail && !person.phone && <Link className="view-action" href={recordHref("contact", person.id) + LINKEDIN_HASH} aria-label={`Write to ${person.name} on LinkedIn`}>Write on LinkedIn</Link>}
        {setsStatus && <button type="button" className="view-action" disabled={busy} aria-label={`Mark working: ${row.name}`} onClick={() => void working()}><Check className="size-3" /> Mark working</button>}
      </div>
    </li>
  );
}
