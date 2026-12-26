import type { SyntheticEvent } from "react";
import { lazyPart } from "@/lib/lazy-part";

/**
 * The record page's code, about 200 KB more than a list needs. A list prefetches the layout of every record it links to,
 * so a layout that imports record-page.tsx downloads all of it with the list (tests/convexLoad.test.ts). It is asked for
 * when someone points at a link to a record, focuses it or clicks it, and at the latest when the record opens.
 */
export const recordPart = lazyPart(() => import("./record-page"));

const TO_A_RECORD = /^\/dashboard\/(accounts|records\/[^/?#]+)\/[^/?#]/;

/** Start the download if this address is a record's. */
export function warmRecord(href: string) {
  if (TO_A_RECORD.test(href)) recordPart.warm();
}

/** The dashboard shell's listener for all of its links to records, so that no link needs one of its own. */
export function warmRecordLink(event: SyntheticEvent) {
  const link = event.target instanceof Element && event.target.closest("a");
  if (link) warmRecord(link.getAttribute("href") ?? "");
}
