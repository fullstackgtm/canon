import { toE164 } from "../dialer/telnyx";
import { publicIdentifierOf } from "../linkedin/cadence";

export const IDENTIFIER_KINDS = ["email", "domain", "phone", "linkedin"] as const;
/** A person themselves, one kind per channel: their record's id is the value, so it holds whatever address or number they have. */
export const PERSON_KINDS = ["person_email", "person_voice", "person_linkedin"] as const;
export const SUPPRESSION_KINDS = [...IDENTIFIER_KINDS, ...PERSON_KINDS] as const;
export const SUPPRESSION_SOURCES = ["unsubscribe", "reply", "bounce", "manual", "dnc"] as const;
export const SUPPRESSION_PURPOSES = ["automated_outreach", "manual_action", "system_notice"] as const;
export type SuppressionKind = typeof SUPPRESSION_KINDS[number];
export type SuppressionSource = typeof SUPPRESSION_SOURCES[number];
export type SuppressionPurpose = typeof SUPPRESSION_PURPOSES[number];
export type PersonKind = typeof PERSON_KINDS[number];
/** `contactId`: whose they are, to also find what was recorded on the person. */
export type SuppressionIdentifiers = { email?: string; phone?: string; linkedinUrl?: string; contactId?: string };
export const SUPPRESSION_CHANNELS = ["email", "voice", "linkedin"] as const;
export type SuppressionChannel = typeof SUPPRESSION_CHANNELS[number];
export type SuppressionReason = { code: `suppression.${SuppressionSource}`; text: string };
export type ChannelSuppression = { blocked: boolean; code: SuppressionReason["code"] | null; text: string | null; reasons: SuppressionReason[] };
export type ChannelSuppressions = Record<"email" | "linkedin" | "voice", ChannelSuppression>;
export type SuppressionCause = { kind: SuppressionKind; source: SuppressionSource; state: "active" | "lifted" };

export const channelOf = (kind: SuppressionKind): SuppressionChannel =>
  kind === "phone" || kind === "person_voice" ? "voice" : kind === "linkedin" || kind === "person_linkedin" ? "linkedin" : "email";
export const isPersonKind = (kind: SuppressionKind): kind is PersonKind => kind.startsWith("person_");

/** Exact domains only. No suffix matching, URL paths, ports or wildcard rules. */
export function normalizeSuppression(kind: SuppressionKind, raw: string): string | null {
  const value = raw.trim();
  // The profile is what counts, however long the tracking after it is.
  if (value.length > 512 && kind !== "linkedin") return null;
  if (isPersonKind(kind)) return /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : null;
  if (kind === "phone") return toE164(value);
  if (kind === "linkedin") {
    const slug = publicIdentifierOf(value);
    return slug ? `https://www.linkedin.com/in/${encodeURIComponent(slug.toLowerCase())}` : null;
  }
  if (kind === "email") {
    const email = value.toLowerCase();
    return email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) && normalizeSuppression("domain", email.split("@")[1]) ? email : null;
  }
  if (!value || /[\s/:@?#*\\]/.test(value)) return null;
  try {
    const host = new URL(`https://${value}`).hostname.toLowerCase().replace(/\.$/, "");
    return host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host) ? host : null;
  } catch { return null; }
}

export function suppressionKeys(ids: SuppressionIdentifiers): Array<{ kind: SuppressionKind; value: string }> {
  const out: Array<{ kind: SuppressionKind; value: string }> = [];
  const email = ids.email ? normalizeSuppression("email", ids.email) : null;
  if (email) out.push({ kind: "email", value: email }, { kind: "domain", value: normalizeSuppression("domain", email.split("@")[1])! });
  for (const [kind, raw] of [["phone", ids.phone], ["linkedin", ids.linkedinUrl]] as const) {
    const value = raw ? normalizeSuppression(kind, raw) : null;
    if (value) out.push({ kind, value });
  }
  return out;
}

const FAILED_ADDRESS = "An earlier email to this address was not delivered, so Canon won't send there. Find another address, or say on the person's page that this one works.";
const TEXT: Record<SuppressionSource, string> = {
  unsubscribe: "Automated outreach is blocked by an unsubscribe.",
  reply: "Automated outreach is blocked after a reply.",
  bounce: "Do not contact: this channel has a bounce suppression.",
  manual: "Do not contact: this channel was blocked by your workspace.",
  dnc: "Do not contact: this channel is on your workspace's do-not-call list.",
};

/** A stop Canon read in a person's reply holds everyone back until someone here says whether they meant it. */
const HELD = "Do not contact: they asked you to stop, and nobody has confirmed it yet. Confirm it on their page, or say they didn't ask.";

/** No stored value, contact metadata or private admin note leaves this verdict. */
export function suppressionVerdict(causes: readonly SuppressionCause[], purpose: SuppressionPurpose): ChannelSuppressions {
  const result: ChannelSuppressions = {
    email: { blocked: false, code: null, text: null, reasons: [] },
    linkedin: { blocked: false, code: null, text: null, reasons: [] },
    voice: { blocked: false, code: null, text: null, reasons: [] },
  };
  for (const source of SUPPRESSION_SOURCES) {
    for (const cause of causes) {
      if (cause.source !== source || cause.state !== "active") continue;
      const held = source === "reply" && isPersonKind(cause.kind);
      if ((source === "unsubscribe" || source === "reply") && purpose !== "automated_outreach" && !(held && purpose === "manual_action")) continue;
      const channel = result[channelOf(cause.kind)];
      if (channel.reasons.some((r) => r.code === `suppression.${source}`)) continue;
      const reason: SuppressionReason = { code: `suppression.${source}`, text: held ? HELD : source === "bounce" && cause.kind === "email" ? FAILED_ADDRESS : TEXT[source] };
      channel.reasons.push(reason);
      if (!channel.blocked) Object.assign(channel, { blocked: true, code: reason.code, text: reason.text });
    }
  }
  return result;
}
