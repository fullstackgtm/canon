// Metronome Digital Twin: full stateful billing catalog (billable metrics, products, rate cards,
// rates), customers, contracts, prepaid commits (with uniqueness_key 409 idempotency!), usage
// ingestion (with transaction_id deduplication), and live net balance calculation.
import { parseRequestBody, sendJson, type MetronomeSeed, type ParsedRequest } from "../types.ts";

type Metric = { id: string; name: string };
type Product = { id: string; type: string; current: { name: string } };
type RateCard = { id: string; name: string; aliases: Array<{ name: string }>; rates: Array<{ product_id: string; price: number }> };
type Customer = { id: string; name: string; ingest_aliases: string[] };
type Commit = { id: string; uniquenessKey: string; productId: string; name: string; amount: number };
type Contract = { id: string; customerId: string; rateCardAlias: string; uniquenessKey?: string; commits: Commit[] };
type UsageEvent = { transaction_id: string; customer_id: string; event_type: string; timestamp: string; charge_cents: number };

export class MetronomeTwin {
  apiKey: string | null = null;
  metrics: Metric[] = [];
  products: Product[] = [];
  rateCards: RateCard[] = [];
  customers: Customer[] = [];
  contracts: Contract[] = [];
  events: UsageEvent[] = [];
  private commitKeys = new Set<string>();
  private eventIds = new Set<string>();
  private seq = 0;

  constructor(seed?: MetronomeSeed) {
    this.reset(seed);
  }

