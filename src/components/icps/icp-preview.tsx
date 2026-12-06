"use client";

/**
 * The ICP workspace's right pane: what the selected ICP, segment or persona
 * holds right now (companies in the CRM, the market behind it, its people)
 * and the one action that grows it, without leaving the page.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import { Loader2, Plus } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { AccountRow } from "../../../convex/lib/recordContract";
import { AddRecordsDialog } from "@/components/crm/add-records-dialog";
import { useObjectLabels } from "@/components/records/object-labels";
import { getErrorMessage } from "@/lib/utils";

export type PreviewTarget = {
  id: string;
  kind: "icp" | "segment" | "persona";
  name: string;
  icpId: string;
  icpActive: boolean;
  /** The ICP's own query: used when the ICP is off and has no scored accounts to filter by. */
  icpQuery: string;
  /** Query lines from the ICP down to this row (personas stop at their parent). */
  lines: string[];
};

const label = "text-xs text-muted-foreground";

export function IcpPreview({ target, accounts, people, market, canEdit }: {
  target: PreviewTarget;
  accounts: number | undefined;
  people: number | undefined;
  market: number | null;
  canEdit: boolean;
}) {
  const names = useObjectLabels();
  const list = useAction(api.records.list);
  const [rows, setRows] = useState<AccountRow[] | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [fill, setFill] = useState(false);
  // An active ICP scores its accounts (icpIds), so filter by it; an inactive one is read from its query.
  const byIcp = target.icpActive;
  const lines = (byIcp ? target.lines : [target.icpQuery, ...target.lines]).filter((l) => l.trim());
  // The ICP query and the counts change when the definition is edited and rescored: reload then too.
  const key = JSON.stringify([target.id, byIcp, lines, target.icpQuery, accounts]);

  useEffect(() => {
    let live = true;
    setRows(undefined);
    setError(null);
    list({
      filter: byIcp ? { icpId: target.icpId } : {},
      sort: { field: "fit", dir: "desc" },
      limit: 8,
      ...(lines.length ? { lines } : {}),
    }).then(
      (r) => live && setRows(r.rows),
      (e) => live && (setRows([]), setError(getErrorMessage(e))),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` covers the target's fields
  }, [key, list]);

  const accountsLabel = names("account")!.pluralLabel;
  const inCrm = accounts ?? null;
  const missing = target.kind === "icp" && market !== null && inCrm !== null ? Math.max(0, market - inCrm) : null;
  const href = `/dashboard/accounts?${new URLSearchParams({ ...(byIcp ? { icp: target.icpId } : {}), ...(lines.length ? { line: lines.join(";") } : {}) })}`;

  return (
    <div className="grid content-start gap-4">
      <div className="grid grid-cols-2 gap-px border border-border bg-border">
        <Stat title={`${accountsLabel} in CRM`} value={inCrm} />
        {target.kind === "persona" ? <Stat title="People" value={people ?? null} /> : <Stat title="In the market" value={market} approx />}
      </div>

      {canEdit && (
        <div className="grid gap-1.5 border border-primary/40 bg-primary/5 p-3">
          <p className="text-sm">
            {target.kind === "persona"
              ? `Find buyers at this ICP's ${accountsLabel.toLowerCase()}, using the ICP's buyer definition.`
              : missing
                ? <>About <b className="tabular-nums">{missing.toLocaleString()}</b> {accountsLabel.toLowerCase()} match and aren&apos;t in your CRM yet.</>
                : `Find more ${accountsLabel.toLowerCase()} that match, and their buyers.`}
          </p>
          <button type="button" onClick={() => setFill(true)} className="inline-flex items-center justify-center gap-1.5 bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/85">
            <Plus className="size-3" />{target.kind === "persona" ? "Find people" : `Add ${accountsLabel.toLowerCase()} and people`}
          </button>
          <p className="text-[11px] text-muted-foreground">Uses this ICP&apos;s definition. Nothing is added until you review it.</p>
        </div>
      )}

      <div className="grid gap-1">
        <div className="flex items-baseline justify-between">
          <span className={label}>Top {accountsLabel.toLowerCase()} by fit</span>
          <Link href={href} className="text-xs underline underline-offset-2 hover:text-foreground">Open all</Link>
        </div>
        {rows === undefined ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />Loading</div>
        ) : error ? (
          <p className="text-xs text-muted-foreground">Can&apos;t preview this definition here: {error}</p>
        ) : rows.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">{!byIcp && !lines.length ? "Add a condition to see which match." : `No ${accountsLabel.toLowerCase()} in the CRM match yet.`}</p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {rows.map((r) => (
              <li key={r.id}>
                <Link href={`/dashboard/accounts/${r.id}`} className="flex items-baseline gap-2 px-1 py-1.5 text-sm hover:bg-muted">
                  <span className="min-w-0 flex-1 truncate">{r.name || r.domain}</span>
                  <span className="shrink-0 truncate text-xs text-muted-foreground">{[r.industry, r.employees ? `${r.employees.toLocaleString()} staff` : null].filter(Boolean).join(" · ")}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      {fill && <AddRecordsDialog open={fill} onOpenChange={setFill} icpId={target.icpId} object={target.kind === "persona" ? "contact" : "account"} />}
    </div>
  );
}

function Stat({ title, value, approx }: { title: string; value: number | null; approx?: boolean }) {
  return (
    <div className="bg-background px-3 py-2">
      <div className={label}>{title}</div>
      <div className="font-mono text-lg tabular-nums">{value === null ? "—" : `${approx ? "~" : ""}${value.toLocaleString()}`}</div>
    </div>
  );
}
