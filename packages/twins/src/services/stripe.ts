// Stripe Digital Twin: covers BOTH CanonCRM's own Stripe Billing SDK (customers, checkout sessions,
// billing portal, subscriptions, invoices, HMAC-SHA256 signed webhooks) AND customer Stripe revenue
// (OAuth 2.0 with rotating refresh tokens, key validation, cursor-paginated customers/subscriptions/invoices/charges).
// Supports Idempotency-Key caching and deterministic webhook delivery for race-condition testing.
import { createHmac } from "node:crypto";
import {
  parseRequestBody,
  sendJson,
  type ParsedRequest,
  type StripeCustomerSeed,
  type StripeInvoiceSeed,
  type StripeSeed,
  type StripeSubscriptionSeed,
  type TwinClock,
} from "../types.ts";

type StripeCustomer = {
  id: string;
  object: "customer";
  email: string | null;
  name: string | null;
  created: number;
  metadata: Record<string, string>;
};

type StripeSubscription = {
  id: string;
  object: "subscription";
  customer: string;
  status: string;
  created: number;
  current_period_start: number;
  current_period_end: number;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  currency: string;
  metadata: Record<string, string>;
  items: {
    object: "list";
    data: Array<{
      id: string;
      object: "subscription_item";
      quantity: number;
      current_period_start: number;
      current_period_end: number;
      price: {
        id: string;
        object: "price";
        currency: string;
        unit_amount: number;
        recurring: { interval: "month" | "year"; interval_count: number };
      };
    }>;
  };
};

type StripeInvoice = {
  id: string;
  object: "invoice";
  customer: string;
  customer_email: string | null;
  customer_name: string | null;
  subscription: string | null;
  parent: { type: "subscription_details"; subscription_details: { subscription: string } } | null;
  status: string;
  amount_paid: number;
  amount_due: number;
  subtotal: number;
  total: number;
  currency: string;
  created: number;
  period_start: number;
  period_end: number;
  lines: {
    object: "list";
    data: Array<{
      id: string;
      object: "line_item";
      amount: number;
      currency: string;
      description: string;
      subscription: string | null;
      period: { start: number; end: number };
    }>;
  };
};

type StripeCheckoutSession = {
  id: string;
  object: "checkout.session";
  mode: "payment" | "subscription";
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  customer: string | null;
  client_reference_id: string | null;
  subscription: string | null;
  amount_subtotal: number;
  amount_total: number;
  currency: string;
  url: string;
  success_url: string;
  cancel_url: string;
  metadata: Record<string, string>;
  line_items: {
    object: "list";
    data: Array<{
      id: string;
      quantity: number;
      amount_subtotal: number;
      amount_total: number;
      price: { id: string; unit_amount: number; currency: string; lookup_key: string | null };
    }>;
  };
};

type StripeOAuthGrant = {
  accessToken: string;
  refreshToken: string;
  stripeUserId: string;
  revoked: boolean;
};

type CachedIdempotent = { status: number; body: unknown };

