import { allMethods, methodAction, methodOfAction } from "./objects/methods.ts";

export const APPROVAL_MODES = ["automatic", "agent", "elicitation", "browser"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export function approvalMode(workspace: ApprovalMode, requested?: string | null): ApprovalMode {
  return APPROVAL_MODES[Math.max(APPROVAL_MODES.indexOf(workspace), APPROVAL_MODES.indexOf(requested as ApprovalMode))];
}
export const CALL_TOOL = "canon_call";

type ApprovalPolicy = { mode: ApprovalMode; overrides: Record<string, ApprovalMode> } | null;

/**
 * The keys that name one action, when a method replaces an older tool's action (methods.ts `heldAs`, such as
 * canon_duplicates.merge): the old key, and the canon_call key of every method held as it (account.merge and
 * contact.merge are both canon_duplicates.merge). One action under several keys until the old tool is retired. A
 * `heldAs` that names a whole tool (canon_delete_record, which a line-item replacement does part of) holds the method
 * wherever that tool is held; a hold on the method does not hold the rest of that tool. Null for an action no method
 * is held as.
 */
function actionKeys(tool: string, action?: string): { old: [tool: string, action?: string]; methods: string[] } | null {
  if (!action) return null;
  const heldAs = tool === CALL_TOOL ? methodOfAction(action)?.decl.heldAs : `${tool}.${action}`;
  const methods = heldAs ? allMethods().filter((m) => m.decl.heldAs === heldAs).map(methodAction) : [];
  if (!heldAs || !methods.length) return null;
  const [oldTool, oldAction] = heldAs.split(".");
  return { old: [oldTool!, oldAction], methods };
}

/** The override an admin set on one key's action alone; a key with no action is a whole tool, and its own key. */
const specific = (policy: ApprovalPolicy, tool: string, action?: string) => policy?.overrides[action ? `${tool}.${action}` : tool];
/** The override an admin set for a call's key: its action's, else its tool's. */
const override = (policy: ApprovalPolicy, tool: string, action?: string) => specific(policy, tool, action) ?? policy?.overrides[tool];
const strictest = (modes: readonly ApprovalMode[]) => modes.reduce((a, m) => approvalMode(a, m));

/**
 * The workspace's mode for a tool call: the override on its action, else on its tool, else the workspace's default.
 * An action under several keys (actionKeys) has one mode, whichever key the call came by, so no key is a way around
 * another's hold. An override on the action itself, under any of its keys, is the admin's word on it: the strictest of
 * those wins, and may be looser than the default. With none, the old tool's settings stand as they did before any
 * method was held as it, and a whole canon_call override only tightens them: canon_call=browser holds the old action
 * too, and canon_call=automatic releases nothing the old tool's settings hold.
 */
export function workspaceMode(policy: ApprovalPolicy, tool: string, action?: string): ApprovalMode {
  const fallback = policy?.mode ?? "automatic";
  const keys = actionKeys(tool, action);
  if (!keys) return override(policy, tool, action) ?? fallback;
  const all: Array<[string, string?]> = [keys.old, ...keys.methods.map((m): [string, string] => [CALL_TOOL, m])];
  if (all.some(([t, a]) => specific(policy, t, a) !== undefined)) return strictest(all.flatMap(([t, a]) => override(policy, t, a) ?? []));
  const old = override(policy, ...keys.old) ?? fallback;
  const call = policy?.overrides[CALL_TOOL];
  return call ? approvalMode(old, call) : old;
}

export function approvalArgsJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
