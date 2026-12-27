import { normalizeSfId } from "../sync/salesforceImport/mapping.ts";
import { normalizeForComparison } from "../connector.ts";
import {
  SALESFORCE_DEFAULT_FIELD_MAPPINGS,
  escapeSoqlString,
  soqlField,
  mappedField,
  mappedFields,
  readMappedValue,
  type CrmObjectType,
  type FieldMappings,
} from "../mappings.ts";
import type {
  CanonicalAccount,
  CanonicalContact,
  CanonicalDeal,
  CanonicalGtmSnapshot,
  CanonicalUser,
  CreateRecordPayload,
  GtmConnector,
  GtmObjectType,
  PatchOperation,
  PatchOperationResult,
  SnapshotProgress,
} from "../types.ts";
import { validateSalesforceOrigin } from "./salesforceAuth.ts";
import { SNAPSHOT_PULL_STAGES, type ProgressEmitter } from "../progress.ts";

const DEFAULT_API_VERSION = "v59.0";

export type SalesforceConnection = {
  accessToken: string;
  /** e.g. https://yourorg.my.salesforce.com */
  instanceUrl: string;
};

/** The objects a sync reads page by page (readPage), as the app's mirror names them. */
export type SalesforceSyncObject = "accounts" | "contacts" | "deals";
/** Records modified in [since, until), by SystemModstamp (epoch ms). */
export type SalesforceSyncWindow = { since: number; until: number };
/** An account a sync read. `countryBlank`: its country was read and there is none; neither, and this user can't read it. */
export type SalesforceSyncAccount = CanonicalAccount & { countryBlank?: true };
/** One page of a sync's read: `next` is the last Id read, where the next page starts; null after the last page. */
export type SalesforceSyncPage<O extends SalesforceSyncObject> = {
  rows: O extends "accounts" ? SalesforceSyncAccount[] : O extends "contacts" ? CanonicalContact[] : CanonicalDeal[];
  next: string | null;
};
// Records per page a sync reads. SOQL's largest batch; a page with many fields may arrive in several (query follows).
export const SALESFORCE_SYNC_PAGE_SIZE = 2000;

export type SalesforceWritableConnector = GtmConnector & Required<Pick<GtmConnector, "applyOperation" | "readField">> & {
  readPage<O extends SalesforceSyncObject>(object: O, after: string | null, window?: SalesforceSyncWindow): Promise<SalesforceSyncPage<O>>;
  /** One opportunity as readPage reads it, so a sync finds the same record unchanged; null when the org doesn't show it. */
  readDeal(id: string): Promise<CanonicalDeal | null>;
  countRecords(object: SalesforceSyncObject, window?: SalesforceSyncWindow): Promise<number | undefined>;
  deletedOpportunityIds(ids: readonly string[]): Promise<string[]>;
  readAccountsByIds(ids: readonly string[]): Promise<SalesforceSyncAccount[]>;
  fetchUsers(): Promise<CanonicalUser[]>;
  /** The org's own currency (its corporate one when it has several); undefined when it can't be read. */
  organizationCurrency(): Promise<string | undefined>;
};

const SYNC_SOBJECT: Record<SalesforceSyncObject, string> = { accounts: "Account", contacts: "Contact", deals: "Opportunity" };

export type SalesforceConnectorOptions = {
  /** Returns an access token plus the instance URL it belongs to. */
  getConnection: () => SalesforceConnection | Promise<SalesforceConnection>;
  /** Per-org canonical-to-provider field overrides. Defaults cover standard fields. */
  fieldMappings?: FieldMappings;
  apiVersion?: string;
  /** Injectable fetch for testing. */
  fetchImpl?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  /** Per-page snapshot-pull progress (presentation only — errors are swallowed). */
  onProgress?: (progress: SnapshotProgress) => void;
  /**
   * Shared progress vocabulary (src/progress.ts): the snapshot pull emits a
   * `stage` per object type and an `items` heartbeat per page. Additive
   * alongside the legacy `onProgress` callback; both are presentation-only.
   */
  progress?: ProgressEmitter;
};

const SOBJECT_TYPES: Partial<Record<GtmObjectType, string>> = {
  account: "Account",
  contact: "Contact",
  deal: "Opportunity",
};

// SObjects the SOAP merge() call supports. Opportunity is deliberately absent —
// Salesforce has no opportunity merge at all (API or UI).
const SOAP_MERGEABLE: Partial<Record<GtmObjectType, string>> = {
  account: "Account",
  contact: "Contact",
};

const MAPPING_OBJECT_TYPES: Partial<Record<GtmObjectType, Exclude<CrmObjectType, "owners">>> = {
  account: "accounts",
  contact: "contacts",
  deal: "deals",
};

// SnapshotProgress object types → the shared SNAPSHOT_PULL_STAGES names, so
// the CLI checklist and the app StageTimeline read the same stage labels.
const PULL_STAGE_BY_TYPE: Record<SnapshotProgress["objectType"], (typeof SNAPSHOT_PULL_STAGES)[number]> = {
  user: "owners",
  account: "accounts",
  contact: "contacts",
  deal: "deals",
};

/**
 * Reference connector for Salesforce.
 *
 * Reads run SOQL with cursor pagination; writes PATCH sobjects directly.
 * Like the HubSpot connector, it never drops records it cannot fully resolve
 * (ownerless or amountless opportunities are returned so audit rules can
 * surface the gaps). Probabilities are normalized to 0..1 to match the
 * canonical model.
 */
