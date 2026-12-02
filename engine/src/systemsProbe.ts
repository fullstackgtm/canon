/**
 * Which CRM a company runs, read from public infrastructure: its Salesforce sign-in
 * address (My Domain) and its DNS (SPF includes, DKIM selectors, CNAMEs to vendor hosts).
 *
 * Read-only and free: only DNS-over-HTTPS lookups and unauthenticated GETs of public
 * sign-in pages. Uses `fetch` alone (no Node imports), so default-runtime Convex code can
 * import it.
 *
 * Every positive finding carries the exact record or URL that supports it. A Salesforce
 * My Domain host that does not exist returns NXDOMAIN, so a resolving guess is a real
 * org; the risk is that it belongs to a different company with the same slug. A portal
 * hit is therefore "likely" on its own, and its org ID stays on the portal signal unless
 * the portal's SSO redirect lands on the company's own domain.
 */

type FetchImpl = typeof fetch;

export type SystemsVendor = "salesforce" | "hubspot";
export type SystemsSignalKind =
  | "salesforce_my_domain"
  | "salesforce_spf"
  | "salesforce_dkim"
  | "pardot_spf"
  | "marketing_cloud_spf"
  | "hubspot_spf"
  | "hubspot_dkim"
  | "hubspot_site_cname";

export type SystemsSignal = {
  vendor: SystemsVendor;
  kind: SystemsSignalKind;
  /** The DNS name or URL that was read. */
  source: string;
  /** The record value or response detail, verbatim. */
  quote: string;
  /** Salesforce org ID seen on this portal; it may belong to another company with the same slug. */
  orgId?: string;
  /** The portal redirected to the company's own domain, which ties the org to the company. */
  ssoToOwnDomain?: boolean;
};

/** "unknown": nothing found, but a lookup failed, so absence is not shown. */
export type SystemsVerdict = "confirmed" | "likely" | "none" | "unknown";

export type SystemsProbeResult = {
  domain: string;
  /** `orgId` only when the portal is tied to the company (SSO to its own domain). */
  salesforce: { verdict: SystemsVerdict; orgId?: string; signals: SystemsSignal[] };
  hubspot: { verdict: SystemsVerdict; portalId?: string; signals: SystemsSignal[] };
  /** Lookups that failed (network, timeout, DNS server failure). */
  errors: string[];
};

const DOH = "https://cloudflare-dns.com/dns-query";
const TYPE = { A: 1, CNAME: 5, TXT: 16 } as const;
const DNS_NOERROR = 0;
const DNS_NXDOMAIN = 3;

type DnsAnswer = { name: string; type: number; data: string };

/**
 * One DNS-over-HTTPS query, with a deadline covering the body too. Returns null for
 * NXDOMAIN or an empty answer; throws on any other DNS status (SERVFAIL, REFUSED) so a
 * failed lookup is never read as "no record".
 */
export async function dohQuery(
  name: string,
  type: keyof typeof TYPE,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 5000,
): Promise<DnsAnswer[] | null> {
  const url = `${DOH}?name=${encodeURIComponent(name)}&type=${type}`;
  const res = await fetchImpl(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`DoH ${type} ${name}: HTTP ${res.status}`);
  const body = (await res.json()) as { Status?: number; Answer?: DnsAnswer[] };
  if (body.Status === DNS_NXDOMAIN) return null;
  if (body.Status !== DNS_NOERROR) throw new Error(`DoH ${type} ${name}: DNS status ${body.Status}`);
  return body.Answer?.length ? body.Answer : null;
}

/** Bare registrable-ish host: lowercased, no scheme, path, port or leading www. */
export function normalizeDomain(input: string): string | null {
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#:]/)[0]
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/** `host` is `base` or a dot-delimited subdomain of it (so `otherhubspotemail.net` is not). */
export function isUnder(host: string, base: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === base || h.endsWith(`.${base}`);
}

const LEGAL_SUFFIX = /\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|sa|ag|bv|group|holdings)\b\.?/g;

/**
 * My Domain slugs to try, most likely first, at most four. The domain's first label is
 * the strongest guess (acme.com -> acme); the company name adds the joined form
 * ("Acme Widgets" -> acmewidgets) and the hyphenless label.
 */
export function salesforceSlugCandidates(domain: string, companyName?: string): string[] {
  const label = domain.split(".")[0];
  const out = [label, label.replace(/-/g, "")];
  if (companyName) {
    const words = companyName
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(LEGAL_SUFFIX, " ")
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    if (words.length) out.push(words.join(""), words.join("-"));
  }
  return [...new Set(out)].filter((s) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(s) && !s.endsWith("-")).slice(0, 4);
}

