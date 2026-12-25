/**
 * The HubSpot reads a portal import makes (CP12, docs/core-crm-parity.md). Read-only: every request is a GET or a
 * batch *read*, so an import never writes to HubSpot. A 403 means the token lacks the object's scope; it surfaces as
 * `HubspotScopeError` so the import skips that object with a visible reason instead of failing.
 *
 * Requests go through a pacer (connectors/hubspotPacing.ts): a few in flight at once, each waiting out a nearly spent
 * rate-limit window, so a step can read several things side by side.
 *
 * Pure apart from `fetch`: no Node-only imports (Convex default runtime). Tokens never appear in errors.
 */
import { hubspotCurrency } from "../../connectors/hubspot.ts";
import { createHubspotPacer, mapLimit } from "../../connectors/hubspotPacing.ts";

export const HUBSPOT_API = "https://api.hubapi.com";

export type HsRecordObject = "companies" | "contacts" | "deals";
export type HsEngagementObject = "calls" | "meetings" | "notes" | "tasks" | "emails";
export type HsObject = HsRecordObject | HsEngagementObject;

export type HsHistoryEntry = { value: string; timestamp: string; sourceType?: string };
export type HsRecord = {
  id: string;
  /** v3's associations on a list read, when asked for: `{ companies: { results: [{ id, type }] } }`. */
  associations?: Record<string, { results: Array<{ id: string; type: string }> }>;
  properties: Record<string, string | null | undefined>;
  propertiesWithHistory?: Record<string, HsHistoryEntry[]>;
  createdAt?: string;
  updatedAt?: string;
};
export type HsPage = { results: HsRecord[]; after: string | null };
export type HsOwner = { id: string; email?: string; firstName?: string; lastName?: string; archived?: boolean };
export type HsStage = { id: string; label: string; displayOrder?: number; archived?: boolean; metadata?: { probability?: string; isClosed?: string } };
export type HsPipeline = { id: string; label: string; displayOrder?: number; archived?: boolean; stages: HsStage[] };
/** A property definition. `hubspotDefined` ones are HubSpot's own; the rest are the portal's custom properties. */
export type HsProperty = {
  name: string; label: string; type: string; fieldType: string; hubspotDefined?: boolean; calculated?: boolean; hidden?: boolean; archived?: boolean;
  options?: Array<{ label: string; value: string; hidden?: boolean }>;
};
export type HsAssociationType = { category: string; typeId: number; label: string | null };
export type HsAssociation = { toObjectId: string; associationTypes: HsAssociationType[] };

export class HubspotScopeError extends Error {
  readonly object: string;
  constructor(object: string) {
    super(`The HubSpot token cannot read ${object}`);
    this.object = object;
  }
}

export interface HubspotImportClient {
  owners(): Promise<HsOwner[]>;
  dealPipelines(): Promise<HsPipeline[]>;
  /** One deal stage by its pipeline and id, archived ones included; null when HubSpot has no such stage. */
  dealStage(pipelineId: string, stageId: string): Promise<HsStage | null>;
  /** The pipeline of a deal in this stage, or null when no deal is: how a stage of an unlisted pipeline is found. */
  dealPipelineOf(stageId: string): Promise<string | null>;
  /** Which of these records HubSpot says it does not have. One it could not read is not among them: that read fails instead. */
  missing(object: HsRecordObject, ids: readonly string[]): Promise<string[]>;
  /** One property of these records, by record id; a record without a value for it, or that could not be read, is left out. */
  propertyOf(object: HsRecordObject, ids: readonly string[], property: string): Promise<Map<string, string>>;
  /** One page of an object's records with these properties, and the history of `history` (HubSpot then pages by 50). With `since`, only those changed since then (without history or associations). */
  page(object: HsObject, opts: { after: string | null; since?: number; properties: readonly string[]; history?: readonly string[]; associations?: readonly HsRecordObject[] }): Promise<HsPage>;
  /** What a deal that names no currency is in: the portal's own, read once. Undefined when the token may not read it; an outage throws. */
  portalCurrency(): Promise<string | undefined>;
  /** An object's property definitions. */
  properties(object: HsRecordObject): Promise<HsProperty[]>;
  /** How many records of an object the portal holds (a search's total; a search is a read). */
  count(object: HsRecordObject): Promise<number>;
  /** Attachments' names and links, by file id (the Files API; a 403 is a HubspotScopeError). */
  files(ids: readonly string[]): Promise<Map<string, { name: string; url: string | null }>>;
  /** Each record's associations to `to`, by the record's id. */
  associations(from: HsObject, to: HsRecordObject, ids: readonly string[]): Promise<Map<string, HsAssociation[]>>;
}

