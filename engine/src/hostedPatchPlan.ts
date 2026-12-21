/** Broker-authenticated mirror for locally governed patch plans. */
import { isDeepStrictEqual } from "node:util";
import { verifyApprovalDigests } from "./integrity.ts";
import { applyPatchPlan, type ApplyPatchPlanOptions } from "./connector.ts";
import { createHash } from "node:crypto";
import { getCredential } from "./credentials.ts";
import { boundedValue, MAX_BODY_BYTES, safeString } from "./patchPlanWire.ts";
import { successfulApply, type ApplyAttempt, type PlanStore, type StoredPlan } from "./planStore.ts";
import type { CrmProvider, GtmConnector, PatchOperation, PatchOperationResult, PatchPlan, PatchPlanRun } from "./types.ts";

const ENDPOINT = "/api/cli/patch-plan";
const TIMEOUT_MS = 5000;

type Options = { fetchImpl?: typeof fetch; timeoutMs?: number };
export type HostedPlanState = {
  patchPlanId: string;
  externalPlanId: string;
  documentSha256: string;
  status: string;
  approvedOperationIds: string[];
  valueOverrides: Record<string, unknown>;
  approvedAt?: number;
  revocationVersion: number;
  updatedAt: number;
  runRecord?: PatchPlanRun;
  url: string;
};
export type HostedPlanResult =
  | { status: "unpaired" }
  | { status: "missing" }
  | { status: "found" | "saved"; state: HostedPlanState }
  | { status: "conflict"; reason: string }
  | { status: "unavailable"; reason: string };

export function broker(): { baseUrl: string; token: string } | null {
  const value = getCredential("broker");
  if (!value?.baseUrl || !value.accessToken) return null;
  try {
    const url = new URL(value.baseUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
    return { baseUrl: url.href.replace(/\/+$/, ""), token: value.accessToken };
  } catch { return null; }
}

/** Review document intentionally omits evidence/findings and all mutable store security state. */
export function hostedReviewDocument(plan: PatchPlan) {
  return {
    id: plan.id,
    title: plan.title,
    createdAt: plan.createdAt,
    status: "needs_approval",
    dryRun: true,
    summary: plan.summary,
    operations: plan.operations,
    ...(plan.filter ? { filter: plan.filter } : {}),
    ...(plan.guards ? { guards: plan.guards } : {}),
  };
}

export function hostedPlanDigest(plan: PatchPlan): string {
  return createHash("sha256").update(JSON.stringify(hostedReviewDocument(plan))).digest("hex");
}

function mapOperation(op: PatchOperation) {
  return {
    packageOpId: op.id,
    objectType: op.objectType,
    ...(op.objectId ? { objectId: op.objectId } : {}),
    fieldOrAction: op.field ?? op.operation,
    beforeValue: op.beforeValue ?? null,
    afterValue: op.afterValue ?? null,
    ...(op.reason ? { reason: op.reason } : {}),
    ...(op.sourceRuleOrPolicy ? { sourceRuleOrPolicy: op.sourceRuleOrPolicy } : {}),
    riskLevel: op.riskLevel,
    approvalRequired: op.approvalRequired,
    ...(op.rollback ? { rollback: op.rollback } : {}),
  };
}

function parseState(value: unknown, baseUrl: string): HostedPlanState | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.patchPlanId === "string" ? row.patchPlanId : null;
  if (!id) return null;
  const approvedOperationIds = Array.isArray(row.approvedOperationIds) ? row.approvedOperationIds.filter((id): id is string => typeof id === "string") : [];
  const runRecord = parseRunRecord(row.runRecord, row.operationReceipts, row.externalPlanId, row.updatedAt);
  return {
    patchPlanId: id,
    externalPlanId: typeof row.externalPlanId === "string" ? row.externalPlanId : "",
    documentSha256: typeof row.documentSha256 === "string" ? row.documentSha256 : "",
    status: typeof row.status === "string" ? row.status : "pending_approval",
    approvedOperationIds,
    valueOverrides: row.valueOverrides && typeof row.valueOverrides === "object" && !Array.isArray(row.valueOverrides) ? row.valueOverrides as Record<string, unknown> : {},
    approvedAt: typeof row.approvedAt === "number" ? row.approvedAt : undefined,
    revocationVersion: typeof row.revocationVersion === "number" ? row.revocationVersion : 0,
    updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : Date.now(),
    ...(runRecord ? { runRecord } : {}),
    url: `${baseUrl}/dashboard/patch-plans?plan=${encodeURIComponent(id)}`,
  };
}

