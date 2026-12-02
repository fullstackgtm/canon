export const APPROVAL_MODES = ["automatic", "agent", "elicitation", "browser"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export function approvalMode(workspace: ApprovalMode, requested?: string | null): ApprovalMode {
  return APPROVAL_MODES[Math.max(APPROVAL_MODES.indexOf(workspace), APPROVAL_MODES.indexOf(requested as ApprovalMode))];
}
export function workspaceMode(policy: { mode: ApprovalMode; overrides: Record<string, ApprovalMode> } | null, tool: string, action?: string): ApprovalMode {
  return policy?.overrides[action ? `${tool}.${action}` : tool] ?? policy?.overrides[tool] ?? policy?.mode ?? "automatic";
}

export function approvalArgsJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
