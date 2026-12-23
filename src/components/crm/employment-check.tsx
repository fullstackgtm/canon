"use client";

import { useEffect, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import { announceRecordsSaved, useRecordsSaved } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useViewerSession } from "@/components/shell/viewer-session";
import { viewerToast } from "@/lib/viewer-toast";
import { getErrorMessage } from "@/lib/utils";

type Check = NonNullable<FunctionReturnType<typeof api.employmentChecks.forPerson>>;
const button = "border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";

function Answer({ check, link, done }: { check: Check; link?: boolean; done: () => void }) {
  const session = useViewerSession();
  const [busy, setBusy] = useState(false);
  const { contactId, fullName, result, at } = check;
  if (check.decision || result.kind === "unclear") return null;
  if (result.kind === "listed") return <span className="block text-xs text-muted-foreground">
    Listed at {check.company} when we checked on {new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
  </span>;
  const month = new Date(Date.UTC(Number(result.month.slice(3)), Number(result.month.slice(0, 2)) - 1))
    .toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const respond = (decision: "accept" | "dismiss") => {
    setBusy(true);
    void session.run(client => client.action(api.employmentChecks.respond, { contactId, at, decision, destinationId: check.destinationId, destinationName: result.company }), () => {
      done();
      if (decision === "accept") announceRecordsSaved(session, [], ["contact", "account"]);
      viewerToast(session).success(decision === "accept" ? "Job change saved" : "Job change dismissed");
    }, cause => { setBusy(false); viewerToast(session).error(getErrorMessage(cause)); });
  };
  return <span className="flex flex-wrap items-center gap-2 py-1 text-sm">
    <span className="min-w-0 break-words">Looks like {link ? <Link className="underline" href={recordHref("contact", contactId)}>{fullName}</Link> : fullName} moved to {check.destinationId
      ? <Link className="underline" href={recordHref("account", check.destinationId)}>{result.company}</Link>
      : result.company} ({result.domain}) in {month}.{!check.destinationId && " Accepting adds this company."}</span>
    {check.canDecide && <span className="flex gap-2">
      <button type="button" className={button} disabled={busy} onClick={() => respond("accept")}>Accept</button>
      <button type="button" className={button} disabled={busy} onClick={() => respond("dismiss")}>Dismiss</button>
    </span>}
  </span>;
}

export function EmploymentCheck({ contactId, accountId }: { contactId: string; accountId?: string }) {
  const session = useViewerSession();
  const [check, setCheck] = useState<Check | null>(null);
  const [revision, refresh] = useState(0);
  useRecordsSaved(() => { setCheck(null); refresh(v => v + 1); });
  useEffect(() => {
    let live = true;
    void session.run(client => client.action(api.employmentChecks.forPerson, { contactId }),
      value => { if (live) setCheck(value); }, () => { if (live) setCheck(null); });
    return () => { live = false; };
  }, [session, contactId, accountId, revision]);
  return check?.contactId === contactId && (!accountId || check.accountId === accountId)
    ? <Answer check={check} done={() => setCheck(null)} /> : null;
}

export function JobChanges() {
  const session = useViewerSession();
  const [rows, setRows] = useState<Check[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  useRecordsSaved(() => { setRows([]); setCursor(null); setNext(null); refresh(v => v + 1); });
  useEffect(() => {
    let live = true;
    void session.run(async client => {
      let page = await client.action(api.employmentChecks.suggestions, { cursor });
      for (let requests = 1; live && requests < 20 && !page.rows.length && page.cursor; requests++) {
        page = await client.action(api.employmentChecks.suggestions, { cursor: page.cursor });
      }
      return page;
    }, page => {
      if (!live) return;
      setRows(previous => [...(cursor ? previous : []), ...page.rows]);
      setNext(page.cursor);
    }, () => { if (live) setNext(null); });
    return () => { live = false; };
  }, [session, cursor, revision]);
  if (!rows.length) return null;
  return <section className="mb-4 space-y-1 border border-border bg-card px-4 py-3">
    <h2 className="text-sm font-semibold">Job changes</h2>
    {rows.map(check => <Answer key={check.contactId} check={check} link done={() => setRows(old => old.filter(row => row !== check))} />)}
    {next && <button type="button" className={button} disabled={cursor === next} onClick={() => setCursor(next)}>Show more</button>}
  </section>;
}
