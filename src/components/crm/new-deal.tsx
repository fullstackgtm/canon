"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { DealCreateDialog } from "@/components/records/deal-create";
import { useObjectLabels } from "@/components/records/object-labels";
import { recordHref } from "@/components/records/record-target";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";

/** New deal with this buyer and their company filled in, for whoever may create one. */
export function NewDeal({ person, company, dealType, label, onCreated }: { /** The deal's type to start from, and the button's words. */ dealType?: string; label?: string; person?: { id: string; name: string } | null; company?: { id: string; name: string } | null; onCreated: () => void }) {
  const session = useViewerSession();
  const { mine } = useViewerSnapshot();
  const names = useObjectLabels();
  const description = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const [open, setOpen] = useState(false);
  const deal = (names("deal")?.label ?? "Deal").toLowerCase();
  if (!description?.canCreate || !description.writable || mine.preview) return null;
  const setsCompany = description.fields.some((f) => f.apiName === "companyId") && !description.readOnlyFields.includes("companyId");
  return (
    <>
      <button type="button" className="view-action" onClick={() => setOpen(true)}>{label ?? `New ${deal}`}</button>
      {open && <DealCreateDialog desc={description} open dealType={dealType} company={company && setsCompany ? { id: company.id, title: company.name } : undefined}
        buyer={person ? { id: person.id, title: person.name } : undefined} onClose={() => setOpen(false)} onCreated={({ streamId }) => {
          setOpen(false);
          void viewerToast(session).success(`Created the ${deal}`, { description: <Link className="underline" href={recordHref("deal", streamId)}>Open</Link> });
          onCreated();
        }} />}
    </>
  );
}