  reset(seed?: MetronomeSeed) {
    this.seq = 0;
    this.apiKey = seed?.apiKey ?? null;
    this.metrics = [];
    this.products = [];
    this.rateCards = [];
    this.customers = [];
    this.contracts = [];
    this.events = [];
    this.commitKeys.clear();
    this.eventIds.clear();
    if (seed?.preseedCatalog !== false) {
      const metricId = this.nextId("metric");
      const usageProductId = this.nextId("prod_usage");
      const creditProductId = this.nextId("prod_credit");
      const rateCardId = this.nextId("rc");
      this.metrics.push({ id: metricId, name: "CanonCRM provider charge" });
      this.products.push(
        { id: usageProductId, type: "USAGE", current: { name: "Paid data calls" } },
        { id: creditProductId, type: "FIXED", current: { name: "CanonCRM credits" } },
      );
      this.rateCards.push({
        id: rateCardId,
        name: "CanonCRM credits",
        aliases: [{ name: "canoncrm-credits" }],
        rates: [{ product_id: usageProductId, price: 1 }],
      });
    }
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_twin_${this.seq}`;
  }

  netBalanceFor(customerId: string): number {
    const cust = this.customers.find((c) => c.id === customerId);
    const aliases = new Set([customerId, ...(cust?.ingest_aliases ?? [])]);
    const committed = this.contracts
      .filter((c) => c.customerId === customerId)
      .reduce((sum, c) => sum + c.commits.reduce((s, cm) => s + cm.amount, 0), 0);
    const spent = this.events.filter((e) => aliases.has(e.customer_id)).reduce((sum, e) => sum + e.charge_cents, 0);
    return Math.max(0, committed - spent);
  }

  handle(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.apiKey && token !== this.apiKey)) {
      return sendJson(res, 401, { message: "Unauthorized" });
    }
    const body = parseRequestBody(raw, req.contentType);

    if (path === "/v1/billable-metrics" && method === "GET") {
      return sendJson(res, 200, { data: this.metrics });
    }
    if (path === "/v1/billable-metrics/create" && method === "POST") {
      const m = { id: this.nextId("metric"), name: String(body.name ?? "") };
      this.metrics.push(m);
      return sendJson(res, 200, { data: { id: m.id } });
    }

    if (path === "/v1/contract-pricing/products/list" && method === "POST") {
      return sendJson(res, 200, { data: this.products });
    }
    if (path === "/v1/contract-pricing/products/create" && method === "POST") {
      const p: Product = { id: this.nextId("prod"), type: String(body.type ?? "FIXED"), current: { name: String(body.name ?? "") } };
      this.products.push(p);
      return sendJson(res, 200, { data: { id: p.id } });
    }

    if (path === "/v1/contract-pricing/rate-cards/list" && method === "POST") {
      return sendJson(res, 200, { data: this.rateCards });
    }
    if (path === "/v1/contract-pricing/rate-cards/create" && method === "POST") {
      const rc: RateCard = {
        id: this.nextId("rc"),
        name: String(body.name ?? ""),
        aliases: Array.isArray(body.aliases) ? (body.aliases as Array<{ name: string }>) : [],
        rates: [],
      };
      this.rateCards.push(rc);
      return sendJson(res, 200, { data: { id: rc.id } });
    }
    if (path === "/v1/contract-pricing/rate-cards/getRates" && method === "POST") {
      const rc = this.rateCards.find((r) => r.id === String(body.rate_card_id ?? ""));
      return sendJson(res, 200, { data: rc?.rates ?? [] });
    }
    if (path === "/v1/contract-pricing/rate-cards/addRate" && method === "POST") {
      const rc = this.rateCards.find((r) => r.id === String(body.rate_card_id ?? ""));
      if (!rc) return sendJson(res, 404, { message: "Rate card not found" });
      rc.rates.push({ product_id: String(body.product_id ?? ""), price: Number(body.price ?? 1) });
      return sendJson(res, 200, { data: { ok: true } });
    }

    if (path === "/v1/customers" && method === "GET") {
      const alias = url.searchParams.get("ingest_alias");
      const matches = alias ? this.customers.filter((c) => c.ingest_aliases.includes(alias)) : this.customers;
      return sendJson(res, 200, { data: matches });
    }
    if (path === "/v1/customers" && method === "POST") {
      const aliases = Array.isArray(body.ingest_aliases) ? body.ingest_aliases.map(String) : [];
      const existing = aliases.length ? this.customers.find((c) => c.ingest_aliases.some((a) => aliases.includes(a))) : undefined;
      if (existing) return sendJson(res, 200, { data: { id: existing.id } });
      const c: Customer = { id: this.nextId("mcus"), name: String(body.name ?? ""), ingest_aliases: aliases };
      this.customers.push(c);
      return sendJson(res, 200, { data: { id: c.id } });
    }

    if (path === "/v2/contracts/list" && method === "POST") {
      const cid = String(body.customer_id ?? "");
      return sendJson(res, 200, { data: this.contracts.filter((c) => c.customerId === cid) });
    }
    if (path === "/v1/contracts/create" && method === "POST") {
      const cid = String(body.customer_id ?? "");
      const key = typeof body.uniqueness_key === "string" ? body.uniqueness_key : undefined;
      const existing = key ? this.contracts.find((c) => c.uniquenessKey === key) : undefined;
      if (existing) return sendJson(res, 200, { data: { id: existing.id } });
      const contract: Contract = {
        id: this.nextId("mcon"),
        customerId: cid,
        rateCardAlias: String(body.rate_card_alias ?? ""),
        uniquenessKey: key,
        commits: [],
      };
      this.contracts.push(contract);
      return sendJson(res, 200, { data: { id: contract.id } });
    }
    if (path === "/v2/contracts/edit" && method === "POST") {
      const cid = String(body.customer_id ?? "");
      const contractId = String(body.contract_id ?? "");
      const key = String(body.uniqueness_key ?? "");
      const contract = this.contracts.find((c) => c.id === contractId && c.customerId === cid);
      if (!contract) return sendJson(res, 404, { message: "Contract not found" });
      if (key && this.commitKeys.has(`${contractId}:${key}`)) {
        return sendJson(res, 409, { message: "Duplicate uniqueness_key" });
      }
      const commits = Array.isArray(body.add_commits) ? (body.add_commits as Array<Record<string, unknown>>) : [];
      for (const cm of commits) {
        const sched = (cm.access_schedule as { schedule_items?: Array<{ amount?: number }> } | undefined)?.schedule_items ?? [];
        const amount = sched.reduce((s, item) => s + Number(item.amount ?? 0), 0);
        contract.commits.push({
          id: this.nextId("mcmt"),
          uniquenessKey: key,
          productId: String(cm.product_id ?? ""),
          name: String(cm.name ?? ""),
          amount,
        });
      }
      if (key) this.commitKeys.add(`${contractId}:${key}`);
      return sendJson(res, 200, { data: { id: contract.id } });
    }

    if (path === "/v1/contracts/customerBalances/getNetBalance" && method === "POST") {
      const cid = String(body.customer_id ?? "");
      return sendJson(res, 200, { data: { balance: this.netBalanceFor(cid) } });
    }

    if (path === "/v1/ingest" && method === "POST") {
      let arr: unknown[] = [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        arr = [];
      }
      for (const item of arr as Array<Record<string, unknown>>) {
        const txId = String(item.transaction_id ?? "");
        if (!txId || this.eventIds.has(txId)) continue;
        this.eventIds.add(txId);
        const props = (item.properties ?? {}) as Record<string, unknown>;
        this.events.push({
          transaction_id: txId,
          customer_id: String(item.customer_id ?? ""),
          event_type: String(item.event_type ?? ""),
          timestamp: String(item.timestamp ?? ""),
          charge_cents: Number(props.charge_cents ?? 0),
        });
      }
      return sendJson(res, 200, {});
    }

    return sendJson(res, 404, { message: `Unknown Metronome path ${method} ${path}` });
  }

  state() {
    return {
      metrics: this.metrics,
      products: this.products,
      rateCards: this.rateCards,
      customers: this.customers,
      contracts: this.contracts,
      events: this.events,
      balances: Object.fromEntries(this.customers.map((c) => [c.id, this.netBalanceFor(c.id)])),
    };
  }
}
