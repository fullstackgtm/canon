"use client";

import { useRouter } from "next/navigation";
import { can } from "../../../convex/lib/capabilities";
import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";
import { viewerToast } from "@/lib/viewer-toast";

export const BILLING_HREF = "/dashboard/settings/billing";

/** Say why a lookup was refused. Someone who can buy the credits that lift the limit gets the way there; the message tells anyone else to ask an admin. */
export function useLookupLimitToast() {
  const session = useViewerSession();
  const { me } = useViewerSnapshot();
  const router = useRouter();
  return (refused: { message?: string; buyCredits?: boolean }) => void viewerToast(session).error(refused.message ?? "Lookup limit reached.",
    refused.buyCredits && can(me, "billing.manage") ? { duration: 15_000, action: { label: "Buy credits", onClick: () => router.push(BILLING_HREF) } } : undefined);
}
