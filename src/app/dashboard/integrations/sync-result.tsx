"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { OBJECT_LABEL } from "./sync-object-bars";

type Provider = "hubspot" | "salesforce";
type SyncObject = "accounts" | "contacts" | "deals";
export type FinishedRun = { status: string; error?: string; counts?: unknown; objects?: Array<{ object: string; done: number }> };

const NAME: Record<Provider, string> = { hubspot: "HubSpot", salesforce: "Salesforce" };
const ONE: Record<Provider, Record<SyncObject, string>> = {
  hubspot: { accounts: "company", contacts: "contact", deals: "deal" },
  salesforce: { accounts: "account", contacts: "contact", deals: "opportunity" },
};
/** What a CRM's Import brings that its sync does not. */
const ONLY_IMPORT: Record<Provider, string> = {
  hubspot: "Activities, custom properties, field history and the people on each deal come from Import.",
  salesforce: "Activities, notes, leads, custom fields, custom objects and the people on each opportunity come from Import.",
};

/**
 * A run's count of one object: its final count once it finished, else the records its per-object progress has done
 * so far (a running or stopped sync, as its bars show them); undefined when the run says neither.
 */
export function runCount(run: Pick<FinishedRun, "counts" | "objects">, object: SyncObject): number | undefined {
  const counts = run.counts as Record<string, unknown> | undefined;
  if (counts && counts[object] !== undefined) return Number(counts[object]);
  return run.objects?.find((o) => o.object === object)?.done;
}

/** "12 accounts, 30 contacts and 1 opportunity", in the CRM's own names; null when the run counted nothing. */
function countsText(run: FinishedRun, provider: Provider): string | null {
  const parts = (["accounts", "contacts", "deals"] as const).flatMap((object) => {
    const n = runCount(run, object);
    return n === undefined ? [] : [`${n.toLocaleString()} ${n === 1 ? ONE[provider][object] : OBJECT_LABEL[provider][object].toLowerCase()}`];
  });
  return parts.length ? parts.join(", ").replace(/, ([^,]*)$/, " and $1") : null;
}

/** Why the lists in Canon can hold fewer accounts than the CRM sent. */
export const sharedDomainNote = (provider: Provider) => `${OBJECT_LABEL[provider].accounts} that share a website can appear as one account in Canon.`;

/** What a finished sync brought in, what it left out and what to do next: the first-sync window and the Sync panel show the same. */
export function SyncResult({ run, provider, className }: { run: FinishedRun; provider: Provider; className?: string }) {
  const detail = (run.counts ?? {}) as { mode?: string; leftOut?: string[] };
  const came = countsText(run, provider);
  const nothing = came !== null && (["accounts", "contacts", "deals"] as const).every((o) => !runCount(run, o));
  const failed = run.status === "error";
  const names = run.status === "partial" ? detail.leftOut ?? [] : [];
  return (
    <div className={cn("space-y-2 text-sm", className)} data-testid="sync-result">
      {failed ? (
        <>
          <p className="text-destructive">{run.error ?? "The sync did not finish."}</p>
          <p className="text-muted-foreground">
            {came && !nothing ? `${came} came in before it stopped, and they stay. ` : ""}
            When you are ready, choose Sync now to read {NAME[provider]} again. Nothing is added twice, and nothing is written to {NAME[provider]}.
          </p>
        </>
      ) : (
        <>
          {came && (
            <p>
              {detail.mode === "incremental"
                ? nothing ? `Nothing changed in ${NAME[provider]} since the sync before.` : `Changed in ${NAME[provider]} since the sync before: ${came}.`
                : nothing ? `${NAME[provider]} sent no records. Check that the connected user can see them.` : `${came} came in from ${NAME[provider]}.`}
            </p>
          )}
          {run.status === "partial" && <p className="text-warning">{run.error ?? "Some records could not be synced."}</p>}
          {names.length > 0 && <p className="text-warning">Left out: {names.join(", ")}{names.length < Number((run.counts as { skippedDeals?: number }).skippedDeals ?? 0) ? " and others" : ""}.</p>}
          {!nothing && <p className="text-muted-foreground">{sharedDomainNote(provider)}</p>}
        </>
      )}
    </div>
  );
}

/** What the sync does not cover, and where to get it. */
export function ImportNote({ provider, className }: { provider: Provider; className?: string }) {
  return (
    <p className={cn("text-sm text-muted-foreground", className)}>
      {ONLY_IMPORT[provider]}{" "}
      <Link href={`/dashboard/integrations/${provider}/import`} className="text-primary underline-offset-2 hover:underline">Open Import</Link>
    </p>
  );
}