export type HubspotClientOptions = {
  getAccessToken: () => string | Promise<string>;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Requests in flight at once (default 4). */
  maxConcurrent?: number;
};

const PAGE = 100;
const HISTORY_PAGE = 50;
const SEARCH_PAGE = 200;
/** HubSpot holds search to five requests a second per portal and sends no rate-limit headers on it for the pacer to read. */
const SEARCH_SPACING_MS = 220;

export function createHubspotImportClient(o: HubspotClientOptions): HubspotImportClient {
  const base = (o.apiBaseUrl ?? HUBSPOT_API).replace(/\/$/, "");
  const fetchImpl = o.fetchImpl ?? fetch;
  const maxRetries = o.maxRetries ?? 5;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxConcurrent = o.maxConcurrent ?? 4;
  const pacer = createHubspotPacer({ maxConcurrent, sleep });

  async function call<T>(object: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await o.getAccessToken();
      const res = await pacer.send(() => fetchImpl(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      if (res.ok) return (await res.json()) as T;
      await res.text().catch(() => undefined);
      if (res.status === 403) throw new HubspotScopeError(object);
      const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
      if (!retryable || attempt >= maxRetries) throw Object.assign(new Error(`HubSpot API error ${res.status} reading ${object}`), { status: res.status });
      const after = Number(res.headers.get("Retry-After"));
      await sleep(Math.min(30_000, Number.isFinite(after) && after > 0 ? after * 1000 : 1000 * 2 ** attempt));
    }
  }

  async function all<T>(object: string, path: string): Promise<T[]> {
    const out: T[] = [];
    let after: string | undefined;
    do {
      const page = await call<{ results?: T[]; paging?: { next?: { after?: string } } }>(object, `${path}${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      out.push(...(page.results ?? []));
      after = page.paging?.next?.after;
    } while (after);
    return out;
  }

  let nextSearchAt = 0;
  async function searchSlot() {
    const now = Date.now();
    const at = Math.max(now, nextSearchAt);
    nextSearchAt = at + SEARCH_SPACING_MS;
    if (at > now) await sleep(at - now);
  }

  /** By record id from the last one read: HubSpot's own search paging stops at 10,000 results, and a record changed meanwhile would move in it. */
  async function changedPage(object: HsObject, since: number, after: string | null, properties: readonly string[]): Promise<HsPage> {
    await searchSlot();
    const { results = [] } = await call<{ results?: HsRecord[] }>(object, `/crm/v3/objects/${object}/search`, {
      limit: SEARCH_PAGE, properties, sorts: [{ propertyName: "hs_object_id", direction: "ASCENDING" }],
      filterGroups: [{ filters: [
        { propertyName: object === "contacts" ? "lastmodifieddate" : "hs_lastmodifieddate", operator: "GTE", value: String(since) },
        ...(after ? [{ propertyName: "hs_object_id", operator: "GT", value: after }] : []),
      ] }],
    });
    return { results, after: results.length === SEARCH_PAGE ? results[results.length - 1].id : null };
  }

  let currencyRead: Promise<string | undefined> | undefined;

  return {
    portalCurrency: () => currencyRead ??= call<{ companyCurrency?: string }>("account", "/account-info/v3/details").then((info) => hubspotCurrency(info.companyCurrency), (error) => {
      if (error instanceof HubspotScopeError || error.status === 404) return undefined;
      currencyRead = undefined;
      throw error;
    }),
    async owners() {
      const [active, archived] = await Promise.all([
        all<HsOwner>("owners", `/crm/v3/owners?limit=${PAGE}&archived=false`),
        all<HsOwner>("owners", `/crm/v3/owners?limit=${PAGE}&archived=true`),
      ]);
      return [...active, ...archived.map((x) => ({ ...x, archived: true }))];
    },
    async dealPipelines() {
      return (await call<{ results?: HsPipeline[] }>("pipelines", "/crm/v3/pipelines/deals")).results ?? [];
    },
    async dealStage(pipelineId, stageId) {
      // HubSpot reads a live stage by default; an archived one only with archived=true.
      const path = `/crm/v3/pipelines/deals/${encodeURIComponent(pipelineId)}/stages/${encodeURIComponent(stageId)}`;
      for (const archived of [false, true]) {
        try {
          const stage = await call<HsStage>("pipelines", `${path}?archived=${archived}`);
          return archived ? { ...stage, archived: true } : stage;
        } catch (error) {
          if (!(error instanceof Error && / 404 /.test(error.message))) throw error;
        }
      }
      return null;
    },
    async dealPipelineOf(stageId) {
      const found = await call<{ results?: HsRecord[] }>("deals", "/crm/v3/objects/deals/search", {
        limit: 1, properties: ["pipeline"], filterGroups: [{ filters: [{ propertyName: "dealstage", operator: "EQ", value: stageId }] }],
      });
      return found.results?.[0]?.properties.pipeline?.trim() || null;
    },
    async missing(object, ids) {
      const found = new Set<string>();
      for (let i = 0; i < ids.length; i += PAGE) {
        const read = await call<{ results?: HsRecord[] }>(object, `/crm/v3/objects/${object}/batch/read?archived=false`, { properties: [], propertiesWithHistory: [], inputs: ids.slice(i, i + PAGE).map((id) => ({ id })) });
        for (const r of read.results ?? []) found.add(String(r.id));
      }
      // A batch leaves out a record it failed to read as it does a deleted one, so each is asked for by itself.
      const out: string[] = [];
      for (const id of ids) {
        if (found.has(id)) continue;
        try {
          await call(object, `/crm/v3/objects/${object}/${encodeURIComponent(id)}?archived=false`);
        } catch (error) {
          if (!(error instanceof Error && / 404 /.test(error.message))) throw error;
          out.push(id);
        }
      }
      return out;
    },
    async propertyOf(object, ids, property) {
      const out = new Map<string, string>();
      for (let i = 0; i < ids.length; i += PAGE) {
        const read = await call<{ results?: HsRecord[] }>(object, `/crm/v3/objects/${object}/batch/read?archived=false`, { properties: [property], propertiesWithHistory: [], inputs: ids.slice(i, i + PAGE).map((id) => ({ id })) });
        for (const r of read.results ?? []) {
          const value = r.properties[property]?.trim();
          if (value) out.set(String(r.id), value);
        }
      }
      return out;
    },
    async page(object, opts) {
      if (opts.since !== undefined) return changedPage(object, opts.since, opts.after, opts.properties);
      const q = new URLSearchParams({ limit: String(opts.history?.length ? HISTORY_PAGE : PAGE), archived: "false" });
      if (opts.properties.length) q.set("properties", opts.properties.join(","));
      if (opts.history?.length) q.set("propertiesWithHistory", opts.history.join(","));
      if (opts.associations?.length) q.set("associations", opts.associations.join(","));
      if (opts.after) q.set("after", opts.after);
      const page = await call<{ results?: HsRecord[]; paging?: { next?: { after?: string } } }>(object, `/crm/v3/objects/${object}?${q}`);
      return { results: page.results ?? [], after: page.paging?.next?.after ?? null };
    },
    async files(ids) {
      const read = await mapLimit(ids, maxConcurrent, (id) => call<{ name?: string; extension?: string; url?: string }>("files", `/files/v3/files/${encodeURIComponent(id)}`));
      return new Map(ids.map((id, i) => [id, { name: [read[i].name, read[i].extension].filter(Boolean).join(".") || `file ${id}`, url: read[i].url ?? null }]));
    },
    async properties(object) {
      return (await call<{ results?: HsProperty[] }>(object, `/crm/v3/properties/${object}?archived=false`)).results ?? [];
    },
    async count(object) {
      return (await call<{ total?: number }>(object, `/crm/v3/objects/${object}/search`, { limit: 1, filterGroups: [] })).total ?? 0;
    },
    async associations(from, to, ids) {
      const out = new Map<string, HsAssociation[]>();
      const batches = Array.from({ length: Math.ceil(ids.length / PAGE) }, (_, i) => ids.slice(i * PAGE, (i + 1) * PAGE));
      const read = await mapLimit(batches, maxConcurrent, (batch) =>
        call<{ results?: Array<{ from: { id: string }; to: HsAssociation[] }> }>(from, `/crm/v4/associations/${from}/${to}/batch/read`, { inputs: batch.map((id) => ({ id })) }));
      for (const res of read) for (const r of res.results ?? []) out.set(String(r.from.id), r.to.map((t) => ({ ...t, toObjectId: String(t.toObjectId) })));
      return out;
    },
  };
}
