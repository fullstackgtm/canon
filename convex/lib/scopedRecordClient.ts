/**
 * The record client every read a person or an agent makes goes through
 * (CP14): `base` with the visibility and field rules of one or more
 * principals on every read that returns records. A person's reads carry
 * their own access (records.callerClient). An agent run carries its
 * principals' (records.principalClient: its owner, and whoever started the
 * run), and reads only what every one of them sees.
 *
 * Lists, the register, search, reports and duplicates carry the scope into
 * the record service; a single company or person a principal does not see
 * reads as missing, and a company's people are those they see. A deal's
 * scope names the visible deals by id, from their Convex rows (`dealScope`).
 * Principals with full access get `base` unchanged. Writes are not scoped
 * here: each writer checks `may` and the row first.
 *
 * Pure: no Convex runtime, no Node-only imports.
 */
import { ConvexError } from "convex/values";
import {
  canSeeRecord, hasOwnerField, hiddenFields, intersectScopes, isRestricted, narrowsReads, ownerScope, refuseHiddenUse, scopeFor,
  type Access,
} from "./access.ts";
import { withheldFields } from "./withheldFields.ts";
import type { ObjectDef } from "./objects/registry.ts";
import { LIST_LIMIT_MAX, type CompanyPredicate, type ListRequest, type OwnerScope } from "./objects/listSpec.ts";
import { accountCriterionFields, personCriterionFields } from "./icpCriteria.ts";
import type { AccountsFilter } from "./recordContract.ts";
import { atLeastVersion, type RecordClient } from "./recordClient.ts";
import { sha256Hex } from "./webCrypto.ts";

/** The contract whose legacy account and contact lists honour a visibility scope; an older service would ignore it. */
const SCOPE_CONTRACT = "1.29.0";

/**
 * The visibility scope of a register object for the legacy lists, or
 * undefined for every record: the records every principal sees. A restricted
 * read is refused when the record service is too old to apply it, so a scope
 * is never silently dropped.
 */
export async function legacyScope(client: RecordClient, accesses: readonly Access[], object: "account" | "contact") {
  const scope = accesses.map((a) => ownerScope(a, object, hasOwnerField(object))).reduce(intersectScopes, null);
  if (!scope) return undefined;
  if (client.mode === "http" && !atLeastVersion(await client.contractVersion(), SCOPE_CONTRACT)) {
    throw new ConvexError("Record visibility needs a newer record service; ask an admin to deploy it");
  }
  return { field: "ownerId" as const, owners: [...scope.owners], unowned: scope.unowned };
}

/**
 * Which of `ids` (record-service ids of companies or people) a client sees:
 * the live register rows among them, read through `client`. With a scoped
 * client (records.callerClient, records.principalClient) that is the records
 * every principal sees. A Convex surface keyed by a record id that a query
 * cannot judge (permissions.entitySight) admits the id here (CP14).
 */
export async function visibleIds(client: RecordClient, ws: string, object: "account" | "contact", ids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)].filter(Boolean);
  const seen = new Set<string>();
  // A page returns at most LIST_LIMIT_MAX rows, so no chunk asks for more.
  for (let i = 0; i < unique.length; i += LIST_LIMIT_MAX) {
    const chunk = unique.slice(i, i + LIST_LIMIT_MAX);
    const page = await client.listRegister(ws, object, { fields: [], skipCount: true, filter: [{ field: "id", op: "in", value: chunk }], limit: chunk.length });
    for (const r of page.rows) seen.add(r.id);
  }
  return seen;
}

/**
 * Which of `values` (a company's domains, a person's emails; lowercased) name
 * a record `client` sees. With the bare client: which name any record.
 */
