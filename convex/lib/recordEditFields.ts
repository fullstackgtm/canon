/**
 * What the record contract's edits take, without its request schemas: building recordContract.ts's zod schemas is
 * among the slowest things a Convex function does as it loads, and most functions load this
 * (docs/dev-loop.md, "What a Convex query loads").
 */
import type { EditRequest } from "./recordContract.ts";

/** What an edit applies (record and patch), compared when its idempotency key comes back. */
export function editRequestKey(req: Pick<EditRequest, "object" | "id" | "patch" | "payload">): string {
  return JSON.stringify([req.object, req.id, Object.entries(req.patch).sort(([a], [b]) => (a < b ? -1 : 1)), ...(req.payload ? [req.payload] : [])]);
}

export const reusedEditKeyMessage = (idempotencyKey: string) => `idempotency key ${idempotencyKey} was already used for a different request`;

/**
 * The register fields of each object a person edits (docs/object-contract.md W6), and the ones Convex still sends
 * the record service's records/edit route (an oversized history's row, convex/records.ts writeDeferred). The record service's own list
 * (services/record-service/src/contract.ts EDITABLE_FIELDS) still takes a contact's `status`, for a Salesforce
 * inbound edit; a person no longer edits it: on dev every contact's was `new`, so `leadStatus` carries it.
 */
export const EDITABLE_ACCOUNT_FIELDS = ["name", "industry", "employees", "country", "linkedinUrl", "status", "customerStatus", "renewalDate", "ownerId"] as const;
export const EDITABLE_CONTACT_FIELDS = ["fullName", "title", "email", "emailStatus", "linkedinUrl", "phone"] as const;
/**
 * What the record service's records/edit itself takes, per object (services/record-service/src/contract.ts
 * EDITABLE_FIELDS): a contact's `status` too, which a Salesforce inbound edit still sets. The fake client's records/edit
 * keeps to this list, so it answers as the service does.
 */
export const RECORDS_EDIT_FIELDS = { account: EDITABLE_ACCOUNT_FIELDS, contact: [...EDITABLE_CONTACT_FIELDS, "status"] } as const;
