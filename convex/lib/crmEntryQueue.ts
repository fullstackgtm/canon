/**
 * The entries on their way to a CRM (docs/crm-activity-writeback.md, "Once"): each change of state, and the step
 * scheduled after it. A row's `tick` goes up with each, so of all the steps ever scheduled only the last one acts.
 */
import type { Doc, Id } from "../_generated/dataModel";
import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { agentClientOf } from "../lib";
import { isEntryKind, newRef, refIn, type EntryReason } from "./crmEntries";
import type { CrmProvider } from "./crmHistory";
import { grantStop, latestGrant } from "./crmEntryGrants";
import type { ObjectStore } from "./objects/write";
import { twinsBaseUrl } from "./twins";

type Row = Doc<"crmEntryWrites">;
const MINUTE = 60_000;
/** Accounts a workspace was ever connected to that gave the same id to an entry. */
const PORTALS_MAX = 10;
/** Time to correct a slip. Next to nothing where the CRM is a stand-in (lib/twins.ts). */
export const waitMs = () => (twinsBaseUrl() ? 2_000 : 5 * MINUTE);

/** The CRM an entry goes to. Rows from before Salesforce could get any name none. */
export const crmOf = (row: Pick<Row, "provider">): CrmProvider => row.provider ?? "hubspot";

/** A meeting planned for later goes once it has begun. */
export const dueAt = (kind: string, values: Record<string, unknown>, from: number) =>
  Math.max(from, kind === "meeting" && typeof values.startAt === "number" ? values.startAt : 0) + waitMs();

/** Change a row, and come back to it at `at` unless it is settled. */
export async function step(ctx: MutationCtx, row: Pick<Row, "_id" | "tick">, patch: Partial<Row>, at: number | null) {
  const tick = row.tick + 1;
  await ctx.db.patch(row._id, { ...patch, tick });
  if (at !== null) await ctx.scheduler.runAt(at, internal.crmEntryWrites.advance, { id: row._id, tick });
}

/** Longer than an action may run, so a claim this old has no worker left. */
export const LEASE_MS = 15 * MINUTE;
/** Waits between tries that sent nothing. */
export const AGAIN_AFTER = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 12 * 60 * MINUTE] as const;

/** Back in line after a try that wrote nothing, or, for a deal, one that may have. */
export async function again(ctx: MutationCtx, row: Row, patch: Partial<Row> = {}): Promise<void> {
  const wait = AGAIN_AFTER[row.tries];
  if (wait === undefined) return step(ctx, row, { ...patch, state: "refused", reason: "unreachable" }, null);
  const at = Math.max(Date.now() + wait, patch.dueAt ?? 0);
  await step(ctx, row, { ...patch, state: "waiting", tries: row.tries + 1, dueAt: at }, at);
}

export const settle = (ctx: MutationCtx, row: Row, reason: EntryReason, said?: string) => step(ctx, row, { state: "refused", reason, said }, null);

/**
 * The external ids of what Canon wrote, `<portal>:<the CRM's id>`. Apart from those of imported activities, which name no
 * portal: another portal's activity with the same id must never be taken for a person's entry here.
 * HubSpot counts each kind apart. In Salesforce an id names one record, whatever kind it is read back as.
 */
const writtenProvider = (crm: CrmProvider, kind: string) => (crm === "hubspot" ? `hubspot:${kind}:written` : "salesforce:written");

/** The CRM has it, under this id: from its answer, from looking for it, or from reading its history back. */
export async function arrived(ctx: MutationCtx, store: Pick<ObjectStore, "findByExternalId" | "addExternalId">, row: Row, crmId: string): Promise<void> {
  await step(ctx, row, { state: "written", ...(crmOf(row) === "hubspot" ? { hubspotId: crmId } : { salesforceId: crmId }), reason: undefined, said: undefined }, null);
  const provider = writtenProvider(crmOf(row), row.kind);
  const externalId = `${row.portal}:${crmId}`;
  if (!(await store.findByExternalId(row.orgId, provider, externalId))) await store.addExternalId(row.orgId, row.streamId, provider, externalId);
}

/**
 * The entry a HubSpot activity is Canon's own copy of, or null for a colleague's. Known by its HubSpot id, or by the ref
 * in its text while no id is known: a ref on another activity is someone's copy of it over there. One written before the
 * workspace moved to this deployment has no row here, only its external id: "moved".
 */
