"use client";

import type { ReactNode } from "react";
import { safeDecode } from "@/lib/safeUrl";
import { useParams } from "next/navigation";
import { RecordPage } from "@/components/records/record-page";

/** A record's page. The route's layout, so a click mounts it at once (see accounts/[id]/layout.tsx). */
export default function ObjectRecordLayout({ children }: { children: ReactNode }) {
  const { object, id } = useParams<{ object: string; id: string }>();
  return <><RecordPage key={id} object={object} id={safeDecode(id)} />{children}</>;
}
