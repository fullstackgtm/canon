"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { MessageSquare } from "lucide-react";
import { IntegrationGate } from "@/components/integration-gate";
import { openRecordBrief } from "@/lib/open-ask-canon";
import { btn } from "./record-parts";
import { RecordActionsRail } from "./record-actions-rail";

/**
 * A record page header's Actions & rules button (record-actions-rail.tsx). It replaced the Run a rule menu: manual
 * rules now run as the object's `rule_` methods through objects.callScoped, beside its core methods, and admins also
 * see the object's automatic When… rules.
 */
export function RunRule(props: { object: string; id: string; title?: string; deleted?: boolean; companyId?: string | null }) {
  const session = useViewerSession();
  const { object, id, title, deleted } = props;
  return <>
    {!deleted && id && (object === "account" || object === "contact" || object === "deal") && (
      <IntegrationGate feature="chatgpt">
        <button type="button" className={btn} onClick={() => openRecordBrief(session, { object, id, title: title || object })}>
          <MessageSquare className="size-3" /> Brief me
        </button>
      </IntegrationGate>
    )}
    <RecordActionsRail {...props} />
  </>;
}
