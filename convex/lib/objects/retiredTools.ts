/**
 * The MCP tools that methods replaced (docs/object-contract.md, M6), each action with the methods that do it now and
 * how its arguments map to canon_call's. /mcp and Ask Canon answer a call to one of these names with its mapping and
 * run nothing; the approval settings named after them were moved to the methods' keys (mcpApproval.ts
 * `retireOverrides`), and a setting still stored under one keeps holding its methods (`workspaceMode`).
 *
 * This file and docs/remote-mcp.md ("Retired tools") are the only places that name them (tests/retiredTools.test.ts).
 *
 * Pure: no database access, no Node-only imports.
 */
import { methodAction, type MethodKey } from "./methods.ts";

/**
 * One old action: the methods that do it (a company's and a person's twin, or one), and canon_call's arguments for
 * it. In `call`, `<name>` stands for the value the old call passed as `name`.
 */
export type RetiredAction = { methods: readonly MethodKey[]; call: Record<string, unknown> };

const party = "<object: account or contact>";

export const RETIRED_TOOLS: Readonly<Record<string, Readonly<Record<string, RetiredAction>>>> = {
  canon_duplicates: {
    list: { methods: ["account.duplicates", "contact.duplicates"], call: { object: party, method: "duplicates" } },
    preview_merge: { methods: ["account.previewMerge", "contact.previewMerge"], call: { object: party, ids: "<ids>", method: "previewMerge" } },
    dismiss: { methods: ["account.dismissDuplicates", "contact.dismissDuplicates"], call: { object: party, ids: "<ids>", method: "dismissDuplicates" } },
    merge: { methods: ["account.merge", "contact.merge"], call: { object: party, id: "<survivorId>", method: "merge", args: { loserIds: "<loserIds>", picks: "<picks>" } } },
    // The merge's survivor: merge answered it as survivorId, and canon_call's merge answers it as id.
    undo: { methods: ["account.undoMerge", "contact.undoMerge"], call: { object: party, id: "<the survivor's id>", method: "undoMerge", args: { mergeId: "<mergeId>" } } },
  },
  canon_associations: {
    related: { methods: ["account.related", "contact.related"], call: { object: party, id: "<id>", method: "related" } },
    link: { methods: ["contact.linkAccount"], call: { object: "contact", id: "<contactId>", method: "linkAccount", args: { accountId: "<accountId>", primary: "<primary>" } } },
    unlink: { methods: ["contact.unlinkAccount"], call: { object: "contact", id: "<contactId>", method: "unlinkAccount", args: { accountId: "<accountId>" } } },
    make_primary: { methods: ["contact.makePrimaryAccount"], call: { object: "contact", id: "<contactId>", method: "makePrimaryAccount", args: { accountId: "<accountId>" } } },
    set_parent: { methods: ["account.setParent"], call: { object: "account", id: "<accountId>", method: "setParent", args: { parentId: "<parentId>" } } },
  },
  canon_deal_roles: {
    for_deal: { methods: ["deal.roles"], call: { object: "deal", id: "<streamId>", method: "roles" } },
    for_company: { methods: ["account.dealRoles"], call: { object: "account", id: "<companyId>", method: "dealRoles", args: { domain: "<domain>", stream: "<stream>" } } },
    set_role: { methods: ["deal.setRole"], call: { object: "deal", id: "<streamId>", method: "setRole", args: { contactId: "<contactId>", role: "<role>", reason: "<reason>" } } },
    remove: { methods: ["deal.removeRole"], call: { object: "deal", id: "<streamId>", method: "removeRole", args: { contactId: "<contactId>" } } },
  },
  // One action, by kind: its approval key was the tool's alone.
  canon_find_contact_info: {
    email: { methods: ["contact.findEmail"], call: { object: "contact", id: "<contactId>", method: "findEmail", args: { accountId: "<accountId>" } } },
    phone: { methods: ["contact.findPhone"], call: { object: "contact", id: "<contactId>", method: "findPhone", args: { accountId: "<accountId>" } } },
  },
  canon_company_people: {
    read: { methods: ["account.findPeopleStatus"], call: { object: "account", id: "<accountId>", method: "findPeopleStatus" } },
    // findPeople reserves credits the person agreed to: findPeopleStatus's estimateCredits, passed as maxCredits.
    start: { methods: ["account.findPeople"], call: { object: "account", id: "<accountId>", method: "findPeople", args: { maxCredits: "<estimateCredits from findPeopleStatus, once the person agrees>", icpId: "<icpId>" } } },
  },
};

export const isRetiredTool = (name: string): boolean => Object.hasOwn(RETIRED_TOOLS, name);

/** A retired tool whose actions were chosen by an argument (kind), so its approval key was the tool's alone. */
const ONE_KEY = new Set(["canon_find_contact_info"]);

/** The approval key a stored setting for one retired action used: `tool.action`, or the tool alone (ONE_KEY). */
export const retiredActionKey = (tool: string, action: string): string => (ONE_KEY.has(tool) ? tool : `${tool}.${action}`);

/**
 * The approval key a dangerous method replaced: the old action it does, `tool.action` (the tool alone for a tool with
 * no actions). Null for a method that replaced no dangerous action.
 */
export function retiredKeyOf(key: MethodKey): { tool: string; action?: string; methods: readonly MethodKey[] } | null {
  for (const [tool, actions] of Object.entries(RETIRED_TOOLS)) {
    for (const [action, retired] of Object.entries(actions)) {
      if (!retired.methods.includes(key)) continue;
      return ONE_KEY.has(tool) ? { tool, methods: Object.values(actions).flatMap((a) => a.methods) } : { tool, action, methods: retired.methods };
    }
  }
  return null;
}

/** Every method a retired tool's approval key held: one action's, or every action's for the tool's own key. */
export function retiredMethodsOf(tool: string, action?: string): readonly MethodKey[] {
  const actions = RETIRED_TOOLS[tool];
  if (!actions) return [];
  if (action === undefined || ONE_KEY.has(tool)) return Object.values(actions).flatMap((a) => a.methods);
  return actions[action]?.methods ?? [];
}

/** A method's canon_call approval action (deal_remove_role) from its registry key (deal.removeRole). */
export const actionOfKey = (key: MethodKey): string => {
  const [of, name] = key.split(".") as [string, string];
  return methodAction({ of, name });
};

/**
 * What a call to a retired tool answers: the methods that replaced it, each action's canon_call arguments, and that
 * nothing ran. It depends on the tool's name alone, never on the arguments passed, so it tells a caller nothing about
 * any record.
 */
export function retiredToolAnswer(tool: string): string | null {
  const actions = RETIRED_TOOLS[tool];
  if (!actions) return null;
  const lines = Object.entries(actions).map(([action, { call }]) => `- ${ONE_KEY.has(tool) ? `kind ${action}` : action}: canon_call ${JSON.stringify(call)}`);
  return `${tool} was retired: what it did is now a method on the record, run with canon_call. Nothing ran. `
    + "Call canon_call with the arguments below, where <name> is the value you passed as name (leave out an optional one you did not pass); "
    + "canon_describe_object lists each object's methods with their arguments, risk and whether your role may run them.\n"
    + lines.join("\n");
}