/**
 * Read Salesforce, Pardot, Marketing Cloud and HubSpot from one SPF record. Only an exact
 * `v=spf1` record counts, and only pass-qualified `include:` mechanisms (bare or `+`):
 * `-include:` or `~include:` does not authorize the vendor.
 */
export function spfSignals(domain: string, txt: string): SystemsSignal[] {
  const record = txt.replace(/"\s*"/g, "").replace(/^"|"$/g, "").trim();
  const tokens = record.split(/\s+/);
  if (tokens[0]?.toLowerCase() !== "v=spf1") return [];
  const out: SystemsSignal[] = [];
  for (const token of tokens.slice(1)) {
    const m = token.match(/^\+?include:([^\s]+)$/i);
    if (!m) continue;
    const host = m[1].toLowerCase();
    const add = (vendor: SystemsVendor, kind: SystemsSignalKind) =>
      out.push({ vendor, kind, source: domain, quote: token });
    if (isUnder(host, "salesforce.com")) add("salesforce", "salesforce_spf");
    else if (isUnder(host, "pardot.com")) add("salesforce", "pardot_spf");
    else if (isUnder(host, "exacttarget.com")) add("salesforce", "marketing_cloud_spf");
    else if (isUnder(host, "hubspotemail.net")) add("hubspot", "hubspot_spf");
  }
  return out;
}

/** HubSpot's portal ID, when an SPF include or DKIM selector names it. */
export function hubspotPortalId(signals: readonly SystemsSignal[]): string | undefined {
  for (const s of signals) {
    const m =
      s.quote.match(/^\+?include:(\d+)\.spf\d*\.hubspotemail\.net$/i) ?? s.source.match(/^hs\d-(\d+)\._domainkey\./i);
    if (m) return m[1];
  }
  return undefined;
}

/** Salesforce org ID (00D...) from a sign-in redirect, when present. */
export function salesforceOrgId(text: string): string | undefined {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // keep the raw text
  }
  return decoded.match(/[?&]so=(00D[A-Za-z0-9]{12,15})/)?.[1];
}

/** Real redirects; 304 Not Modified and 300 Multiple Choices are not. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Whether a portal response is an SSO redirect onto the company's own domain. Only a
 * redirect status counts, `Location` resolves against the portal URL (so a relative `acme.com/login` stays
 * on Salesforce), and the target must be HTTPS on the domain or a subdomain of it.
 */
export function redirectsToOwnDomain(status: number, location: string, portalUrl: string, domain: string): boolean {
  if (!REDIRECT_STATUSES.has(status) || !location) return false;
  let target: URL;
  try {
    target = new URL(location, portalUrl);
  } catch {
    return false;
  }
  return target.protocol === "https:" && isUnder(target.hostname, domain);
}

async function cnameTarget(name: string, fetchImpl: FetchImpl): Promise<string | null> {
  const answers = await dohQuery(name, "CNAME", fetchImpl);
  const c = answers?.find((a) => a.type === TYPE.CNAME);
  return c ? c.data.replace(/\.$/, "").toLowerCase() : null;
}

function verdict(signals: readonly SystemsSignal[], confirmed: boolean, failed: boolean): SystemsVerdict {
  if (confirmed) return "confirmed";
  if (signals.length) return "likely";
  return failed ? "unknown" : "none";
}

