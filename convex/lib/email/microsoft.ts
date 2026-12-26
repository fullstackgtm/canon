/**
 * Signing in to a person's Outlook or Microsoft 365 mailbox on a self-hosted install, with the app whoever runs it
 * registered at Microsoft (docs/gmail-sending.md, "Signing in with Microsoft"): the addresses, the permissions, and
 * what a refusal means in words. Microsoft's own text is never shown or kept, only the number of its error.
 *
 * Pure: no database access, no Node-only imports.
 */
import { problemText, type MailProblem } from "./ownMailbox.ts";

/** The names of these two in Canon's words, as a mail server's host is named. */
export const MICROSOFT = "Microsoft";
const LOGIN = "https://login.microsoftonline.com";
export const GRAPH = "https://graph.microsoft.com/v1.0";
/** The `uidValidity` of a place in a Microsoft folder. Its `lastUid` is a time: the second read up to, plus how many of that second's emails were, or 999 for all of them. */
export const GRAPH_PLACE = "graph";

/** Read and keep drafts, send, see which address signed in, and stay linked. Nothing about other people's mailboxes, files or calendars. */
export const MAIL_PERMISSIONS = ["Mail.ReadWrite", "Mail.Send", "User.Read", "offline_access"] as const;
const SCOPE = MAIL_PERMISSIONS.join(" ");

/** An install's app at Microsoft. `personal`: it is registered to let any Microsoft account sign in, outlook.com's too. */
export type MicrosoftApp = { tenantId: string; clientId: string; personal: boolean };

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** An id as Microsoft's portal shows it, or null when something else was pasted. */
export const guidOf = (typed: string) => { const id = typed.trim().toLowerCase(); return GUID.test(id) ? id : null; };

/** Where the app's own registration is asked for a token. */
export const homeTokenUrl = (app: Pick<MicrosoftApp, "tenantId">) => `${LOGIN}/${app.tenantId}/oauth2/v2.0/token`;
const authority = (app: MicrosoftApp) => `${LOGIN}/${app.personal ? "common" : app.tenantId}/oauth2/v2.0`;
export const tokenUrl = (app: MicrosoftApp) => `${authority(app)}/token`;

export const MICROSOFT_RETURN_PATH = "/api/integrations/oauth/microsoft";
/** The address Microsoft returns people to; it takes only https, or http on the computer itself. Null for an install at another address. */
export function returnAddress(site: string): string | null {
  try {
    const url = new URL(site);
    return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost") ? `${url.origin}${MICROSOFT_RETURN_PATH}` : null;
  } catch {
    return null;
  }
}

/** Microsoft's sign-in page. `address`: the mailbox to link again, which it then offers. */
export function signInUrl(app: MicrosoftApp, ask: { state: string; challenge: string; returnTo: string; address?: string }): string {
  const url = new URL(`${authority(app)}/authorize`);
  url.search = new URLSearchParams({
    client_id: app.clientId, response_type: "code", response_mode: "query", redirect_uri: ask.returnTo, scope: SCOPE, state: ask.state,
    code_challenge: ask.challenge, code_challenge_method: "S256", ...(ask.address ? { login_hint: ask.address } : { prompt: "select_account" }),
  }).toString();
  return url.href;
}

export const codeGrant = (code: string, verifier: string, returnTo: string) => ({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: returnTo, scope: SCOPE });
export const renewGrant = (refreshToken: string) => ({ grant_type: "refresh_token", refresh_token: refreshToken, scope: SCOPE });

/** Why a sign-in ended without a linked mailbox: what stopped the mailbox itself, or the sign-in. */
const SIGN_IN_ENDS = {
  declined: "You didn't give Canon permission at Microsoft, so nothing was linked. Sign in again and accept. If Microsoft said that needs an administrator, ask yours to open the app in Entra ID, under API permissions, and press Grant admin consent.",
  approval: "Your organisation wants an administrator to approve Canon first. Ask your Microsoft 365 administrator to open the app in Entra ID, under API permissions, and press Grant admin consent. Then sign in again.",
  account: "That Microsoft account can't use this install's app: the app is registered for another organisation, or not for personal accounts. Sign in with your work account, or ask whoever set this up to let other accounts in.",
  return_address: "Microsoft doesn't know this install's return address. Whoever set this up has to add it to the app at Microsoft exactly as Canon shows it.",
  ended: "That sign-in had ended, or was started by someone else or in another workspace. Start it again from here.",
  other_mailbox: "You signed in to a different mailbox than the one you're linking again. Choose the same address at Microsoft, or link the other one as a new mailbox.",
  unlinked: "This mailbox was unlinked while you were signing in, so it stays unlinked. Link it again if you want it.",
  test: "Microsoft didn't confirm Canon's test email, so nothing was linked. Try again in a minute.",
  failed: "The sign-in at Microsoft didn't finish, so nothing was linked. Try again.",
} as const;
export type SignInEnd = keyof typeof SIGN_IN_ENDS;
const MAILBOX_ENDS = ["app", "blocked", "no_mailbox", "busy"] as const satisfies readonly MailProblem[];
export type WhyNot = SignInEnd | (typeof MAILBOX_ENDS)[number];

/** What a sign-in's `why` in the page address says; an unknown one is a plain failure. */
export function whyNotLinked(why: string | null): string {
  if (why && Object.hasOwn(SIGN_IN_ENDS, why)) return SIGN_IN_ENDS[why as SignInEnd];
  const problem = MAILBOX_ENDS.find((p) => p === why);
  return problem ? problemText(problem, MICROSOFT) : SIGN_IN_ENDS.failed;
}

/** The failure of a mailbox while it was being linked, as the reason to give. */
export const endOf = (problem: MailProblem): WhyNot => MAILBOX_ENDS.find((p) => p === problem) ?? (problem === "unconfirmed" ? "test" : problem === "signin" ? "approval" : "failed");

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
export function refusalOf(error: string, text: string, numbers: readonly number[] = []): WhyNot {
  const given = [...numbers, ...[...text.matchAll(/AADSTS(\d{5,7})/g)].map((m) => Number(m[1]))];
  const known = CODES.find(([, list]) => given.some((n) => list.includes(n)));
  if (known) return known[0];
  if (error === "access_denied") return "declined";
  if (error === "consent_required" || error === "admin_consent_required") return "approval";
  if (error === "invalid_client" || error === "unauthorized_client") return "app";
  if (error === "temporarily_unavailable" || error === "server_error") return "busy";
  return "failed";
}

/** The same for a link that stopped renewing: what its owner, or whoever runs the install, does about it. */
export function renewalProblem(error: string, text: string, numbers?: readonly number[]): MailProblem {
  const why = refusalOf(error, text, numbers);
  return why === "app" || why === "blocked" || why === "busy" ? why : "signin";
}

/** Where a person was when they started to sign in. */
export const pageBefore = ({ contactId, dealId }: { contactId?: string; dealId?: string }) =>
  `/dashboard/${dealId ? `records/deal/${encodeURIComponent(dealId)}` : contactId ? `records/contact/${encodeURIComponent(contactId)}` : "integrations/gmail"}`;
