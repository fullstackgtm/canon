import { allMethods, methodAction, methodOfAction, type MethodKey } from "./objects/methods.ts";
import { actionOfKey, isRetiredTool, RETIRED_TOOLS, retiredActionKey, retiredKeyOf, retiredMethodsOf } from "./objects/retiredTools.ts";

export const APPROVAL_MODES = ["automatic", "agent", "elicitation", "browser"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export function approvalMode(workspace: ApprovalMode, requested?: string | null): ApprovalMode {
  return APPROVAL_MODES[Math.max(APPROVAL_MODES.indexOf(workspace), APPROVAL_MODES.indexOf(requested as ApprovalMode))];
}
export const CALL_TOOL = "canon_call";
export const MANUAL_RULE_ACTION = "manual_rule";
/** canon_call's action for every API source's method (api_<id>, convex/apiSources.ts): one key, whatever the source. */
export const API_SOURCE_ACTION = "api_source";
/**
 * canon_call's actions for a module record's methods (modules/kernel/objects.ts), and the canon_module action each one
 * is: the same write by another name, so a hold on either holds both.
 */
export const MODULE_ACTIONS = { module_op: "op", module_transition: "transition" } as const;

type ApprovalPolicy = { mode: ApprovalMode; overrides: Record<string, ApprovalMode> } | null;

const dangerous = (key: MethodKey) => allMethods().find((m) => m.key === key)?.decl.risk === "dangerous";

type ActionKey = [tool: string, action?: string];

/**
 * The keys that name one dangerous action: its methods' canon_call keys, and an older key that holds them too. A
 * method that does a retired tool's action (retiredTools.ts) is held by that action's old key, and by the key of every
 * method that does the same action: account.merge and contact.merge are one action for approvals, as their old
 * tool's merge was. A method whose declaration names a kept tool's key (heldAs: canon_delete_record) is held wherever that
 * tool is; a hold on the method does not hold the rest of that tool. Archiving and restoring records are one action,
 * canon_records.archive, for one record or many. An invitation is an email sent, so a rule on
 * canon_email.send holds it too. Null for an action no other key holds.
 */
function actionKeys(tool: string, action?: string): { old: ActionKey; alias?: ActionKey; methods: string[] } | null {
  const manual: [string, string] = ["canon_automations", "run_on_record"];
  if ((tool === CALL_TOOL && action === MANUAL_RULE_ACTION) || (tool === manual[0] && action === manual[1])) {
    return { old: manual, methods: [MANUAL_RULE_ACTION] };
  }
  if (tool === "canon_email" && action === "send_invitation") return { old: [tool, "send"], alias: [tool, action], methods: [] };
  for (const [called, own] of Object.entries(MODULE_ACTIONS)) {
    if ((tool === CALL_TOOL && action === called) || (tool === "canon_module" && action === own)) return { old: ["canon_module", own], methods: [called] };
  }
  const method = tool === CALL_TOOL && action ? methodOfAction(action) : null;
  const heldAs = method?.decl.heldAs;
  const methods = heldAs ? allMethods().filter(m => m.decl.heldAs === heldAs).map(methodAction) : [];
  if (heldAs === "canon_delete_record" || tool === "canon_delete_record" || (tool === "canon_records" && (action === "archive" || action === "restore"))) {
    return { old: ["canon_records", "archive"], alias: ["canon_delete_record"], methods };
  }
  if (heldAs) {
    const [oldTool, oldAction] = heldAs.split(".");
    return { old: [oldTool!, oldAction], methods };
  }
  const retired = method ? retiredKeyOf(method.key) : isRetiredTool(tool) ? { tool, action, methods: retiredMethodsOf(tool, action) } : null;
  if (!retired || !retired.methods.length || !retired.methods.every(dangerous)) return null;
  return { old: [retired.tool, retired.action], methods: retired.methods.map(actionOfKey) };
}

/** The override an admin set on one key's action alone; a key with no action is a whole tool, and its own key. */
const specific = (policy: ApprovalPolicy, tool: string, action?: string) => policy?.overrides[action ? `${tool}.${action}` : tool];
/** The override an admin set for a call's key: its action's, else its tool's. */
const override = (policy: ApprovalPolicy, tool: string, action?: string) => specific(policy, tool, action) ?? policy?.overrides[tool];
const strictest = (modes: readonly ApprovalMode[]) => modes.reduce((a, m) => approvalMode(a, m));

/**
 * The workspace's mode for a tool call: the override on its action, else on its tool, else the workspace's default.
 * An explicit rule on any key for the same action can loosen the default. The strictest applicable rule wins.
 * Without one, canon_records sets its own archive mode but can only tighten delete and line-item replacement.
 * A whole canon_call rule can only tighten an older tool's settings, including when called through a method.
 *
 * The retired tools' keys are read here as long as a workspace may still store one: a policy saved before M6 and not
 * yet moved by retireOverrides holds exactly what it held.
 */
export function workspaceMode(policy: ApprovalPolicy, tool: string, action?: string): ApprovalMode {
  const fallback = policy?.mode ?? "browser";
  const keys = actionKeys(tool, action);
  if (!keys) return override(policy, tool, action) ?? fallback;
  const all = [keys.old, ...keys.methods.map((m): ActionKey => [CALL_TOOL, m])];
  if (keys.alias) all.push(keys.alias);
  if (all.some(([t, a]) => specific(policy, t, a) !== undefined)) return strictest(all.flatMap(([t, a]) => override(policy, t, a) ?? []));
  const old = override(policy, ...keys.old) ?? fallback;
  const base = keys.alias && tool !== keys.old[0] ? approvalMode(fallback, old) : old;
  return approvalMode(base, keys.methods.length ? policy?.overrides[CALL_TOOL] : undefined);
}

/** Whether an override key names a retired tool: the tool's own key, or one of its actions'. */
const retiredKey = (key: string) => isRetiredTool(key.split(".")[0]!);

/**
 * A policy's overrides with every key that names a retired tool moved to the methods' keys (M6), and what moved.
 * Each dangerous action takes the mode workspaceMode gives it under the old policy, on every method that does it, so
 * no call is held less or more than before. Any other action of a retired tool, which no approval ever held, keeps its
 * old setting on its methods' keys where they have none of their own. Keys that name no retired tool are untouched,
 * and a policy with none comes back unchanged. Running it again changes nothing.
 */
export function retireOverrides(policy: NonNullable<ApprovalPolicy>): { overrides: Record<string, ApprovalMode>; moved: number; written: number } {
  const old = Object.keys(policy.overrides).filter(retiredKey);
  if (!old.length) return { overrides: policy.overrides, moved: 0, written: 0 };
  const next: Record<string, ApprovalMode> = Object.fromEntries(Object.entries(policy.overrides).filter(([key]) => !retiredKey(key)));
  let written = 0;
  const write = (key: MethodKey, mode: ApprovalMode, force: boolean) => {
    const name = `${CALL_TOOL}.${actionOfKey(key)}`;
    if (!force && next[name] !== undefined) return;
    if (next[name] !== mode) written++;
    next[name] = mode;
  };
  for (const [tool, actions] of Object.entries(RETIRED_TOOLS)) {
    const own = policy.overrides[tool];
    for (const [action, { methods }] of Object.entries(actions)) {
      const set = policy.overrides[retiredActionKey(tool, action)] ?? own;
      if (set === undefined) continue;
      if (methods.every(dangerous)) {
        const mode = workspaceMode(policy, CALL_TOOL, actionOfKey(methods[0]!));
        for (const key of methods) write(key, mode, true);
      } else for (const key of methods) write(key, set, false);
    }
  }
  return { overrides: next, moved: old.length, written };
}

export function approvalArgsJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

/** What a call that started has as its result until mcpApprovals.finish saves one: it may still run, or its answer was lost. */
export const CLAIMED = "Execution claimed; result not yet available. Do not retry the original operation without checking its state.";

/** Why an executed call did not do what was approved, from what mcpApprovals.finish saved; null when it did, or no result is in (CLAIMED). */
export function heldFailure(result: string | undefined): string | null {
  const failed = /^(?:Execution failed|Not run): ([\s\S]*)$/.exec(result ?? "");
  if (failed) return failed[1]!;
  if (!result?.startsWith('{"refused":"')) return null;
  try {
    return String((JSON.parse(result) as { refused: unknown }).refused);
  } catch {
    return "It was refused.";
  }
}