/** Drop repeated evidence (the same include listed twice), so thresholds count distinct findings. */
function distinct(signals: readonly SystemsSignal[]): SystemsSignal[] {
  const seen = new Set<string>();
  return signals.filter((s) => {
    // `+include:x` and `include:x` are the same mechanism.
    const key = `${s.kind}|${s.source}|${s.quote.toLowerCase().replace(/^\+/, "").replace(/\.$/, "")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Probe one company. `companyName` widens the Salesforce slug guesses. */
export async function probeSystems(
  input: { domain: string; companyName?: string },
  opts: { fetchImpl?: FetchImpl; portalTimeoutMs?: number } = {},
): Promise<SystemsProbeResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const domain = normalizeDomain(input.domain);
  if (!domain) throw new Error(`Not a domain: ${input.domain}`);
  const signals: SystemsSignal[] = [];
  const errors: string[] = [];
  /** Which vendors a failed lookup could have found; only those become "unknown". */
  const failed = new Set<SystemsVendor>();
  const fail = (vendors: readonly SystemsVendor[], message: string) => {
    errors.push(message);
    for (const v of vendors) failed.add(v);
  };

  const guard = async (label: string, vendors: readonly SystemsVendor[], run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      fail(vendors, `${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const tasks: Array<Promise<void>> = [];

  tasks.push(
    guard("spf", ["salesforce", "hubspot"], async () => {
      const txt = await dohQuery(domain, "TXT", fetchImpl);
      for (const a of txt ?? []) if (a.type === TYPE.TXT) signals.push(...spfSignals(domain, a.data));
    }),
  );

  for (const sel of ["sf1", "sf2"]) {
    const name = `${sel}._domainkey.${domain}`;
    tasks.push(
      guard(name, ["salesforce"], async () => {
        const t = await cnameTarget(name, fetchImpl);
        if (t && (isUnder(t, "salesforce.com") || isUnder(t, "force.com")))
          signals.push({ vendor: "salesforce", kind: "salesforce_dkim", source: name, quote: t });
      }),
    );
  }
  for (const sel of ["hs1", "hs2"]) {
    const name = `${sel}._domainkey.${domain}`;
    tasks.push(
      guard(name, ["hubspot"], async () => {
        const t = await cnameTarget(name, fetchImpl);
        if (t && isUnder(t, "hubspotemail.net"))
          signals.push({ vendor: "hubspot", kind: "hubspot_dkim", source: name, quote: t });
      }),
    );
  }
  for (const sub of ["www", "info", "go", "blog", "offers", "learn"]) {
    const name = `${sub}.${domain}`;
    tasks.push(
      guard(name, ["hubspot"], async () => {
        const t = await cnameTarget(name, fetchImpl);
        if (t && ["hubspot.net", "hs-sites.com", "hubspot.com"].some((b) => isUnder(t, b)))
          signals.push({ vendor: "hubspot", kind: "hubspot_site_cname", source: name, quote: t });
      }),
    );
  }

  tasks.push(
    guard("my-domain", ["salesforce"], async () => {
      // Try every candidate: an untied first hit must not hide a later slug that is tied.
      for (const slug of salesforceSlugCandidates(domain, input.companyName)) {
        const host = `${slug}.my.salesforce.com`;
        try {
          if (!(await dohQuery(host, "A", fetchImpl))) continue;
        } catch (e) {
          // Record and keep scanning: a later slug may still be the company's own.
          fail(["salesforce"], `${host}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        const url = `https://${host}/`;
        const signal: SystemsSignal = { vendor: "salesforce", kind: "salesforce_my_domain", source: url, quote: "resolves" };
        try {
          const res = await fetchImpl(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(opts.portalTimeoutMs ?? 8000),
          });
          const location = res.headers.get("location") ?? "";
          signal.quote = location ? `${res.status} -> ${location.slice(0, 300)}` : `${res.status}`;
          if (res.status >= 400) fail(["salesforce"], `${url}: HTTP ${res.status}`);
          const orgId = salesforceOrgId(location);
          if (orgId) signal.orgId = orgId;
          if (redirectsToOwnDomain(res.status, location, url, domain)) signal.ssoToOwnDomain = true;
        } catch (e) {
          fail(["salesforce"], `${url}: ${e instanceof Error ? e.message : String(e)}`);
        }
        signals.push(signal);
        if (signal.ssoToOwnDomain) break;
      }
    }),
  );

  await Promise.all(tasks);

  const sf = distinct(signals.filter((s) => s.vendor === "salesforce"));
  const hs = distinct(signals.filter((s) => s.vendor === "hubspot"));
  const portals = sf.filter((s) => s.kind === "salesforce_my_domain");
  const tiedPortal = portals.find((s) => s.ssoToOwnDomain === true);
  const sfDns = sf.filter((s) => s.kind !== "salesforce_my_domain");
  const portalId = hubspotPortalId(hs);
  return {
    domain,
    salesforce: {
      // DNS that authorizes Salesforce is the company's own; a portal counts only beside it or when tied.
      verdict: verdict(
        sf,
        (sfDns.length > 0 && (sfDns.length > 1 || portals.length > 0)) || !!tiedPortal,
        failed.has("salesforce"),
      ),
      ...(tiedPortal?.orgId ? { orgId: tiedPortal.orgId } : {}),
      signals: sf,
    },
    hubspot: {
      verdict: verdict(hs, hs.length > 1, failed.has("hubspot")),
      ...(portalId ? { portalId } : {}),
      signals: hs,
    },
    errors,
  };
}
