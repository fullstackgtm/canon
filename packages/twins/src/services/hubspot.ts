// HubSpot Digital Twin: stateful OAuth 2.0 (rotating refresh tokens, access-token-info, account-info)
// plus writable CRM v3 objects (companies, contacts, deals, notes, emails, calls, meetings, tasks),
// search, batch/read, associations, properties, pipelines, and owners.
import { fakeHubspotFetch, northwindPortal, type FakePortal } from "../../../../engine/src/sync/hubspotImport/testing/fakeHubspot.ts";
import { parseRequestBody, sendJson, type HubSpotSeed, type ParsedRequest, type SeedHubSpotRecord, type TwinClock } from "../types.ts";

const OBJECT_TYPES = ["companies", "contacts", "deals", "notes", "emails", "calls", "meetings", "tasks"] as const;

/** What HubSpot's own association types from an activity lead to. */
const TARGET_OF: Record<number, "companies" | "contacts" | "deals"> = { 182: "companies", 188: "companies", 190: "companies", 194: "contacts", 200: "contacts", 202: "contacts", 206: "deals", 212: "deals", 214: "deals" };

type OAuthTokenRecord = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  revoked: boolean;
  scopes: string[];
};

export class HubSpotTwin {
  portal!: FakePortal;
  portalId = 48_000_001;
  domain = "twin-portal.example";
  tokens = new Map<string, OAuthTokenRecord>();
  refreshTokens = new Map<string, OAuthTokenRecord>();
  validAuthCodes = new Set<string>();
  usedAuthCodes = new Set<string>();
  /** Properties a deal needs filled in at a stage, as a portal's admin sets them: enforced from version 2026-09 on, as HubSpot does. */
  requiredAtStage: Record<string, string[]> = {};
  private tokenSeq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: HubSpotSeed | "northwind") {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: HubSpotSeed | "northwind") {
    this.tokens.clear();
    this.refreshTokens.clear();
    this.validAuthCodes.clear();
    this.usedAuthCodes.clear();
    this.tokenSeq = 0;
    this.requiredAtStage = {};
    const base = northwindPortal();
    if (seed && seed !== "northwind") {
      for (const object of OBJECT_TYPES) base.objects[object] = [];
      base.associations = {};
      if (seed.portalId !== undefined) this.portalId = seed.portalId;
      if (seed.domain !== undefined) this.domain = seed.domain;
      for (const code of seed.validAuthCodes ?? ["twin-hs-auth-code"]) this.validAuthCodes.add(code);
    } else {
      this.portalId = 48_000_001;
      this.domain = "twin-portal.example";
      this.validAuthCodes.add("twin-hs-auth-code");
    }
    this.portal = base;
    if (seed && seed !== "northwind") {
      for (const object of OBJECT_TYPES) {
        const rows = seed[object];
        if (rows?.length) this.upsert(object, rows);
      }
      if (seed.associations) {
        for (const [pair, map] of Object.entries(seed.associations)) {
          const list = (this.portal.associations[pair] ??= []);
          for (const [from, tos] of Object.entries(map)) {
            for (const to of tos) {
              list.push({ from, to, types: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: "Primary" }] });
            }
          }
        }
      }
    }
  }

  upsert(object: string, rows: SeedHubSpotRecord[]) {
    const list = (this.portal.objects[object] ??= []);
    const stamp = this.clock.nowIso();
    return rows.map((row) => {
      const existing = row.id ? list.find((r) => r.id === row.id) : undefined;
      if (existing) {
        const past = (existing.propertiesWithHistory ??= {});
        for (const [name, value] of Object.entries(row.properties as Record<string, string | null>)) {
          if (value === existing.properties[name]) continue;
          (past[name] ??= [{ value: existing.properties[name] ?? "", timestamp: existing.updatedAt ?? stamp }]).unshift({ value: value ?? "", timestamp: stamp });
        }
        Object.assign(existing.properties, row.properties, { hs_lastmodifieddate: stamp, lastmodifieddate: stamp });
        existing.updatedAt = stamp;
        return existing;
      }
      const id = row.id ?? String(9_000_000 + list.length + 1);
      const rec = {
        id,
        createdAt: stamp,
        updatedAt: stamp,
        properties: {
          hs_object_id: id,
          createdate: stamp,
          hs_createdate: stamp,
          hs_lastmodifieddate: stamp,
          lastmodifieddate: stamp,
          ...row.properties,
        },
      };
      list.push(rec);
      return rec;
    });
  }

  expireAllTokens() {
    for (const tok of this.tokens.values()) tok.revoked = true;
  }

  private issueTokenPair(expiresIn = 1800) {
    this.tokenSeq += 1;
    const accessToken = `twin:hs-access-${this.tokenSeq}`;
    const refreshToken = `twin-hs-refresh-${this.tokenSeq}`;
    const rec: OAuthTokenRecord = {
      accessToken,
      refreshToken,
      expiresAt: this.clock.now() + expiresIn * 1000,
      revoked: false,
      scopes: [
        "oauth",
        "crm.objects.contacts.read",
        "crm.objects.contacts.write",
        "crm.objects.companies.read",
        "crm.objects.companies.write",
        "crm.objects.deals.read",
        "crm.objects.deals.write",
        "crm.objects.owners.read",
        "crm.schemas.contacts.read",
        "crm.schemas.companies.read",
        "crm.schemas.deals.read",
      ],
    };
    this.tokens.set(accessToken, rec);
    this.refreshTokens.set(refreshToken, rec);
    return { rec, expiresIn };
  }

  private checkBearer(req: ParsedRequest): string | null {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    const token = auth.slice("Bearer ".length).trim();
    if (!token) return null;
    const oauth = this.tokens.get(token);
    if (oauth && (oauth.revoked || oauth.expiresAt <= Date.now())) return null;
    return token;
  }

  async handle(req: ParsedRequest): Promise<number> {
    const { method, path, url, raw, res } = req;

    // OAuth 2.0 token exchange & refresh
    if (path === "/oauth/v1/token" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const grantType = String(body.grant_type ?? "");
      if (grantType === "authorization_code") {
        const code = String(body.code ?? "");
        if (!code || this.usedAuthCodes.has(code) || (!this.validAuthCodes.has(code) && !code.startsWith("twin-"))) {
          return sendJson(res, 400, { status: "BAD_AUTH_CODE", message: "Invalid or already-used authorization code" });
        }
        this.usedAuthCodes.add(code);
        const { rec, expiresIn } = this.issueTokenPair();
        return sendJson(res, 200, {
          token_type: "bearer",
          access_token: rec.accessToken,
          refresh_token: rec.refreshToken,
          expires_in: expiresIn,
        });
      }
      if (grantType === "refresh_token") {
        const rt = String(body.refresh_token ?? "");
        const prev = this.refreshTokens.get(rt);
        if (!prev) {
          return sendJson(res, 400, { status: "BAD_REFRESH_TOKEN", message: "Refresh token not found" });
        }
        this.refreshTokens.delete(rt);
        prev.revoked = true;
        const { rec, expiresIn } = this.issueTokenPair();
        return sendJson(res, 200, {
          token_type: "bearer",
          access_token: rec.accessToken,
          refresh_token: rec.refreshToken,
          expires_in: expiresIn,
        });
      }
      return sendJson(res, 400, { status: "UNSUPPORTED_GRANT_TYPE", message: `Unsupported grant_type ${grantType}` });
    }

    // OAuth token info
    const tokenInfo = /^\/oauth\/v1\/access-tokens\/(.+)$/.exec(path);
    if (tokenInfo && method === "GET") {
      const tok = decodeURIComponent(tokenInfo[1]!);
      const oauth = this.tokens.get(tok);
      if (oauth && oauth.revoked) return sendJson(res, 401, { status: "error", category: "EXPIRED_AUTHENTICATION" });
      return sendJson(res, 200, {
        token: tok,
        user: `rep@${this.domain}`,
        hub_domain: this.domain,
        scopes: oauth?.scopes ?? [
          "crm.objects.companies.read",
          "crm.objects.contacts.read",
          "crm.objects.deals.read",
          "crm.objects.owners.read",
        ],
        hub_id: this.portalId,
        token_type: "access",
      });
    }

    // What a private-app token may do; it goes in the body. An OAuth token is not one.
    if (path === "/oauth/v2/private-apps/get/access-token-info" && method === "POST") {
      const key = (JSON.parse(raw || "{}") as { tokenKey?: string }).tokenKey;
      if (!key || this.tokens.has(key)) return sendJson(res, 404, { status: "error" });
      const objects = ["companies", "contacts", "deals"].flatMap((o) => [`crm.objects.${o}.read`, `crm.objects.${o}.write`]);
      return sendJson(res, 200, { hubId: this.portalId, scopes: [...objects, "crm.objects.owners.read"] });
    }

    // Require valid bearer for all API calls
    const token = this.checkBearer(req);
    if (!token) {
      return sendJson(res, 401, { status: "error", category: "EXPIRED_AUTHENTICATION", message: "Authentication credentials not found or expired." });
    }

    // Account info
    if (path === "/account-info/v3/details" && method === "GET") {
      return sendJson(res, 200, {
        portalId: this.portalId,
        accountType: "STANDARD",
        timeZone: "US/Pacific",
        companyCurrency: "USD",
        additionalCurrencies: [],
        uiDomain: "app.hubspot.com",
        domain: this.domain,
        portalDomain: this.domain,
        dataHostingLocation: "na1",
      });
    }

    // Token scope introspection (private apps)
    if (path === "/account-info/v3/api-usage/daily/private-apps" && method === "GET") {
      return sendJson(res, 200, { results: [] });
    }

    // A deal changed under the version that holds a write to the portal's own rules.
    const dated = /^\/crm\/objects\/2026-09\/deals\/(\w+)$/.exec(path);
    if (dated && method === "PATCH") {
      const rec = this.portal.objects.deals?.find((r) => r.id === dated[1]);
      if (!rec) return sendJson(res, 404, { status: "error", category: "OBJECT_NOT_FOUND" });
      const { properties = {} } = JSON.parse(raw || "{}") as { properties?: Record<string, string> };
      const refuse = (code: string, name: string) => sendJson(res, 400, { status: "error", category: "VALIDATION_ERROR", message: `Property values were not valid: ${JSON.stringify(properties)}`, errors: [{ code, message: `${name} was not valid`, context: { propertyName: [name] } }] });
      const pipelines = (await (await fakeHubspotFetch(this.portal)("https://api.hubapi.com/crm/v3/pipelines/deals", { method: "GET", headers: { authorization: req.headers.authorization! } })).json() as { results: Array<{ id: string; stages: Array<{ id: string; metadata?: { probability?: string } }> }> }).results;
      const after = { ...rec.properties, ...properties };
      const stage = pipelines.find((p) => p.id === (after.pipeline ?? "default"))?.stages.find((s) => s.id === after.dealstage);
      if (properties.dealstage !== undefined && !stage) return refuse("INVALID_OPTION", "dealstage");
      const lacks = this.requiredAtStage[after.dealstage ?? ""]?.find((name) => !after[name]);
      if (lacks) return refuse("MISSING_CONDITIONAL_REQUIRED_PROPERTY", lacks);
      const [saved] = this.upsert("deals", [{ id: rec.id, properties: { ...properties, ...(properties.dealstage !== undefined ? { hs_deal_stage_probability: stage!.metadata?.probability ?? "0" } : {}) } }]);
      return sendJson(res, 200, saved);
    }

    // Single record GET / PATCH / DELETE
    const one = /^\/crm\/v3\/objects\/(\w+)\/(\w+)$/.exec(path);
    if (one) {
      const [, object, id] = one;
      const list = this.portal.objects[object!] ?? [];
      const idx = list.findIndex((r) => r.id === id);
      if (method === "GET") {
        return idx >= 0
          ? sendJson(res, 200, list[idx])
          : sendJson(res, 404, { status: "error", category: "OBJECT_NOT_FOUND" });
      }
      if (method === "PATCH") {
        if (idx < 0) return sendJson(res, 404, { status: "error", category: "OBJECT_NOT_FOUND" });
        const parsed = JSON.parse(raw || "{}") as { properties?: Record<string, string | null> };
        const [rec] = this.upsert(object!, [{ id: id!, properties: parsed.properties ?? {} }]);
        return sendJson(res, 200, rec);
      }
      if (method === "DELETE") {
        if (idx < 0) return sendJson(res, 404, { status: "error", category: "OBJECT_NOT_FOUND" });
        list.splice(idx, 1);
        res.writeHead(204);
        res.end();
        return 204;
      }
    }

    // Create record
    const create = /^\/crm\/v3\/objects\/(\w+)$/.exec(path);
    if (create && method === "POST") {
      const parsed = JSON.parse(raw || "{}") as { properties?: Record<string, string | null>; associations?: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }> };
      const links = (parsed.associations ?? []).flatMap((a) => a.types.map((t) => ({ to: String(a.to.id), typeId: t.associationTypeId, object: TARGET_OF[t.associationTypeId] })));
      if (links.some((l) => !l.object || !this.portal.objects[l.object]?.some((r) => r.id === l.to))) {
        return sendJson(res, 400, { status: "error", category: "VALIDATION_ERROR", message: "One or more associations are not valid" });
      }
      const [rec] = this.upsert(create[1]!, [{ properties: parsed.properties ?? {} }]);
      for (const l of links) (this.portal.associations[`${create[1]}/${l.object}`] ??= []).push({ from: rec!.id, to: l.to, types: [{ category: "HUBSPOT_DEFINED", typeId: l.typeId, label: null }] });
      return sendJson(res, 201, rec);
    }

    // Create association (v3/v4)
    const assoc = /^\/crm\/v[34]\/objects\/(\w+)\/(\w+)\/associations\/(?:default\/)?(\w+)\/(\w+)$/.exec(path);
    if (assoc && (method === "PUT" || method === "POST")) {
      const [, fromType, fromId, toType, toId] = assoc;
      const key = `${fromType}/${toType}`;
      const list = (this.portal.associations[key] ??= []);
      if (!list.some((a) => a.from === fromId && a.to === toId)) {
        list.push({ from: fromId!, to: toId!, types: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: "Primary" }] });
      }
      return sendJson(res, 200, { fromObjectId: fromId, toObjectId: toId, associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1 }] });
    }

    // Delegate reads (list, search, batch/read, properties, pipelines, owners, associations/batch/read) to fakeHubspotFetch
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const r = await fakeHubspotFetch(this.portal)(`https://api.hubapi.com${path}${url.search}`, {
      method,
      headers,
      ...(raw ? { body: raw } : {}),
    });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
    return r.status;
  }

  state() {
    const objects = Object.fromEntries(
      OBJECT_TYPES.map((o) => [o, (this.portal.objects[o] ?? []).map((r) => ({ id: r.id, properties: r.properties }))]),
    );
    return {
      ...objects,
      portalId: this.portalId,
      domain: this.domain,
      activeOAuthTokens: [...this.tokens.values()].filter((t) => !t.revoked).length,
    };
  }
}
