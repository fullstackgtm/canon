"use client";

import { DealReviewList } from "@/components/crm/deal-review";
import { ViewFrame } from "@/components/dashboard";
import { useObjectLabels } from "@/components/records/object-labels";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

/** Open deals that need a decision, settled one by one. Opened from the deals list and from Home. */
export default function DealReviewPage() {
  const plural = useObjectLabels()("deal")!.pluralLabel.toLowerCase();
  const { mine } = useViewerSnapshot();
  return (
    <ViewFrame title={`Review open ${plural}`} description="The ones that need a next step, a new close date, or closing.">
      {mine.objects.deal?.read ? <DealReviewList key={mine.scope} /> : <p className="text-sm text-muted-foreground">Your role does not see {plural}.</p>}
    </ViewFrame>
  );
}
