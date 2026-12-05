import type { PartyObject, PartyStores } from "../../convex/lib/canon/partyLedger.ts";
import type { FieldStateRow, LedgerStore, StoredFact } from "../../convex/lib/canon/ledger.ts";
import type { OwnershipOverride } from "../../convex/lib/canon/gate.ts";
import type { FoldState, ProjectedRow } from "../../convex/lib/objects/fold.ts";
import { customFieldType, resolveObjectDef, STANDARD_OBJECTS, withCustomField, type OrgObjectExtension } from "../../convex/lib/objects/registry.ts";
import type { ObjectStore, Proposal, StoredEntry } from "../../convex/lib/objects/write.ts";

export const ORG = "org1";

/** In-memory stores with the semantics of convexLedgerStore, convexObjectStore and canonFieldState (convex/canon.ts). */
export function memory() {
  let seq = 0;
  const id = (p: string) => `${p}${++seq}`;
  const entities: Array<{ _id: string; orgId: string; entityType: string; projectionId: string; mergedInto?: string }> = [];
  // A merged record's ids name its survivor, as convex/canon.ts survivorOf follows them.
  const survivor = (entityId: string): string => {
    const into = entities.find((e) => e._id === entityId)?.mergedInto;
    return into ? survivor(into) : entityId;
  };
  // canonExternalIds: identity and unique claims share one table, as in Convex.
  const externalIds: Array<{ orgId: string; entityId: string; provider: string; externalId: string }> = [];
  const findExt = (orgId: string, provider: string, externalId: string) =>
    externalIds.find((x) => x.orgId === orgId && x.provider === provider && x.externalId === externalId)?.entityId ?? null;
  const facts: StoredFact[] = [];
  const fieldState = new Map<string, FieldStateRow>();
  const factStore: LedgerStore = {
    async findEntityByExternalId(orgId, provider, externalId) {
      const found = findExt(orgId, provider, externalId);
      return found && survivor(found);
    },
    async findEntityByProjection(orgId, projectionId) {
      const found = entities.find((e) => e.orgId === orgId && e.projectionId === projectionId)?._id;
      return found ? survivor(found) : null;
    },
    async createEntity(e) {
      const _id = id("ent");
      entities.push({ _id, orgId: e.orgId, entityType: e.entityType, projectionId: e.projectionId });
      return _id;
    },
    async addExternalId(e) {
      externalIds.push(e);
    },
    async latestBySourceRef(orgId, sourceRef) {
      return facts.filter((f) => f.orgId === orgId && f.sourceRef === sourceRef).sort((a, b) => b.observedAt - a.observedAt)[0] ?? null;
    },
    async insertFact(f) {
      const _id = id("fact");
      facts.push({ ...f, _id });
      return _id;
    },
    async confirmFact(factId, at) {
      const f = facts.find((x) => x._id === factId);
      if (f) f.lastConfirmedAt = at;
    },
    async getFact(factId) {
      return facts.find((x) => x._id === factId) ?? null;
    },
    async decideFact(factId, d) {
      const f = facts.find((x) => x._id === factId);
      if (f) Object.assign(f, d);
    },
    async setLedgerFactId(factId, ledgerFactId) {
      const f = facts.find((x) => x._id === factId);
      if (f) f.ledgerFactId = ledgerFactId;
    },
    async factsFor(entityId, attribute) {
      return facts.map((f, i) => ({ f, i })).filter(({ f }) => f.entityId === entityId && f.attribute === attribute)
        .sort((a, b) => b.f.observedAt - a.f.observedAt || b.i - a.i).map(({ f }) => f);
    },
    async upsertFieldState(row) {
      fieldState.set(`${row.entityId}:${row.attribute}`, row);
    },
    async recordShadowOutbound() {},
    async hasStream(entityId) {
      return entries.some((e) => e.streamId === entityId);
    },
  };

  const entries: Array<StoredEntry & { orgId: string }> = [];
  const heads = new Map<string, number>();
  const hotRows = new Map<string, { state: FoldState; row: ProjectedRow }>();
  const proposals = new Map<string, Proposal>();
  const objectStore: ObjectStore = {
    async getStream(streamId) {
      const e = entities.find((x) => x._id === streamId);
      return e ? { orgId: e.orgId, object: e.entityType } : null;
    },
    async getHotRow(streamId) {
      return hotRows.get(streamId)?.state ?? null;
    },
    async readEntries(streamId, afterVersion, limit) {
      return entries.filter((e) => e.streamId === streamId && e.version > afterVersion).sort((a, b) => a.version - b.version).slice(0, limit);
    },
    async createStream() {
      throw new Error("account and contact streams are canonEntities rows");
    },
    async findByExternalId(orgId, provider, externalId) {
      return findExt(orgId, provider, externalId);
    },
    async addExternalId(orgId, entityId, provider, externalId) {
      externalIds.push({ orgId, entityId, provider, externalId });
    },
    async removeExternalId(orgId, entityId, provider, externalId) {
      const i = externalIds.findIndex((x) => x.orgId === orgId && x.entityId === entityId && x.provider === provider && x.externalId === externalId);
      if (i >= 0) externalIds.splice(i, 1);
    },
    async externalIdsOf(entityId, limit) {
      return externalIds.filter((x) => x.entityId === entityId).slice(0, limit).map((x) => ({ provider: x.provider, externalId: x.externalId }));
    },
    async nextSeq(orgId, shard) {
      const next = (heads.get(`${orgId}|${shard}`) ?? 0) + 1;
      heads.set(`${orgId}|${shard}`, next);
      return next;
    },
    async appendEntry(orgId, entry) {
      entries.push({ ...entry, orgId });
    },
    async putHotRow(_orgId, _def, state, row) {
      hotRows.set(state.streamId, { state, row });
    },
    async addProposal(_orgId, p) {
      proposals.set(p.factId, p);
    },
    async removeProposal(_orgId, factId) {
      proposals.delete(factId);
    },
  };
  // objectDefs: the org's custom fields, registered as convex/canon.ts partyDef does (no research agents here, so typed by value).
  const exts: Record<PartyObject, OrgObjectExtension | undefined> = {
    account: withCustomField(STANDARD_OBJECTS.account, undefined, "custom.uses_salesforce", "text") ?? undefined,
    contact: undefined,
  };
  // canonFieldOwnership: the org's overrides, which convex/canon.ts loads once per transaction.
  const ownership: OwnershipOverride[] = [];
  const stores: PartyStores = {
    facts: factStore,
    objects: objectStore,
    async ownership() {
      return ownership;
    },
    async factAttributes(entityId, limit) {
      return [...fieldState.values()].filter((s) => s.entityId === entityId).map((s) => s.attribute).sort().slice(0, limit);
    },
    async firstUnder(orgId, provider) {
      const row = externalIds.find((x) => x.orgId === orgId && x.provider === provider);
      return row ? { entityId: survivor(row.entityId), externalId: row.externalId } : null;
    },
    async defWith(_orgId, object, values) {
      for (const [attribute, value] of Object.entries(values)) {
        const type = attribute.startsWith("custom.") ? customFieldType(value) : null;
        if (type) exts[object] = withCustomField(STANDARD_OBJECTS[object], exts[object], attribute, type) ?? exts[object];
      }
      return resolveObjectDef(STANDARD_OBJECTS[object], exts[object]);
    },
  };
  return { stores, factStore, entities, externalIds, facts, fieldState, entries, hotRows, proposals, ownership };
}

export type Memory = ReturnType<typeof memory>;
