"use client";

import { AgentApprovals } from "../agent-approvals";
import { SettingsPage } from "../settings-ui";

/** Which risky agent calls wait for a person, and the ones waiting on the viewer. The MCP server links here. */
export default function ApprovalsSettingsPage() {
  return (
    <SettingsPage area="approvals">
      <AgentApprovals />
    </SettingsPage>
  );
}
