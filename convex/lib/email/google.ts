/**
 * Google's part of signing in to a person's own mailbox (lib/email/signIn.ts): the addresses, the permissions, and what
 * a refusal means. Google's own text is never shown or kept.
 *
 * Pure: no database access, no Node-only imports.
 */
import type { SignInPart } from "./signIn.ts";

export const GMAIL = "https://gmail.googleapis.com";

const READ = "https://www.googleapis.com/auth/gmail.readonly", WRITE = "https://www.googleapis.com/auth/gmail.compose";

/** A client id as Google's console shows it, or null when something else was pasted. */
export const googleClientId = (typed: string) => { const id = typed.trim(); return /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id) ? id : null; };

/** Endings no public name has. Google takes no return address under one. */
const NOT_PUBLIC = /\.(local|localdomain|internal|intranet|lan|home|corp|private|arpa|test|invalid)$/;

export const google: SignInPart = {
  // Google takes https under a public name, or the computer itself.
  returns: ({ protocol, hostname }) => (protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1"))
    || (protocol === "https:" && (hostname === "localhost" || (/\.[a-z][a-z0-9-]*$/.test(hostname) && !NOT_PUBLIC.test(hostname)))),
  authorizeUrl: () => "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: () => "https://oauth2.googleapis.com/token",
  // Read mail, and keep drafts and send. Neither deletes mail or changes a setting, as the one wider scope for both would.
  scopes: [READ, WRITE],
  // Google gives the way back in only with a consent, and only when asked for it.
  asks: (address) => ({ access_type: "offline", prompt: address ? "consent" : "consent select_account" }),
  refusalOf: (error, text) => {
    const said = `${error} ${text}`;
    if (/admin_policy_enforced|access_not_configured/.test(said)) return "blocked";
    if (/org_internal/.test(said)) return "account";
    if (/redirect_uri_mismatch/.test(said)) return "return_address";
    if (/invalid_client|unauthorized_client|deleted_client|disabled_client/.test(error)) return "app";
    if (error === "access_denied") return "declined";
    return error === "temporarily_unavailable" || error === "server_error" ? "busy" : "failed";
  },
  // Google lets a person tick each permission on its own, and ends what an app still in testing was given after a week.
  lacking: ({ scope, endsIn }) => {
    const given = scope?.split(" ") ?? [];
    return ![READ, WRITE].every((s) => given.includes(s)) ? "partly" : endsIn !== null ? "short" : null;
  },
  words: {
    approval: "Google didn't let Canon in to this mailbox, so nothing was linked. Ask your Google Workspace administrator to trust the app, in the Admin console under Security, API controls. Then sign in again.",
    declined: "You didn't give Canon permission at Google, so nothing was linked. Sign in again and accept both permissions.",
    account: "That Google account is outside the organisation this install's app is for. Sign in with your work account. A personal gmail.com address links with an app password instead.",
    short: "Google would end this sign-in after a few days, so nothing was linked. That happens while the app's audience is External and in testing. Whoever set it up can change it to Internal, for Google Workspace addresses. A personal gmail.com address links with an app password instead.",
  },
};
