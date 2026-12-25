"use client";

import type { ReactNode } from "react";
import { safeDecode } from "@/lib/safeUrl";
import { useParams } from "next/navigation";
import { RecordPage } from "@/components/records/record-page";

/**
 * A company's one page, laid out by the workspace's account.page recipe. /dashboard/records/account/<id> redirects here.
 * It is the route's layout, above its loading.tsx, so a click on a prefetched link mounts it at once and its reads start
 * then. Under loading.tsx it would mount only when the server answered, and at least 300 ms after the fallback showed.
 */
export default function AccountLayout({ children }: { children: ReactNode }) {
  const { id } = useParams<{ id: string }>();
  return <><RecordPage key={id} object="account" id={safeDecode(id)} />{children}</>;
}