function parseRunRecord(value: unknown, receiptsValue: unknown, externalPlanId: unknown, updatedAt: unknown): PatchPlanRun | undefined {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const planId = typeof row?.planId === "string" ? row.planId : typeof externalPlanId === "string" ? externalPlanId : undefined;
  if (!planId) return undefined;
  const rawResults = Array.isArray(row?.results) ? row.results : Array.isArray(receiptsValue) ? receiptsValue : [];
  const results = rawResults.flatMap((entry): PatchOperationResult[] => {
    if (!entry || typeof entry !== "object") return [];
    const receipt = entry as Record<string, unknown>;
    const operationId = typeof receipt.operationId === "string" ? receipt.operationId : typeof receipt.packageOpId === "string" ? receipt.packageOpId : undefined;
    const rawStatus = receipt.status;
    const status = rawStatus === "applied" || rawStatus === "failed" || rawStatus === "skipped" || rawStatus === "conflict" ? rawStatus : undefined;
    if (!operationId || !status) return [];
    return [{ operationId, status, ...(typeof receipt.detail === "string" ? { detail: receipt.detail } : typeof receipt.error === "string" ? { detail: receipt.error } : {}), ...(receipt.providerData !== undefined ? { providerData: receipt.providerData } : {}) }];
  });
  if (results.length === 0 && !row) return undefined;
  const timestamp = typeof updatedAt === "number" ? new Date(updatedAt).toISOString() : new Date().toISOString();
  const provider = typeof row?.provider === "string" ? row.provider as CrmProvider : "mock";
  const status = row?.status === "applied" || row?.status === "partial" || row?.status === "failed" || row?.status === "rejected"
    ? row.status : results.every((result) => result.status === "applied" || result.status === "skipped") ? "applied" : "partial";
  return {
    planId, provider,
    startedAt: typeof row?.startedAt === "string" ? row.startedAt : timestamp,
    finishedAt: typeof row?.finishedAt === "string" ? row.finishedAt : timestamp,
    status,
    results,
  };
}

async function failure(response: Response): Promise<{ status: "conflict" | "unavailable"; reason: string }> {
  const { status } = response;
  if (status === 409) {
    const body = await response.json().catch(() => null);
    return { status: "conflict", reason: /^CLI_PLAN_[A-Z_]+$/.test(body?.code) ? body.code : "hosted plan conflict" };
  }
  if (status === 401 || status === 403) return { status: "unavailable", reason: "hosted authentication was rejected; pair the CLI again" };
  return { status: "unavailable", reason: `hosted plan request failed (HTTP ${status})` };
}

