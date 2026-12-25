"use client";

import { IntegrationGate } from "@/components/integration-gate";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { can } from "../../../convex/lib/capabilities";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { getErrorMessage } from "@/lib/utils";
import { BILLING_HREF } from "./lookup-limit";
import { useViewerSession } from "@/components/shell/viewer-session";
import { api } from "../../../convex/_generated/api";
import type { PeopleRead } from "../../../convex/companyPeople";
import { FINDER_STEPS } from "../../../convex/lib/tam/companyPeople";
import { CREDIT_RATES } from "../../../convex/lib/creditPacks";

/** Where Find people is on a company's page, for the empty People list to lead to. */
export const FIND_PEOPLE_ID = "find-people";
/** It draws after its own read, long after the browser looked for the link's target. At the top of the view, since blocks above it are still loading and push it down. */
function arrive(block: HTMLElement | null) {
  if (block && window.location.hash === `#${FIND_PEOPLE_ID}`) block.scrollIntoView({ block: "start" });
}
const byHand = <>add someone you know from <Link href="/dashboard/contacts" className="underline">People</Link></>;
const roleLabel = { decision_maker: "Decision maker", champion: "Champion", other: "Other" };
function CompanyPeopleEnabled({ accountId, websiteReading, onAdded, onAccess }: {
  accountId: string; websiteReading: boolean; onAdded?: () => void;
  /** Told whether this member may run Find people, once it is known. */
  onAccess?: (mayFind: boolean) => void;
}) {
  const session = useViewerSession();
  const { me, mine } = useViewerSnapshot();
  const mayAdd = mine.objects.contact?.create === true;
  const [state, setState] = useState<PeopleRead | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [needsCredits, setNeedsCredits] = useState(false);
  const completed = useRef<string | null>(null);
  // The page passes a new function on every draw, which must not read the block again.
  const added = useRef(onAdded);
  useEffect(() => { added.current = onAdded; }, [onAdded]);
  const active = state?.run?.status === "running" || state?.run?.status === "queued";
  const publish = useCallback((next: PeopleRead): undefined => {
    setState(next);
    onAccess?.(next.canFind);
    if (next.run?.completedAt && completed.current !== next.run._id) {
      completed.current = next.run._id;
      if (next.run.people.length) added.current?.();
    }
  }, [onAccess]);
  const load = useCallback((message: string) => session.run(
    (client) => client.action(api.companyPeople.read, { accountId }),
    publish, () => { setError(message); },
  ), [session, accountId, publish]);
  useEffect(() => { void load("Could not load Find people."); }, [load]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load("Could not refresh the run. Reopen this company to read its result."), 2_000);
    return () => clearInterval(timer);
  }, [active, load]);
  if (!state) return error ? <p role="alert" className="mt-4 text-sm">{error}</p> : null;
  if (!state.canFind) return <div ref={arrive} id={FIND_PEOPLE_ID} className="mt-4 scroll-mt-32 border-t border-border pt-4">
    <h3 className="text-sm font-medium">Find people to contact</h3>
    <p className="mt-1 text-sm text-muted-foreground">Your role can&apos;t run Find people. Ask an admin or manager to run it here{mayAdd && <>, or {byHand}</>}.</p>
  </div>;
  return <div ref={arrive} id={FIND_PEOPLE_ID} tabIndex={-1} className="mt-4 scroll-mt-32 border-t border-border pt-4" aria-label="Find people">
    <h3 className="text-sm font-medium">Find people to contact</h3>
    <p className="mt-1 text-sm text-muted-foreground">Up to {state.limit} people. {CREDIT_RATES.contact} credit per contact added{state.paid ? `, plus ${CREDIT_RATES.verifiedEmail} per valid email found` : ""}. Maximum {state.estimateCredits} credits. Duplicates and misses are free.</p>
    {!state.paid && <p className="mt-1 text-xs text-muted-foreground">Paid review replies, owner answers and email verification are skipped here. Free searches run normally.</p>}
    <button type="button" disabled={starting || active || websiteReading} className="mt-3 border border-border px-3 py-1.5 text-sm font-medium hover:bg-accent disabled:opacity-50" onClick={() => {
      if (!session.isActive()) return;
      setStarting(true); setError(""); setNeedsCredits(false);
      void session.run(async (client) => {
        await client.action(api.companyPeople.start, { accountId });
        return client.action(api.companyPeople.read, { accountId });
      }, (next) => { setStarting(false); publish(next); }, (e) => {
        setStarting(false);
        setError(getErrorMessage(e));
        setNeedsCredits((e as { data?: { code?: unknown } } | null)?.data?.code === "needs_credits");
      });
    }}>{starting || active ? "Finding people…" : `Find people · up to ${state.estimateCredits} credits`}</button>
    {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}{needsCredits && can(me, "billing.manage") && <> <Link href={BILLING_HREF} className="underline">Buy credits</Link></>}</p>}
    {state.run?.status === "done" && !state.run.people.length && <p className="mt-3 text-sm">Nobody new was found here. You can {byHand}.</p>}
    {state.run && <div className="mt-3 text-sm" aria-live="polite">
      <p>{active ? "Searching the company's buyers and public staff names." : `${state.run.people.length} contacts added · ${state.run.spentCredits} credits charged${state.run.status === "failed" ? " · Run did not finish" : ""}`}</p>
      {!active && <p className="mt-1 text-xs text-muted-foreground">{FINDER_STEPS.map((step) => `${step.label}: ${state.run!.sourceCounts[step.source] ?? 0}`).join(" · ")}</p>}
      <ul className="mt-3 space-y-3">{(state.contacts ?? []).map((person) => <li key={person.contactId} className="border-l-2 border-border pl-3">
        <p><a href={`/dashboard/records/contact/${encodeURIComponent(person.contactId)}`} className="font-medium underline">{person.fullName}</a> · {roleLabel[person.role]}{person.title ? ` · ${person.title}` : ""}</p>
        <p className="text-muted-foreground">{person.reasoning}</p>
        <a href={person.url} target="_blank" rel="noreferrer" className="underline">{FINDER_STEPS.find((step) => step.source === person.source)?.label}</a>
        {person.quote && <blockquote className="mt-1 text-muted-foreground">{person.quote}</blockquote>}
        <p className="mt-1 text-xs text-muted-foreground">{person.email ?? "No verified email"} · {person.emailStatus === "not_checked" ? "Email verification skipped" : person.emailStatus === "catch_all" ? "Catch-all · Not sendable" : person.emailStatus === "valid" ? "Valid · Sendable" : "Invalid · Not sendable"}</p>
      </li>)}</ul>
      {state.run.notes.map((note, index) => <p key={index} className="mt-2 text-xs text-muted-foreground">{note}</p>)}
    </div>}
  </div>;
}

export function CompanyPeople(props: React.ComponentProps<typeof CompanyPeopleEnabled>) {
  return <IntegrationGate feature="treg"><CompanyPeopleEnabled {...props} /></IntegrationGate>;
}
