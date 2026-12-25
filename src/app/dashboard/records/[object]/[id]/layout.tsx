"use client";

import type { ReactNode } from "react";
import { safeDecode } from "@/lib/safeUrl";
import { useParams } from "next/navigation";
import { RecordOnDemand } from "@/components/records/record-on-demand";

/** A record's page. The route's layout, so a click mounts it at once (see accounts/[id]/layout.tsx). */
export default function ObjectRecordLayout({ children }: { children: ReactNode }) {
  const { object, id } = useParams<{ object: string; id: string }>();
  return <><RecordOnDemand key={id} object={object} id={safeDecode(id)} />{children}</>;
}
