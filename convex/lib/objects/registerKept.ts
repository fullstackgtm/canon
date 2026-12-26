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
 * An entry's body as a workspace sees it: null for a copy from the register and for a CRM saying back what Canon wrote
 * there (`sent`, docs/crm-deal-writeback.md), else without its changes to
 * register-kept fields, and null when those were all it changed. A body with no field changes (a create or delete, an
 * empty assert) passes through.
 */
export function outwardBody(object: string, body: EntryBody, source: Pick<EntrySource, "kind" | "ref">): EntryBody | null {
  if (body.kind === "confirm" && body.createdAt !== undefined) return null;
  if (isRegisterCopy(source) || ("sent" in body && body.sent)) return null;
  if (!REGISTER_KEPT[object]?.length) return body;
  return withoutFields(body, (field) => isRegisterKept(object, field));
}

/** A body without what it says of the fields `drop` names, in any kind of entry; null when it said nothing else. A merge or its undo still happened, so its entry stays. */
function withoutFields(body: EntryBody, drop: (fieldId: string) => boolean): EntryBody | null {
  switch (body.kind) {
    case "assert": {
      const assertions = body.assertions.filter((a) => !drop(a.fieldId));
      if (assertions.length === body.assertions.length) return body;
      return assertions.length ? { ...body, assertions } : null;
    }
    case "decide": {
      const decisions = body.decisions.filter((d) => !drop(d.fact.fieldId));
      if (decisions.length === body.decisions.length) return body;
      return decisions.length ? { ...body, decisions } : null;
    }
    case "confirm": {
      const fieldIds = body.fieldIds.filter((f) => !drop(f));
      return fieldIds.length === body.fieldIds.length ? body : fieldIds.length ? { ...body, fieldIds } : null;
    }
    case "revert": return { ...body, fields: body.fields.filter((f) => !drop(f.fieldId)) };
    case "lifecycle": return body.op === "absorb" ? { ...body, from: body.from.map((r) => ({ ...r, values: r.values.filter((x) => !drop(x.fieldId)) })) } : body;
  }
}

const withoutQuote = <T extends { evidence?: string }>(fact: T): T => ({ ...fact, evidence: undefined });

/**
 * An entry's body for someone who may not see `hidden` fields of the record: nothing about those fields, and no
 * quotes. One edit gives every field it sets the same quotes, and a later decision or a merge's undo copies them
 * alone, so a quote on a field they do see can state a hidden field's value and nothing in the entry says so.
 */
export function bodyWithoutHidden(body: EntryBody, hidden: ReadonlySet<string>): EntryBody | null {
  const seen = withoutFields(body, (field) => hidden.has(field));
  switch (seen?.kind) {
    case "assert": return { ...seen, assertions: seen.assertions.map(withoutQuote) };
    case "decide": return { ...seen, decisions: seen.decisions.map((d) => ({ ...d, fact: withoutQuote(d.fact) })) };
    case "revert": return { ...seen, fields: seen.fields.map((f) => ({ ...f, fold: f.fold && { candidates: f.fold.candidates.map(withoutQuote), pending: f.fold.pending.map(withoutQuote), observed: f.fold.observed.map(withoutQuote) } })) };
    default: return seen ?? null;
  }
}
