import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { credentialsDir, ensureSecureHomeDir, writeSecureFile } from "./credentials.ts";
import { readSecureRegularFile } from "./secureFile.ts";
import type { PatchOperation, PatchPlan } from "./types.ts";

/**
 * Approval integrity.
 *
 * The plan store records WHICH operation ids a human approved, but the apply
 * path re-reads the operation BODIES fresh from the (user-editable) plan file.
 * Nothing bound the approval to the content: an approved op's afterValue or
 * objectId could be changed on disk between `plans approve` and `apply` — by a
 * compromised dependency, a co-tenant, or a plan file synced/edited on another
 * machine — and the changed value would be written under the prior approval.
 *
 * Fix: at approval time, HMAC-sign each approved operation's security-relevant
 * content (including the approved value override) with a per-install secret key
 * stored 0600 alongside the credentials. At apply time, recompute and verify.
 * Any post-approval edit to the operations or the approved overrides changes the
 * signature; a tamper must now also forge an HMAC it cannot compute without the
 * key. The key never leaves the machine, so a plan approved here and applied
 * elsewhere fails closed ("re-approve on this machine") rather than open.
 *
 * This raises the bar from "trust the plan JSON" to "trust the plan JSON only
 * insofar as it still matches what was signed with the local key." It is not a
 * defense against an attacker who already holds the signing key (same-dir, same
 * permissions as the credential store) — that is the documented boundary.
 */

const SIGNING_KEY_FILE = ".plan-signing-key";

function signingKeyPath(): string {
  return join(credentialsDir(), SIGNING_KEY_FILE);
}

/** Read the signing key, or null if it has not been created yet. */
export function loadSigningKey(): Buffer | null {
  try {
    const hex = readSecureRegularFile(signingKeyPath(), { tightenMode: 0o600 }).trim();
    return /^(?:[0-9a-f]{2}){32,}$/i.test(hex) ? Buffer.from(hex, "hex") : null;
  } catch {
    return null;
  }
}

/** Read the signing key, creating a fresh 32-byte one (0600) on first use. */
export function loadOrCreateSigningKey(): Buffer {
  const existing = loadSigningKey();
  if (existing) return existing;
  ensureSecureHomeDir();
  const path = signingKeyPath();
  const candidate = `${path}.${randomUUID()}`;
  const key = randomBytes(32);
  writeSecureFile(candidate, `${key.toString("hex")}\n`);
  try {
    linkSync(candidate, path);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const winner = loadSigningKey();
    if (!winner) throw new Error("The plan-signing key is invalid or unsafe.");
    return winner;
  } finally {
    unlinkSync(candidate);
  }
}

/**
 * Canonical, stable string of the operation content an approval binds to. Only
 * the fields that determine WHAT gets written: changing any of them must
 * invalidate the approval. `override` is the approved value override for this op
 * (the value actually written when set), so tampering with stored overrides is
 * caught too.
 */
type ApprovalPlanContext = Pick<PatchPlan, "id" | "filter" | "guards">;

function canonicalApprovalContent(plan: ApprovalPlanContext, operation: PatchOperation, override: unknown): string {
  return JSON.stringify([
    "patch-plan-approval-v3",
    plan.id,
    plan.filter ?? null,
    plan.guards ?? null,
    operation.id,
    operation.operation,
    operation.objectType,
    operation.objectId,
    operation.field ?? null,
    operation.beforeValue ?? null,
    operation.afterValue ?? null,
    operation.groupId ?? null,
    // Safety-relevant fields too: editing a precondition could relax a drift
    // guard, and forging forceArchiveDuplicate could suppress the archive-of-
    // duplicate refusal — the signed approval must pin apply BEHAVIOR, not just
    // the written value. `reason` is human-reviewed AND written verbatim into
    // create_task bodies (afterValue ?? reason fallback in the connectors), so a
    // create_task with a null afterValue would otherwise let a disk edit to
    // reason write unapproved text under a still-valid digest.
    operation.preconditions ?? null,
    operation.forceArchiveDuplicate ?? false,
    operation.reason ?? null,
    operation.sourceRuleOrPolicy ?? null,
    operation.evidenceIds ?? null,
    override === undefined ? null : ["__override__", override],
  ]);
}

/** HMAC-SHA256 signature of one operation's approved content. */
export function signApproval(plan: ApprovalPlanContext, operation: PatchOperation, override: unknown, key: Buffer): string {
  return createHmac("sha256", key).update(canonicalApprovalContent(plan, operation, override)).digest("hex");
}

/**
 * Compute the approval signature map for a set of approved operation ids,
 * resolving each op from the plan and its (approved) value override.
 */
export function computeApprovalDigests(
  plan: Pick<PatchPlan, "id" | "filter" | "guards" | "operations">,
  approvedOperationIds: string[],
  valueOverrides: Record<string, unknown>,
  key: Buffer,
): Record<string, string> {
  const byId = new Map(plan.operations.map((operation) => [operation.id, operation]));
  const digests: Record<string, string> = Object.create(null);
  for (const id of approvedOperationIds) {
    const operation = byId.get(id);
    if (!operation) continue;
    digests[id] = signApproval(plan, operation, valueOverrides[id], key);
  }
  return digests;
}

export type ApprovalVerification =
  | { ok: true }
  | { ok: false; reason: "no_key"; tampered: string[] }
  | { ok: false; reason: "mismatch"; tampered: string[] };

/** Verify every approved operation and the plan context that governs its execution. */
export function verifyApprovalDigests(
  plan: Pick<PatchPlan, "id" | "filter" | "guards" | "operations">,
  approvedOperationIds: string[],
  valueOverrides: Record<string, unknown>,
  storedDigests: Record<string, string> | undefined,
): ApprovalVerification {
  if (approvedOperationIds.length === 0) return { ok: true };
  if (!storedDigests || Object.keys(storedDigests).length === 0) {
    return { ok: false, reason: "mismatch", tampered: approvedOperationIds };
  }
  const key = loadSigningKey();
  if (!key) return { ok: false, reason: "no_key", tampered: approvedOperationIds };
  const byId = new Map(plan.operations.map((operation) => [operation.id, operation]));
  const tampered: string[] = [];
  for (const id of approvedOperationIds) {
    const operation = byId.get(id);
    const expected = storedDigests[id];
    if (!operation || !expected) {
      tampered.push(id);
      continue;
    }
    if (!matchesSha256Digest(signApproval(plan, operation, valueOverrides[id], key), expected)) tampered.push(id);
  }
  return tampered.length === 0 ? { ok: true } : { ok: false, reason: "mismatch", tampered };
}

export function matchesSha256Digest(actual: string, expected: unknown): boolean {
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return false;
  const actualBytes = Buffer.from(actual, "hex");
  const expectedBytes = Buffer.from(expected, "hex");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}
