"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { api } from "../../../convex/_generated/api";
import { useOptionalQuery } from "@/lib/use-optional-query";

/** The CRM whose first sync is running, and where its progress is. The activity tray already follows this query on every page. */
export function useFirstSync(): { name: string; href: string } | null {
  const sync = useOptionalQuery(api.activity.background, {})?.find((entry) => entry.firstSync);
  return sync ? { name: sync.firstSync === "salesforce" ? "Salesforce" : "HubSpot", href: sync.href } : null;
}

/** On every page but the CRM's own, while its first sync runs: what is shown so far is not all there is. */
export function FirstSyncBanner() {
  const sync = useFirstSync();
  const pathname = usePathname();
  if (!sync || pathname?.startsWith("/dashboard/integrations")) return null;
  return (
    <p role="status" className="mx-4 mt-4 border border-border bg-muted/30 px-4 py-3 text-sm md:mx-6">
      <span className="font-medium">{sync.name} is still syncing.</span> Counts and totals will change until it finishes.{" "}
      <Link className="underline" href={sync.href}>See progress</Link>
    </p>
  );
}
