// Digital Twins Server: stateful, deterministic fakes of every third-party API CanonCRM integrates with,
// behind one loopback HTTP server. Usable BOTH per-test (`startTwins({ port: 0, seed })`) AND as the
// local dev stack's twin server (`packages/twins/src/cli.ts`).
//
// Services (base URL swapped by convex/lib/twins.ts only when dev auth bypass is on):
//   /hubspot/*     -> HubSpot OAuth 2.0 + CRM v3 objects/search/batch/associations/properties/pipelines
//   /salesforce/*  -> Salesforce OAuth 2.0 + PKCE + Client Credentials + full sf-sim REST/SOQL/Bulk/CDC
//   /stripe/*      -> Stripe Revenue + Billing SDK + Idempotency-Key + rotating OAuth + signed webhooks
//   /slack/*       -> Slack Web API + Incoming Webhooks sharing one stateful channel/message store
//   /unipile/*     -> Gmail, Outlook, IMAP mailboxes, LinkedIn + Hosted Auth links + callback & inbound webhook delivery
//   /granola/*     -> Granola notes, folders, transcripts, incremental updated_after polling
//   /avoma/*       -> Avoma meetings, transcriptions, recordings
//   /chorus/*, /fathom/*, /call-provider/* -> Call provider transcripts
//   /telnyx/*      -> Telnyx Call Control v2 + Ed25519 webhook signing & delivery
//   /postmark/*    -> Postmark outbound + inbound BCC webhook delivery
//   /resend/*      -> Resend transactional email
//   /instantly/*, /smartlead/*, /emailbison/* -> Outbound sequencers
//   /explee/*      -> Explee hot-leads feed
//   /metronome/*   -> Metronome billing catalog, customers, contracts, commits, ingest, net balance
//   /greenhouse/*, /lever/*, /ashby/* -> ATS job boards for hiring signals
//   /treg/*, /apollo/*, /exa/* -> Data enrichment & search
//   /openrouter/*, /openai/*, /anthropic/*, /chatgpt/*, /jev/* -> Deterministic scriptable LLM twins
//   /clerk/*, /github/* -> Clerk API + Svix webhooks, GitHub API
//   /calendar/*    -> Google Calendar and Outlook private iCalendar links
//
// Control plane (for headless tests only):
//   GET  /healthz
//   GET  /_twin/config                      -> runtime public config (e.g. ephemeral Telnyx Ed25519 public key)
//   POST /_twin/reset                       -> reset all twins, faults, barriers, and call log to a TwinSeed
//   GET  /_twin/state[/:service]            -> inspect current state of all twins or one service
//   GET  /_twin/calls[?service=...]         -> full ordered request audit log
//   POST /_twin/faults                      -> inject deterministic HTTP fault / latency
//   DELETE /_twin/faults                    -> clear injected faults
//   POST /_twin/barriers                    -> register a concurrency barrier for deterministic race tests
//   POST /_twin/hubspot/:object             -> external HubSpot user edit/create
//   POST /_twin/hubspot/expire-tokens       -> expire active HubSpot OAuth tokens
//   POST /_twin/salesforce/edit             -> external Salesforce user edit
//   POST /_twin/salesforce/make             -> a record made in Salesforce
//   POST /_twin/salesforce/allow            -> whether the connected user may read an object
//   POST /_twin/salesforce/expire-token     -> expire Salesforce access token
//   POST /_twin/stripe/pay-checkout         -> mark checkout session paid & deliver signed Stripe webhook
//   POST /_twin/stripe/deliver-webhook      -> deliver any signed Stripe webhook event
//   POST /_twin/stripe/subscriptions        -> create or mutate a Stripe subscription directly
//   POST /_twin/unipile/complete-hosted-link -> complete pending Gmail/Outlook/LinkedIn hosted auth callback
//   POST /_twin/unipile/deliver-mail        -> deliver inbound email + mail_received webhook
//   POST /_twin/unipile/deliver-linkedin    -> deliver inbound LinkedIn DM + message_received webhook
//   POST /_twin/telnyx/deliver-webhook      -> deliver Ed25519-signed Telnyx call lifecycle webhook
//   POST /_twin/postmark/deliver-inbound    -> deliver Postmark inbound BCC webhook
//   POST /_twin/clerk/deliver-webhook       -> deliver Svix-signed Clerk webhook
//   POST /_twin/granola/notes               -> add/update a Granola note
//   POST /_twin/explee/hot-leads            -> add an Explee hot lead
//   POST /_twin/llm/rules                   -> append a scriptable LLM response rule
//   POST /_twin/calendar/links              -> put iCalendar text behind a private link, or take the link away
import { createServer } from "node:http";
import {
  readRawBody,
  sendJson,
  type GranolaNoteSeed,
  type LlmRuleSeed,
  type OutboundSeed,
  type ParsedRequest,
  type SeedHubSpotRecord,
  type StripeSubscriptionSeed,
  type TwinBarrierSpec,
  type TwinCall,
  type TwinClock,
  type TwinFault,
  type TwinSeed,
} from "./types.ts";
import { HubSpotTwin } from "./services/hubspot.ts";
import { SalesforceTwin } from "./services/salesforce.ts";
import { StripeTwin } from "./services/stripe.ts";
import { SlackTwin } from "./services/slack.ts";
import { UnipileTwin } from "./services/unipile.ts";
import { CallsTwin } from "./services/calls.ts";
import { TelnyxTwin } from "./services/telnyx.ts";
import { OutboundTwin } from "./services/outbound.ts";
import { MetronomeTwin } from "./services/metronome.ts";
import { SignalsTwin } from "./services/signals.ts";
import { LlmTwin } from "./services/llm.ts";
import { ClerkGithubTwin } from "./services/clerkGithub.ts";
import { CalendarTwin } from "./services/calendar.ts";

