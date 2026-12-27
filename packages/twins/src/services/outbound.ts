// Outbound Email & Sequencer Digital Twins: Postmark (outbound send + inbound BCC webhook delivery),
// Resend (transactional email), Instantly v2, Smartlead v1, EmailBison, and Explee hot-leads feed.
import { parseRequestBody, sendJson, type OutboundSeed, type ParsedRequest, type TwinClock } from "../types.ts";

const calendarOf = (attachments: unknown): string | undefined => {
  const file = (Array.isArray(attachments) ? attachments : []).find((a) => String(a?.ContentType).startsWith("text/calendar"));
  return file && Buffer.from(String(file.Content), "base64").toString("utf8");
};

type SentMail = {
  id: string;
  from: string;
  to: string;
  subject: string;
  textBody?: string;
  htmlBody?: string;
  /** The calendar part of it, as text. */
  calendar?: string;
  sentAt: number;
};

type SequencerLead = {
  id: number;
  campaignId: string;
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  raw: Record<string, unknown>;
};

export class OutboundTwin {
  postmarkToken: string | null = null;
  postmarkSent: SentMail[] = [];

  resendKey: string | null = null;
  resendSent: SentMail[] = [];

  instantlyKey: string | null = null;
  instantlyCampaigns: Array<{ id: string; name: string; status: number }> = [];
  instantlyLeads: SequencerLead[] = [];

  smartleadKey: string | null = null;
  smartleadCampaigns: Array<{ id: string; name: string; status: string }> = [];
  smartleadLeads: SequencerLead[] = [];

  emailbisonKey: string | null = null;
  emailbisonCampaigns: Array<{ id: number; name: string; status: string }> = [];
  emailbisonLeads: SequencerLead[] = [];

  expleeKey: string | null = null;
  expleeProjects: Array<{ id: number; domain: string }> = [];
  expleeHotLeads: Array<{
    person_id: string;
    campaign_id: number;
    name: string | null;
    email: string;
    job_title: string | null;
    company_name: string | null;
    company_domain: string | null;
    linkedin_url: string | null;
    country: string | null;
    phone: string | null;
    why_hot: string;
    became_hot_at: string;
  }> = [];

  private seq = 0;
  private clock: TwinClock;

  constructor(clock: TwinClock, seed?: OutboundSeed) {
    this.clock = clock;
    this.reset(seed);
  }

