"use client";

import { useCommands } from "./command-palette";
import { useViewerSnapshot } from "./viewer-snapshot";

/** Finds the answers that no module's navigation leads to (⌘K): "forecast" or "quarter", "answers", "replies" or "outreach". */
export function AnswerCommands() {
  const { mine } = useViewerSnapshot();
  useCommands([
    ...(mine.objects.deal?.read ? [{ id: "quarter-forecast", label: "This quarter: forecast and target", href: "/dashboard/revenue", group: "Revenue" }] : []),
    ...(mine.objects.contact?.read ? [{ id: "outreach-answers", label: "What gets answers: replies to your emails, calls and outreach", href: "/dashboard/outreach", group: "Revenue" }] : []),
  ]);
  return null;
}