export function createSalesforceConnector(
  options: SalesforceConnectorOptions,
): SalesforceWritableConnector {
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
  const fetchImpl = options.fetchImpl ?? fetch;
  const mappings = options.fieldMappings;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  // Shared across all pages so a large snapshot cannot multiply its retry wait.
  let retryWaitRemaining = 30_000;
  let retriesRemaining = 6;
  // create:<Name> dedup within one connector lifetime (one apply run).
  const createdAccountsByName = new Map<string, string>();
  // create_record contact dedup (keyed by matchKey:matchValue), same lifetime.
  const createdContactsByMatch = new Map<string, string>();

  // Resolve an Account by exact name: a unique existing match is reused, a
  // confirmed miss is created, and an ambiguous name (>1 match) is refused.
  // Caches within the run so the same name is never created twice — shared by
  // `link_record`'s create:<Name> path and `create_record`'s company linking.
  async function resolveOrCreateAccount(
    name: string,
    domain?: string,
  ): Promise<{ id: string; createdNew: boolean } | { ambiguous: number }> {
    const cacheKey = domain ? `d:${domain.toLowerCase()}` : `n:${name.toLowerCase()}`;
    const cached = createdAccountsByName.get(cacheKey);
    if (cached) return { id: cached, createdNew: false };

    // 1. Domain-first match on Website (the accurate key; Website often stores a
    //    full URL, so match by substring).
    if (domain) {
      const byDomain = await query(`SELECT Id FROM Account WHERE Website LIKE '%${escapeSoqlString(domain, true)}%' LIMIT 3`);
      if (byDomain.length > 1) return { ambiguous: byDomain.length };
      if (byDomain.length === 1) {
        const id = String(byDomain[0].Id);
        createdAccountsByName.set(cacheKey, id);
        return { id, createdNew: false };
      }
    }
    // 2. Exact-name match; stamp Website if the account has none (fill-blank).
    const byName = await query(`SELECT Id, Website FROM Account WHERE Name = '${escapeSoqlString(name)}' LIMIT 3`);
    if (byName.length > 1) return { ambiguous: byName.length };
    let id: string;
    let createdNew = false;
    if (byName.length === 1) {
      id = String(byName[0].Id);
      if (domain && !stringOrUndefined(byName[0].Website)) {
        try {
          await request(`/services/data/${apiVersion}/sobjects/Account/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ Website: domain }),
          });
        } catch {
          // best-effort fill — a failed Website stamp must not sink the create.
        }
      }
    } else {
      const created = await request(`/services/data/${apiVersion}/sobjects/Account`, {
        method: "POST",
        body: JSON.stringify({ Name: name, ...(domain ? { Website: domain } : {}) }),
      });
      id = String(created.id);
      createdNew = true;
    }
    createdAccountsByName.set(cacheKey, id);
    return { id, createdNew };
  }

  async function request(path: string, init: RequestInit = {}): Promise<any> {
    const connection = await options.getConnection();
    const instanceUrl = validateSalesforceOrigin(connection.instanceUrl, "Salesforce connection instance URL");
    const resolved = new URL(path, `${instanceUrl}/`);
    if (resolved.origin !== instanceUrl) {
      throw new Error("Salesforce response attempted to send credentials to a different origin.");
    }
    const url = resolved.href;
    let response: Response;
    const read = ["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase());
    const started = now();
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetchImpl(url, {
          ...init,
          redirect: "manual",
          signal: init.signal ?? (attempt > 0 ? AbortSignal.timeout(15_000) : undefined),
          headers: {
            Authorization: `Bearer ${connection.accessToken}`,
            "Content-Type": "application/json",
            ...(init.headers ?? {}),
          },
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new Error("Salesforce read retry timed out. Resume the read later.");
        }
        const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
        throw new Error(
          `Cannot reach Salesforce at ${instanceUrl}${cause}. Check your My Domain URL (SALESFORCE_INSTANCE_URL for the CLI), e.g. https://yourco.my.salesforce.com, and network access.`,
        );
      }
      // Writes and transport failures are never replayed: their outcome can be uncertain.
      if (!read || (response.status !== 429 && !(response.status >= 500 && response.status <= 599)) || attempt === 3) break;
      const retryAfter = response.headers.get("Retry-After");
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const dateDelay = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) - now() : NaN;
      const backoff = 1_000 * 2 ** attempt * (0.5 + random() * 0.5);
      const delay = Math.max(backoff, Number.isFinite(seconds) ? seconds * 1_000 : Number.isFinite(dateDelay) ? dateDelay : 0);
      // Never shorten Retry-After to fit the budget; fail and let the caller resume later.
      if (retriesRemaining === 0 || delay > retryWaitRemaining || now() - started + delay > 30_000) break;
      await response.body?.cancel();
      retryWaitRemaining -= delay;
      retriesRemaining--;
      await sleep(delay);
    }
    if (!response.ok) {
      // Only the error code, and on a read the name of what was read: the body echoes submitted
      // field values and the request, and these errors are persisted into scheduled-run records.
      throw new Error(salesforceErrorMessage(response.status, await response.text().catch(() => ""), read ? path : undefined));
    }
    // Salesforce PATCH returns 204 No Content on success.
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async function query(soql: string, onPage?: (fetched: number) => void, endpoint: "query" | "queryAll" = "query"): Promise<any[]> {
    const records: any[] = [];
    let next: string | undefined = `/services/data/${apiVersion}/${endpoint}?q=${encodeURIComponent(soql)}`;
    const seen = new Set<string>();
    while (next) {
      // Defend against a repeated nextRecordsUrl (would loop forever).
      if (seen.has(next)) break;
      seen.add(next);
      const data = await request(next);
      records.push(...(data?.records ?? []));
      try {
        onPage?.(records.length);
      } catch {
        // progress is presentation-only; never let it fail a pull
      }
      next = data?.nextRecordsUrl ?? undefined;
    }
    return records;
  }

  function readMapped(
    source: Record<string, unknown>,
    objectType: CrmObjectType,
    targetField: string,
    fallbackField: string,
  ) {
    return readMappedValue(source, mappings, objectType, targetField, fallbackField);
  }

  function selectFields(objectType: CrmObjectType) {
    const fields = mappedFields(
      mappings,
      objectType,
      SALESFORCE_DEFAULT_FIELD_MAPPINGS[objectType],
    );
    // Opportunities always carry SystemModstamp: the app's fact ledger uses it
    // as the valid time of synced deal values (docs/canoncrm-spec.md).
    if (objectType === "deals") {
      for (const field of ["SystemModstamp", "CreatedDate"]) if (!fields.includes(field)) fields.push(field);
    }
    return fields.map(soqlField).join(", ");
  }

  let dealCurrency: Promise<{ multi: boolean; defaultCurrency?: string }> | undefined;
  function readDealCurrency() {
    return dealCurrency ??= (async () => {
      try {
        const describe = await request(`/services/data/${apiVersion}/sobjects/Opportunity/describe`);
        if (describe.fields?.some((f: { name: string }) => f.name === "CurrencyIsoCode")) return { multi: true };
        return { multi: false, defaultCurrency: await ownCurrency() };
      } catch {
        return { multi: false };
      }
    })();
  }

  async function currencyFrom(soql: string, field: string): Promise<string | undefined> {
    const code = await query(soql).then((rows) => rows[0]?.[field], () => undefined);
    return typeof code === "string" && /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : undefined;
  }
  const ownCurrency = () => currencyFrom("SELECT DefaultCurrencyIsoCode FROM Organization", "DefaultCurrencyIsoCode");
  /** An org with several currencies keeps its corporate one in CurrencyType, which an org with one doesn't have. */
  const organizationCurrency = async () => await ownCurrency() ?? currencyFrom("SELECT IsoCode FROM CurrencyType WHERE IsCorporate = true", "IsoCode");
  const countryField = mappedField(mappings, "accounts", "country", "BillingCountry");
  let readableAccountFields: Promise<Set<string>> | undefined;
  /**
   * The fields a read takes of an account: the mapped ones and its Type, where Salesforce says who is a customer. Type
   * stays off the field mappings, which write-back follows. It and the country, whichever field is mapped to it, are
   * added only where this user may read them: one field they may not see would fail the whole query.
   */
  async function accountFields(): Promise<string[]> {
    const { country: _added, ...always } = SALESFORCE_DEFAULT_FIELD_MAPPINGS.accounts;
    const fields = mappedFields(mappings, "accounts", always).map(soqlField);
    readableAccountFields ??= request(`/services/data/${apiVersion}/sobjects/Account/describe`)
      .then((d) => new Set<string>(d?.fields?.map((f: { name: string }) => f.name)), (e) => {
        // Refused, the accounts are still worth reading. An outage fails this read as it would any other, to be tried again.
        if (/\(Salesforce API error 40[034]\b/.test(String(e))) return new Set<string>();
        throw e;
      });
    const readable = await readableAccountFields;
    return [...new Set([...fields, ...[countryField, "Type"].filter((f) => readable.has(f))])];
  }

  /** An account as a sync reads it: a country asked for and not there is blank in Salesforce, not unread. */
  function syncedAccount(row: any, fields: readonly string[]): SalesforceSyncAccount {
    const account = mapAccount(row);
    return fields.includes(countryField) && !account.country ? { ...account, countryBlank: true } : account;
  }

  // One Salesforce row as a canonical record: the snapshot and the sync's page reads (readPage) map rows alike.
  function mapUser(user: any): CanonicalUser {
    const id = String(readMapped(user, "owners", "id", "Id"));
    const email = stringOrUndefined(readMapped(user, "owners", "email", "Email"));
    return {
      id,
      provider: "salesforce",
      crmId: id,
      identities: [{ provider: "salesforce", externalId: id }],
      name: stringOrFallback(readMapped(user, "owners", "name", "Name"), email ?? `User ${id}`),
      email,
      title: stringOrUndefined(readMapped(user, "owners", "title", "Title")),
      active: Boolean(readMapped(user, "owners", "isActive", "IsActive")),
    };
  }

  function mapAccount(account: any): CanonicalAccount {
    const id = String(readMapped(account, "accounts", "id", "Id"));
    return {
      id,
      provider: "salesforce",
      crmId: id,
      identities: [{ provider: "salesforce", externalId: id }],
      name: stringOrFallback(readMapped(account, "accounts", "name", "Name"), "Unknown Account"),
      domain: stringOrUndefined(readMapped(account, "accounts", "domain", "Website")),
      parentAccountId: stringOrUndefined(readMapped(account, "accounts", "parentAccountId", "ParentId")),
      industry: stringOrUndefined(readMapped(account, "accounts", "industry", "Industry")),
      employeeCount: numberOrUndefined(
        readMapped(account, "accounts", "employeeCount", "NumberOfEmployees"),
      ),
      annualRevenue: numberOrUndefined(
        readMapped(account, "accounts", "annualRevenue", "AnnualRevenue"),
      ),
      country: stringOrUndefined(readMapped(account, "accounts", "country", "BillingCountry"))?.trim() || undefined,
      ownerId: stringOrUndefined(readMapped(account, "accounts", "ownerId", "OwnerId")),
      raw: account,
    };
  }

  function mapContact(contact: any): CanonicalContact {
    const id = String(readMapped(contact, "contacts", "id", "Id"));
    return {
      id,
      provider: "salesforce",
      crmId: id,
      identities: [{ provider: "salesforce", externalId: id }],
      accountId: stringOrUndefined(readMapped(contact, "contacts", "accountId", "AccountId")),
      firstName: stringOrUndefined(readMapped(contact, "contacts", "firstName", "FirstName")),
      lastName: stringOrUndefined(readMapped(contact, "contacts", "lastName", "LastName")),
      email: stringOrUndefined(readMapped(contact, "contacts", "email", "Email")),
      phone: stringOrUndefined(readMapped(contact, "contacts", "phone", "Phone")),
      title: stringOrUndefined(readMapped(contact, "contacts", "title", "Title")),
      ownerId: stringOrUndefined(readMapped(contact, "contacts", "ownerId", "OwnerId")),
      raw: contact,
    };
  }

  function mapDeal(opportunity: any): CanonicalDeal {
    const id = String(readMapped(opportunity, "deals", "id", "Id"));
    const probability = numberOrUndefined(
      readMapped(opportunity, "deals", "probability", "Probability"),
    );
    const isClosed = Boolean(readMapped(opportunity, "deals", "isClosed", "IsClosed"));
    const isWon = Boolean(readMapped(opportunity, "deals", "isWon", "IsWon"));
    const forecastCategoryName = stringOrUndefined(
      readMapped(opportunity, "deals", "forecastCategoryName", "ForecastCategory"),
    );
    const forecastCategory = isWon
      ? "closed_won"
      : isClosed
        ? "closed_lost"
        : // Map Salesforce's native ForecastCategory (e.g. "BestCase",
          // "Commit", "Pipeline") to the canonical snake_case form, falling
          // back to "pipeline" when absent.
          (forecastCategoryName
            ? forecastCategoryName
                .replace(/([a-z])([A-Z])/g, "$1_$2")
                .toLowerCase()
            : "pipeline");
    return {
      id,
      provider: "salesforce",
      crmId: id,
      identities: [{ provider: "salesforce", externalId: id }],
      accountId: stringOrUndefined(readMapped(opportunity, "deals", "accountId", "AccountId")),
      ownerId: stringOrUndefined(readMapped(opportunity, "deals", "ownerId", "OwnerId")),
      name: stringOrFallback(readMapped(opportunity, "deals", "name", "Name"), "Untitled Opportunity"),
      amount: numberOrUndefined(readMapped(opportunity, "deals", "amount", "Amount")),
      currency: typeof opportunity.CurrencyIsoCode === "string" && /^[A-Za-z]{3}$/.test(opportunity.CurrencyIsoCode) ? opportunity.CurrencyIsoCode.toUpperCase() : undefined,
      stage: stringOrUndefined(readMapped(opportunity, "deals", "stage", "StageName")),
      closeDate: stringOrUndefined(
        readMapped(opportunity, "deals", "closeDate", "CloseDate"),
      )?.split("T")[0],
      dealType: stringOrUndefined(readMapped(opportunity, "deals", "dealType", "Type")),
      forecastCategory,
      // Salesforce probabilities are 0..100; canonical is 0..1.
      probability: probability === undefined ? undefined : probability / 100,
      isClosed,
      isWon,
      lastActivityAt: stringOrUndefined(
        readMapped(opportunity, "deals", "lastActivityAt", "LastActivityDate"),
      ),
      raw: opportunity,
    };
  }

  async function assembleSnapshot(whereClause: string): Promise<CanonicalGtmSnapshot> {
    // Per-page snapshot-pull progress: the legacy onProgress callback plus the
    // shared emitter (stage on the first page of each object type, items per
    // page). Both are presentation-only — `query` already swallows errors.
    let lastPullStage: string | undefined;
    const progressFor = (objectType: SnapshotProgress["objectType"]) => (fetched: number) => {
      options.onProgress?.({ objectType, fetched });
      const emitter = options.progress;
      if (!emitter) return;
      const stage = PULL_STAGE_BY_TYPE[objectType];
      if (stage !== lastPullStage) {
        lastPullStage = stage;
        emitter.stage(stage, SNAPSHOT_PULL_STAGES.indexOf(stage), SNAPSHOT_PULL_STAGES.length);
      }
      emitter.items(fetched);
    };
    const sfUsers = await query(
      `SELECT ${selectFields("owners")} FROM User${whereClause}`,
      progressFor("user"),
    );
    const users: CanonicalUser[] = sfUsers.map(mapUser);

    const sfAccounts = await query(
      `SELECT ${(await accountFields()).join(", ")} FROM Account${whereClause}`,
      progressFor("account"),
    );
    const accounts: CanonicalAccount[] = sfAccounts.map(mapAccount);

    const sfContacts = await query(
      `SELECT ${selectFields("contacts")} FROM Contact${whereClause}`,
      progressFor("contact"),
    );
    const contacts: CanonicalContact[] = sfContacts.map(mapContact);

    const sfOpportunities = await query(
      `SELECT ${selectFields("deals")} FROM Opportunity${whereClause}`,
      progressFor("deal"),
    );
    const deals: CanonicalDeal[] = sfOpportunities.map(mapDeal);

    // Deliver any throttled trailing items heartbeat before the pull returns.
    options.progress?.flush();

    return {
      generatedAt: new Date().toISOString(),
      provider: "salesforce",
      users,
      accounts,
      contacts,
      deals,
      // Task/Event reads come with engagement support; staleness falls back
      // to close dates until then.
      activities: [],
    };
  }

  async function fetchSnapshot(): Promise<CanonicalGtmSnapshot> {
    return assembleSnapshot("");
  }

  /** Records modified since `sinceIso`, filtered on `SystemModstamp`. */
  async function fetchChanges(sinceIso: string): Promise<CanonicalGtmSnapshot> {
    const sinceMs = Date.parse(sinceIso);
    if (!Number.isFinite(sinceMs)) throw new Error(`Invalid since timestamp: ${sinceIso}`);
    return assembleSnapshot(` WHERE SystemModstamp >= ${new Date(sinceMs).toISOString()}`);
  }

  function windowConditions(window?: SalesforceSyncWindow): string[] {
    if (!window) return [];
    return [`SystemModstamp >= ${new Date(window.since).toISOString()}`, `SystemModstamp < ${new Date(window.until).toISOString()}`];
  }

  /**
   * One page of an object, in Id order from just after `after` (keyset paging): a page names where the next starts,
   * so a sync can stop between pages and resume later, which a query locator (nextRecordsUrl) would not outlive.
   */
  async function readPage<O extends SalesforceSyncObject>(object: O, after: string | null, window?: SalesforceSyncWindow): Promise<SalesforceSyncPage<O>> {
    if (after !== null && !/^[A-Za-z0-9]{15,18}$/.test(after)) throw new Error(`Invalid Salesforce Id cursor: ${after}`);
    const { rows, last } = await readRows(object, [...(after !== null ? [`Id > '${after}'`] : []), ...windowConditions(window)]);
    return { rows, next: rows.length >= SALESFORCE_SYNC_PAGE_SIZE && last ? String(last) : null };
  }

  async function readDeal(id: string): Promise<CanonicalDeal | null> {
    if (!/^[A-Za-z0-9]{15,18}$/.test(id)) throw new Error(`Invalid Salesforce Id: ${id}`);
    return (await readRows("deals", [`Id = '${id}'`])).rows[0] ?? null;
  }

  async function readRows<O extends SalesforceSyncObject>(object: O, where: string[]) {
    const currency = object === "deals" ? await readDealCurrency() : undefined;
    const fields = object === "accounts" ? await accountFields() : selectFields(object).split(", ");
    if (currency?.multi && !fields.includes("CurrencyIsoCode")) fields.push("CurrencyIsoCode");
    if (!fields.includes("Id")) fields.unshift("Id");
    const records = await query(
      `SELECT ${fields.join(", ")} FROM ${SYNC_SOBJECT[object]}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY Id LIMIT ${SALESFORCE_SYNC_PAGE_SIZE}`,
    );
    const map: (row: any) => CanonicalAccount | CanonicalContact | CanonicalDeal =
      object === "accounts" ? (row) => syncedAccount(row, fields) : object === "contacts" ? mapContact : (row) => ({ ...mapDeal(row), ...(!currency?.multi ? { currency: currency?.defaultCurrency } : {}) });
    return { rows: records.map((row) => map(row)) as SalesforceSyncPage<O>["rows"], last: records.at(-1)?.Id };
  }

  /** Missing rows can be hidden or purged. Only a matching recycle-bin record proves deletion. */
  async function deletedOpportunityIds(ids: readonly string[]): Promise<string[]> {
    const requested = new Map<string, string>();
    for (const id of ids) {
      if (!id.startsWith("006")) continue;
      const canonical = normalizeSfId(id.slice(0, 15));
      if (canonical && (id.length === 15 || canonical === id)) requested.set(id, canonical);
    }
    const valid = [...new Set(requested.values())];
    const deleted = new Set<string>();
    for (let i = 0; i < valid.length; i += 200) {
      const batch = valid.slice(i, i + 200);
      const list = batch.map(id => `'${id}'`).join(", ");
      const rows = await query(`SELECT Id, IsDeleted FROM Opportunity WHERE IsDeleted = true AND Id IN (${list})`, undefined, "queryAll");
      for (const row of rows) if (row.IsDeleted === true && batch.includes(row.Id)) deleted.add(row.Id);
    }
    return [...requested].filter(([, id]) => deleted.has(id)).map(([id]) => id);
  }

  /** Accounts by Id, whenever modified: the accounts a sync's people and opportunities name that its window missed. */
  async function readAccountsByIds(ids: readonly string[]): Promise<SalesforceSyncAccount[]> {
    const valid = [...new Set(ids)].filter((id) => /^[A-Za-z0-9]{15,18}$/.test(id));
    const fields = await accountFields();
    if (!fields.includes("Id")) fields.unshift("Id");
    const out: SalesforceSyncAccount[] = [];
    // 200 Ids keep the SOQL well under its length limit.
    for (let i = 0; i < valid.length; i += 200) {
      const list = valid.slice(i, i + 200).map((id) => `'${id}'`).join(", ");
      out.push(...(await query(`SELECT ${fields.join(", ")} FROM Account WHERE Id IN (${list})`)).map((row) => syncedAccount(row, fields)));
    }
    return out;
  }

  /** How many records a read will see, for the sync's progress; undefined when Salesforce will not count them. */
  async function countRecords(object: SalesforceSyncObject, window?: SalesforceSyncWindow): Promise<number | undefined> {
    const where = windowConditions(window);
    try {
      const data = await request(
        `/services/data/${apiVersion}/query?q=${encodeURIComponent(`SELECT COUNT() FROM ${SYNC_SOBJECT[object]}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)}`,
      );
      return typeof data?.totalSize === "number" ? data.totalSize : undefined;
    } catch {
      return undefined;
    }
  }

  async function fetchUsers(): Promise<CanonicalUser[]> {
    return (await query(`SELECT ${selectFields("owners")} FROM User`)).map(mapUser);
  }

  function humanizeField(field: string): string {
    return field
      .replace(/_task$/, "")
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .trim();
  }

  async function setField(operation: PatchOperation): Promise<PatchOperationResult> {
    const sobjectType = SOBJECT_TYPES[operation.objectType];
    const mappingType = MAPPING_OBJECT_TYPES[operation.objectType];
    if (!sobjectType || !mappingType || !operation.field) {
      return {
        operationId: operation.id,
        status: "skipped",
        detail: "Field writes are only supported for accounts, contacts, and deals with an explicit field.",
      };
    }
    const defaults = SALESFORCE_DEFAULT_FIELD_MAPPINGS[mappingType] ?? {};
    const field = mappedField(
      mappings,
      mappingType,
      operation.field,
      defaults[operation.field] ?? operation.field,
    );
    const value =
      operation.operation === "clear_field" ? null : String(operation.afterValue ?? "");
    await request(
      `/services/data/${apiVersion}/sobjects/${sobjectType}/${encodeURIComponent(operation.objectId)}`,
      { method: "PATCH", body: JSON.stringify({ [field]: value }) },
    );
    return {
      operationId: operation.id,
      status: "applied",
      detail: `Set ${field} on ${sobjectType}/${operation.objectId}.`,
      providerData: { sobjectType, field },
    };
  }

  async function createTask(operation: PatchOperation): Promise<PatchOperationResult> {
    // Salesforce activities relate via WhatId (account/opportunity) or WhoId
    // (contact). Subject is required.
    const reference =
      operation.objectType === "contact"
        ? { WhoId: operation.objectId }
        : operation.objectType === "account" || operation.objectType === "deal"
          ? { WhatId: operation.objectId }
          : null;
    if (!reference) {
      return {
        operationId: operation.id,
        status: "skipped",
        detail: "Tasks can be attached to accounts, contacts, and deals.",
      };
    }
    // Idempotency: the operation id is stamped into the Description and
    // pre-checked, so replaying a plan does not duplicate tasks. Fail-open.
    const token = `fsgtm:${operation.id}`;
    try {
      const existing = await query(
        `SELECT Id FROM Task WHERE Description LIKE '%${escapeSoqlString(token, true)}%' LIMIT 1`,
      );
      if (existing.length > 0) {
        return {
          operationId: operation.id,
          status: "skipped",
          detail: `Task for this operation already exists (task ${existing[0].Id}); not creating a duplicate.`,
          providerData: { id: String(existing[0].Id), existing: true },
        };
      }
    } catch {
      // fall through to create
    }
    const response = await request(`/services/data/${apiVersion}/sobjects/Task`, {
      method: "POST",
      body: JSON.stringify({
        Subject: operation.field ? humanizeField(operation.field) : "Follow up",
        Description: `${String(operation.afterValue ?? operation.reason ?? "")}\n\n[${token}]`,
        Status: "Not Started",
        Priority: "Normal",
        ...reference,
      }),
    });
    return {
      operationId: operation.id,
      status: "applied",
      detail: `Created task on ${operation.objectType}/${operation.objectId}.`,
      providerData: { id: (response as { id?: string })?.id },
    };
  }

  async function archiveRecord(operation: PatchOperation): Promise<PatchOperationResult> {
    const sobjectType = SOBJECT_TYPES[operation.objectType];
    if (!sobjectType) {
      return {
        operationId: operation.id,
        status: "skipped",
        detail: "archive_record is supported for accounts, contacts, and deals.",
      };
    }
    await request(
      `/services/data/${apiVersion}/sobjects/${sobjectType}/${encodeURIComponent(operation.objectId)}`,
      { method: "DELETE" },
    );
    return {
      operationId: operation.id,
      status: "applied",
      detail: `Deleted ${sobjectType}/${operation.objectId}.`,
    };
  }

  function normalizeSalesforceDate(field: string | undefined, value: unknown): unknown {
    return (field === "closeDate" || field === "CloseDate") && typeof value === "string" ? value.split("T")[0] : value;
  }

  function fieldMappingFor(operation: PatchOperation): { sobjectType: string; field: string } | null {
    const sobjectType = SOBJECT_TYPES[operation.objectType];
    const mappingType = MAPPING_OBJECT_TYPES[operation.objectType];
    if (!sobjectType || !mappingType || !operation.field) return null;
    const defaults = SALESFORCE_DEFAULT_FIELD_MAPPINGS[mappingType] ?? {};
    return {
      sobjectType,
      field: mappedField(mappings, mappingType, operation.field, defaults[operation.field] ?? operation.field),
    };
  }

  function compositeErrorDetail(result: any): string {
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    const message = errors
      .map((error: any) => [error?.statusCode, error?.message].filter(Boolean).join(": "))
      .filter(Boolean)
      .join("; ");
    return message ? `Salesforce rejected this record: ${message.slice(0, 300)}.` : "Salesforce rejected this record.";
  }

  async function applySetFieldBatch(operations: PatchOperation[]): Promise<PatchOperationResult[]> {
    const out = new Map<string, PatchOperationResult>();
    const mapped = operations.map((operation) => ({ operation, mapping: fieldMappingFor(operation) }));
    for (const item of mapped) {
      if (!item.mapping) {
        out.set(item.operation.id, {
          operationId: item.operation.id,
          status: "skipped",
          detail: "Field writes are only supported for accounts, contacts, and deals with an explicit field.",
        });
      }
    }
    const clean = mapped.filter((item): item is { operation: PatchOperation; mapping: { sobjectType: string; field: string } } => Boolean(item.mapping));
    if (clean.length === 0) return operations.map((operation) => out.get(operation.id)!);
    const sobjectType = clean[0].mapping.sobjectType;
    const fields = [...new Set(["Id", ...clean.map((item) => soqlField(item.mapping.field))])];
    const liveById = new Map<string, Record<string, unknown>>();
    const ids = [...new Set(clean.map((item) => item.operation.objectId))];
    for (let i = 0; i < ids.length; i += 200) {
      const idList = ids.slice(i, i + 200).map((id) => `'${escapeSoqlString(id)}'`).join(",");
      const rows = await query(`SELECT ${fields.join(", ")} FROM ${sobjectType} WHERE Id IN (${idList})`);
      for (const row of rows) liveById.set(String(row.Id), row);
    }

    const toWrite: Array<{ operation: PatchOperation; field: string }> = [];
    for (const { operation, mapping } of clean) {
      const row = liveById.get(operation.objectId);
      const current = row?.[mapping.field] ?? null;
      const expected = normalizeForComparison(normalizeSalesforceDate(operation.field, operation.beforeValue));
      const found = normalizeForComparison(normalizeSalesforceDate(operation.field, current));
      if (!row || expected !== found) {
        out.set(operation.id, {
          operationId: operation.id,
          status: "conflict",
          detail: `Value drifted since the plan was proposed: expected ${expected ?? "∅"}, found ${found ?? "∅"}. Re-run the audit.`,
          providerData: { currentValue: current ?? null },
        });
        continue;
      }
      toWrite.push({ operation, field: mapping.field });
    }

    for (let i = 0; i < toWrite.length; i += 200) {
      const chunk = toWrite.slice(i, i + 200);
      const records = chunk.map(({ operation, field }) => ({
        attributes: { type: sobjectType },
        Id: operation.objectId,
        [field]: operation.operation === "clear_field" ? null : String(operation.afterValue ?? ""),
      }));
      let response: any[];
      try {
        response = (await request(`/services/data/${apiVersion}/composite/sobjects`, {
          method: "PATCH",
          body: JSON.stringify({ allOrNone: false, records }),
        })) as any[];
      } catch (error) {
        for (const { operation } of chunk) out.set(operation.id, { operationId: operation.id, status: "failed", detail: error instanceof Error ? error.message : String(error) });
        continue;
      }
      for (let j = 0; j < chunk.length; j++) {
        const { operation, field } = chunk[j];
        const result = Array.isArray(response) ? response[j] : undefined;
        out.set(operation.id, result?.success
          ? { operationId: operation.id, status: "applied", detail: `Set ${field} on ${sobjectType}/${operation.objectId}.`, providerData: { sobjectType, field } }
          : { operationId: operation.id, status: "failed", detail: compositeErrorDetail(result) });
      }
    }
    return operations.map((operation) => out.get(operation.id) ?? { operationId: operation.id, status: "failed", detail: "Batch update did not process this operation." });
  }

  async function applyArchiveBatch(operations: PatchOperation[]): Promise<PatchOperationResult[]> {
    const sobjectType = SOBJECT_TYPES[operations[0]?.objectType];
    if (!sobjectType) return operations.map((operation) => ({ operationId: operation.id, status: "skipped", detail: "archive_record is supported for accounts, contacts, and deals." }));
    const out = new Map<string, PatchOperationResult>();
    for (let i = 0; i < operations.length; i += 200) {
      const chunk = operations.slice(i, i + 200);
      const ids = chunk.map((operation) => encodeURIComponent(operation.objectId)).join(",");
      let response: any[];
      try {
        response = (await request(`/services/data/${apiVersion}/composite/sobjects?ids=${ids}&allOrNone=false`, { method: "DELETE" })) as any[];
      } catch (error) {
        for (const operation of chunk) out.set(operation.id, { operationId: operation.id, status: "failed", detail: error instanceof Error ? error.message : String(error) });
        continue;
      }
      for (let j = 0; j < chunk.length; j++) {
        const operation = chunk[j];
        const result = Array.isArray(response) ? response[j] : undefined;
        out.set(operation.id, result?.success
          ? { operationId: operation.id, status: "applied", detail: `Deleted ${sobjectType}/${operation.objectId}.` }
          : { operationId: operation.id, status: "failed", detail: compositeErrorDetail(result) });
      }
    }
    return operations.map((operation) => out.get(operation.id) ?? { operationId: operation.id, status: "failed", detail: "Batch delete did not process this operation." });
  }

  async function applyBatch(operations: PatchOperation[]): Promise<PatchOperationResult[]> {
    if (operations.length === 0) return [];
    if (operations.every((operation) => (operation.operation === "set_field" || operation.operation === "clear_field") && operation.objectType === operations[0].objectType)) {
      return applySetFieldBatch(operations);
    }
    if (operations.every((operation) => operation.operation === "archive_record" && operation.objectType === operations[0].objectType)) {
      return applyArchiveBatch(operations);
    }
    return operations.map((operation) => ({ operationId: operation.id, status: "skipped", detail: "This mixed operation batch is not supported." }));
  }

  function escapeXml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  /**
   * One SOAP merge() call: master + up to 2 records to merge. Salesforce has no
   * REST merge resource, but the Partner SOAP API's merge() works for Account,
   * Contact, Lead, and Case, and accepts the OAuth access token as the SOAP
   * session id. Returns ok/detail (the SOAP fault/error message is operational
   * — MALFORMED_ID, entity-locked — not a data echo, so it's surfaced, capped).
   */
  async function soapMerge(
    sobjectType: string,
    masterId: string,
    loserIds: string[],
  ): Promise<{ ok: boolean; detail?: string }> {
    const connection = await options.getConnection();
    const instanceUrl = validateSalesforceOrigin(connection.instanceUrl, "Salesforce connection instance URL");
    const version = apiVersion.replace(/^v/, ""); // SOAP path uses "59.0", not "v59.0"
    const url = `${instanceUrl}/services/Soap/u/${version}`;
    const toMerge = loserIds.map((id) => `<urn:recordToMergeIds>${escapeXml(id)}</urn:recordToMergeIds>`).join("");
    const envelope =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:partner.soap.sforce.com" xmlns:urn1="urn:sobject.partner.soap.sforce.com">` +
      `<soapenv:Header><urn:SessionHeader><urn:sessionId>${escapeXml(connection.accessToken)}</urn:sessionId></urn:SessionHeader></soapenv:Header>` +
      `<soapenv:Body><urn:merge><urn:request>` +
      `<urn:masterRecord><urn1:type>${sobjectType}</urn1:type><urn1:Id>${escapeXml(masterId)}</urn1:Id></urn:masterRecord>` +
      toMerge +
      `</urn:request></urn:merge></soapenv:Body></soapenv:Envelope>`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "text/xml; charset=UTF-8", SOAPAction: '""' },
        body: envelope,
      });
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
      return { ok: false, detail: `Cannot reach the Salesforce SOAP endpoint${cause}.` };
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      const fault = /<faultstring>([\s\S]*?)<\/faultstring>/.exec(text)?.[1]?.trim();
      return { ok: false, detail: `Salesforce SOAP merge failed (HTTP ${response.status})${fault ? `: ${fault.slice(0, 200)}` : ""}.` };
    }
    if (!/<success>\s*true\s*<\/success>/i.test(text)) {
      const message = /<message>([\s\S]*?)<\/message>/.exec(text)?.[1]?.trim();
      return { ok: false, detail: `Salesforce rejected the merge${message ? `: ${message.slice(0, 200)}` : ""}.` };
    }
    return { ok: true };
  }

  async function mergeRecords(operation: PatchOperation): Promise<PatchOperationResult> {
    const sobjectType = SOAP_MERGEABLE[operation.objectType];
    if (!sobjectType) {
      return {
        operationId: operation.id,
        status: "skipped",
        detail:
          operation.objectType === "deal"
            ? "Salesforce opportunities cannot be merged (no merge exists in the API or the UI). Pick a survivor and close/archive the duplicate opportunities instead."
            : `Salesforce merge supports Account and Contact only (not ${operation.objectType}).`,
      };
    }
    const master = operation.objectId;
    const group = Array.isArray(operation.beforeValue) ? (operation.beforeValue as unknown[]).map(String) : [];
    const losers = group.filter((id) => id !== master);
    if (losers.length === 0) {
      return { operationId: operation.id, status: "skipped", detail: "Nothing to merge — no records besides the survivor." };
    }
    // SOAP merge() takes the master + at most 2 records per call; batch larger
    // duplicate groups. A mid-batch failure is reported with what was merged so
    // far (merges are irreversible).
    const merged: string[] = [];
    for (let i = 0; i < losers.length; i += 2) {
      const batch = losers.slice(i, i + 2);
      const result = await soapMerge(sobjectType, master, batch);
      if (!result.ok) {
        return {
          operationId: operation.id,
          status: "failed",
          detail: `${result.detail} Merged ${merged.length} of ${losers.length} into ${master} before failing — IRREVERSIBLE; the remaining duplicates were not merged.`,
          providerData: { survivorId: master, mergedRecordIds: merged },
        };
      }
      merged.push(...batch);
    }
    return {
      operationId: operation.id,
      status: "applied",
      detail: `Merged ${merged.length} ${sobjectType} record(s) into ${master} (irreversible).`,
      providerData: { survivorId: master, mergedRecordIds: merged },
    };
  }

  // Resolve-first net-new lead creation (the `enrich acquire` path). Re-resolves
  // on matchKey/matchValue at apply time — search is the source of truth — and
  // creates only on a confirmed miss, so concurrent writers never get duplicated.
  // Mirrors the HubSpot connector's createRecord contract.
  async function createRecord(operation: PatchOperation): Promise<PatchOperationResult> {
    const payload = operation.afterValue as CreateRecordPayload | undefined;
    if (!payload || typeof payload !== "object" || !payload.properties) {
      return { operationId: operation.id, status: "skipped", detail: "create_record needs a CreateRecordPayload afterValue." };
    }
    if (operation.objectType !== "contact" && operation.objectType !== "account") {
      return { operationId: operation.id, status: "skipped", detail: "create_record supports contacts and accounts on Salesforce (deal/Opportunity creation is HubSpot-only for now)." };
    }
    const matchValue = String(payload.matchValue ?? "").trim();
    if (!matchValue) {
      return { operationId: operation.id, status: "skipped", detail: "create_record needs a non-empty matchValue to resolve-first." };
    }

    if (operation.objectType === "account") {
      const resolved = await resolveOrCreateAccount(matchValue);
      if ("ambiguous" in resolved) {
        return { operationId: operation.id, status: "skipped", detail: `create_record: ambiguous — ${resolved.ambiguous} accounts named "${matchValue}". Not creating.` };
      }
      return { operationId: operation.id, status: "applied", detail: `Resolved/created account "${matchValue}" (${resolved.id}).`, providerData: { id: resolved.id, created: resolved.createdNew } };
    }

    // contact — resolve-first on the dedupe key (email by default). matchKey is
    // canonical; translate it to the Salesforce field before the SOQL search.
    const matchKey = payload.matchKey || "email";
    const searchField = soqlField(mappedField(mappings, "contacts", matchKey, SALESFORCE_DEFAULT_FIELD_MAPPINGS.contacts[matchKey] ?? matchKey));
    const matchKeyLower = `${matchKey}:${matchValue.toLowerCase()}`;
    if (createdContactsByMatch.has(matchKeyLower)) {
      return { operationId: operation.id, status: "skipped", detail: `Contact ${matchKey}=${matchValue} already created earlier in this run; not duplicating.`, providerData: { id: createdContactsByMatch.get(matchKeyLower), existing: true } };
    }
    const soqlValue = escapeSoqlString(matchValue);
    const existing = await query(`SELECT Id FROM Contact WHERE ${searchField} = '${soqlValue}' LIMIT 5`);
    if (existing.length > 0) {
      const existingId = String(existing[0].Id);
      createdContactsByMatch.set(matchKeyLower, existingId);
      return { operationId: operation.id, status: "skipped", detail: `Contact ${matchKey}=${matchValue} already exists (${existing.map((r) => String(r.Id)).join(", ")}); resolve-first declined to create.`, providerData: { id: existingId, existing: true } };
    }

    const fields: Record<string, string> = { ...payload.properties };
    // Stamp ownership at create time so the lead is never born ownerless. The
    // canonical ownerId maps to Salesforce's OwnerId.
    if (payload.ownerId) {
      const ownerField = mappedField(mappings, "contacts", "ownerId", SALESFORCE_DEFAULT_FIELD_MAPPINGS.contacts.ownerId ?? "OwnerId");
      if (!fields[ownerField]) fields[ownerField] = String(payload.ownerId);
    }
    const created = await request(`/services/data/${apiVersion}/sobjects/Contact`, {
      method: "POST",
      body: JSON.stringify(fields),
    });
    const contactId = String(created.id);
    createdContactsByMatch.set(matchKeyLower, contactId);

    let companyNote = "";
    if (payload.associateCompanyName) {
      try {
        const resolved = await resolveOrCreateAccount(payload.associateCompanyName, payload.associateCompanyDomain);
        if ("ambiguous" in resolved) {
          companyNote = ` Account "${payload.associateCompanyName}" was ambiguous; left unlinked.`;
        } else {
          await request(`/services/data/${apiVersion}/sobjects/Contact/${encodeURIComponent(contactId)}`, {
            method: "PATCH",
            body: JSON.stringify({ AccountId: resolved.id }),
          });
          const domainNote = payload.associateCompanyDomain ? ` (${payload.associateCompanyDomain})` : "";
          companyNote = ` Linked to account "${payload.associateCompanyName}"${domainNote} (${resolved.id}).`;
        }
      } catch (error) {
        // Association is best-effort — the contact create already succeeded.
        companyNote = ` (account link failed: ${error instanceof Error ? error.message : String(error)})`;
      }
    }
    return {
      operationId: operation.id,
      status: "applied",
      detail: `Created contact ${matchKey}=${matchValue} (${contactId}).${companyNote}`,
      providerData: { id: contactId, created: true },
    };
  }

  /**
   * Batch create_record for contacts: bulk resolve-first (SOQL IN), then create
   * the misses via the Composite sObject Collections API (allOrNone:false,
   * 200/call), instead of two round-trips per lead. A record-level failure in
   * the collection (e.g. a duplicate rule) falls back to per-record createRecord
   * so one bad row never sinks the rest. Returns one result per input op.
   */
  async function applyCreateContactsBatch(operations: PatchOperation[]): Promise<PatchOperationResult[]> {
    const byId = new Map<string, PatchOperationResult>();
    const groups = new Map<string, PatchOperation[]>();
    for (const op of operations) {
      const matchKey = (op.afterValue as CreateRecordPayload | undefined)?.matchKey || "email";
      const searchField = soqlField(mappedField(mappings, "contacts", matchKey, SALESFORCE_DEFAULT_FIELD_MAPPINGS.contacts[matchKey] ?? matchKey));
      let arr = groups.get(searchField);
      if (!arr) groups.set(searchField, (arr = []));
      arr.push(op);
    }

    for (const [searchField, ops] of groups) {
      // 1. Bulk resolve-first via SOQL IN (chunked; values SOQL-escaped).
      const existing = new Map<string, string>();
      const uniqueValues = [
        ...new Set(ops.map((op) => String((op.afterValue as CreateRecordPayload).matchValue ?? "").trim()).filter(Boolean)),
      ];
      for (let i = 0; i < uniqueValues.length; i += 200) {
        const inList = uniqueValues
          .slice(i, i + 200)
          .map((v) => `'${escapeSoqlString(v)}'`)
          .join(",");
        const rows = await query(`SELECT Id, ${searchField} FROM Contact WHERE ${searchField} IN (${inList})`);
        for (const row of rows) {
          const v = row?.[searchField];
          if (typeof v === "string" && row.Id) existing.set(v.toLowerCase(), String(row.Id));
        }
      }

      // 2. Partition: existing / already-this-run / dup-in-batch / to-create.
      const toCreate: PatchOperation[] = [];
      const seenInBatch = new Set<string>();
      for (const op of ops) {
        const payload = op.afterValue as CreateRecordPayload;
        const matchKey = payload.matchKey || "email";
        const matchValue = String(payload.matchValue ?? "").trim();
        if (!matchValue) {
          byId.set(op.id, { operationId: op.id, status: "skipped", detail: "create_record needs a non-empty matchValue to resolve-first." });
          continue;
        }
        const lower = matchValue.toLowerCase();
        const dedupeKey = `${matchKey}:${lower}`;
        const already = createdContactsByMatch.get(dedupeKey);
        if (already) {
          byId.set(op.id, { operationId: op.id, status: "skipped", detail: `Contact ${matchKey}=${matchValue} already created earlier in this run; not duplicating.`, providerData: { id: already, existing: true } });
          continue;
        }
        const existingId = existing.get(lower);
        if (existingId) {
          createdContactsByMatch.set(dedupeKey, existingId);
          byId.set(op.id, { operationId: op.id, status: "skipped", detail: `Contact ${matchKey}=${matchValue} already exists (${existingId}); resolve-first declined to create.`, providerData: { id: existingId, existing: true } });
          continue;
        }
        if (seenInBatch.has(lower)) {
          byId.set(op.id, { operationId: op.id, status: "skipped", detail: `Contact ${matchKey}=${matchValue} duplicated within this batch; not duplicating.` });
          continue;
        }
        seenInBatch.add(lower);
        toCreate.push(op);
      }

      // 3. Bulk create via Composite sObject Collections (allOrNone:false →
      //    per-record results in request order).
      for (let i = 0; i < toCreate.length; i += 200) {
        const chunk = toCreate.slice(i, i + 200);
        const records = chunk.map((op) => {
          const payload = op.afterValue as CreateRecordPayload;
          const fields: Record<string, string> = { ...payload.properties };
          if (payload.ownerId) {
            const ownerField = mappedField(mappings, "contacts", "ownerId", SALESFORCE_DEFAULT_FIELD_MAPPINGS.contacts.ownerId ?? "OwnerId");
            if (!fields[ownerField]) fields[ownerField] = String(payload.ownerId);
          }
          return { attributes: { type: "Contact" }, ...fields };
        });
        let results: Array<{ id?: string; success?: boolean }>;
        try {
          results = (await request(`/services/data/${apiVersion}/composite/sobjects`, {
            method: "POST",
            body: JSON.stringify({ allOrNone: false, records }),
          })) as Array<{ id?: string; success?: boolean }>;
        } catch {
          for (const op of chunk) byId.set(op.id, await createRecord(op));
          continue;
        }
        for (let j = 0; j < chunk.length; j++) {
          const op = chunk[j];
          const res = Array.isArray(results) ? results[j] : undefined;
          const payload = op.afterValue as CreateRecordPayload;
          const matchKey = payload.matchKey || "email";
          const matchValue = String(payload.matchValue).trim();
          if (res?.success && res.id) {
            createdContactsByMatch.set(`${matchKey}:${matchValue.toLowerCase()}`, String(res.id));
            byId.set(op.id, { operationId: op.id, status: "applied", detail: `Created contact ${matchKey}=${matchValue} (${res.id}).`, providerData: { id: String(res.id), created: true } });
          } else {
            byId.set(op.id, await createRecord(op)); // record-level failure → isolate per record
          }
        }
      }
    }

    return operations.map(
      (op) => byId.get(op.id) ?? { operationId: op.id, status: "skipped", detail: "create_record was not processed." },
    );
  }

  async function applyOperation(operation: PatchOperation): Promise<PatchOperationResult> {
    try {
      switch (operation.operation) {
        case "set_field":
        case "clear_field":
          // link_record on a deal is just setting AccountId in Salesforce.
          return await setField(operation);
        case "link_record": {
          // `create:<Name>` is resolve-first: link to an unambiguous existing
          // Account, refuse on ambiguity, create only on a confirmed miss —
          // and never create the same name twice within one apply run.
          const value = String(operation.afterValue ?? "");
          if (value.startsWith("create:")) {
            const name = value.slice("create:".length).trim();
            if (!name) {
              return { operationId: operation.id, status: "skipped", detail: "create: needs an account name (create:<Name>)." };
            }
            const resolved = await resolveOrCreateAccount(name);
            if ("ambiguous" in resolved) {
              return {
                operationId: operation.id,
                status: "skipped",
                detail: `create:${name} is ambiguous — ${resolved.ambiguous} accounts already named "${name}". Link an explicit account id instead.`,
              };
            }
            const { id: accountId, createdNew } = resolved;
            const result = await setField({ ...operation, operation: "set_field", afterValue: accountId });
            return result.status === "applied"
              ? {
                  ...result,
                  detail: createdNew
                    ? `Created account "${name}" (${accountId}) and linked ${operation.objectType}/${operation.objectId} to it.`
                    : `Linked ${operation.objectType}/${operation.objectId} to existing account ${accountId} (resolved by name, nothing created).`,
                  providerData: { accountId, ...(createdNew ? { createdAccount: true } : {}) },
                }
              : result;
          }
          return await setField({ ...operation, operation: "set_field" });
        }
        case "create_task":
          return await createTask(operation);
        case "merge_records":
          return await mergeRecords(operation);
        case "archive_record":
          return await archiveRecord(operation);
        case "create_record":
          return await createRecord(operation);
        default:
          return {
            operationId: operation.id,
            status: "skipped",
            detail: `Unknown operation ${operation.operation}.`,
          };
      }
    } catch (error) {
      return {
        operationId: operation.id,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function readField(
    objectType: GtmObjectType,
    objectId: string,
    field: string,
  ): Promise<unknown> {
    const sobjectType = SOBJECT_TYPES[objectType];
    const mappingType = MAPPING_OBJECT_TYPES[objectType];
    if (!sobjectType || !mappingType) {
      throw new Error(`Field reads are only supported for accounts, contacts, and deals.`);
    }
    const defaults = SALESFORCE_DEFAULT_FIELD_MAPPINGS[mappingType] ?? {};
    const sfField = mappedField(mappings, mappingType, field, defaults[field] ?? field);
    const data = await request(
      `/services/data/${apiVersion}/sobjects/${sobjectType}/${encodeURIComponent(objectId)}?fields=${encodeURIComponent(sfField)}`,
    );
    return normalizeSalesforceDate(field, data?.[sfField] ?? null);
  }

  return {
    provider: "salesforce",
    fetchSnapshot,
    fetchChanges,
    readPage,
    readDeal,
    countRecords,
    readAccountsByIds,
    deletedOpportunityIds,
    fetchUsers,
    organizationCurrency,
    applyOperation,
    applyCreateContactsBatch,
    applyBatch,
    applyBatchLimit: 200,
    readField,
  };
}

/**
 * What a refused Salesforce request means and what to change, from its error code. Never the body's own words, which
 * can repeat record values. `readPath`: the query that was refused, named by its object (schema, not data).
 */
export function salesforceErrorMessage(status: number, body: string, readPath?: string): string {
  let error: { errorCode?: unknown; message?: unknown } = {};
  try {
    const parsed = JSON.parse(body);
    error = (Array.isArray(parsed) ? parsed[0] : parsed) ?? {};
  } catch {
    // Not JSON: an HTML error page.
  }
  const code = typeof error.errorCode === "string" && /^[A-Z_]{1,60}$/.test(error.errorCode) ? error.errorCode : "";
  const soql = readPath?.includes("?q=") ? decodeURIComponent(readPath.split("?q=")[1]) : "";
  const object = /\bFROM (\w+)/i.exec(soql)?.[1];
  const said = `(Salesforce API error ${status}${code ? ` ${code}` : ""})`;
  if (code === "REQUEST_LIMIT_EXCEEDED") return `Salesforce refused because your org reached its limit on API calls. The limit frees up over 24 hours, or an admin can raise it. ${said}`;
  if (code === "API_DISABLED_FOR_ORG" || code === "API_CURRENTLY_DISABLED") return `The connected Salesforce user can't use the API. In Salesforce, give that user the API Enabled permission. ${said}`;
  if (status === 401) return `Salesforce no longer accepts this connection. Disconnect and connect Salesforce again, or give the CLI a new token. ${said}`;
  if (object && (code === "INVALID_TYPE" || code.startsWith("INSUFFICIENT_ACCESS"))) return `The connected Salesforce user can't read ${object} records. In Salesforce, give that user read access to them. ${said}`;
  if (object && code === "INVALID_FIELD") {
    const field = typeof error.message === "string" ? /No such column '(\w{1,80})'/.exec(error.message)?.[1] : undefined;
    return `The connected Salesforce user can't read ${field ? `the ${field} field` : "a field"} on ${object}, or it doesn't exist. In Salesforce, give that user read access to it. ${said}`;
  }
  if (status === 429 || status >= 500) return `Salesforce is not answering right now. Try again in a few minutes. ${said}`;
  return `Salesforce refused the request. Check that the connected user can use the API and read accounts, contacts and opportunities. ${said}`;
}

function stringOrUndefined(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value);
}

function stringOrFallback(value: unknown, fallback: string): string {
  return stringOrUndefined(value) ?? fallback;
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}