export async function visibleValues(client: RecordClient, ws: string, object: "account" | "contact", field: "domain" | "email", values: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(values.map((d) => d.toLowerCase()))].filter(Boolean);
  const seen = new Set<string>();
  for (let i = 0; i < unique.length; i += LIST_LIMIT_MAX) {
    const chunk = unique.slice(i, i + LIST_LIMIT_MAX);
    const page = await client.listRegister(ws, object, { filter: [{ field, op: "in", value: chunk }], limit: chunk.length });
    for (const r of page.rows) if (typeof r.values[field] === "string") seen.add((r.values[field] as string).toLowerCase());
  }
  return seen;
}

/** Which of `domains` name a company `client` sees (lowercased): signals and heat are keyed by a company's domain. */
export const visibleDomains = (client: RecordClient, ws: string, domains: readonly string[]) => visibleValues(client, ws, "account", "domain", domains);

/** A company or person known by its stream alone, with the domains or emails it holds. */
export type StreamRef = { object: "account" | "contact"; stream: string; keys: string[] };

/**
 * The register ids of streams Convex knows none for: a CRM brought the record first, and the projector made or matched
 * its row, which names the stream. The row is found by the domain or email it was matched on, else by the id the service
 * gives a row that has neither (services/record-service/src/register.ts idFor), live or archived. A stream not projected
 * yet is left out. For the bare client: who may see the record is judged before.
 */
export async function registerIdsOfStreams(client: RecordClient, ws: string, refs: readonly StreamRef[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const object of ["account", "contact"] as const) {
    for (const field of [object === "account" ? "domain" : "email", "id"]) {
      for (const deleted of [false, true]) {
        const missing = refs.filter((r) => r.object === object && !found.has(r.stream));
        const values = [...new Set(field === "id"
          ? await Promise.all(missing.map(async (r) => `${object === "account" ? "acc" : "con"}_s_${(await sha256Hex(r.stream)).slice(0, 20)}`))
          : missing.flatMap((r) => r.keys))];
        for (let i = 0; i < values.length; i += LIST_LIMIT_MAX) {
          const page = await client.listRegister(ws, object, { fields: [], skipCount: true, filter: [{ field, op: "in", value: values.slice(i, i + LIST_LIMIT_MAX) }], limit: LIST_LIMIT_MAX, ...(deleted ? { deleted } : {}) });
          for (const row of page.rows) if (row.stream) found.set(row.stream, row.id);
        }
      }
    }
  }
  return found;
}

/** A company or person a Convex query could not judge (permissions.ts sightJudge): its record-service id, or a company's domain. */
export type Pending = { object: "account" | "contact"; recordId: string } | { object: "account"; domain: string } | { object: "contact"; email: string };

/**
 * The action twin of a query a narrowed role cannot be judged by (CP14):
 * `read` once with nothing admitted; when it names companies or people only
 * the record service can judge, admit them through `client` (the caller's or
 * the agent's scoped client: visibleIds, visibleDomains) and read again with
 * them admitted.
 */
export async function admitThenRead<T>(client: RecordClient, ws: string, read: (admitted: string[]) => Promise<{ pending: readonly Pending[]; value: T }>): Promise<T> {
  const first = await read([]);
  if (!first.pending.length) return first.value;
  const ids = (object: "account" | "contact") => first.pending.flatMap((p) => ("recordId" in p && p.object === object ? [p.recordId] : []));
  const domains = first.pending.flatMap((p) => ("domain" in p ? [p.domain] : []));
  const emails = first.pending.flatMap((p) => ("email" in p ? [p.email] : []));
  const admitted = [
    ...await visibleIds(client, ws, "account", ids("account")), ...await visibleIds(client, ws, "contact", ids("contact")),
    ...(domains.length ? await visibleDomains(client, ws, domains) : []),
    ...(emails.length ? await visibleValues(client, ws, "contact", "email", emails) : []),
  ];
  return (await read(admitted)).value;
}

