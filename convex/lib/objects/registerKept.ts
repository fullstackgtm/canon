/**
 * Fields the record service's register keeps beside the ledger, and what a workspace sees of a change to them
 * (docs/object-contract.md W4).
 *
 * A contact's emailStatus was one until W4's narrow step (record service contract 1.58.0), when the projector took it
 * over. The list is empty now. The mechanism stays for the next field moved the same way (W5): while a field is listed,
 * both stores take each write, every reader takes the register's value, and its ledger copy is bookkeeping for the
 * migration, not a change of the record.
 *
 * Everything that shows a workspace its ledger entries (record webhooks, automation triggers, module watches and a
 * record's history) reads an entry through `outwardBody`. tests/registerKeptCensus.test.ts fails on a reader that
 * does not.
 */
import type { EntryBody, EntrySource } from "./fold.ts";

const REGISTER_KEPT: Readonly<Record<string, readonly string[]>> = {};

/** A register-kept field is a standard field, so its fieldId is its apiName. */
export const isRegisterKept = (object: string, field: string): boolean => REGISTER_KEPT[object]?.includes(field) ?? false;

/** The record service contract whose projector owns the handed-over fields: records/edit and upserts of them on a linked row are refused. */
export const HANDOVER_CONTRACT = "1.58.0";

/**
 * Fields the register kept beside the ledger until the projector took them over at HANDOVER_CONTRACT. Convex still
 * sends one to an older record service, and to the register row of a record nobody has worked (no stream), which keeps
 * it there. Each ledger write of one is dated at the record service's commit of the edit, so the stream and the row
 * order it on one clock (lib/canon/partyLedger.ts copyRegisterEmailStatus).
 */
const HANDED_OVER: Readonly<Record<string, readonly string[]>> = { contact: ["emailStatus"] };

export const isHandedOver = (object: string, field: string): boolean => HANDED_OVER[object]?.includes(field) ?? false;

/**
 * Why a write of handed-over fields is refused while the record service is older than HANDOVER_CONTRACT (a release
 * between its Convex deploy and its record-service promotion, or an old self-host): the ledger alone would hold the
 * value, and the register row the lists read would never show it. Every writer of one refuses with this
 * (convex/objects.ts handoverRefusal, lib/canon/partyMerge.ts). Retryable.
 */
export const handoverPendingMessage = (fields: readonly string[]) =>
  `${fields.join(", ")} cannot be saved until the record service is updated to contract ${HANDOVER_CONTRACT}; nothing was written. Try again in a few minutes.`;

/**
 * A copy of a register row's value onto its stream (`import` under `register:<object>:<id>`,
 * records:backfillContactEmailStatus): the register already showed that value, so the copy changes nothing a
 * workspace sees.
 */
export const isRegisterCopy = (source: Pick<EntrySource, "kind" | "ref">): boolean => source.kind === "import" && source.ref.startsWith("register:");

/**
 * An entry's body as a workspace sees it: null for a copy from the register, else without its changes to
 * register-kept fields, and null when those were all it changed. A body with no field changes (a lifecycle entry, an
 * empty assert) passes through.
 */
export function outwardBody(object: string, body: EntryBody, source: Pick<EntrySource, "kind" | "ref">): EntryBody | null {
  if (isRegisterCopy(source)) return null;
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
