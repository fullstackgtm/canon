import { canonTools } from "../../../mcp/_canonTools";
import { AgentApprovals } from "../agent-approvals";
import { SettingsPage } from "../settings-ui";

const actions = canonTools.flatMap(tool => {
  const keys = Object.entries(tool.actionRisks ?? {})
    .filter(([, risk]) => risk === "dangerous")
    .map(([action]) => `${tool.name}.${action}`)
    // Follows canon_records.archive (convex/lib/mcpApproval.ts), so a setting of its own would do nothing.
    .filter(key => key !== "canon_records.restore");
  if (tool.name === "canon_call") keys.push("canon_call.manual_rule");
  if (tool.name === "canon_automations") keys.push("canon_automations.save");
  return tool.risk === "dangerous" || keys.length ? [tool.name, ...keys] : [];
});

export default function ApprovalsSettingsPage() {
  return (
    <SettingsPage area="approvals">
      <AgentApprovals actions={actions} />
    </SettingsPage>
  );
}