export async function uploadHostedPatchPlan(stored: StoredPlan, options: Options = {}): Promise<HostedPlanResult> {
  const paired = broker();
  if (!paired) return { status: "unpaired" };
  const document = hostedReviewDocument(stored.plan);
  const digest = hostedPlanDigest(stored.plan);
  const riskOrder = { low: 0, medium: 1, high: 2 } as const;
  const riskLevel = stored.plan.operations.reduce<"low" | "medium" | "high">(
    (risk, op) => riskOrder[op.riskLevel] > riskOrder[risk] ? op.riskLevel : risk,
    "low",
  );
  try {
    const response = await (options.fetchImpl ?? fetch)(`${paired.baseUrl}${ENDPOINT}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        externalPlanId: stored.plan.id, documentSha256: digest, externalRevision: stored.revision,
        title: stored.plan.title, summary: stored.plan.summary, riskLevel, document,
        operations: stored.plan.operations.map(mapOperation), createdAt: Date.parse(stored.plan.createdAt),
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (!response.ok) return failure(response);
    const raw = await response.json() as Record<string, unknown>;
    const state = parseState({ ...raw, externalPlanId: stored.plan.id, documentSha256: digest, approvedOperationIds: [], valueOverrides: {}, updatedAt: Date.now() }, paired.baseUrl);
    return state ? { status: "saved", state } : { status: "unavailable", reason: "hosted plan response was invalid" };
  } catch { return { status: "unavailable", reason: "hosted plan request was unavailable" }; }
}

export async function readHostedPatchPlan(planId: string, options: Options = {}): Promise<HostedPlanResult> {
  const paired = broker();
  if (!paired) return { status: "unpaired" };
  try {
    const response = await (options.fetchImpl ?? fetch)(`${paired.baseUrl}${ENDPOINT}?externalPlanId=${encodeURIComponent(planId)}`, {
      headers: { Authorization: `Bearer ${paired.token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (response.status === 404) return { status: "missing" };
    if (!response.ok) return failure(response);
    const state = parseState(await response.json(), paired.baseUrl);
    return state ? { status: "found", state } : { status: "unavailable", reason: "hosted plan response was invalid" };
  } catch { return { status: "unavailable", reason: "hosted plan request was unavailable" }; }
}

export type HostedReconcileResult =
  | { status: "unchanged" | "unpaired" | "missing" }
  | { status: "updated"; stored: StoredPlan; remoteStatus: string }
  | { status: "conflict" | "unavailable"; reason: string };

/** Pull a peer's newer lifecycle into the local replica without weakening local integrity gates. */
export async function reconcileHostedPatchPlan(
  store: PlanStore,
  stored: StoredPlan,
  options: Options & { adoptHostedApproval?: boolean } = {},
): Promise<HostedReconcileResult> {
  const hosted = await readHostedPatchPlan(stored.plan.id, options);
  if (hosted.status === "unpaired" || hosted.status === "missing") return { status: hosted.status };
  if (hosted.status === "unavailable" || hosted.status === "conflict") return hosted;
  if (hosted.state.documentSha256 !== hostedPlanDigest(stored.plan)) {
    return { status: "conflict", reason: "hosted review content does not match the immutable local plan" };
  }
  const { status, revocationVersion, approvedOperationIds, runRecord, valueOverrides } = hosted.state;
  if (stored.status === "applying" || stored.applyClaim) return { status: "conflict", reason: "plan is applying locally" };
  if (stored.status === "approved" && status === "pending_approval" &&
      revocationVersion === (stored.observedRevocationVersion ?? 0)) {
    if (!verifyApprovalDigests(stored.plan, stored.approvedOperationIds, stored.valueOverrides, stored.approvalDigests).ok) {
      return { status: "conflict", reason: "local approval signatures do not verify" };
    }
    const pushed = await reportHostedPlanLifecycle(stored, options);
    if (pushed.status === "saved") return { status: "unchanged" };
    return "reason" in pushed ? pushed : { status: "unavailable", reason: "approval sync failed" };
  }
  if (status !== "approved" && status !== "rejected" && status !== "applied" && status !== "failed" && status !== "pending_approval") {
    return { status: "conflict", reason: "unknown hosted decision" };
  }
  try {
    const reconciled = await store.reconcileReplica(stored.plan.id, {
      status, revocationVersion, expectedRevision: stored.revision, preserveApproval: !options.adoptHostedApproval,
      approvedOperationIds, valueOverrides, run: runRecord,
    });
    return reconciled.changed
      ? { status: "updated", stored: reconciled.stored, remoteStatus: hosted.state.status }
      : { status: "unchanged" };
  } catch (error) {
    return { status: "conflict", reason: error instanceof Error ? error.message : "replica reconciliation failed" };
  }
}

function hostedResult({ operationId, status, detail, providerData }: PatchOperationResult): PatchOperationResult {
  const result: PatchOperationResult = { operationId, status };
  const message = detail?.slice(0, 1000);
  if (safeString(message)) result.detail = message;
  if (providerData !== undefined) {
    // providerData sits three levels below runRecord, inside results[i].
    result.providerData = boundedValue(providerData, 3) && Buffer.byteLength(JSON.stringify(providerData)) <= 4096
      ? providerData : { truncated: true };
  }
  return result;
}

function executionPayload(base: object, ids: string[], run: PatchPlanRun): { body: string; compact?: () => string } {
  const { planId, provider, startedAt, finishedAt, status } = run;
  const metadata = { planId, provider, startedAt, finishedAt, status };
  const approved = new Set(ids);
  const results = run.results.map(hostedResult);
  const operationReceipts = results.filter(r => approved.has(r.operationId)).map(result => ({
    packageOpId: result.operationId, status: result.status, error: result.detail,
    providerData: result.providerData, updatedAt: Date.parse(finishedAt),
  }));
  const full = JSON.stringify({ ...base, runRecord: { ...metadata, results }, operationReceipts });
  // Reuse the approved ID order so the route can rebuild receipts without repeating IDs.
  const compact = () => {
    const byId = new Map(operationReceipts.map(r => [r.packageOpId, r.status]));
    const receiptStatuses = ids.map(id => byId.get(id) ?? "failed");
    return JSON.stringify({ ...base, runRecord: { ...metadata, truncated: true }, receiptStatuses });
  };
  return Buffer.byteLength(full) <= MAX_BODY_BYTES && boundedValue({ ...metadata, results })
    ? { body: full, compact } : { body: compact() };
}

export async function reportHostedPlanLifecycle(stored: StoredPlan, options: Options & { claimId?: string } = {}): Promise<HostedPlanResult> {
  const paired = broker();
  if (!paired) return { status: "unpaired" };
  const runRecord = options.claimId || stored.status === "applied" ? stored.runs.at(-1) : undefined;
  const status = runRecord ? (successfulApply(runRecord, stored.approvedOperationIds) ? "applied" : "failed") : stored.status;
  if (status !== "approved" && status !== "rejected" && !runRecord) return { status: "conflict", reason: "missing lifecycle decision" };
  const base = {
    action: "lifecycle", externalPlanId: stored.plan.id, documentSha256: hostedPlanDigest(stored.plan),
    status, approvedOperationIds: stored.approvedOperationIds,
    ...(status === "approved" ? { observedRevocationVersion: stored.observedRevocationVersion ?? 0, valueOverrides: stored.valueOverrides } : {}),
    ...(options.claimId ? { claimId: options.claimId } : {}),
  };
  try {
    const payload = runRecord ? executionPayload(base, stored.approvedOperationIds, runRecord) : { body: JSON.stringify(base) };
    const send = (body: string) => (options.fetchImpl ?? fetch)(`${paired.baseUrl}${ENDPOINT}`, {
      method: "POST", headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body, signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    let response = await send(payload.body);
    if (payload.compact && response.status >= 400 && response.status < 600 && ![401, 403, 409].includes(response.status)) {
      response = await send(payload.compact());
    }
    if (!response.ok) return failure(response);
    const raw = await response.json() as Record<string, unknown>;
    const state = parseState({ ...raw, externalPlanId: stored.plan.id, documentSha256: hostedPlanDigest(stored.plan), approvedOperationIds: stored.approvedOperationIds, valueOverrides: stored.valueOverrides, updatedAt: Date.now() }, paired.baseUrl);
    return state ? { status: "saved", state } : { status: "unavailable", reason: "hosted lifecycle response was invalid" };
  } catch { return { status: "unavailable", reason: "hosted lifecycle request was unavailable" }; }
}

export type HostedApplyClaimResult =
  | { status: "unpaired" }
  | { status: "claimed"; claimId: string; expiresAt: number; documentSha256: string; approvedOperationIds: string[]; valueOverrides: Record<string, unknown> }
  | { status: "applied" }
  | { status: "conflict" | "unavailable"; reason: string };

/** A paired executor needs an unambiguous approval snapshot before provider I/O. */
export async function claimHostedPlanApply(stored: StoredPlan, options: Options = {}): Promise<HostedApplyClaimResult> {
  const paired = broker();
  if (!paired) return { status: "unpaired" };
  try {
    const response = await (options.fetchImpl ?? fetch)(`${paired.baseUrl}${ENDPOINT}`, {
      method: "POST", headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "claim", externalPlanId: stored.plan.id, documentSha256: hostedPlanDigest(stored.plan) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (!response.ok) return failure(response);
    const row = await response.json() as Record<string, unknown>;
    if (row.alreadyApplied === true || row.status === "applied") return { status: "applied" };
    if (row.status === "claimed" && row.alreadyApplied === false && typeof row.claimId === "string" && row.claimId.trim() &&
        typeof row.expiresAt === "number" && row.expiresAt > Date.now() && typeof row.documentSha256 === "string" &&
        Array.isArray(row.approvedOperationIds) && row.approvedOperationIds.every(id => typeof id === "string") &&
        row.valueOverrides && typeof row.valueOverrides === "object" && !Array.isArray(row.valueOverrides)) {
      return { status: "claimed", claimId: row.claimId, expiresAt: row.expiresAt, documentSha256: row.documentSha256,
        approvedOperationIds: row.approvedOperationIds, valueOverrides: row.valueOverrides as Record<string, unknown> };
    }
    if (typeof row.claimId === "string" && row.claimId.trim()) {
      await releaseHostedPlanApply(stored, row.claimId, "Invalid claim snapshot before provider I/O.", options);
    }
    return { status: "unavailable", reason: "hosted apply claim response was invalid" };
  } catch { return { status: "unavailable", reason: "hosted apply claim request was unavailable" }; }
}

/** Release a shared CLI claim only when preflight aborts before provider I/O. */
export async function releaseHostedPlanApply(
  stored: StoredPlan,
  claimId: string,
  reason: string,
  options: Options = {},
): Promise<{ status: "released" | "unpaired" } | { status: "conflict" | "unavailable"; reason: string }> {
  const paired = broker();
  if (!paired) return { status: "unpaired" };
  try {
    const response = await (options.fetchImpl ?? fetch)(`${paired.baseUrl}${ENDPOINT}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "release_claim",
        externalPlanId: stored.plan.id,
        documentSha256: hostedPlanDigest(stored.plan),
        claimId,
        reason,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (!response.ok) return failure(response);
    const row = await response.json() as Record<string, unknown>;
    return row.released === true
      ? { status: "released" }
      : { status: "unavailable", reason: "hosted apply claim release response was invalid" };
  } catch {
    return { status: "unavailable", reason: "hosted apply claim release was unavailable" };
  }
}

/** All stored-plan executors enter provider I/O through this boundary. */
export async function applyStoredPlan(
  store: PlanStore,
  expected: StoredPlan,
  metadata: Pick<ApplyAttempt, "provider" | "source">,
  connector: GtmConnector,
  progress?: ApplyPatchPlanOptions["progress"],
  options: Options = {},
): Promise<PatchPlanRun> {
  const id = expected.plan.id;
  const paired = Boolean(broker());
  if (!paired && getCredential("broker")) throw new Error("Invalid broker configuration. Pair again before applying.");
  if (paired) {
    let sync = await reconcileHostedPatchPlan(store, expected, options);
    if (sync.status === "missing") {
      const upload = await uploadHostedPatchPlan(expected, options);
      if (upload.status !== "saved") throw new Error("Unable to mirror plan before apply.");
      sync = await reconcileHostedPatchPlan(store, expected, options);
    }
    if (sync.status === "updated" && sync.stored.status === "approved") {
      throw new Error("Hosted approval differs from local approval; review the updated plan before applying.");
    }
    if (sync.status !== "unchanged") {
      throw new Error(`Refusing to apply plan ${id}: ${"reason" in sync ? sync.reason : "hosted decision changed or unavailable; review the plan again"}.`);
    }
  }
  const { stored, claimId } = await store.claimApply(id, metadata);
  let hostedId: string | undefined;
  try {
    if (stored.revision !== expected.revision + 1 || !stored.approvedOperationIds.length ||
        !verifyApprovalDigests(stored.plan, stored.approvedOperationIds, stored.valueOverrides, stored.approvalDigests).ok) {
      throw new Error(`Refusing to apply plan ${id}: approval changed while acquiring the apply claim.`);
    }
    const claim = await claimHostedPlanApply(stored, options);
    if (claim.status === "claimed") {
      hostedId = claim.claimId;
      await store.recordHostedClaim(id, claimId, hostedId);
      if (claim.documentSha256 !== hostedPlanDigest(stored.plan) ||
          !isDeepStrictEqual([...claim.approvedOperationIds].sort(), [...stored.approvedOperationIds].sort()) ||
          !isDeepStrictEqual(claim.valueOverrides, stored.valueOverrides)) {
        throw new Error("Hosted approval changed while acquiring the apply claim.");
      }
    } else if (paired || claim.status !== "unpaired") {
      throw new Error(`Refusing to apply plan ${id}: hosted claim ${"reason" in claim ? claim.reason : claim.status}.`);
    }
  } catch (error) {
    if (hostedId) {
      const release = await releaseHostedPlanApply(stored, hostedId, "Apply preflight aborted before provider I/O.", options);
      if (release.status !== "released") console.error("Hosted claim may require manual recovery.");
    }
    await store.abortApplyPreflight(id, claimId, "Preflight aborted before provider I/O.");
    throw error;
  }

  try {
    const run = await applyPatchPlan(connector, stored.plan, {
      approvedOperationIds: stored.approvedOperationIds, valueOverrides: stored.valueOverrides, progress,
    });
    const recorded = await store.recordRun(id, run, claimId);
    if (hostedId) {
      const result = await reportHostedPlanLifecycle(recorded, { ...options, claimId: hostedId });
      if (result.status !== "saved") console.error("Hosted execution receipt pending. Run plans sync before retrying.");
    }
    return run;
  } catch (error) {
    await store.markApplyUncertain(id, claimId);
    throw error;
  }
}
