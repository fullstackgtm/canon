// Salesforce Digital Twin: proxies full REST/SOQL/Bulk 2.0/CDC operations through packages/sf-sim
// while adding stateful OAuth 2.0 (authorization_code + PKCE, refresh_token, client_credentials) and
// /services/oauth2/userinfo so Canon's full Salesforce connect + sync flows run locally with zero mocks.
import { createHash } from "node:crypto";
import { startSfSim, type SfSim } from "../../../sf-sim/src/index.ts";
import { parseRequestBody, sendJson, type ParsedRequest, type SalesforceSeed, type TwinClock } from "../types.ts";

type SfOAuthRecord = {
  accessToken: string;
  refreshToken: string;
  revoked: boolean;
};

export class SalesforceTwin {
  private sim: SfSim | null = null;
  private seed: SalesforceSeed = {};
  domain = "https://twin.my.salesforce.com";
  clientId = "sf_twin_client_id";
  clientSecret = "sf_twin_client_secret";
  validAuthCodes = new Map<string, { codeChallenge?: string }>();
  usedAuthCodes = new Set<string>();
  oauthTokens = new Map<string, SfOAuthRecord>();
  refreshTokens = new Map<string, SfOAuthRecord>();
  private tokenSeq = 0;
  /** The org's clock. A test that keeps its own time sets it. */
  now: () => number = Date.now;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: SalesforceSeed) {
    this.clock = clock;
    this.seed = seed ?? {};
    this.initMeta(seed);
  }

  private initMeta(seed?: SalesforceSeed) {
    this.domain = (seed?.domain ?? "https://twin.my.salesforce.com").replace(/\/$/, "");
    this.clientId = seed?.clientId ?? "sf_twin_client_id";
    this.clientSecret = seed?.clientSecret ?? "sf_twin_client_secret";
    this.validAuthCodes.clear();
    this.usedAuthCodes.clear();
    this.oauthTokens.clear();
    this.refreshTokens.clear();
    this.tokenSeq = 0;
    for (const code of seed?.validAuthCodes ?? ["twin-sf-auth-code"]) {
      this.validAuthCodes.set(code, {});
    }
  }

  async ensureSim(): Promise<SfSim> {
    if (!this.sim) {
      this.sim = await startSfSim({
        seed: this.seed.seed ?? 7,
        accounts: this.seed.accounts ?? 6,
        contacts: this.seed.contacts ?? 10,
        leads: this.seed.leads ?? 4,
        opportunities: this.seed.opportunities ?? 6,
        users: this.seed.users ?? 3,
        customRecords: 0,
        userEmails: this.seed.userEmails,
        organizationId: this.seed.organizationId,
        clock: () => this.now(),
        port: 0,
      });
    }
    return this.sim;
  }

  async reset(seed?: SalesforceSeed) {
    if (this.sim) {
      await this.sim.stop();
      this.sim = null;
    }
    this.seed = seed ?? {};
    this.initMeta(seed);
    if (seed) await this.ensureSim();
  }

  async stop() {
    if (this.sim) {
      await this.sim.stop();
      this.sim = null;
    }
  }

  async edit(object: string, id: string, fields: Record<string, unknown>) {
    const sim = await this.ensureSim();
    return sim.edit(object, id, fields);
  }

  async make(object: string, fields: Record<string, unknown>) {
    return (await this.ensureSim()).make(object, fields);
  }

  async allow(object: string, allowed: boolean) {
    (await this.ensureSim()).allow(object, allowed);
  }

  async expireToken() {
    const sim = await this.ensureSim();
    sim.expireToken();
    for (const t of this.oauthTokens.values()) t.revoked = true;
  }

  private issueToken(sim: SfSim, includeRefresh: boolean) {
    this.tokenSeq += 1;
    const accessToken = sim.token;
    const refreshToken = includeRefresh ? `twin-sf-refresh-${this.tokenSeq}` : "";
    const rec: SfOAuthRecord = { accessToken, refreshToken, revoked: false };
    this.oauthTokens.set(accessToken, rec);
    if (refreshToken) this.refreshTokens.set(refreshToken, rec);
    return rec;
  }

  async handle(req: ParsedRequest): Promise<number> {
    const { method, path, url, raw, res } = req;
    const sim = await this.ensureSim();

    if (path === "/services/oauth2/token" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const grantType = String(body.grant_type ?? "");
      if (grantType === "client_credentials") {
        const cid = String(body.client_id ?? "");
        const csec = String(body.client_secret ?? "");
        if (!cid || !csec || (cid !== this.clientId && !cid.startsWith("twin_")) || (csec !== this.clientSecret && !csec.startsWith("twin_"))) {
          return sendJson(res, 400, { error: "invalid_client_id", error_description: "client identifier invalid" });
        }
        const tok = this.issueToken(sim, false);
        return sendJson(res, 200, {
          access_token: tok.accessToken,
          instance_url: this.domain,
          id: `${this.domain}/services/oauth2/userinfo`,
          token_type: "Bearer",
          issued_at: String(this.clock.now()),
        });
      }
      if (grantType === "authorization_code") {
        const code = String(body.code ?? "");
        const verifier = String(body.code_verifier ?? "");
        if (!code || this.usedAuthCodes.has(code) || (!this.validAuthCodes.has(code) && !code.startsWith("twin-"))) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "expired authorization code" });
        }
        const expectedChallenge = this.validAuthCodes.get(code)?.codeChallenge;
        if (expectedChallenge && verifier) {
          const actual = createHash("sha256").update(verifier).digest("base64url");
          if (actual !== expectedChallenge) {
            return sendJson(res, 400, { error: "invalid_grant", error_description: "invalid code verifier" });
          }
        }
        this.usedAuthCodes.add(code);
        const tok = this.issueToken(sim, true);
        return sendJson(res, 200, {
          access_token: tok.accessToken,
          refresh_token: tok.refreshToken,
          instance_url: this.domain,
          id: `${this.domain}/services/oauth2/userinfo`,
          token_type: "Bearer",
          scope: "api refresh_token",
          issued_at: String(this.clock.now()),
        });
      }
      if (grantType === "refresh_token") {
        const rt = String(body.refresh_token ?? "");
        if (!this.refreshTokens.has(rt) && rt !== sim.refreshToken) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "expired access/refresh token" });
        }
        // Ask sf-sim to mint a fresh valid token if expired
        const r = await fetch(`${sim.baseUrl}/services/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: sim.refreshToken }).toString(),
        });
        const data = (await r.json()) as { access_token: string };
        this.oauthTokens.set(data.access_token, { accessToken: data.access_token, refreshToken: rt, revoked: false });
        return sendJson(res, 200, {
          access_token: data.access_token,
          instance_url: this.domain,
          id: `${this.domain}/services/oauth2/userinfo`,
          token_type: "Bearer",
          issued_at: String(this.clock.now()),
        });
      }
      return sendJson(res, 400, { error: "unsupported_grant_type", error_description: `Unsupported grant ${grantType}` });
    }

    if (path === "/services/oauth2/userinfo" && method === "GET") {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith("Bearer ")) {
        return sendJson(res, 401, [{ errorCode: "INVALID_SESSION_ID", message: "Session expired or invalid" }]);
      }
      return sendJson(res, 200, {
        organization_id: sim.records("Organization")[0]!.Id,
        username: "admin@twin.my.salesforce.com",
        email: "admin@twin.example",
        name: "Twin Admin",
      });
    }

    // Forward all REST, SOQL, Bulk 2.0, and CDC calls to sf-sim
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host" && k.toLowerCase() !== "content-length") {
        headers[k] = v;
      }
    }
    const upstream = await fetch(`${sim.baseUrl}${path}${url.search}`, {
      method,
      headers,
      ...(raw && method !== "GET" && method !== "HEAD" ? { body: raw } : {}),
    });
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of upstream.headers.entries()) {
      if (k.toLowerCase() !== "transfer-encoding" && k.toLowerCase() !== "content-encoding") outHeaders[k] = v;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, outHeaders);
    res.end(buf);
    return upstream.status;
  }

  state() {
    if (!this.sim) return { started: false, domain: this.domain, accounts: [], contacts: [], leads: [], opportunities: [], tasks: [], events: [], users: [], writeCount: 0 };
    return {
      started: true,
      domain: this.domain,
      accounts: this.sim.records("Account"),
      contacts: this.sim.records("Contact"),
      leads: this.sim.records("Lead"),
      opportunities: this.sim.records("Opportunity"),
      tasks: this.sim.records("Task"),
      events: this.sim.records("Event"),
      users: this.sim.records("User"),
      writeCount: this.sim.writeCount(),
      cdcCount: this.sim.cdcEvents().length,
    };
  }
}
