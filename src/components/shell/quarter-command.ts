"use client";

import { useCommands } from "./command-palette";
import { useViewerSnapshot } from "./viewer-snapshot";

/** Finds the quarter's answer for whoever searches "forecast" or "quarter" (⌘K). Its page needs no module. */
export function QuarterCommand() {
  const { mine } = useViewerSnapshot();
  useCommands(mine.objects.deal?.read ? [{ id: "quarter-forecast", label: "This quarter: forecast and target", href: "/dashboard/revenue", group: "Revenue" }] : []);
  return null;
}
