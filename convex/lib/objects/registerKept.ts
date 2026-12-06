/**
 * Fields the record service's register still keeps beside the ledger (docs/object-contract.md W4): a contact's
 * emailStatus until the narrow step. Both stores take each write, and every reader takes the register's value.
 *
 * Until the projector owns such a field, its ledger copy is bookkeeping for the migration, not a change of the record.
 * Everything that shows a workspace its ledger entries (record webhooks, automation triggers, module watches and a
 * record's history) reads an entry through `outwardBody`, so a change to one of these fields reaches none of them.
 */
import type { EntryBody } from "./fold.ts";

const REGISTER_KEPT: Readonly<Record<string, readonly string[]>> = { contact: ["emailStatus"] };

/** A register-kept field is a standard field, so its fieldId is its apiName. */
export const isRegisterKept = (object: string, field: string): boolean => REGISTER_KEPT[object]?.includes(field) ?? false;

/**
 * An entry's body without its changes to register-kept fields, or null when those were all it changed. A body with
 * no field changes (a lifecycle entry, an empty assert) passes through.
 */
export function outwardBody(object: string, body: EntryBody): EntryBody | null {
  if (!REGISTER_KEPT[object]?.length) return body;
  if (body.kind === "assert") {
    const assertions = body.assertions.filter((a) => !isRegisterKept(object, a.fieldId));
    return assertions.length === body.assertions.length ? body : assertions.length ? { ...body, assertions } : null;
  }
  if (body.kind === "decide") {
    const decisions = body.decisions.filter((d) => !isRegisterKept(object, d.fact.fieldId));
    return decisions.length === body.decisions.length ? body : decisions.length ? { ...body, decisions } : null;
  }
  if (body.kind === "confirm") {
    const fieldIds = body.fieldIds.filter((f) => !isRegisterKept(object, f));
    return fieldIds.length === body.fieldIds.length ? body : fieldIds.length ? { ...body, fieldIds } : null;
  }
  return body;
}
