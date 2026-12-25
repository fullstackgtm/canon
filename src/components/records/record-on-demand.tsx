"use client";

import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { PartFailed } from "@/lib/lazy-part";
import { RecordMissing, RecordOpening } from "./record-opening";
import { recordPart } from "./record-part";
import type { InDialog } from "./record-parts";

/** A record, headed by the clicked name while its page's code is on the way (record-part.ts). */
export function RecordOnDemand({ object, id, inDialog }: { object: string; id: string; inDialog?: InDialog }) {
  const { part, failed } = recordPart.usePart(true);
  // Held here, so the page finds the answer when it takes over from the opening, and a refusal doesn't wait for its code.
  const desc = useQuery(api.objects.describe, { object });
  if (part) return <part.RecordPage object={object} id={id} inDialog={inDialog} />;
  if (desc === null) return <RecordMissing object={object} id={id} />;
  return failed ? <PartFailed name="This record" /> : <RecordOpening object={object} id={id} inDialog={inDialog} />;
}