export type { TwinCall, TwinFault, TwinBarrierSpec, TwinSeed };

type LiveBarrier = {
  spec: Required<Pick<TwinBarrierSpec, "id" | "service" | "path" | "count" | "timeoutMs">> & { method?: string };
  waiters: Array<() => void>;
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

export class Twins {
  calls: TwinCall[] = [];
  faults: TwinFault[] = [];
  barriers: LiveBarrier[] = [];
  private clockMs = 0;

  readonly clock: TwinClock = {
    now: () => {
      this.clockMs = Math.max(this.clockMs + 1, Date.now());
      return this.clockMs;
    },
    nowIso: () => new Date(this.clock.now()).toISOString(),
    nowUnix: () => Math.floor(this.clock.now() / 1000),
  };

  readonly hubspot: HubSpotTwin;
  readonly salesforce: SalesforceTwin;
  readonly stripe: StripeTwin;
  readonly slack: SlackTwin;
  readonly unipile: UnipileTwin;
  readonly callsTwin: CallsTwin;
  readonly telnyx: TelnyxTwin;
  readonly outbound: OutboundTwin;
  readonly metronome: MetronomeTwin;
  readonly signals: SignalsTwin;
  readonly llm: LlmTwin;
  readonly clerkGithub: ClerkGithubTwin;
  readonly calendar: CalendarTwin;

  constructor(seed: TwinSeed = {}) {
    this.hubspot = new HubSpotTwin(this.clock, seed.hubspot);
    this.salesforce = new SalesforceTwin(this.clock, seed.salesforce);
    this.stripe = new StripeTwin(this.clock, seed.stripe);
    this.slack = new SlackTwin(this.clock, seed.slack);
    this.unipile = new UnipileTwin(this.clock, seed.unipile);
    this.callsTwin = new CallsTwin(this.clock, seed.calls);
    this.telnyx = new TelnyxTwin(this.clock, seed.telnyx);
    this.outbound = new OutboundTwin(this.clock, seed.outbound);
    this.metronome = new MetronomeTwin(seed.metronome);
    this.signals = new SignalsTwin(this.clock, seed.signals);
    this.llm = new LlmTwin(seed.llm);
    this.clerkGithub = new ClerkGithubTwin(this.clock, seed.clerkGithub);
    this.calendar = new CalendarTwin(seed.calendar);
  }

  async reset(seed: TwinSeed = {}) {
    this.calls = [];
    this.faults = [];
    this.clearBarriers();
    this.hubspot.reset(seed.hubspot);
    await this.salesforce.reset(seed.salesforce);
    this.stripe.reset(seed.stripe);
    this.slack.reset(seed.slack);
    this.unipile.reset(seed.unipile);
    this.callsTwin.reset(seed.calls);
    this.telnyx.reset(seed.telnyx);
    this.outbound.reset(seed.outbound);
    this.metronome.reset(seed.metronome);
    this.signals.reset(seed.signals);
    this.llm.reset(seed.llm);
    this.clerkGithub.reset(seed.clerkGithub);
    this.calendar.reset(seed.calendar);
  }

  async stop() {
    this.clearBarriers();
    await this.salesforce.stop();
  }

  addFault(fault: TwinFault) {
    this.faults.push({ ...fault });
  }

  clearFaults() {
    this.faults = [];
  }

  addBarrier(spec: TwinBarrierSpec) {
    this.barriers.push({
      spec: {
        id: spec.id,
        service: spec.service,
        path: spec.path,
        ...(spec.method ? { method: spec.method.toUpperCase() } : {}),
        count: spec.count ?? 2,
        timeoutMs: spec.timeoutMs ?? 10_000,
      },
      waiters: [],
      released: false,
    });
  }

  clearBarriers() {
    for (const b of this.barriers) {
      if (b.timer) clearTimeout(b.timer);
      for (const release of b.waiters) release();
    }
    this.barriers = [];
  }

  private matchesPath(pattern: string | undefined, path: string): boolean {
    if (!pattern) return true;
    if (pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1));
    return path === pattern;
  }

  async waitBarrierIfNeeded(service: string, method: string, path: string): Promise<void> {
    const barrier = this.barriers.find(
      (b) => !b.released && b.spec.service === service && (!b.spec.method || b.spec.method === method) && this.matchesPath(b.spec.path, path),
    );
    if (!barrier) return;
    await new Promise<void>((resolve) => {
      barrier.waiters.push(resolve);
      if (barrier.waiters.length >= barrier.spec.count) {
        barrier.released = true;
        if (barrier.timer) clearTimeout(barrier.timer);
        const all = barrier.waiters.splice(0);
        for (const r of all) r();
        return;
      }
      if (!barrier.timer) {
        barrier.timer = setTimeout(() => {
          barrier.released = true;
          const all = barrier.waiters.splice(0);
          for (const r of all) r();
        }, barrier.spec.timeoutMs);
      }
    });
  }

  async consumeFault(service: string, method: string, path: string): Promise<TwinFault | null> {
    const idx = this.faults.findIndex(
      (f) =>
        f.service === service &&
        (!f.method || f.method.toUpperCase() === method.toUpperCase()) &&
        this.matchesPath(f.path, path) &&
        (f.remaining === undefined || f.remaining > 0),
    );
    if (idx < 0) return null;
    const fault = this.faults[idx]!;
    if (fault.remaining !== undefined) {
      fault.remaining -= 1;
      if (fault.remaining <= 0) this.faults.splice(idx, 1);
    }
    if (fault.delayMs && fault.delayMs > 0) {
      await new Promise((r) => setTimeout(r, fault.delayMs));
    }
    return fault;
  }

  config() {
    return {
      telnyxPublicKey: this.telnyx.publicKeyBase64,
      stripeWebhookSecret: this.stripe.webhookSecret,
      clerkWebhookSecret: this.clerkGithub.clerkWebhookSecret,
      services: [
        "hubspot",
        "salesforce",
        "stripe",
        "slack",
        "unipile",
        "granola",
        "avoma",
        "chorus",
        "fathom",
        "call-provider",
        "telnyx",
        "postmark",
        "resend",
        "instantly",
        "smartlead",
        "emailbison",
        "explee",
        "metronome",
        "greenhouse",
        "lever",
        "ashby",
        "treg",
        "apollo",
        "exa",
        "openrouter",
        "openai",
        "anthropic",
        "chatgpt",
        "jev",
        "clerk",
        "github",
        "calendar",
      ],
    };
  }

  state(service?: string) {
    const all: Record<string, unknown> = {
      hubspot: this.hubspot.state(),
      salesforce: this.salesforce.state(),
      stripe: this.stripe.state(),
      slack: this.slack.state(),
      unipile: this.unipile.state(),
      calls: this.callsTwin.state(),
      telnyx: this.telnyx.state(),
      outbound: this.outbound.state(),
      metronome: this.metronome.state(),
      signals: this.signals.state(),
      llm: this.llm.state(),
      clerkGithub: this.clerkGithub.state(),
      calendar: this.calendar.state(),
    };
    return service ? (all[service] ?? null) : all;
  }

  async dispatchControl(req: ParsedRequest): Promise<number> {
    const { method, path, url, raw, res } = req;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

    if (path === "/config" && method === "GET") return sendJson(res, 200, this.config());
    if (path === "/reset" && method === "POST") {
      await this.reset(body as TwinSeed);
      return sendJson(res, 200, { ok: true });
    }
    if (path === "/state" && method === "GET") return sendJson(res, 200, this.state());
    const stateSvc = /^\/state\/([^/]+)$/.exec(path);
    if (stateSvc && method === "GET") {
      const s = this.state(stateSvc[1]);
      return s !== null ? sendJson(res, 200, s) : sendJson(res, 404, { error: `Unknown service ${stateSvc[1]}` });
    }
    if (path === "/calls" && method === "GET") {
      const svc = url.searchParams.get("service");
      return sendJson(res, 200, svc ? this.calls.filter((c) => c.service === svc) : this.calls);
    }
    if (path === "/faults" && method === "POST") {
      this.addFault(body as unknown as TwinFault);
      return sendJson(res, 200, { ok: true, count: this.faults.length });
    }
    if (path === "/faults" && method === "DELETE") {
      this.clearFaults();
      return sendJson(res, 200, { ok: true });
    }
    if (path === "/barriers" && method === "POST") {
      this.addBarrier(body as unknown as TwinBarrierSpec);
      return sendJson(res, 200, { ok: true, count: this.barriers.length });
    }
    if (path === "/barriers" && method === "DELETE") {
      this.clearBarriers();
      return sendJson(res, 200, { ok: true });
    }

    // HubSpot control
    if (path === "/hubspot/expire-tokens" && method === "POST") {
      this.hubspot.expireAllTokens();
      return sendJson(res, 200, { ok: true });
    }
    const hsObj = /^\/hubspot\/(\w+)$/.exec(path);
    if (hsObj && method === "POST") {
      return sendJson(res, 200, this.hubspot.upsert(hsObj[1]!, JSON.parse(raw) as SeedHubSpotRecord[]));
    }

    // Salesforce control
    if (path === "/salesforce/edit" && method === "POST") {
      const rec = await this.salesforce.edit(String(body.object), String(body.id), (body.fields ?? {}) as Record<string, unknown>);
      return sendJson(res, 200, rec);
    }
    if (path === "/salesforce/make" && method === "POST") {
      return sendJson(res, 200, await this.salesforce.make(String(body.object), (body.fields ?? {}) as Record<string, unknown>));
    }
    if (path === "/salesforce/allow" && method === "POST") {
      await this.salesforce.allow(String(body.object), body.allowed !== false);
      return sendJson(res, 200, { ok: true });
    }
    if (path === "/salesforce/expire-token" && method === "POST") {
      await this.salesforce.expireToken();
      return sendJson(res, 200, { ok: true });
    }

    // Stripe control
    if (path === "/stripe/pay-checkout" && method === "POST") {
      const out = await this.stripe.payCheckout(String(body.sessionId), {
        webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl : undefined,
        secret: typeof body.secret === "string" ? body.secret : undefined,
      });
      return sendJson(res, 200, out);
    }
    if (path === "/stripe/deliver-webhook" && method === "POST") {
      const out = await this.stripe.deliverWebhook({
        url: String(body.url),
        type: String(body.type),
        object: (body.object ?? {}) as Record<string, unknown>,
        secret: typeof body.secret === "string" ? body.secret : undefined,
        eventId: typeof body.eventId === "string" ? body.eventId : undefined,
        signatureOverride: typeof body.signatureOverride === "string" ? body.signatureOverride : undefined,
      });
      return sendJson(res, 200, out);
    }
    if (path === "/stripe/subscriptions" && method === "POST") {
      const sub = this.stripe.addSubscription(body as unknown as StripeSubscriptionSeed);
      return sendJson(res, 200, sub);
    }
    const subPatch = /^\/stripe\/subscriptions\/([^/]+)$/.exec(path);
    if (subPatch && method === "PATCH") {
      const sub = this.stripe.subscriptions.find((s) => s.id === subPatch[1]);
      if (!sub) return sendJson(res, 404, { error: "subscription not found" });
      if (typeof body.status === "string") sub.status = body.status;
      if (typeof body.cancel_at_period_end === "boolean") {
        sub.cancel_at_period_end = body.cancel_at_period_end;
        sub.cancel_at = body.cancel_at_period_end ? sub.current_period_end : null;
      }
      return sendJson(res, 200, sub);
    }

    // Unipile control
    if (path === "/unipile/complete-hosted-link" && method === "POST") {
      const out = await this.unipile.completeHostedLink(body as Parameters<UnipileTwin["completeHostedLink"]>[0]);
      return sendJson(res, 200, out);
    }
    if (path === "/unipile/calendars" && method === "POST") {
      return sendJson(res, 200, this.unipile.setCalendars(body as Parameters<UnipileTwin["setCalendars"]>[0]));
    }
    if (path === "/unipile/deliver-mail" && method === "POST") {
      const out = await this.unipile.deliverMail(body as Parameters<UnipileTwin["deliverMail"]>[0]);
      return sendJson(res, 200, out);
    }
    if (path === "/unipile/deliver-linkedin" && method === "POST") {
      const out = await this.unipile.deliverLinkedinMessage(body as Parameters<UnipileTwin["deliverLinkedinMessage"]>[0]);
      return sendJson(res, 200, out);
    }

    // Telnyx control
    if (path === "/telnyx/deliver-webhook" && method === "POST") {
      const out = await this.telnyx.deliverWebhook(body as Parameters<TelnyxTwin["deliverWebhook"]>[0]);
      return sendJson(res, 200, out);
    }

    // Postmark control
    if (path === "/postmark/deliver-inbound" && method === "POST") {
      const out = await this.outbound.deliverPostmarkInbound(body as Parameters<OutboundTwin["deliverPostmarkInbound"]>[0]);
      return sendJson(res, 200, out);
    }

    // Clerk control
    if (path === "/clerk/deliver-webhook" && method === "POST") {
      const out = await this.clerkGithub.deliverClerkWebhook(body as Parameters<ClerkGithubTwin["deliverClerkWebhook"]>[0]);
      return sendJson(res, 200, out);
    }

    // Granola control
    if (path === "/granola/notes" && method === "POST") {
      const note = this.callsTwin.addGranolaNote(body as unknown as GranolaNoteSeed);
      return sendJson(res, 200, note);
    }

    // Explee control
    if (path === "/explee/hot-leads" && method === "POST") {
      const lead = this.outbound.addExpleeHotLead(body as unknown as NonNullable<NonNullable<OutboundSeed["explee"]>["hotLeads"]>[number]);
      return sendJson(res, 200, lead);
    }

    // LLM control
    if (path === "/llm/rules" && method === "POST") {
      this.llm.addRule(body as unknown as LlmRuleSeed);
      return sendJson(res, 200, { ok: true, count: this.llm.rules.length });
    }

    // Calendar control
    if (path === "/calendar/links" && method === "POST") {
      this.calendar.put(String(body.path), typeof body.text === "string" ? body.text : null);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: `Unknown control route ${method} ${path}` });
  }

  async dispatchService(req: ParsedRequest): Promise<number> {
    const { service, method, path, res } = req;
    await this.waitBarrierIfNeeded(service, method, path);
    const fault = await this.consumeFault(service, method, path);
    if (fault) {
      if (fault.after) await this.serve({ ...req, res: { writeHead() {}, end() {} } as unknown as ParsedRequest["res"] });
      return sendJson(res, fault.status, fault.body ?? { error: `Injected fault ${fault.status}` }, fault.headers ?? {});
    }
    return this.serve(req);
  }

  private async serve(req: ParsedRequest): Promise<number> {
    const { service, res } = req;
    switch (service) {
      case "hubspot":
        return this.hubspot.handle(req);
      case "salesforce":
        return this.salesforce.handle(req);
      case "stripe":
        return this.stripe.handle(req);
      case "slack":
        return this.slack.handle(req);
      case "unipile":
        return this.unipile.handle(req);
      case "granola":
        return this.callsTwin.handleGranola(req);
      case "avoma":
        return this.callsTwin.handleAvoma(req);
      case "chorus":
      case "fathom":
      case "call-provider":
        return this.callsTwin.handleGenericProvider(service, req);
      case "telnyx":
        return this.telnyx.handle(req);
      case "postmark":
        return this.outbound.handlePostmark(req);
      case "resend":
        return this.outbound.handleResend(req);
      case "instantly":
        return this.outbound.handleInstantly(req);
      case "smartlead":
        return this.outbound.handleSmartlead(req);
      case "emailbison":
        return this.outbound.handleEmailBison(req);
      case "explee":
        return this.outbound.handleExplee(req);
      case "metronome":
        return this.metronome.handle(req);
      case "greenhouse":
        return this.signals.handleGreenhouse(req);
      case "lever":
        return this.signals.handleLever(req);
      case "ashby":
        return this.signals.handleAshby(req);
      case "treg":
        return this.signals.handleTreg(req);
      case "apollo":
        return this.signals.handleApollo(req);
      case "exa":
        return this.signals.handleExa(req);
      case "openrouter":
        return this.llm.handleOpenAiCompatible("openrouter", req);
      case "openai":
        return this.llm.handleOpenAiCompatible("openai", req);
      case "anthropic":
        return this.llm.handleAnthropic(req);
      case "chatgpt":
        return this.llm.handleChatGptCodex(req);
      case "jev":
        return this.llm.handleJev(req);
      case "clerk":
        return this.clerkGithub.handleClerk(req);
      case "github":
        return this.clerkGithub.handleGithub(req);
      case "calendar":
        return this.calendar.handle(req);
      default:
        return sendJson(res, 404, { error: `No digital twin registered for /${service}` });
    }
  }
}

