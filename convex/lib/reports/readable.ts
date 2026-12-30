/**
 * Whether a role reads what a report counts. A saved report names its object and the fields it filters and groups by,
 * so a role that may not read the object gets no report of it, its own included (as savedViews.ts does for views).
 */
import { ACTIVITY_OBJECT } from "../../../modules/kernel/reportLanguage.ts";
import { recordObjectName } from "../../../modules/kernel/reports.ts";
import { may, type Access } from "../access.ts";
import { ACTIVITY_TYPES } from "../objects/reportSpec.ts";

/** By the object's own name. Activities are notes, tasks, calls and meetings as one, and a report of them runs only for a role that reads all four (access.ts scopeFor); a rule may also name `activity` itself. */
export const readsObject = (access: Access, object: string): boolean =>
  (object === ACTIVITY_OBJECT ? [object, ...ACTIVITY_TYPES] : [object]).every((o) => may(access, o, "read"));

/** By a module report's source: `canon.*` reads a Canon object; a module's own collection has its own access. */
export function readsSource(access: Access, source: string): boolean {
  const object = source === "canon.stageHistory" ? "deal" : recordObjectName(source);
  return object === null || readsObject(access, object);
}
