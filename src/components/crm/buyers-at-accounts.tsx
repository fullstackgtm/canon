"use client";

/** From accounts a person picked to the people to write to there: the button, and the dialog around the search (add-records/buyers.tsx). */
import { useState } from "react";
import { Loader2, Search, UserPlus } from "lucide-react";
import type { IcpSpec } from "../../../modules/kernel/icpSpec";
import { useBuyerSearch } from "@/components/icps/find-buyers";
import { warmAddRecords } from "@/components/crm/add-records-dialog";
import { Head, pad, quiet, ScreenDialog, textLink } from "@/components/crm/add-records/shell";
import { WHO_CAN_SEARCH } from "@/lib/fill-prefill";
import { openAddPerson } from "@/lib/open-add-person";
import { useViewerSession } from "@/components/shell/viewer-session";
import { lazyPart, PartFailed } from "@/lib/lazy-part";
import { plural } from "@/lib/plural";

const buyersPart = lazyPart(() => import("@/components/crm/add-records/buyers"));

/**
 * The button on accounts a person picked. Where this install can search, it finds their buyers; where it can't, it
 * offers to add people by hand or from a file. Nothing for someone who may do neither.
 */
export function BuyersAtAccounts({ ids, label, className = "view-action", spec }: {
  ids: readonly string[];
  /** Defaults to how many accounts are picked. */
  label?: string; className?: string;
  /** Who the last search looked for, to change from there. */
  spec?: IcpSpec;
}) {
  const search = useBuyerSearch();
  const session = useViewerSession();
  const [open, setOpen] = useState<"search" | null>(null);
  const { part: buyers, failed } = buyersPart.usePart(open === "search" && search.mayRun);
  const offered = search.on || search.mayRun;
  if (offered ? !ids.length : !search.mayAdd) return null;
  const close = (next: boolean) => { if (!next) setOpen(null); };
  const warm = offered ? search.mayRun ? buyersPart.warm : undefined : warmAddRecords;
  return (
    <>
      <button type="button" className={className} onPointerEnter={warm} onFocus={warm} onClick={() => (offered ? setOpen("search") : openAddPerson(session))}>
        {offered ? <Search className="size-3.5" /> : <UserPlus className="size-3.5" />}{offered ? label ?? `Find buyers at ${plural(ids.length, "company", "companies")}` : "Add people"}
      </button>
      <ScreenDialog open={open === "search"} onOpenChange={close} purpose="Look for the people to contact at the companies you picked.">
        <Head title={`Find buyers at ${plural(ids.length, "company", "companies")}`} />
        <div className="flex min-h-0 flex-1 scroll-pb-28 flex-col overflow-y-auto overscroll-contain">
          {!search.mayRun ? <div className={pad}><p className="mt-2 text-sm">{WHO_CAN_SEARCH}</p></div>
            : failed ? <PartFailed name="Find buyers" />
            : !buyers ? <div className={pad}><p role="status" className={`mt-2 flex items-center gap-2 ${quiet}`}><Loader2 className="size-3.5 animate-spin" />{search.on ? `Checking ${plural(ids.length, "company", "companies")}…` : "Loading…"}</p></div>
            : <buyers.Buyers on={search.on} ids={ids} spec={spec} onDone={() => setOpen(null)} />}
          {search.mayAdd && <div className="px-5 pb-4"><button type="button" className={textLink} onClick={() => { setOpen(null); openAddPerson(session); }}>Add people by hand or from a file</button></div>}
        </div>
      </ScreenDialog>
    </>
  );
}
