"use client";

import { can } from "../../../convex/lib/capabilities";
import { useCommands } from "./command-palette";
import { useViewerSnapshot } from "./viewer-snapshot";

/** Finds the answers that no module's navigation leads to (⌘K): "forecast" or "quarter", "answers", "replies" or "outreach",
 * "import", "csv" or "upload". */
export function AnswerCommands() {
  const { me, mine } = useViewerSnapshot();
  useCommands([
    ...(mine.objects.deal?.read ? [{ id: "quarter-forecast", label: "This quarter: forecast and target", href: "/dashboard/revenue", group: "Revenue" }] : []),
    ...(mine.objects.contact?.read ? [{ id: "outreach-answers", label: "What gets answers: replies to your emails, calls and outreach", href: "/dashboard/outreach", group: "Revenue" }] : []),
    // The box that takes a file of any of them, for whoever may bring one in.
    ...(!mine.preview && can(me, "imports.run") && mine.objects.account?.read ? [{ id: "upload-csv", label: "Import a spreadsheet", href: "/dashboard/accounts?fill=new", group: "Add" }] : []),
  ]);
  return null;
}
