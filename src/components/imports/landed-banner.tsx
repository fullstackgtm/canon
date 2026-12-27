"use client";

/** Over a list narrowed to what one import added: what came in, who to write to first, and the way back to everyone. */
import { useEffect, useEffectEvent, useRef, type ReactNode } from "react";
import Link from "next/link";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { CapabilityGate, useCapability } from "@/components/integration-gate";
import { publicIdentifierOf } from "../../../convex/lib/linkedin/cadence";
import { LANDED_MAX } from "../../../convex/lib/staging";
import { useBuyerSearch } from "@/components/icps/find-buyers";
import { plural } from "@/lib/plural";
import { useReach } from "@/components/crm/reach-person";
import { ANSWER_HASH, nextWayLabel, WRITE_HASH } from "@/components/crm/write-to";
import { LoadingRows } from "@/components/dashboard";
import { recordHref } from "@/components/records/record-target";
import { useOptionalQuery } from "@/lib/use-optional-query";

export function LandedBanner({ jobId, object, people, emails, ways, onFinished }: {
  jobId: string; object: "account" | "contact";
  /** The people listed, best first. */
  people?: ReadonlyArray<{ id: string; fullName: string; email?: string | null; linkedinUrl?: string | null }>;
  /** Of the people listed, how many have no email yet, and the lookup for all of them at once. */
  emails?: { missing: number; find: () => void };
  /** The same where no email lookup is set up (reach-person.tsx). */
  ways?: ReactNode;
  /** The import was still adding when the page opened, and now it is done. */
  onFinished: () => void;
}) {
  const added = useOptionalQuery(api.staging.landed, { jobId: jobId as Id<"backgroundJobs"> });
  const daily = useOptionalQuery(api.icpAutoImport.states, added?.icp ? {} : "skip");
  const search = useBuyerSearch();
  const findsEmails = useCapability("email.find");
  // Where no address can be looked up, whoever has one is who to start with.
  const first = (findsEmails === false && people?.find((person) => person.email)) || people?.[0];
  // What their own page offers first for someone without an address.
  const { reach } = useReach(first?.id ?? "", first?.linkedinUrl ?? "", Boolean(first && !first.email));
  const state = added?.state;
  const before = useRef<typeof state>(undefined);
  const finished = useEffectEvent(onFinished);
  useEffect(() => {
    if (before.current === "approving" && state && state !== "approving") finished();
    before.current = state;
  }, [state]);
  if (added === undefined) return <LoadingRows count={1} />;
  const all = object === "contact" ? ["/dashboard/contacts", "Show everyone"] : ["/dashboard/accounts", "Show all companies"];
  if (!added) return (
    <div role="status" className="mb-4 border border-border bg-card px-4 py-3 text-sm">
      This import isn&apos;t available to you, or it was deleted. <Link className="underline underline-offset-2" href={all[0]}>{all[1]}</Link>
    </div>
  );
  const { accounts, contacts } = added.planned;
  const what = [contacts ? plural(contacts, "person", "people") : "", accounts ? plural(accounts, "company", "companies") : ""].filter(Boolean).join(" and ");
  const quiet = search.daily && daily?.canToggle && added.icp && ![...daily.rules, ...daily.broader].some((rule) => rule.key === added.icp!.key);
  const some = added.refused > 0 || added.stopped;
  // Someone with only a profile can be written to there now; their email can still be looked for with the rest.
  const onLinkedin = Boolean(first && !first.email && publicIdentifierOf(first.linkedinUrl));
  const next = first && !first.email ? reach?.next ?? (onLinkedin ? "linkedin" : null) : null;
  const whole = object === "contact" ? contacts : accounts;
  return (
    <section aria-label="What was added" className="mb-4 space-y-2 border border-border bg-card px-4 py-3 text-sm">
      <p className="font-medium">
        {added.state === "approving" ? `Adding ${what}. They show here as they come in.` : `Added ${some ? `${added.added.toLocaleString()} of ` : ""}${what}${added.icp ? ` for ${added.icp.name}` : ""}.${object === "account" || added.ranked ? " Best fit first." : ""}`}
      </p>
      {added.stopped && <p role="alert">Adding stopped before the end. <Link className="underline underline-offset-2" href={`/dashboard/imports/${jobId}`}>Finish it</Link></p>}
      {whole > LANDED_MAX && added.state !== "approving" && <p>This list holds {LANDED_MAX.toLocaleString()} of them. The others are in your CRM too.</p>}
      {added.refused > 0 && <p>{plural(added.refused, "record", "records")} couldn&apos;t be added. <Link className="underline underline-offset-2" href={`/dashboard/imports/${jobId}`}>See the import</Link></p>}
      {!added.listed && added.state !== "approving" && <p className="text-muted-foreground">The list of what this import added is only kept for a short time. They are still in your CRM.</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {first && <Link className="view-action view-action-primary" href={recordHref("contact", first.id) + (next && next in WRITE_HASH ? WRITE_HASH[next as keyof typeof WRITE_HASH] : ANSWER_HASH)}>{first.email ? `Write to ${first.fullName}` : next ? nextWayLabel(next, first.fullName, reach?.office?.company) : findsEmails === false ? `Open ${first.fullName}` : `Find ${first.fullName}’s email`}</Link>}
        {emails && emails.missing > (first?.email || onLinkedin ? 0 : 1) && <CapabilityGate capability="email.find"><button type="button" className="view-action" onClick={emails.find}>Find emails for {plural(emails.missing, "person", "people")}</button></CapabilityGate>}
        {ways}
        {object === "account" && contacts > 0 && <Link className="view-action view-action-primary" href={`/dashboard/contacts?import=${jobId}`}>See the {plural(contacts, "person", "people")} to contact</Link>}
        {object === "contact" && accounts > 0 && <Link className="underline underline-offset-2" href={`/dashboard/accounts?import=${jobId}`}>See the {plural(accounts, "company", "companies")}</Link>}
        {added.open && !added.stopped && <Link className="underline underline-offset-2" href={`/dashboard/imports/${jobId}`}>Pick more from this search</Link>}
        <Link className="underline underline-offset-2" href={all[0]}>{all[1]}</Link>
      </div>
      {quiet && <p className="text-xs text-muted-foreground">Canon can look for more like these every day. <Link className="underline underline-offset-2" href={`/dashboard/icps?sel=${encodeURIComponent(added.icp!.key)}`}>Switch on Auto-import for {added.icp!.name}</Link></p>}
    </section>
  );
}