export class StripeTwin {
  customers: StripeCustomer[] = [];
  subscriptions: StripeSubscription[] = [];
  invoices: StripeInvoice[] = [];
  checkoutSessions: StripeCheckoutSession[] = [];
  portalSessions: Array<{ id: string; object: "billing_portal.session"; customer: string; return_url: string; url: string }> = [];
  validKeys: Set<string> | null = null;
  invalidKeys = new Set<string>();
  validAuthCodes = new Set<string>();
  usedAuthCodes = new Set<string>();
  oauthAccess = new Map<string, StripeOAuthGrant>();
  oauthRefresh = new Map<string, StripeOAuthGrant>();
  usedRefreshTokens = new Set<string>();
  idempotency = new Map<string, CachedIdempotent>();
  webhookSecret = "whsec_twin_billing_secret";
  private seq = 0;
  private resetCount = 0;
  private epoch = "0";
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: StripeSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: StripeSeed) {
    this.seq = 0;
    this.resetCount += 1;
    this.epoch = `${Date.now().toString(36)}_${this.resetCount}`;
    this.customers = [];
    this.subscriptions = [];
    this.invoices = [];
    this.checkoutSessions = [];
    this.portalSessions = [];
    this.validKeys = seed?.validKeys ? new Set(seed.validKeys) : null;
    this.invalidKeys = new Set(seed?.invalidKeys ?? []);
    this.validAuthCodes = new Set(seed?.validAuthCodes ?? ["twin-stripe-auth-code"]);
    this.usedAuthCodes.clear();
    this.oauthAccess.clear();
    this.oauthRefresh.clear();
    this.usedRefreshTokens.clear();
    this.idempotency.clear();
    this.webhookSecret = seed?.webhookSecret ?? "whsec_twin_billing_secret";

    for (const c of seed?.customers ?? []) this.addCustomer(c);
    for (const s of seed?.subscriptions ?? []) this.addSubscription(s);
    for (const inv of seed?.invoices ?? []) this.addInvoice(inv);
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_twin_${this.epoch}_${this.seq}`;
  }

  addCustomer(c: StripeCustomerSeed): StripeCustomer {
    const rec: StripeCustomer = {
      id: c.id ?? this.nextId("cus"),
      object: "customer",
      email: c.email ?? null,
      name: c.name ?? null,
      created: c.created ?? this.clock.nowUnix(),
      metadata: { ...(c.metadata ?? {}) },
    };
    this.customers.push(rec);
    return rec;
  }

  addSubscription(s: StripeSubscriptionSeed): StripeSubscription {
    const now = s.created ?? this.clock.nowUnix();
    const start = s.currentPeriodStart ?? now;
    const end = s.currentPeriodEnd ?? start + 30 * 86400;
    const rec: StripeSubscription = {
      id: s.id ?? this.nextId("sub"),
      object: "subscription",
      customer: s.customer,
      status: s.status ?? "active",
      created: now,
      current_period_start: start,
      current_period_end: end,
      cancel_at_period_end: s.cancelAtPeriodEnd ?? false,
      cancel_at: s.cancelAtPeriodEnd ? end : null,
      currency: s.currency ?? "usd",
      metadata: { ...(s.metadata ?? {}) },
      items: {
        object: "list",
        data: [
          {
            id: this.nextId("si"),
            object: "subscription_item",
            quantity: s.quantity ?? 1,
            current_period_start: start,
            current_period_end: end,
            price: {
              id: s.priceId ?? "price_twin_standard",
              object: "price",
              currency: s.currency ?? "usd",
              unit_amount: s.unitAmount ?? 10_000,
              recurring: { interval: s.interval ?? "month", interval_count: 1 },
            },
          },
        ],
      },
    };
    this.subscriptions.push(rec);
    return rec;
  }

  addInvoice(inv: StripeInvoiceSeed): StripeInvoice {
    const now = inv.created ?? this.clock.nowUnix();
    const start = inv.periodStart ?? now - 30 * 86400;
    const end = inv.periodEnd ?? now;
    const customer = this.customers.find((c) => c.id === inv.customer);
    const amountPaid = inv.amountPaid ?? 10_000;
    const subId = inv.subscription ?? null;
    const rec: StripeInvoice = {
      id: inv.id ?? this.nextId("in"),
      object: "invoice",
      customer: inv.customer,
      customer_email: inv.customerEmail ?? customer?.email ?? null,
      customer_name: inv.customerName ?? customer?.name ?? null,
      subscription: subId,
      parent: subId ? { type: "subscription_details", subscription_details: { subscription: subId } } : null,
      status: inv.status ?? "paid",
      amount_paid: amountPaid,
      amount_due: inv.amountDue ?? 0,
      subtotal: inv.subtotal ?? amountPaid,
      total: inv.total ?? amountPaid,
      currency: inv.currency ?? "usd",
      created: now,
      period_start: start,
      period_end: end,
      lines: {
        object: "list",
        data: (inv.lines ?? [{ amount: amountPaid, description: "Subscription", subscription: subId }]).map((l) => ({
          id: l.id ?? this.nextId("il"),
          object: "line_item",
          amount: l.amount,
          currency: l.currency ?? inv.currency ?? "usd",
          description: l.description ?? "Subscription",
          subscription: l.subscription ?? subId,
          period: { start: l.periodStart ?? start, end: l.periodEnd ?? end },
        })),
      },
    };
    this.invoices.push(rec);
    return rec;
  }

  /** Sign a Stripe webhook payload using Stripe's exact `t=<unix>,v1=<hmac-sha256>` scheme. */
  signWebhook(payload: string, secret = this.webhookSecret, timestamp = Math.floor(Date.now() / 1000)): string {
    const digest = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
    return `t=${timestamp},v1=${digest}`;
  }

  /** Mark a checkout session paid and optionally deliver its signed webhook to Canon. */
  async payCheckout(sessionId: string, opts: { webhookUrl?: string; secret?: string } = {}) {
    const session = this.checkoutSessions.find((s) => s.id === sessionId);
    if (!session) throw new Error(`Checkout session ${sessionId} not found`);
    session.status = "complete";
    session.payment_status = "paid";
    if (!opts.webhookUrl) return { session, delivered: null };
    const delivered = await this.deliverWebhook({
      url: opts.webhookUrl,
      type: "checkout.session.completed",
      object: { id: session.id, object: "checkout.session" },
      secret: opts.secret,
    });
    return { session, delivered };
  }

  async deliverWebhook(opts: { url: string; type: string; object: Record<string, unknown>; secret?: string; eventId?: string; signatureOverride?: string }) {
    const event = {
      id: opts.eventId ?? this.nextId("evt"),
      object: "event",
      api_version: "2026-08-26.dahlia",
      created: Math.floor(Date.now() / 1000),
      type: opts.type,
      data: { object: opts.object },
    };
    const payload = JSON.stringify(event);
    const sig = opts.signatureOverride ?? this.signWebhook(payload, opts.secret ?? this.webhookSecret);
    const response = await fetch(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": sig },
      body: payload,
    });
    return { status: response.status, body: await response.text(), eventId: event.id };
  }

  private issueOAuth(stripeUserId = "acct_twin_connected"): StripeOAuthGrant {
    this.seq += 1;
    const grant: StripeOAuthGrant = {
      accessToken: ["rk", "test", `oauth${this.seq}`].join("_"),
      refreshToken: `rt_twin_${this.seq}`,
      stripeUserId,
      revoked: false,
    };
    this.oauthAccess.set(grant.accessToken, grant);
    this.oauthRefresh.set(grant.refreshToken, grant);
    return grant;
  }

  private paginate<T extends { id: string }>(items: T[], url: URL, path: string) {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 10)));
    const after = url.searchParams.get("starting_after");
    let slice = items;
    if (after) {
      const idx = slice.findIndex((x) => x.id === after);
      slice = idx >= 0 ? slice.slice(idx + 1) : [];
    }
    const page = slice.slice(0, limit);
    return { object: "list", url: path, has_more: slice.length > limit, data: page };
  }

  private expandCustomer(id: string, url: URL): string | StripeCustomer {
    const expands = url.searchParams.getAll("expand[]").concat(url.searchParams.getAll("expand"));
    if (expands.some((e) => e === "data.customer" || e === "customer")) {
      return this.customers.find((c) => c.id === id) ?? id;
    }
    return id;
  }

  private authorize(req: ParsedRequest): { ok: true; key: string } | { ok: false } {
    const auth = req.headers.authorization ?? "";
    let key = "";
    if (auth.startsWith("Bearer ")) key = auth.slice(7).trim();
    else if (auth.startsWith("Basic ")) key = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8").split(":")[0] ?? "";
    if (!key) return { ok: false };
    if (this.invalidKeys.has(key)) return { ok: false };
    if (this.validKeys && !this.validKeys.has(key) && !this.oauthAccess.has(key)) return { ok: false };
    const oauth = this.oauthAccess.get(key);
    if (oauth?.revoked) return { ok: false };
    return { ok: true, key };
  }

  handle(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;

    // OAuth token exchange & rotating refresh token
    if (path === "/v1/oauth/token" && method === "POST") {
      if (!req.headers.authorization) {
        return sendJson(res, 401, { error: { type: "invalid_request_error", message: "Missing OAuth app authorization." } });
      }
      const body = parseRequestBody(raw, req.contentType);
      const grantType = String(body.grant_type ?? "");
      if (grantType === "authorization_code") {
        const code = String(body.code ?? "");
        if (!code || this.usedAuthCodes.has(code) || (!this.validAuthCodes.has(code) && !code.startsWith("twin-"))) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code invalid or already used" });
        }
        this.usedAuthCodes.add(code);
        const grant = this.issueOAuth();
        return sendJson(res, 200, {
          access_token: grant.accessToken,
          refresh_token: grant.refreshToken,
          stripe_user_id: grant.stripeUserId,
          livemode: false,
          expires_in: 3600,
          token_type: "bearer",
        });
      }
      if (grantType === "refresh_token") {
        const rt = String(body.refresh_token ?? "");
        const prev = this.oauthRefresh.get(rt);
        if (!prev || this.usedRefreshTokens.has(rt)) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token already rotated or invalid" });
        }
        // Stripe rotates refresh tokens immediately on first use: a concurrent second caller fails.
        this.usedRefreshTokens.add(rt);
        this.oauthRefresh.delete(rt);
        prev.revoked = true;
        const grant = this.issueOAuth(prev.stripeUserId);
        return sendJson(res, 200, {
          access_token: grant.accessToken,
          refresh_token: grant.refreshToken,
          stripe_user_id: grant.stripeUserId,
          livemode: false,
          expires_in: 3600,
          token_type: "bearer",
        });
      }
      return sendJson(res, 400, { error: "unsupported_grant_type" });
    }

    const auth = this.authorize(req);
    if (!auth.ok) {
      return sendJson(res, 401, { error: { type: "invalid_request_error", message: "Invalid API Key provided." } });
    }

    // Idempotency-Key cache for POST requests
    const idemHeader = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
    const idemKey = method === "POST" && idemHeader ? `${method}:${path}:${idemHeader}` : undefined;
    if (idemKey && this.idempotency.has(idemKey)) {
      const cached = this.idempotency.get(idemKey)!;
      return sendJson(res, cached.status, cached.body, { "idempotent-replayed": "true" });
    }

    const respond = (status: number, payload: unknown) => {
      if (idemKey) this.idempotency.set(idemKey, { status, body: payload });
      return sendJson(res, status, payload);
    };

    const body = parseRequestBody(raw, req.contentType);

    if (path === "/v1/account" && method === "GET") {
      return sendJson(res, 200, { id: "acct_twin", object: "account", business_profile: { name: "Twin Co" } });
    }

    // Customers
    if (path === "/v1/customers" && method === "GET") {
      const email = url.searchParams.get("email");
      const createdGte = Number(url.searchParams.get("created[gte]") ?? 0);
      const filtered = this.customers
        .filter((c) => (!email || c.email === email) && (!createdGte || c.created >= createdGte))
        .slice()
        .reverse();
      return sendJson(res, 200, this.paginate(filtered, url, path));
    }
    if (path === "/v1/customers" && method === "POST") {
      const c = this.addCustomer({
        email: typeof body.email === "string" ? body.email : null,
        name: typeof body.name === "string" ? body.name : null,
        metadata: (body.metadata as Record<string, string>) ?? {},
      });
      return respond(200, c);
    }
    const cusMatch = /^\/v1\/customers\/([^/]+)$/.exec(path);
    if (cusMatch) {
      const c = this.customers.find((x) => x.id === cusMatch[1]);
      if (!c) return sendJson(res, 404, { error: { type: "invalid_request_error", code: "resource_missing" } });
      if (method === "GET") return sendJson(res, 200, c);
      if (method === "POST") {
        if (typeof body.email === "string") c.email = body.email;
        if (typeof body.name === "string") c.name = body.name;
        if (body.metadata && typeof body.metadata === "object") Object.assign(c.metadata, body.metadata);
        return respond(200, c);
      }
    }

    // Subscriptions
    if (path === "/v1/subscriptions" && method === "GET") {
      const status = url.searchParams.get("status");
      const customer = url.searchParams.get("customer");
      const createdGte = Number(url.searchParams.get("created[gte]") ?? 0);
      const filtered = this.subscriptions
        .filter((s) => (!status || status === "all" || s.status === status) && (!customer || s.customer === customer) && (!createdGte || s.created >= createdGte))
        .map((s) => ({ ...s, customer: this.expandCustomer(s.customer, url) }));
      return sendJson(res, 200, this.paginate(filtered, url, path));
    }
    if (path === "/v1/subscriptions" && method === "POST") {
      const s = this.addSubscription({
        customer: String(body.customer ?? ""),
        status: typeof body.status === "string" ? body.status : "active",
        metadata: (body.metadata as Record<string, string>) ?? {},
      });
      return respond(200, s);
    }
    const subMatch = /^\/v1\/subscriptions\/([^/]+)$/.exec(path);
    if (subMatch) {
      const s = this.subscriptions.find((x) => x.id === subMatch[1]);
      if (!s) return sendJson(res, 404, { error: { type: "invalid_request_error", code: "resource_missing" } });
      if (method === "GET") return sendJson(res, 200, { ...s, customer: this.expandCustomer(s.customer, url) });
      if (method === "POST") {
        if (typeof body.status === "string") s.status = body.status;
        if (body.cancel_at_period_end !== undefined) {
          s.cancel_at_period_end = body.cancel_at_period_end === true || body.cancel_at_period_end === "true";
          s.cancel_at = s.cancel_at_period_end ? s.current_period_end : null;
        }
        return respond(200, s);
      }
      if (method === "DELETE") {
        s.status = "canceled";
        return sendJson(res, 200, s);
      }
    }

    // Invoices
    if (path === "/v1/invoices" && method === "GET") {
      const status = url.searchParams.get("status");
      const customer = url.searchParams.get("customer");
      const sub = url.searchParams.get("subscription");
      const createdGte = Number(url.searchParams.get("created[gte]") ?? 0);
      const filtered = this.invoices
        .filter(
          (i) =>
            (!status || i.status === status) &&
            (!customer || i.customer === customer) &&
            (!sub || i.subscription === sub) &&
            (!createdGte || i.created >= createdGte),
        )
        .map((i) => ({ ...i, customer: this.expandCustomer(i.customer, url) }));
      return sendJson(res, 200, this.paginate(filtered, url, path));
    }
    const invMatch = /^\/v1\/invoices\/([^/]+)$/.exec(path);
    if (invMatch && method === "GET") {
      const inv = this.invoices.find((x) => x.id === invMatch[1]);
      return inv
        ? sendJson(res, 200, inv)
        : sendJson(res, 404, { error: { type: "invalid_request_error", code: "resource_missing" } });
    }

    // Charges
    if (path === "/v1/charges" && method === "GET") {
      return sendJson(res, 200, this.paginate([], url, path));
    }

    // Checkout sessions
    if (path === "/v1/checkout/sessions" && method === "POST") {
      const rawItems = Array.isArray(body.line_items) ? (body.line_items as Array<Record<string, unknown>>) : [];
      const lineItems = rawItems.map((item) => {
        const qty = Number(item.quantity ?? 1);
        const pd = (item.price_data ?? {}) as Record<string, unknown>;
        const unitAmount = Number(pd.unit_amount ?? 2500);
        const currency = String(pd.currency ?? "usd");
        return {
          id: this.nextId("li"),
          quantity: qty,
          amount_subtotal: unitAmount * qty,
          amount_total: unitAmount * qty,
          price: { id: this.nextId("price"), unit_amount: unitAmount, currency, lookup_key: null },
        };
      });
      const subtotal = lineItems.reduce((sum, li) => sum + li.amount_subtotal, 0);
      const id = this.nextId("cs_test");
      const session: StripeCheckoutSession = {
        id,
        object: "checkout.session",
        mode: body.mode === "subscription" ? "subscription" : "payment",
        status: "open",
        payment_status: "unpaid",
        customer: typeof body.customer === "string" ? body.customer : null,
        client_reference_id: typeof body.client_reference_id === "string" ? body.client_reference_id : null,
        subscription: null,
        amount_subtotal: subtotal,
        amount_total: subtotal,
        currency: lineItems[0]?.price.currency ?? "usd",
        url: `https://checkout.stripe.com/c/pay/${id}`,
        success_url: String(body.success_url ?? ""),
        cancel_url: String(body.cancel_url ?? ""),
        metadata: (body.metadata as Record<string, string>) ?? {},
        line_items: { object: "list", data: lineItems },
      };
      this.checkoutSessions.push(session);
      return respond(200, session);
    }
    const csMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
    if (csMatch && method === "GET") {
      const session = this.checkoutSessions.find((s) => s.id === csMatch[1]);
      return session
        ? sendJson(res, 200, session)
        : sendJson(res, 404, { error: { type: "invalid_request_error", code: "resource_missing" } });
    }

    // Billing Portal Sessions
    if (path === "/v1/billing_portal/sessions" && method === "POST") {
      const id = this.nextId("bps");
      const session = {
        id,
        object: "billing_portal.session" as const,
        customer: String(body.customer ?? ""),
        return_url: String(body.return_url ?? ""),
        url: `https://billing.stripe.com/p/session/${id}`,
      };
      this.portalSessions.push(session);
      return respond(200, session);
    }

    return sendJson(res, 404, { error: { type: "invalid_request_error", message: `Unrecognized request URL (${method}: ${path}).` } });
  }

  state() {
    return {
      customers: this.customers,
      subscriptions: this.subscriptions,
      invoices: this.invoices,
      checkoutSessions: this.checkoutSessions,
      portalSessions: this.portalSessions,
      activeOAuthTokens: [...this.oauthAccess.values()].filter((g) => !g.revoked).length,
      rotatedRefreshCount: this.usedRefreshTokens.size,
    };
  }
}