  reset(seed?: OutboundSeed) {
    this.seq = 0;
    this.postmarkToken = seed?.postmark?.token ?? null;
    this.postmarkSent = [];

    this.resendKey = seed?.resend?.apiKey ?? null;
    this.resendSent = [];

    this.instantlyKey = seed?.instantly?.apiKey ?? null;
    this.instantlyCampaigns = (seed?.instantly?.campaigns ?? [{ id: "camp-twin-1", name: "Twin Outbound Q1", status: 1 }]).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status ?? 1,
    }));
    this.instantlyLeads = (seed?.instantly?.leads ?? []).map((l) => ({
      id: ++this.seq,
      campaignId: l.campaignId,
      email: l.email.toLowerCase(),
      firstName: l.firstName,
      lastName: l.lastName,
      raw: l,
    }));

    this.smartleadKey = seed?.smartlead?.apiKey ?? null;
    this.smartleadCampaigns = (seed?.smartlead?.campaigns ?? [{ id: "101", name: "Twin Smartlead Campaign", status: "ACTIVE" }]).map((c) => ({
      id: String(c.id),
      name: c.name,
      status: c.status ?? "ACTIVE",
    }));
    this.smartleadLeads = (seed?.smartlead?.leads ?? []).map((l) => ({
      id: ++this.seq,
      campaignId: l.campaignId,
      email: l.email.toLowerCase(),
      raw: l,
    }));

    this.emailbisonKey = seed?.emailbison?.apiKey ?? null;
    this.emailbisonCampaigns = (seed?.emailbison?.campaigns ?? [{ id: 201, name: "Twin EmailBison Campaign", status: "active" }]).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status ?? "active",
    }));
    this.emailbisonLeads = [];

    this.expleeKey = seed?.explee?.apiKey ?? null;
    this.expleeProjects = seed?.explee?.projects ?? [{ id: 1, domain: "twin.example" }];
    this.expleeHotLeads = [];
    for (const l of seed?.explee?.hotLeads ?? []) this.addExpleeHotLead(l);
  }

  addExpleeHotLead(l: NonNullable<NonNullable<OutboundSeed["explee"]>["hotLeads"]>[number]) {
    const rec = {
      person_id: l.personId,
      campaign_id: l.campaignId,
      name: l.name ?? null,
      email: l.email,
      job_title: l.jobTitle ?? null,
      company_name: l.companyName ?? null,
      company_domain: l.companyDomain ?? null,
      linkedin_url: l.linkedinUrl ?? null,
      country: l.country ?? null,
      phone: l.phone ?? null,
      why_hot: l.whyHot,
      became_hot_at: l.becameHotAt ?? this.clock.nowIso(),
    };
    this.expleeHotLeads.unshift(rec);
    return rec;
  }

  /** Deliver a Postmark inbound BCC webhook payload to Canon's `/email-log/postmark`. */
  async deliverPostmarkInbound(opts: {
    url: string;
    secret: string;
    from: string;
    to: string;
    bcc: string;
    subject: string;
    textBody: string;
    messageId?: string;
  }) {
    const id = opts.messageId ?? `pm-in-${++this.seq}@twin.example`;
    const response = await fetch(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.secret}` },
      body: JSON.stringify({
        FromFull: { Email: opts.from, Name: opts.from.split("@")[0] },
        ToFull: [{ Email: opts.to, Name: opts.to.split("@")[0] }],
        BccFull: [{ Email: opts.bcc }],
        OriginalRecipient: opts.bcc,
        Subject: opts.subject,
        TextBody: opts.textBody,
        MessageID: id,
        Date: new Date(this.clock.now()).toUTCString(),
      }),
    });
    return { status: response.status, body: await response.text(), messageId: id };
  }

  handlePostmark(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const token = typeof req.headers["x-postmark-server-token"] === "string" ? req.headers["x-postmark-server-token"] : "";
    if (!token || (this.postmarkToken && token !== this.postmarkToken)) {
      return sendJson(res, 401, { ErrorCode: 10, Message: "Bad or missing Server API token." });
    }
    if (path === "/email" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const id = `pm_twin_${++this.seq}`;
      this.postmarkSent.push({
        id,
        from: String(body.From ?? ""),
        to: String(body.To ?? ""),
        subject: String(body.Subject ?? ""),
        textBody: typeof body.TextBody === "string" ? body.TextBody : undefined,
        htmlBody: typeof body.HtmlBody === "string" ? body.HtmlBody : undefined,
        calendar: calendarOf(body.Attachments),
        sentAt: this.clock.now(),
      });
      return sendJson(res, 200, { To: body.To, SubmittedAt: this.clock.nowIso(), MessageID: id, ErrorCode: 0, Message: "OK" });
    }
    return sendJson(res, 404, { ErrorCode: 404, Message: `Unknown Postmark path ${path}` });
  }

  handleResend(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.resendKey && token !== this.resendKey)) return sendJson(res, 401, { message: "Unauthorized" });
    if (path === "/emails" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const id = `re_twin_${++this.seq}`;
      const to = Array.isArray(body.to) ? body.to.join(",") : String(body.to ?? "");
      this.resendSent.push({
        id,
        from: String(body.from ?? ""),
        to,
        subject: String(body.subject ?? ""),
        htmlBody: typeof body.html === "string" ? body.html : undefined,
        textBody: typeof body.text === "string" ? body.text : undefined,
        sentAt: this.clock.now(),
      });
      return sendJson(res, 200, { id });
    }
    return sendJson(res, 404, { message: `Unknown Resend path ${path}` });
  }

  handleInstantly(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.instantlyKey && token !== this.instantlyKey)) return sendJson(res, 401, { error: "Unauthorized" });

    if (path === "/api/v2/campaigns" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      return sendJson(res, 200, { items: this.instantlyCampaigns.slice(0, limit), next_starting_after: null });
    }
    if (path === "/api/v2/leads/add" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const campaignId = String(body.campaign_id ?? "");
      const skip = body.skip_if_in_campaign !== false;
      const incoming = Array.isArray(body.leads) ? (body.leads as Array<Record<string, unknown>>) : [];
      const created: Array<{ email: string }> = [];
      for (const l of incoming) {
        const email = String(l.email ?? "").trim().toLowerCase();
        if (!email) continue;
        const dup = this.instantlyLeads.some((x) => x.campaignId === campaignId && x.email === email);
        if (dup && skip) continue;
        this.instantlyLeads.push({
          id: ++this.seq,
          campaignId,
          email,
          firstName: typeof l.first_name === "string" ? l.first_name : undefined,
          lastName: typeof l.last_name === "string" ? l.last_name : undefined,
          company: typeof l.company_name === "string" ? l.company_name : undefined,
          raw: l,
        });
        created.push({ email });
      }
      return sendJson(res, 200, { leads_uploaded: created.length, created_leads: created });
    }
    if (path === "/api/v2/leads" && method === "GET") {
      const campaignId = url.searchParams.get("campaign_id");
      return sendJson(res, 200, { items: this.instantlyLeads.filter((l) => !campaignId || l.campaignId === campaignId) });
    }
    return sendJson(res, 404, { error: `Unknown Instantly path ${method} ${path}` });
  }

  handleSmartlead(req: ParsedRequest): number {
    const { method, path, url, raw, res } = req;
    const key = url.searchParams.get("api_key") ?? "";
    if (!key || (this.smartleadKey && key !== this.smartleadKey)) return sendJson(res, 401, { error: "Invalid API key" });

    if ((path === "/api/v1/campaigns/" || path === "/api/v1/campaigns") && method === "GET") {
      return sendJson(res, 200, this.smartleadCampaigns);
    }
    const addMatch = /^\/api\/v1\/campaigns\/([^/]+)\/leads$/.exec(path);
    if (addMatch && method === "POST") {
      const campaignId = decodeURIComponent(addMatch[1]!);
      const body = parseRequestBody(raw, req.contentType);
      const list = Array.isArray(body.lead_list) ? (body.lead_list as Array<Record<string, unknown>>) : [];
      const skipped: string[] = [];
      let added = 0;
      for (const l of list) {
        const email = String(l.email ?? "").trim().toLowerCase();
        if (!email) continue;
        if (this.smartleadLeads.some((x) => x.campaignId === campaignId && x.email === email)) {
          skipped.push(email);
          continue;
        }
        this.smartleadLeads.push({ id: ++this.seq, campaignId, email, raw: l });
        added += 1;
      }
      return sendJson(res, 200, { ok: true, added_count: added, skipped_leads: skipped });
    }
    return sendJson(res, 404, { error: `Unknown Smartlead path ${method} ${path}` });
  }

  handleEmailBison(req: ParsedRequest): number {
    const { method, path, raw, res } = req;
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || (this.emailbisonKey && token !== this.emailbisonKey)) return sendJson(res, 401, { message: "Unauthenticated." });

    if (path === "/api/users" && method === "GET") {
      return sendJson(res, 200, { data: { id: 1, name: "Twin User", email: "rep@twin.example" } });
    }
    if (path === "/api/campaigns" && method === "GET") {
      return sendJson(res, 200, { data: this.emailbisonCampaigns, meta: { next_cursor: null } });
    }
    if (path === "/api/leads/create-or-update/multiple" && method === "POST") {
      const body = parseRequestBody(raw, req.contentType);
      const leads = Array.isArray(body.leads) ? (body.leads as Array<Record<string, unknown>>) : [];
      const saved = leads.map((l) => {
        const email = String(l.email ?? "").trim().toLowerCase();
        let existing = this.emailbisonLeads.find((x) => x.email === email);
        if (!existing) {
          existing = { id: ++this.seq, campaignId: "", email, firstName: String(l.first_name ?? ""), raw: l };
          this.emailbisonLeads.push(existing);
        }
        return { id: existing.id, email: existing.email };
      });
      return sendJson(res, 200, { data: saved });
    }
    const attach = /^\/api\/campaigns\/([^/]+)\/leads\/attach-leads$/.exec(path);
    if (attach && method === "POST") {
      const campaignId = decodeURIComponent(attach[1]!);
      const body = parseRequestBody(raw, req.contentType);
      const ids = Array.isArray(body.lead_ids) ? body.lead_ids.map(Number) : [];
      for (const l of this.emailbisonLeads) {
        if (ids.includes(l.id)) l.campaignId = campaignId;
      }
      return sendJson(res, 200, { data: { attached: ids.length } });
    }
    return sendJson(res, 404, { message: `Unknown EmailBison path ${method} ${path}` });
  }

  handleExplee(req: ParsedRequest): number {
    const { method, path, url, res } = req;
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    if (!key || (this.expleeKey && key !== this.expleeKey)) return sendJson(res, 401, { error: "unauthorized" });

    if (path === "/public/api/v1/autogtm/projects" && method === "GET") {
      return sendJson(res, 200, { projects: this.expleeProjects });
    }
    if (path === "/public/api/v1/autogtm/hot-leads" && method === "GET") {
      const since = url.searchParams.get("since");
      const sinceMs = since ? Date.parse(since) : 0;
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 200);
      const filtered = this.expleeHotLeads.filter((l) => !sinceMs || Date.parse(l.became_hot_at) >= sinceMs);
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + limit < filtered.length;
      return sendJson(res, 200, { leads: page, has_more: hasMore, next_offset: hasMore ? offset + limit : null });
    }
    return sendJson(res, 404, { error: `Unknown Explee path ${method} ${path}` });
  }

  state() {
    return {
      postmark: { sent: this.postmarkSent },
      resend: { sent: this.resendSent },
      instantly: { campaigns: this.instantlyCampaigns, leads: this.instantlyLeads },
      smartlead: { campaigns: this.smartleadCampaigns, leads: this.smartleadLeads },
      emailbison: { campaigns: this.emailbisonCampaigns, leads: this.emailbisonLeads },
      explee: { projects: this.expleeProjects, hotLeads: this.expleeHotLeads },
    };
  }
}