export function scopedRecordClient(base: RecordClient, accesses: readonly Access[], dealScope: () => Promise<OwnerScope | null>, definitions: () => Promise<readonly ObjectDef[]> = async () => []): RecordClient {
  if (!accesses.length) throw new ConvexError("A scoped read needs at least one principal");
  const matchInbound: RecordClient["matchInbound"] = async () => { throw new ConvexError("Inbound matching runs only as Canon."); };
  const csvCompanyContacts: RecordClient["csvCompanyContacts"] = async () => { throw new ConvexError("Only a CSV import can read previous Company links."); };
  if (!accesses.some(isRestricted)) return { ...base, matchInbound, csvCompanyContacts };
  let dealIds: Promise<OwnerScope | null> | undefined;
  const scopeOf = (object: string): Promise<OwnerScope | null> => {
    if (object === "lineItem") return scopeOf("deal").then((parent) => {
      if (accesses.some((a) => !canSeeRecord(a, "lineItem", false, null))) return { field: "dealId", owners: [], unowned: false };
      return parent ? { ...parent, field: "dealId", unowned: false } : null;
    });
    if (object !== "deal") return Promise.resolve(accesses.map((a) => scopeFor(a, object)).reduce(intersectScopes, null));
    dealIds ??= accesses.some((a) => ownerScope(a, "deal", true)) ? dealScope() : Promise.resolve(null);
    return dealIds;
  };
  let computedHidden = new Map<string, Set<string>>();
  let loaded: Promise<void> | undefined;
  const loadHidden = () => loaded ??= (async () => {
    computedHidden = await withheldFields(accesses, await definitions(), scopeOf);
  })();
  const scoped = async <T extends object>(object: string, req: T): Promise<T> => {
    const scope = await scopeOf(object);
    return scope ? { ...req, scope } : req;
  };
  const sees = (object: "account" | "contact", row: { ownerId?: string } | null | undefined) =>
    Boolean(row) && accesses.every((a) => canSeeRecord(a, object, true, row!.ownerId ?? null));
  const narrows = accesses.some(narrowsReads);
  const derivedField = (field: string | undefined) => field === "accountFit" ? "fit" : field === "accountIcpIds" ? "icpIds" : undefined;
  const refuse = (object: string, fields: ReadonlyArray<string | undefined>) => {
    const used = fields.find((f) => f !== undefined && hidden(object).has(f));
    if (used) throw new ConvexError(`${used} is hidden for your role`);
    for (const a of accesses) {
      refuseHiddenUse(a, object, fields.flatMap((f) => object === "account" && f === "revenue" ? [f, "annualRevenue"] : [f]));
      if (object === "contact") refuseHiddenUse(a, "account", fields.map(derivedField));
    }
  };
  // Field permissions (CP14): a field any principal may not see leaves every row, and no filter, sort, group or measure may name it.
  const hidden = (object: string) => {
    const fields = new Set([...(computedHidden.get(object) ?? []), ...accesses.flatMap((a) => hiddenFields(a, object))]);
    if (object === "account" && fields.has("annualRevenue")) fields.add("revenue");
    return fields;
  };
  const stripRow = <R extends { values: Record<string, unknown>; accountId?: string; viaAccountId?: string }>(object: string, row: R): R => {
    const h = hidden(object);
    if (object === "contact" && needsCompany) {
      if (!companyFields.includes("fit") || row.values.accountFit === null) h.add("accountFit");
      if (!companyFields.includes("icpIds") || row.values.accountIcpIds === null) h.add("accountIcpIds");
    }
    if (!h.size) return row;
    const out = { ...row, ...(object === "lineItem" && h.has("name") ? { title: "" } : {}), values: Object.fromEntries(Object.entries(row.values).filter(([k]) => !h.has(k))) };
    if (object === "contact" && h.has("accountId")) { delete out.accountId; delete out.viaAccountId; }
    return out;
  };
  /** A legacy row (column names are apiNames; custom fields live in `custom` by apiName). */
  const stripLegacy = <R extends object>(object: string, row: R): R => {
    const h = hidden(object);
    if (!h.size) return row;
    const out: Record<string, unknown> = Object.fromEntries(Object.entries(row).filter(([k]) => !h.has(k) && !(k === "revenue" && h.has("annualRevenue"))));
    if (object === "contact" && h.has("accountId")) delete out.viaAccountId;
    const custom = out.custom as Record<string, unknown> | undefined;
    if (custom && typeof custom === "object") out.custom = Object.fromEntries(Object.entries(custom).filter(([k]) => !h.has(k)));
    return out as R;
  };
  const stripHistory = <R extends { field: string }>(object: string, rows: R[]) => { const h = hidden(object); return rows.filter((r) => !h.has(r.field)); };
  /** The account fields a legacy filter or facet reads, as apiNames. */
  const legacyFields = (f: AccountsFilter | undefined, groupBy?: string) => [
    ...(f?.criteria ?? []).flatMap(accountCriterionFields),
    ...(f?.industry?.length ? ["industry"] : []), ...(f?.country?.length || f?.region?.length ? ["country"] : []),
    ...(f?.employeeMin !== undefined || f?.employeeMax !== undefined || f?.sizeBand?.length ? ["employees"] : []),
    ...(f?.status ? ["status"] : []), ...(f?.minFit !== undefined || f?.maxFit !== undefined ? ["fit"] : []), ...(f?.ownerId ? ["ownerId"] : []), ...(f?.q ? ["name", "domain"] : []),
    ...Object.keys(f?.custom ?? {}).map((slug) => `custom.${slug}`),
    ...(groupBy === "industry" ? ["industry"] : groupBy === "country" || groupBy === "region" ? ["country"] : groupBy === "sizeBand" ? ["employees"] : groupBy === "fitChart" ? ["fit", "employees", "status"] : groupBy?.startsWith("field:") ? [`custom.${groupBy.slice(6)}`] : []),
  ];
  const listFields = (req: ListRequest) => [...(req.filter ?? []).map((f) => f.field), req.sort?.field];
  const companyScope = accesses.map((a) => scopeFor(a, "account")).reduce(intersectScopes, null);
  const companyFields = (["fit", "icpIds"] as const).filter((f) => !hidden("account").has(f));
  const needsCompany = !!companyScope || companyFields.length !== 2;
  const searchCompanyFields = hidden("account").has("name") || hidden("contact").has("accountId") ? [] : ["name" as const];
  const needsSearchCompany = !!companyScope || searchCompanyFields.length === 0;
  let searchCompanySupport: Promise<void> | undefined;
  let companySupport: Promise<void> | undefined;
  const companyRequest = async <T extends { company?: CompanyPredicate }>(object: string, req: T): Promise<T> => {
    if (object !== "contact") return req;
    if (req.company?.filter) refuse("account", req.company.filter.map((f) => f.field));
    if (!needsCompany) return req;
    companySupport ??= (async () => {
      if (base.mode === "http" && !atLeastVersion(await base.contractVersion(), "1.51.0")) throw new ConvexError("Company visibility needs record service 1.51.0 or newer. Ask an admin to update the record service.");
    })();
    await companySupport;
    // Only the caller adapter supplies access. Intersecting a caller-supplied predicate must never widen it.
    const requested = req.company;
    return { ...req, company: { ...requested, ...(companyScope ? { scope: requested?.scope ? intersectScopes(companyScope, requested.scope)! : companyScope } : {}), fields: companyFields.filter((f) => !requested || requested.fields.includes(f)) } };
  };

  const prepareList = async (kind: "projection" | "register", object: string, req: ListRequest) => {
    await loadHidden();
    refuse(object, listFields(req));
    return scoped(object, kind === "register" ? await companyRequest(object, req) : req);
  };

  const prepareAggregate = async (object: string, req: Parameters<RecordClient["aggregate"]>[2]) => {
    await loadHidden();
    // A key on a related record reads that record's fields, which this scope does not cover: not for a role with narrowed reads.
    if (narrows && req.groupBy?.some((g) => g.via !== undefined)) throw new ConvexError("Grouping by a related record's field isn't available for your role yet");
    refuse(object, [...(req.filter ?? []).map((f) => f.field), ...(req.groupBy ?? []).map((g) => g.field), ...req.measures.flatMap((m) => [m.field, m.weight])]);
    return scoped(object, await companyRequest(object, req));
  };

  return {
    ...base,
    async checkReadFields(object, fields) { await loadHidden(); refuse(object, fields); },
    async list(ws, req) {
      await loadHidden();
      refuse("account", [...legacyFields(req.filter), req.sort?.field === "employees" ? "employees" : req.sort?.field === "name" ? "name" : undefined]);
      const scope = await legacyScope(base, accesses, "account");
      const page = await base.list(ws, scope ? { ...req, filter: { ...req.filter, scope } } : req);
      return { ...page, rows: page.rows.map((r) => stripLegacy("account", r)) };
    },
    async listContacts(ws, req) {
      await loadHidden();
      refuse("contact", [req.column?.field, req.sort?.field, ...(req.filter?.q ? ["fullName", "title", "email"] : [])]);
      if ((req.filter?.accountId || req.filter?.accountIds?.length) && hidden("contact").has("accountId")) return { rows: [], nextCursor: null, total: 0 };
      const scope = await legacyScope(base, accesses, "contact");
      // Counts by seniority would tell what hidden titles say.
      const { levels, ...plain } = req;
      const asked = levels && !hidden("contact").has("title") ? req : plain;
      const page = await base.listContacts(ws, scope ? { ...asked, filter: { ...asked.filter, scope } } : asked);
      return { ...page, rows: page.rows.map((r) => stripLegacy("contact", r)) };
    },
    async countSegment(ws, filter) {
      await loadHidden();
      refuse("account", legacyFields(filter));
      const scope = await legacyScope(base, accesses, "account");
      return base.countSegment(ws, scope ? { ...filter, scope } : filter);
    },
    async facets(ws, req) {
      await loadHidden();
      refuse("account", [...legacyFields(req.filter, req.groupBy), "employees", "revenue", "annualRevenue"]);
      const scope = await legacyScope(base, accesses, "account");
      return base.facets(ws, scope ? { ...req, filter: { ...req.filter, scope } } : req);
    },
    async get(ws, id) {
      await loadHidden();
      const detail = await base.get(ws, id);
      if (!detail || !sees("account", detail.account)) return null;
      return {
        ...detail, account: stripLegacy("account", detail.account),
        contacts: detail.contacts.filter((c) => !hidden("contact").has("accountId") && sees("contact", c)).map((c) => stripLegacy("contact", c)),
        history: stripHistory("account", detail.history),
      };
    },
    async getContact(ws, id) {
      await loadHidden();
      const row = await base.getContact(ws, id);
      return row && sees("contact", row) ? stripLegacy("contact", row) : null;
    },
    async listBatch(ws, queries) {
      const prepared = await Promise.all(queries.map(async (q) => ({
        ...q, body: await prepareList(q.kind, q.object, q.body),
      })));
      const pages = await base.listBatch(ws, prepared);
      return pages.map((page, i) => ({ ...page, rows: page.rows.map((r) => stripRow(queries[i].object, r)) }));
    },
    async listRegister(ws, object, req) {
      const page = await base.listRegister(ws, object, await prepareList("register", object, req));
      return { ...page, rows: page.rows.map((r) => stripRow(object, r)) };
    },
    async listObjects(ws, object, req) {
      const page = await base.listObjects(ws, object, await prepareList("projection", object, req));
      return { ...page, rows: page.rows.map((r) => stripRow(object, r)) };
    },
    async aggregate(ws, object, req) {
      return base.aggregate(ws, object, await prepareAggregate(object, req));
    },
    async aggregateBatch(ws, object, reqs) {
      return base.aggregateBatch(ws, object, await Promise.all(reqs.map((req) => prepareAggregate(object, req))));
    },
    async searchObjects(ws, req) {
      await loadHidden();
      // Every object a rule narrows, by its scope; objects with no rule are seen whole.
      const scopes: Record<string, OwnerScope> = {};
      for (const object of new Set(["lineItem", ...accesses.flatMap((a) => Object.keys(a.rules))])) {
        const scope = await scopeOf(object);
        if (scope) scopes[object] = scope;
      }
      let request = Object.keys(scopes).length ? { ...req, scopes } : req;
      if (needsSearchCompany && (!req.objects?.length || req.objects.includes("contact"))) {
        searchCompanySupport ??= (async () => {
          if (base.mode === "http" && !atLeastVersion(await base.contractVersion(), "1.52.0")) throw new ConvexError("Contact search needs record service 1.52.0 or newer for your role. Ask an admin to update the record service.");
        })();
        await searchCompanySupport;
        request = { ...request, company: { ...(companyScope ? { scope: companyScope } : {}), fields: searchCompanyFields } };
      }
      const found = await base.searchObjects(ws, request);
      // A hit's detail (a company's domain, a person's email, a deal's amount) leaves out hidden fields; a hidden title field hides the hit.
      const titleField: Record<string, string[]> = { account: ["name", "domain"], contact: ["fullName", "email"], deal: ["name"], lineItem: ["name"] };
      const hits = found.hits
        .filter((h) => !(titleField[h.object] ?? []).some((f) => hidden(h.object).has(f)))
        .map((h) => (h.detail ? { ...h, detail: Object.fromEntries(Object.entries(h.detail).filter(([k]) => !hidden(h.object).has(k))) } : h));
      return { ...found, hits };
    },
    matchInbound, csvCompanyContacts,
    async listDuplicates(ws, object, limit) {
      await loadHidden();
      const found = await base.listDuplicates(ws, object, limit, await legacyScope(base, accesses, object));
      // A member's detail is a company's industry or a person's title; the keys groups match on cannot be hidden (lib/access.ts unhideableFields).
      if (!hidden(object).has(object === "account" ? "industry" : "title")) return found;
      return { ...found, groups: found.groups.map((g) => ({ ...g, members: g.members.map((m) => ({ ...m, detail: null })) })) };
    },
    icpStats: async (ws) => (narrows ? { gates: [] } : base.icpStats(ws)),
    async icpTreeCounts(ws, req) {
      await loadHidden();
      // Counts read companies' industry, country, size and AI answers, and people's titles: a role that hides one can't count by it.
      refuse("account", req.nodes.flatMap((n) => accountCriterionFields(n.account)));
      refuse("contact", req.nodes.flatMap((n) => [...(n.person || n.has?.length ? ["title"] : []), ...personCriterionFields(n.person), ...(n.has ?? []).flatMap((h) => personCriterionFields(h.person))]));
      const [accountScope, contactScope] = [await legacyScope(base, accesses, "account"), await legacyScope(base, accesses, "contact")];
      return base.icpTreeCounts(ws, { ...req, ...(accountScope ? { accountScope } : {}), ...(contactScope ? { contactScope } : {}) });
    },
    async territoryTreeCounts(ws, req) {
      await loadHidden();
      // A territory counts the companies the caller sees, by fields their role shows: a hidden one can't carve, and owners
      // are named only to a role that sees the owner.
      refuse("account", [
        ...req.nodes.flatMap((n) => accountCriterionFields(n.account)),
        ...(req.owners || req.cells || req.moves ? ["ownerId"] : []),
        ...(req.cells?.by ?? []).map((d) => (d === "sizeBand" ? "employees" : d === "region" ? "country" : d)),
      ]);
      const accountScope = await legacyScope(base, accesses, "account");
      return base.territoryTreeCounts(ws, { ...req, ...(accountScope ? { accountScope } : {}) });
    },
  };
}
