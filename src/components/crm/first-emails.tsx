"use client";

/** People not in Canon who wrote to the viewer's linked mailbox first (convex/firstEmails.ts): add and answer them, or say they are no buyer. */
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Mail, UserPlus, X } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { HomeFirstEmail } from "../../../convex/firstEmails";
import { useObjectLabels } from "@/components/records/object-labels";
import { RecordLink } from "@/components/records/record-context";
import { recordHref } from "@/components/records/record-target";
import { useViewerTask } from "@/components/shell/use-viewer-task";
import { formatRelativeTime } from "@/lib/background-activity";
import { useOptionalQuery } from "@/lib/use-optional-query";
import type { ViewerClient } from "@/lib/viewer-session";
import { getErrorMessage } from "@/lib/utils";
import { viewerToast } from "@/lib/viewer-toast";
import { Place, rowClass } from "./buyer-replies";
import { ReadIt } from "./their-email";
import { useWaitingRows } from "./waiting-rows";
import { ANSWER_HASH } from "./write-to";

const read = (client: ViewerClient) => client.action(api.firstEmails.forHome, {});
const idsOf = (row: HomeFirstEmail) => row.ids;
export const useFirstEmails = () => useWaitingRows(useOptionalQuery(api.firstEmails.waiting, {}), read, idsOf);

/** Says of one or several that they are no buyers, with a way back. */
function useNotBuyers() {
  const { busy, run, session } = useViewerTask();
  const no = (ids: Id<"notifications">[], whom: string) => void run((client) => client.mutation(api.firstEmails.no, { ids }), () => {
    void viewerToast(session).success(`Canon won’t ask about ${whom} again.`, { duration: 12_000, action: { label: "Undo", onClick: () => void session.run((client) => client.mutation(api.firstEmails.no, { ids, undo: true }), () => undefined, (cause) => { void viewerToast(session).error(getErrorMessage(cause)); }) } });
  });
  return { busy, no };
}

export function FirstEmailRow({ row, place, also }: { row: HomeFirstEmail; place?: number; also?: ReactNode }) {
  const router = useRouter();
  const names = useObjectLabels();
  const { busy, run, session } = useViewerTask();
  const { busy: saying, no } = useNotBuyers();
  const { company, contactId } = row, named = row.name !== row.from, first = named ? row.name.split(" ")[0] : "them";
  const add = () => void run((client) => client.action(api.firstEmails.add, { id: row.ids[0] }), (made) => {
    if (!contactId) void viewerToast(session).success([`${made.name} is in ${names("contact")?.pluralLabel ?? "People"}${made.company ? ` at ${made.company}` : ""}.`, ...made.left.map((l) => `${l}.`)].join(" "));
    router.push(recordHref("contact", made.contactId) + (row.barred ? "" : ANSWER_HASH));
  });
  return (
    <li className={rowClass(place)} data-testid="first-email">
      <Place place={place} />
      <div className="min-w-0 space-y-1">
        <p className="break-words">
          {contactId ? <RecordLink object="contact" id={contactId} className="font-medium hover:underline">{row.name}</RecordLink> : <span className="font-medium">{row.name}</span>}
          {company && <span className="text-muted-foreground"> · {company.id ? <RecordLink object="account" id={company.id} className="hover:underline">{company.name}</RecordLink> : company.name}</span>}
        </p>
        <p className="break-words">Wrote to you first, {formatRelativeTime(row.receivedAt)}: {row.subject || "(No subject)"}</p>
        <p className="break-words text-xs text-muted-foreground">{named && `From ${row.from}, `}{named ? "in" : "In"} {row.inbox}{!contactId && " · not in Canon yet"}</p>
        <ReadIt ids={row.ids} name={row.name} />
        {row.barred && <p>Nobody here may email them: they asked not to be written to, or their address failed.</p>}
        {also}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button type="button" className="view-action view-action-primary" disabled={busy || saying} onClick={add}>
            {contactId ? <Mail className="size-3" /> : <UserPlus className="size-3" />} {busy ? "Opening…" : row.barred ? contactId ? "Open them" : "Add them" : contactId ? "Answer" : "Add and answer"}
          </button>
          {!contactId && <button type="button" className="view-action" disabled={busy || saying} aria-label={`${row.name} is not a buyer`} onClick={() => no(row.ids, row.name)}><X className="size-3" /> Not a buyer</button>}
        </div>
        {!contactId && <p className="text-xs text-muted-foreground">Adds {first}{company ? ` at ${company.name}` : ""}{row.barred ? "." : " and opens your answer, in the same email thread."}</p>}
      </div>
    </li>
  );
}

/** Whoever wrote first without the words of a buyer: one line until someone looks. */
export function OthersWhoWrote({ rows }: { rows: readonly HomeFirstEmail[] }) {
  const [open, setOpen] = useState(false);
  const { busy, no } = useNotBuyers();
  if (!rows.length) return null;
  const one = rows.length === 1;
  return (
    <div className="mt-2 text-sm" data-testid="others-who-wrote">
      <p>
        {one ? "Someone else" : `${rows.length} other people`} wrote to you first. Canon can’t tell if {one ? "they are a buyer" : "any of them is a buyer"}.{" "}
        <button type="button" className="underline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide" : `See who`}</button>
      </p>
      {open && <>
        <ul className="mt-2 divide-y divide-border border border-border">{rows.map((row) => <FirstEmailRow key={row.from} row={row} />)}</ul>
        {!one && <button type="button" className="view-action mt-2" disabled={busy} onClick={() => no(rows.filter((r) => !r.contactId).flatMap((r) => r.ids), "these people")}>None of them is a buyer</button>}
        <p className="mt-2 text-xs text-muted-foreground">They leave this list after two weeks.</p>
      </>}
    </div>
  );
}
