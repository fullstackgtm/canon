// Clerk & GitHub Digital Twins: Clerk organization/invitation/user APIs + real Svix-signed webhook
// delivery to Canon's `/clerk-webhook`; GitHub OAuth token, user, and issues APIs.
import { createHmac } from "node:crypto";
import { parseRequestBody, sendJson, type ClerkGithubSeed, type ParsedRequest, type TwinClock } from "../types.ts";

export class ClerkGithubTwin {
  clerkApiKey: string | null = null;
  clerkWebhookSecret = "whsec_dHdpbl9jbGVya193ZWJob29rX3NlY3JldA==";
  organizations = new Map<string, { id: string; name: string; slug: string }>();
  users = new Map<string, { id: string; email: string; firstName: string; lastName: string }>();
  invitations: Array<{ id: string; organization_id: string; email_address: string; role: string; status: string }> = [];

  githubUser = { login: "twin-operator", id: 1001, name: "Twin Operator", email: "op@twin.example" };
  githubIssues: Array<{ number: number; repo: string; title: string; body: string; state: "open" | "closed"; labels: string[] }> = [];

  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: ClerkGithubSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: ClerkGithubSeed) {
    this.seq = 0;
    this.clerkApiKey = seed?.clerk?.apiKey ?? null;
    this.clerkWebhookSecret = seed?.clerk?.webhookSecret ?? "whsec_dHdpbl9jbGVya193ZWJob29rX3NlY3JldA==";
    this.organizations.clear();
    this.users.clear();
    this.invitations = [];
    for (const o of seed?.clerk?.organizations ?? []) {
      this.organizations.set(o.id, { id: o.id, name: o.name, slug: o.slug ?? o.id });
    }
    for (const u of seed?.clerk?.users ?? []) {
      this.users.set(u.id, { id: u.id, email: u.email, firstName: u.firstName ?? "Twin", lastName: u.lastName ?? "User" });
    }
    this.githubUser = {
      login: seed?.github?.user?.login ?? "twin-operator",
      id: seed?.github?.user?.id ?? 1001,
      name: seed?.github?.user?.name ?? "Twin Operator",
      email: seed?.github?.user?.email ?? "op@twin.example",
    };
    this.githubIssues = (seed?.github?.issues ?? []).map((i) => ({
      number: i.number,
      repo: i.repo,
      title: i.title,
      body: i.body ?? "",
      state: i.state,
      labels: i.labels ?? [],
    }));
  }

  /** Sign and deliver a Svix-verified Clerk webhook event to Canon's `/clerk-webhook`. */
  async deliverClerkWebhook(opts: {
    url: string;
    type: string;
    data: Record<string, unknown>;
    secret?: string;
    tamperSignature?: boolean;
  }) {
    const secret = opts.secret ?? this.clerkWebhookSecret;
    const rawSecret = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret, "utf8");
    const msgId = `msg_twin_${++this.seq}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const payload = JSON.stringify({ type: opts.type, data: opts.data });
    const sig = createHmac("sha256", rawSecret).update(`${msgId}.${ts}.${payload}`, "utf8").digest("base64");
    const response = await fetch(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": msgId,
        "svix-timestamp": ts,
        "svix-signature": opts.tamperSignature ? "v1,aW52YWxpZA==" : `v1,${sig}`,
      },
      body: payload,
    });
    return { status: response.status, body: await response.text(), msgId };
  }

  handleClerk(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.clerkApiKey && token !== this.clerkApiKey)) {
      return sendJson(res, 401, { errors: [{ code: "authorization_invalid", message: "Unauthorized" }] });
    }
    const body = parseRequestBody(raw, req.contentType);

    const invMatch = /^\/v1\/organizations\/([^/]+)\/invitations$/.exec(path);
    if (invMatch && method === "POST") {
      const orgId = decodeURIComponent(invMatch[1]!);
      const inv = {
        id: `orginv_twin_${++this.seq}`,
        organization_id: orgId,
        email_address: String(body.email_address ?? ""),
        role: String(body.role ?? "org:member"),
        status: "pending",
      };
      this.invitations.push(inv);
      return sendJson(res, 200, inv);
    }

    const orgMatch = /^\/v1\/organizations\/([^/]+)$/.exec(path);
    if (orgMatch && method === "GET") {
      const org = this.organizations.get(decodeURIComponent(orgMatch[1]!));
      return org ? sendJson(res, 200, org) : sendJson(res, 404, { errors: [{ code: "resource_not_found" }] });
    }

    const userMatch = /^\/v1\/users\/([^/]+)$/.exec(path);
    if (userMatch && method === "GET") {
      const u = this.users.get(decodeURIComponent(userMatch[1]!));
      if (!u) return sendJson(res, 404, { errors: [{ code: "resource_not_found" }] });
      return sendJson(res, 200, {
        id: u.id,
        first_name: u.firstName,
        last_name: u.lastName,
        primary_email_address_id: `ema_${u.id}`,
        email_addresses: [{ id: `ema_${u.id}`, email_address: u.email }],
      });
    }

    return sendJson(res, 404, { errors: [{ code: "not_found", message: `Unknown Clerk path ${method} ${path}` }] });
  }

  handleGithub(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const body = parseRequestBody(raw, req.contentType);

    if (path === "/login/oauth/access_token" && method === "POST") {
      return sendJson(res, 200, { access_token: `twin_gh_access_${++this.seq}`, token_type: "bearer", scope: "read:user" });
    }
    if (path === "/user" && method === "GET") {
      if (!req.headers.authorization) return sendJson(res, 401, { message: "Bad credentials" });
      return sendJson(res, 200, this.githubUser);
    }
    const issuesMatch = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(path);
    if (issuesMatch) {
      const repo = issuesMatch[1]!;
      if (method === "GET") {
        return sendJson(res, 200, this.githubIssues.filter((i) => i.repo === repo));
      }
      if (method === "POST") {
        const issue = {
          number: this.githubIssues.length + 1,
          repo,
          title: String(body.title ?? ""),
          body: String(body.body ?? ""),
          state: "open" as const,
          labels: Array.isArray(body.labels) ? body.labels.map(String) : [],
          created_at: this.clock.nowIso(),
        };
        this.githubIssues.push(issue);
        return sendJson(res, 201, issue);
      }
    }
    return sendJson(res, 404, { message: `Unknown GitHub path ${method} ${path}` });
  }

  state() {
    return {
      clerk: {
        organizations: [...this.organizations.values()],
        users: [...this.users.values()],
        invitations: this.invitations,
      },
      github: { user: this.githubUser, issues: this.githubIssues },
    };
  }
}
