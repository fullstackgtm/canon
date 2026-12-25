"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { MessageSquare } from "lucide-react";
import { useClickPlan } from "@/lib/use-click-plan";
import { IntegrationGate } from "@/components/integration-gate";
import { openAskCanon, SELLER_PROMPTS } from "@/lib/open-ask-canon";

export function DailyBriefs() {
  const session = useViewerSession();
  const { plan, name } = useClickPlan();
  if (!plan) return null;
  return <IntegrationGate feature="chatgpt">
    <section aria-label="Ask Canon" className="border border-border p-4">
      <h2 className="flex items-center gap-2 text-sm font-medium"><MessageSquare className="size-4" /> Ask Canon</h2>
      <p className="mt-1 text-xs text-muted-foreground">Edit a question before sending. These briefs are read-only and run on your {name} plan.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {SELLER_PROMPTS.map(({ label, draft }) => (
          <button key={label} type="button" className="view-action" onClick={() => openAskCanon(session, { draft })}>{label}</button>
        ))}
      </div>
    </section>
  </IntegrationGate>;
}
