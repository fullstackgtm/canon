/**
 * Microsoft's part of signing in to a person's own mailbox (lib/email/signIn.ts): the addresses, the permissions, and
 * what a refusal means. Microsoft's own text is never shown or kept, only the number of its error.
 *
 * Pure: no database access, no Node-only imports.
 */
import type { MailApp, SignInPart, WhyNot } from "./signIn.ts";

const LOGIN = "https://login.microsoftonline.com";
export const GRAPH = "https://graph.microsoft.com/v1.0";

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** An id as Microsoft's portal shows it, or null when something else was pasted. */
export const guidOf = (typed: string) => { const id = typed.trim().toLowerCase(); return GUID.test(id) ? id : null; };

/** Where the app's own registration is asked for a token. */
export const homeTokenUrl = (tenantId: string) => `${LOGIN}/${tenantId}/oauth2/v2.0/token`;
const authority = (app: MailApp) => `${LOGIN}/${app.personal ? "common" : app.tenantId}/oauth2/v2.0`;

/** The numbers Microsoft gives its refusals: learn.microsoft.com/entra/identity-platform/reference-error-codes. */
const CODES: ReadonlyArray<[WhyNot, readonly number[]]> = [
  ["declined", [65004]],
  ["approval", [65001, 90094, 90095, 900941]],
  // The registration is gone, belongs to another tenant, or its secret is wrong or past its date.
  ["app", [700016, 90002, 900023, 7000215, 7000222, 7000218, 7000216, 700025, 7000112]],
  ["return_address", [50011, 500112]],
  ["account", [50020, 50194, 50128, 500011, 9002331, 9002332, 700005]],
  // Conditional Access, an app only some people are assigned to, and an account that is off.
  ["blocked", [53000, 53001, 53002, 53003, 53004, 53011, 530031, 530032, 530035, 50105, 50057, 50158, 50131]],
];

/** What an error from Microsoft's sign-in or token endpoint means. `text` holds its number, `error` the protocol's name for it. */
function refusalOf(error: string, text: string, numbers: readonly number[] = []): WhyNot {
  const given = [...numbers, ...[...text.matchAll(/AADSTS(\d{5,7})/g)].map((m) => Number(m[1]))];
  const known = CODES.find(([, list]) => given.some((n) => list.includes(n)));
  if (known) return known[0];
  if (error === "access_denied") return "declined";
  if (error === "consent_required" || error === "admin_consent_required") return "approval";
  if (error === "invalid_client" || error === "unauthorized_client") return "app";
  if (error === "temporarily_unavailable" || error === "server_error") return "busy";
  return "failed";
}

const CONSENT = "to open the app in Entra ID, under API permissions, and press Grant admin consent";

// Read and keep drafts, send, see which address signed in, and stay linked. Nothing about other people's mailboxes, files or calendars.
const SCOPES = ["Mail.ReadWrite", "Mail.Send", "User.Read", "offline_access"];

export const microsoft: SignInPart = {
  // Microsoft takes only https, or http on the computer itself.
  returns: ({ protocol, hostname }) => protocol === "https:" || (protocol === "http:" && hostname === "localhost"),
  authorizeUrl: (app) => `${authority(app)}/authorize`,
  tokenUrl: (app) => `${authority(app)}/token`,
  scopes: SCOPES,
  grants: { scope: SCOPES.join(" ") },
  asks: (address): Record<string, string> => ({ response_mode: "query", ...(address ? {} : { prompt: "select_account" }) }),
  refusalOf,
  words: {
    declined: `You didn't give Canon permission at Microsoft, so nothing was linked. Sign in again and accept. If Microsoft said that needs an administrator, ask yours ${CONSENT}.`,
    approval: `Your organisation wants an administrator to approve Canon first. Ask your Microsoft 365 administrator ${CONSENT}. Then sign in again.`,
    account: "That Microsoft account can't use this install's app: the app is registered for another organisation, or not for personal accounts. Sign in with your work account, or ask whoever set this up to let other accounts in.",
  },
};

// The events of the person's own calendars, to read only: guests and times, and never what is written in them.
const CALENDAR = "Calendars.ReadBasic";
const CALENDAR_SCOPES = [CALENDAR, "User.Read", "offline_access"];
const ALLOW = `to open the app in Entra ID, under API permissions, add ${CALENDAR} and press Grant admin consent`;
const NOT_CONNECTED = "so your calendar isn't connected. Email isn't affected.";

/** The same for the person's calendar, a sign-in of its own: Microsoft stops a whole sign-in for one permission nobody approved, and a mailbox must not wait for this one. */
export const microsoftCalendar: SignInPart = {
  ...microsoft,
  scopes: CALENDAR_SCOPES,
  grants: { scope: CALENDAR_SCOPES.join(" ") },
  words: {
    declined: `You didn't let Canon read your calendar at Microsoft, ${NOT_CONNECTED} Sign in again and accept. If Microsoft said that needs an administrator, ask yours ${ALLOW}.`,
    approval: `Your organisation wants an administrator to allow this first, ${NOT_CONNECTED} Ask your Microsoft 365 administrator ${ALLOW}. Then sign in again.`,
    account: `That Microsoft account can't use this install's app, ${NOT_CONNECTED} Sign in with your work account, or ask whoever set this up to let other accounts in.`,
  },
};
