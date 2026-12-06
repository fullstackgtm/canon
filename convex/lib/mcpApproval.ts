import { allMethods, methodAction, methodOfAction } from "./objects/methods.ts";

export const APPROVAL_MODES = ["automatic", "agent", "elicitation", "browser"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export function approvalMode(workspace: ApprovalMode, requested?: string | null): ApprovalMode {
  return APPROVAL_MODES[Math.max(APPROVAL_MODES.indexOf(workspace), APPROVAL_MODES.indexOf(requested as ApprovalMode))];
}
export const CALL_TOOL = "canon_call";

type ApprovalPolicy = { mode: ApprovalMode; overrides: Record<string, ApprovalMode> } | null;

/**
 * The other keys that name the same action. A method called through canon_call and the action of the tool it replaces
 * (methods.ts `heldAs`, such as canon_deal_roles.remove) are one action under two keys until the old tool is retired.
 * A `heldAs` that names a whole tool (canon_delete_record, which a line-item replacement does part of) holds the method
 * wherever that tool is held; a hold on the method does not hold the rest of that tool.
 */
function sameAction(tool: string, action?: string): Array<[tool: string, action?: string]> {
  if (!action) return [];
  if (tool === CALL_TOOL) {
    const [oldTool, oldAction] = methodOfAction(action)?.decl.heldAs?.split(".") ?? [];
    return oldTool ? [[oldTool, oldAction]] : [];
  }
  return allMethods().filter((m) => m.decl.heldAs === `${tool}.${action}`).map((m) => [CALL_TOOL, methodAction(m)]);
}

/** The override an admin set for a call's key: its action's, else its tool's. */
const override = (policy: ApprovalPolicy, tool: string, action?: string) => policy?.overrides[action ? `${tool}.${action}` : tool] ?? policy?.overrides[tool];

/**
 * The workspace's mode for a tool call: the override on its key, else the workspace's default. An action under two
 * keys is held by an override on either, the stricter one winning, so neither key is a way around the other's hold.
 */
export function workspaceMode(policy: ApprovalPolicy, tool: string, action?: string): ApprovalMode {
  const set = [override(policy, tool, action), ...sameAction(tool, action).map(([t, a]) => override(policy, t, a))].filter((m): m is ApprovalMode => m !== undefined);
  return set.length ? set.reduce((strictest, m) => approvalMode(strictest, m)) : policy?.mode ?? "automatic";
}

export function approvalArgsJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
