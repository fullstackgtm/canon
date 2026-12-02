// Signals & Data Enrichment Digital Twins: Greenhouse, Lever, Ashby public job boards,
// treg.to metered relay (with X-Treg-Route-Max-Cost enforcement and Idempotency-Key replay),
// Apollo enrichment, and Exa search.
import { parseRequestBody, sendJson, type ParsedRequest, type SignalsSeed, type TwinClock } from "../types.ts";

type TregRoute = { status?: number; body: unknown; costMicro?: number };

export class SignalsTwin {
  greenhouse: NonNullable<SignalsSeed["greenhouse"]> = {};
  lever: NonNullable<SignalsSeed["lever"]> = {};
  ashby: NonNullable<SignalsSeed["ashby"]> = {};
  tregToken: string | null = null;
  tregRoutes = new Map<string, TregRoute>();
  tregIdempotency = new Map<string, { status: number; body: unknown; callId: string; costMicro: number }>();
  apolloKey: string | null = null;
  apolloPeople: Array<Record<string, unknown>> = [];
  apolloOrgs: Array<Record<string, unknown>> = [];
  exaKey: string | null = null;
  exaResults: NonNullable<NonNullable<SignalsSeed["exa"]>["results"]> = [];
  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: SignalsSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: SignalsSeed) {
    this.seq = 0;
    this.greenhouse = { ...(seed?.greenhouse ?? {}) };
    this.lever = { ...(seed?.lever ?? {}) };
    this.ashby = { ...(seed?.ashby ?? {}) };
    this.tregToken = seed?.treg?.token ?? null;
    this.tregRoutes.clear();
    this.tregIdempotency.clear();
    for (const [ep, r] of Object.entries(seed?.treg?.routes ?? {})) this.tregRoutes.set(ep, r);
    this.apolloKey = seed?.apollo?.apiKey ?? null;
    this.apolloPeople = [...(seed?.apollo?.people ?? [])];
    this.apolloOrgs = [...(seed?.apollo?.organizations ?? [])];
    this.exaKey = seed?.exa?.apiKey ?? null;
    this.exaResults = [...(seed?.exa?.results ?? [])];
  }

  handleGreenhouse(req: ParsedRequest): number {
    const match = /^\/v1\/boards\/([^/]+)\/jobs$/.exec(req.path);
    if (!match || req.method !== "GET") return sendJson(req.res, 404, { error: "not_found" });
    const token = decodeURIComponent(match[1]!);
    const jobs = this.greenhouse[token];
    if (!jobs) return sendJson(req.res, 404, { status: 404, error: "Not Found" });
    return sendJson(req.res, 200, {
      jobs: jobs.map((j) => ({
        id: j.id,
        title: j.title,
        location: { name: j.location ?? "Remote" },
        absolute_url: j.absoluteUrl ?? `https://boards.greenhouse.io/${token}/jobs/${j.id}`,
        updated_at: j.updatedAt ?? this.clock.nowIso(),
        content: j.content ?? `${j.title} at ${token}`,
      })),
    });
  }

  handleLever(req: ParsedRequest): number {
    const match = /^\/v0\/postings\/([^/]+)$/.exec(req.path);
    if (!match || req.method !== "GET") return sendJson(req.res, 404, { error: "not_found" });
    const token = decodeURIComponent(match[1]!);
    const jobs = this.lever[token];
    if (!jobs) return sendJson(req.res, 404, { ok: false, error: "not found" });
    return sendJson(
      req.res,
      200,
      jobs.map((j) => ({
        id: j.id,
        text: j.text,
        hostedUrl: j.hostedUrl ?? `https://jobs.lever.co/${token}/${j.id}`,
        createdAt: j.createdAt ?? this.clock.now(),
        categories: { location: j.location ?? "Remote" },
        descriptionPlain: j.descriptionPlain ?? `${j.text} at ${token}`,
      })),
    );
  }

  handleAshby(req: ParsedRequest): number {
    const match = /^\/posting-api\/job-board\/([^/]+)$/.exec(req.path);
    if (!match || req.method !== "GET") return sendJson(req.res, 404, { error: "not_found" });
    const token = decodeURIComponent(match[1]!);
    const jobs = this.ashby[token];
    if (!jobs) return sendJson(req.res, 404, { success: false });
    return sendJson(req.res, 200, {
      jobs: jobs.map((j) => ({
        id: j.id,
        title: j.title,
        jobUrl: j.jobUrl ?? `https://jobs.ashbyhq.com/${token}/${j.id}`,
        publishedAt: j.publishedAt ?? this.clock.nowIso(),
        location: j.location ?? "Remote",
        descriptionPlain: j.descriptionPlain ?? `${j.title} at ${token}`,
      })),
    });
  }

  handleTreg(req: ParsedRequest): number {
    const token = typeof req.headers["x-treg-token"] === "string" ? req.headers["x-treg-token"] : "";
    if (!token || (this.tregToken && token !== this.tregToken)) {
      return sendJson(req.res, 401, { detail: { error: "invalid_token", message: "Invalid treg token" } }, { "X-Treg-Error": "1" });
    }
    const match = /^\/call\/(.+)$/.exec(req.path);
    if (!match) return sendJson(req.res, 404, { detail: { error: "not_found", message: "Unknown treg path" } }, { "X-Treg-Error": "1" });
    const endpoint = decodeURIComponent(match[1]!);
    const idem = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
    if (idem && this.tregIdempotency.has(`${endpoint}:${idem}`)) {
      const prev = this.tregIdempotency.get(`${endpoint}:${idem}`)!;
      return sendJson(req.res, prev.status, prev.body, {
        "X-Treg-Call-Id": prev.callId,
        "X-Treg-Cost-Micro": String(prev.costMicro),
        "X-Treg-Idempotent-Replay": "true",
      });
    }
    const route = this.tregRoutes.get(endpoint) ?? { status: 200, body: { data: [], results: [] }, costMicro: 0 };
    const maxCostHeader = req.headers["x-treg-route-max-cost"];
    const costMicro = route.costMicro ?? 0;
    if (maxCostHeader !== undefined) {
      const maxUsd = Number(maxCostHeader);
      if (Number.isFinite(maxUsd) && costMicro > Math.round(maxUsd * 1_000_000)) {
        return sendJson(
          req.res,
          402,
          { detail: { error: "route_max_cost", message: `Call exceeds max cost ${maxUsd}` } },
          { "X-Treg-Error": "1", "X-Treg-Call-Id": `treg_twin_${++this.seq}` },
        );
      }
    }
    const callId = `treg_twin_${++this.seq}`;
    const status = route.status ?? 200;
    if (idem) this.tregIdempotency.set(`${endpoint}:${idem}`, { status, body: route.body, callId, costMicro });
    return sendJson(req.res, status, route.body, {
      "X-Treg-Call-Id": callId,
      "X-Treg-Cost-Micro": String(costMicro),
      "X-RateLimit-Remaining": "99",
    });
  }

  handleApollo(req: ParsedRequest): number {
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    if (!key || (this.apolloKey && key !== this.apolloKey)) return sendJson(req.res, 401, { error: "Invalid API key" });
    if (req.path === "/api/v1/auth/health" && req.method === "GET") return sendJson(req.res, 200, { is_logged_in: true, healthy: true });
    if (req.path === "/api/v1/people/match" && req.method === "POST") {
      const body = parseRequestBody(req.raw, req.contentType);
      const email = String(body.email ?? "").toLowerCase();
      const found = this.apolloPeople.find((p) => String(p.email ?? "").toLowerCase() === email) ?? this.apolloPeople[0] ?? null;
      return sendJson(req.res, 200, { person: found });
    }
    if (req.path === "/api/v1/organizations/enrich" && req.method === "GET") {
      const domain = (req.url.searchParams.get("domain") ?? "").toLowerCase();
      const found = this.apolloOrgs.find((o) => String(o.primary_domain ?? "").toLowerCase() === domain) ?? this.apolloOrgs[0] ?? null;
      return sendJson(req.res, 200, { organization: found });
    }
    return sendJson(req.res, 404, { error: `Unknown Apollo path ${req.path}` });
  }

  handleExa(req: ParsedRequest): number {
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    if (!key || (this.exaKey && key !== this.exaKey)) return sendJson(req.res, 401, { error: "Unauthorized" });
    if (req.path === "/search" && req.method === "POST") {
      return sendJson(req.res, 200, { results: this.exaResults });
    }
    return sendJson(req.res, 404, { error: `Unknown Exa path ${req.path}` });
  }

  state() {
    return {
      greenhouse: this.greenhouse,
      lever: this.lever,
      ashby: this.ashby,
      tregRoutes: [...this.tregRoutes.keys()],
      exaResults: this.exaResults.length,
    };
  }
}
