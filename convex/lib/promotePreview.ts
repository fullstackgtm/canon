import { pageOf, REST_FIELDS } from "../../recipes/kernel.ts";
import type { CompiledRecipe } from "../../recipes/md/parse.ts";
import { isMethodActionId, methodNameFromActionId } from "../../recipes/methodActions.ts";
import type { DescribedObject } from "./objects/describe.ts";
import { admitManualRuleMethod, admitMethod, methodOf, type MethodCaller } from "./objects/methods.ts";

type Field = { apiName: string; label: string };
type Action = { id: string; label: string };
type Preview = {
  allowedActions: Action[];
  hiddenActions: Array<Action & { reason: string }>;
  readOnlyFields: Field[];
  hiddenFields: Field[];
};

export function promotePreview(
  recipe: CompiledRecipe,
  record: { object: string; described: DescribedObject; caller: MethodCaller; fieldLabels: ReadonlyMap<string, string> } | null,
): Preview {
  const result: Preview = { allowedActions: [], hiddenActions: [], readOnlyFields: [], hiddenFields: [] };
  if (!record) return result;

  const { object, described, caller, fieldLabels } = record;
  const fields = new Set<string>();
  const actions = new Set<string>();
  for (const section of pageOf(recipe, object)) {
    if (section.component === "fields") {
      for (const field of section.fields) if (field !== REST_FIELDS) fields.add(field);
    }
    if (section.component === "highlights" || section.component === "fieldSection") {
      for (const field of section.props.fields ?? []) fields.add(field);
    }
    if (section.component === "path" && section.props.field) fields.add(section.props.field);
    if (section.component === "highlights" || section.component === "actionBar") {
      for (const action of section.props.actions ?? []) actions.add(action);
    }
  }

  const visible = new Map(described.fields.map((field) => [field.apiName, field.label]));
  const locked = new Set(described.readOnlyFields);
  for (const apiName of fields) {
    const field = { apiName, label: visible.get(apiName) ?? fieldLabels.get(apiName) ?? apiName };
    if (!described.readable || !visible.has(apiName)) result.hiddenFields.push(field);
    else if (locked.has(apiName)) result.readOnlyFields.push(field);
  }

  for (const id of actions) {
    if (id === "kernel.archive" || id === "kernel.restore") {
      const action = { id, label: id === "kernel.archive" ? "Archive" : "Restore" };
      if (described.canDelete && described.readable) result.allowedActions.push(action);
      else result.hiddenActions.push({ ...action, reason: `Your role cannot ${described.readable ? "delete" : "read"} ${object} records` });
      continue;
    }

    // The other three legacy action IDs use the same names as the methods.
    const name = isMethodActionId(id) ? methodNameFromActionId(id) : id.slice("kernel.".length);
    const offered = described.methods.find((method) => method.name === name);
    const method = methodOf(object, name);
    const action = { id, label: offered?.label ?? method?.decl.label ?? name };
    const reason = offered?.source === "rule" ? admitManualRuleMethod(caller, object)
      // An API source's method was judged by its own declaration when it was described (objects.describe).
      : offered?.source === "api" ? (offered.allowed ? null : `Your role cannot run ${offered.label}`)
      : method ? admitMethod(caller, method)
      : "This action is unavailable on this page";
    if (reason) result.hiddenActions.push({ ...action, reason });
    else result.allowedActions.push(action);
  }
  return result;
}