export async function startTwins(opts: { port?: number; host?: string; seed?: TwinSeed } = {}) {
  const twins = new Twins(opts.seed);
  if (opts.seed?.salesforce) await twins.salesforce.ensureSim();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://twins");
    const [, service = "", ...rest] = url.pathname.split("/");
    const path = `/${rest.join("/")}`;
    const method = (req.method ?? "GET").toUpperCase();
    let status = 500;
    try {
      const rawBuffer = await readRawBody(req);
      const raw = rawBuffer.toString("utf8");
      const parsed: ParsedRequest = {
        req,
        res,
        method,
        service,
        path,
        url,
        raw,
        rawBuffer,
        contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "",
        headers: req.headers,
      };
      if (url.pathname === "/healthz") {
        status = sendJson(res, 200, { ok: true });
        return;
      }
      if (service === "_twin") {
        status = await twins.dispatchControl(parsed);
        return;
      }
      status = await twins.dispatchService(parsed);
    } catch (error) {
      status = sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (service !== "_twin" && url.pathname !== "/healthz") {
        const idem = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
        twins.calls.push({
          service,
          method,
          path,
          query: url.search,
          status,
          at: Date.now(),
          ...(idem ? { idempotencyKey: idem } : {}),
        });
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    twins,
    stop: async () => {
      await twins.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
