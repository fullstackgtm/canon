// GENERATED from convex/lib/objects/companySite.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/** Which website a company's domain is, for matching companies (duplicates.ts, inboundMatch.ts). Pure and Node-free. */
import { bareDomain } from "../portable/domain.ts";
import { DOMAIN_ENDINGS } from "./domainEndings.generated.ts";
import { SHARED_SITES } from "./sharedSites.ts";

export type CompanySite = {
  /** The bare host: us.acme.co.uk. */
  host: string;
  /** The part that was registered: acme.co.uk. */
  root: string;
  /** The registered name without its ending: acme. */
  label: string;
  /** Many companies keep pages on this site, so being on it says nothing about who a company is. */
  shared: boolean;
  /** Whether the host is one company's: always off a shared site, and on one that gives each its own (acme.myshopify.com). */
  own: boolean;
};

/** Endings sold by a company, which the official list keeps apart: acme.uk.com belongs to acme. */
const SOLD_ENDINGS = "ae.org africa.com br.com cn.com co.com de.com eu.com gb.net hu.net in.net jp.net jpn.com mex.com ru.com sa.com se.net uk.com uk.net us.com us.org za.com".split(" ");
/** And in any country: acme.co.nl, acme.com.ru. */
const COUNTRY_ENDING = /^(ac|co|com|edu|gov|net|org)\.[a-z]{2}$/;

/** Shared sites that give each company a subdomain; the others in sharedSites.ts keep companies on paths. */
const TENANT_HOSTS = new Set(("appspot.com azurewebsites.net beehiiv.com blogspot.com business.site carrd.co etsy.com firebaseapp.com github.io godaddysites.com "
  + "herokuapp.com hs-sites.com myshopify.com mystrikingly.com netlify.app notion.site onmicrosoft.com pages.dev squarespace.com substack.com tumblr.com vercel.app web.app "
  + "webflow.io wecom.work weebly.com wixsite.com wordpress.com").split(" "));

let endings: Set<string> | undefined;
/** Read on first use: most code that loads this file never matches a company. */
function knownEndings(): Set<string> {
  if (endings) return endings;
  endings = new Set(SOLD_ENDINGS);
  for (const line of DOMAIN_ENDINGS.split("\n")) {
    const [parent, ...labels] = line.split(" ");
    for (const label of labels) endings.add(`${label}.${parent}`);
  }
  return endings;
}

/** A company's site from its domain, a URL or an email address; null where there is none, or only an ending (co.uk). */
export function companySite(domain: string | null | undefined): CompanySite | null {
  let host = bareDomain(domain);
  if (/[?#:@]|\.$/.test(host)) host = host.replace(/[?#:].*$/, "").replace(/^.*@/, "").replace(/^www\./, "").replace(/\.$/, "");
  // Where the ending starts, one label further left each time a longer known ending fits.
  let dot = host.lastIndexOf(".");
  if (dot < 1 || host.includes("..") || /\d$/.test(host)) return null;
  const known = knownEndings();
  let ending = dot;
  while (dot > 0) {
    const start = host.lastIndexOf(".", dot - 1);
    const last = host.slice(start + 1);
    if (known.has(last) || known.has(`*${host.slice(dot)}`) || (start > 0 && COUNTRY_ENDING.test(last))) ending = start;
    dot = start;
  }
  if (ending < 1) return null;
  const start = host.lastIndexOf(".", ending - 1) + 1;
  const root = host.slice(start);
  const tenants = TENANT_HOSTS.has(root);
  const shared = tenants || SHARED_SITES.has(root);
  return { host, root, label: host.slice(start, ending), shared, own: !shared || (tenants && host !== root) };
}
