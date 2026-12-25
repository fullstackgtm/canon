"use client";

import { OutreachAnswer } from "@/components/crm/outreach-answer";
import { ViewFrame } from "@/components/dashboard";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

/** Whether emails, calls and meetings are getting answers (convex/outreach.ts). Home, Reports and ⌘K lead here. */
export default function OutreachPage() {
  const { mine } = useViewerSnapshot();
  return (
    <ViewFrame title="What gets answers" description="Who answered your emails and calls, where the answers came from, and who to write to next.">
      <OutreachAnswer key={mine.scope} />
    </ViewFrame>
  );
}
