/**
 * Who a proposal batch is from, and everything the write gate derives from
 * that (convex/canonGate.ts:submitProposalBatch). Pure.
 *
 * An agent attribution needs an ActingAgent, which only convex/agents.ts
 * mints after a standing check in the same transaction. A user attribution
 * carries a DeclaredLabel: the caller's name for its tool, never an identity.
 * So `actor.kind === "agent"` on a new fact always means a verified agent.
 */
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";

export const CRM_APPROVAL_REQUIRED = 'Pair again with "Run without asking" or use fullstackgtm login <crm> --hosted.';

export const pairingFields = {
  access: v.optional(v.union(v.literal("readWrite"), v.literal("readOnly"))),
  approvals: v.optional(v.union(v.literal("ask"), v.literal("automatic"))),
  renews: v.optional(v.boolean()),
};

/** The approved name and client, copied before a write leaves the agent's session. */
export const agentVia = v.object({ client: v.string(), name: v.string() });

/** Client identities Canon assigns itself. OAuth registrations cannot claim these names. */
export const PAIRED_CLIENT_PREFIX = "canon-cli:";
export const ASK_CLIENT_ID = "canon-ask";
export const ASK_AGENT = "ask-canon";
export const ROUTINE_IMPORT_AGENT = "routine-import";
const INTERNAL_CLIENTS = new Set([ASK_CLIENT_ID, ASK_AGENT, ROUTINE_IMPORT_AGENT, "canon-cli-token", "canon-record-api", "unknown"]);

export function internalClientId(client: string) {
  return client.startsWith(PAIRED_CLIENT_PREFIX) || INTERNAL_CLIENTS.has(client);
}

/** Both a signed session and a direct token lookup end at the same instant, including cached query results. */
export function pairingIsLive(token: Pick<Doc<"cliTokens">, "revokedAt" | "expiresAt">, now?: number) {
  return token.revokedAt === undefined && (token.expiresAt === undefined || (now ?? Date.now()) < token.expiresAt);
}

const DAY = 24 * 60 * 60 * 1000;
export const TOKEN_TTL_MS = 90 * DAY;
export const MAX_PAIRING_MS = 365 * DAY;

export function renewalExpiry(token: Pick<Doc<"cliTokens">, "createdAt" | "revokedAt" | "expiresAt" | "renews">, now: number) {
  if (!token.renews || !pairingIsLive(token, now)) return token.expiresAt;
  const next = Math.min(now + TOKEN_TTL_MS, token.createdAt + MAX_PAIRING_MS);
  return Math.max(token.expiresAt ?? 0, next);
}

/** Normalize before review and when reading pairings made before labels were checked. */
export function pairingLabel(raw?: string) {
  const clean = raw?.normalize("NFKC").replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, " ").trim();
  const label = clean && Array.from(clean).slice(0, 120).join("").trimEnd();
  if (!label || /^ask *canon$/i.test(label) || internalClientId(label.toLowerCase())) return "unknown device";
  return label;
}

declare const acting: unique symbol;
/** An agent that passed its standing check inside the current transaction. Never store it or pass it across a function boundary. */
export type ActingAgent = Doc<"agents"> & { readonly [acting]: true };

declare const declared: unique symbol;
export type DeclaredLabel = string & { readonly [declared]: true };

/**
 * Agent ledger keys use these, so a declared label with one could write into an agent's sourceRef namespace. A
 * module's facts use `module:<id>` (moduleLabel), so no caller declares a module's namespace, nor `module` alone. An API
 * source's use `api:<id>` (apiSourceLabel).
 */
export const RESERVED_LABEL_PREFIXES = ["research:", "agent:", "module:", "api:"] as const;
const MAX_LABEL = 200;

/** Parse the wire field `agentId` (MCP, CLI, engine) into a label. */
export function declaredLabel(raw: string): DeclaredLabel {
  if (!raw || raw.length > MAX_LABEL) throw new ConvexError(`agentId must be 1 to ${MAX_LABEL} characters`);
  const reserved = raw === "module" ? "module" : RESERVED_LABEL_PREFIXES.find((p) => raw.startsWith(p));
  if (reserved) throw new ConvexError(`agentId may not start with "${reserved}": that prefix is reserved for agents Canon verifies`);
  return raw as DeclaredLabel;
}

/** A module's label on the facts it proposes (docs/modules.md, "Proposing facts"): Canon derives it from the module's id. */
export const moduleLabel = (moduleId: string) => `module:${moduleId}` as DeclaredLabel;

/** An API source's label on the facts it proposes (docs/api-sources.md): Canon derives it from the source's id. */
export const apiSourceLabel = (sourceId: string) => `api:${sourceId}` as DeclaredLabel;

export type Attribution =
  /** `triggeredBy`: the human whose action caused this work (a manual run's starter). */
  | { kind: "agent"; agent: ActingAgent; triggeredBy: Id<"users"> }
  | { kind: "user"; orgId: Id<"organizations">; userId: Id<"users">; cliTokenId?: Id<"cliTokens">; label: DeclaredLabel };

export type FactActor = { kind: "agent"; id: Id<"agents"> } | { kind: "user"; id: Id<"users"> };

export type Provenance = {
  orgId: Id<"organizations">;
  actor: FactActor;
  createdBy: Id<"users">;
  agentId?: Id<"agents">;
  cliTokenId?: Id<"cliTokens">;
  /** The namespace in sourceRefs and sourceRuleOrPolicy: the agent's ledger key, or the declared label. */
  refKey: string;
};

export function provenanceOf(a: Attribution): Provenance {
  switch (a.kind) {
    case "agent":
      return {
        orgId: a.agent.orgId, actor: { kind: "agent", id: a.agent._id }, createdBy: a.triggeredBy,
        agentId: a.agent._id, refKey: a.agent.ledgerKey,
      };
    case "user":
      return {
        orgId: a.orgId, actor: { kind: "user", id: a.userId }, createdBy: a.userId,
        ...(a.cliTokenId ? { cliTokenId: a.cliTokenId } : {}), refKey: a.label,
      };
  }
}

/** The ledger appends `:<attribute>`; the result is the proposal's dedupe key, so its format must not change. */
export function proposalSourceRefBase(sourceKind: string, p: Pick<Provenance, "refKey">, objectKey: string): string {
  return `${sourceKind}:${p.refKey}:${objectKey}`;
}