export async function ownEntry(ctx: QueryCtx, orgId: Id<"organizations">, portal: string | undefined, kind: string, hubspotId: string, text: unknown): Promise<Row | "moved" | null> {
  if (!isEntryKind(kind) || !portal) return null;
  const sent = await ctx.db.query("crmEntryWrites").withIndex("by_orgId_and_kind_and_hubspotId", (q) => q.eq("orgId", orgId).eq("kind", kind).eq("hubspotId", hubspotId)).take(PORTALS_MAX);
  const known = sent.find((row) => row.portal === portal);
  if (known) return known;
  const moved = await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", writtenProvider("hubspot", kind)).eq("externalId", `${portal}:${hubspotId}`)).first();
  if (moved) return "moved";
  const ref = refIn(text);
  if (!ref) return null;
  const row = await ctx.db.query("crmEntryWrites").withIndex("by_orgId_and_ref", (q) => q.eq("orgId", orgId).eq("ref", ref)).unique();
  return row && crmOf(row) === "hubspot" && row.kind === kind && row.portal === portal && row.hubspotId === undefined ? row : null;
}

/** The same for a task or event of the Salesforce organization `portal`. The kind isn't asked: a note is a task there. */
export async function ownSalesforceEntry(ctx: QueryCtx, orgId: Id<"organizations">, portal: string | undefined, sfId: string, text: unknown): Promise<Row | "known" | null> {
  const known = portal && await ctx.db.query("canonExternalIds").withIndex("by_orgId_provider_externalId", (q) => q.eq("orgId", orgId).eq("provider", writtenProvider("salesforce", "")).eq("externalId", `${portal}:${sfId}`)).first();
  if (known) return "known";
  const ref = refIn(text);
  const row = ref && await ctx.db.query("crmEntryWrites").withIndex("by_orgId_and_ref", (q) => q.eq("orgId", orgId).eq("ref", ref)).unique();
  // Somebody may have copied the mark into a note or another kind of activity.
  if (!row || crmOf(row) !== "salesforce" || !sfId.startsWith(row.kind === "meeting" ? "00U" : "00T")) return null;
  // Which organization this is isn't known: it carries this workspace's mark, so it is no new entry, and no proof either.
  if (!portal) return "known";
  return row.portal === portal && row.salesforceId === undefined && ["sending", "checking", "unsure"].includes(row.state) ? row : null;
}

/** In the transaction that saves an entry: put it in line when a person logged it themselves and an admin allowed its kind. */
export async function queueEntry(ctx: MutationCtx, user: Doc<"users">, kind: string, streamId: string, values: Record<string, unknown>): Promise<void> {
  if (!isEntryKind(kind)) return;
  // At most one: with both CRMs connected neither gets any.
  const grants = await Promise.all((["hubspot", "salesforce"] as const).map(async (crm) => {
    const grant = await latestGrant(ctx, user.orgId, crm);
    return grant?.kinds.includes(kind) && !(await grantStop(ctx, grant)) ? grant : null;
  }));
  const grant = grants[0] ?? grants[1];
  if (!grant || await agentClientOf(ctx)) return;
  const now = Date.now();
  const due = dueAt(kind, values, now);
  const id = await ctx.db.insert("crmEntryWrites", {
    orgId: user.orgId, streamId: streamId as Id<"canonEntities">, kind, provider: grant.provider, ref: newRef(), by: user._id, grantId: grant._id, state: "waiting", dueAt: due, tries: 0, tick: 0, createdAt: now,
  });
  await ctx.scheduler.runAt(due, internal.crmEntryWrites.advance, { id, tick: 0 });
}

/** Something other than a person's own edit changed an entry they logged, under their name. It stays in Canon, whatever is tried later. */
export async function notAllTheirs(ctx: MutationCtx, streamId: string): Promise<void> {
  const row = await ctx.db.query("crmEntryWrites").withIndex("by_streamId", (q) => q.eq("streamId", streamId as Id<"canonEntities">)).unique();
  if (row) await ctx.db.patch(row._id, { notAllTheirs: true });
}

/** How long after a request without an answer each look is, and how long the last one gets. */
export const LOOK_AFTER = [MINUTE, 9 * MINUTE, 50 * MINUTE] as const;
export const LOOK_MS = 5 * MINUTE;

export async function rerun(ctx: MutationCtx, row: Row): Promise<void> {
  const now = Date.now();
  // Only what surely never arrived goes back in line.
  if (row.state === "refused") return step(ctx, row, { state: "waiting", grantId: (await latestGrant(ctx, row.orgId, crmOf(row)))?._id ?? row.grantId, reason: undefined, said: undefined, leftOff: undefined, notOn: undefined, dueAt: now, tries: 0 }, now);
  if (row.state === "unsure") return step(ctx, row, { state: "checking", tries: LOOK_AFTER.length - 1 }, now);
  if (row.state !== "written") throw new ConvexError("It is already on its way.");
}
