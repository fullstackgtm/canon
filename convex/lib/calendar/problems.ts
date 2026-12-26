/**
 * What stopped a calendar its owner signed in to with Google or Microsoft (convex/calendarFeedActions.ts), in words that
 * say what is missing and who can fix it. A private link's own failures are in that file.
 *
 * Pure: no database access, no Node-only imports.
 */
import { GOOGLE, MICROSOFT, type AdminFix, type MailProblem, type SignInProvider } from "../email/ownMailbox.ts";

export const SIGN_IN_PROBLEMS = ["signin", "app", "blocked", "api_off", "no_calendar"] as const;
export type SignInProblem = (typeof SIGN_IN_PROBLEMS)[number] | "unreachable";

/** The same failure as a mailbox's, told through the same requests (lib/email/gmailWire.ts, graphWire.ts). */
export const calendarProblemOf = (problem: MailProblem): SignInProblem => (problem === "no_mailbox" ? "no_calendar"
  : problem === "locked" || problem === "signin" ? "signin" : problem === "app" || problem === "blocked" || problem === "api_off" ? problem : "unreachable");

/** What signing in again can't mend: whoever manages integrations enters the app's secret anew, or someone changes a setting at Google or Microsoft. */
export const calendarFix = (problem: string | null | undefined): AdminFix | undefined => (problem === "app" ? "app" : problem === "blocked" || problem === "api_off" ? "blocked" : undefined);

export function signInProblemText(problem: SignInProblem, provider: SignInProvider): string {
  const google = provider === "google", name = google ? GOOGLE : MICROSOFT;
  switch (problem) {
    case "signin": return `${name} no longer lets Canon read your calendar. Sign in again.`;
    case "app": return `${name} no longer accepts this install's app${google ? ": it was deleted, or its client secret was replaced" : ", often because its client secret ran out"}. An admin enters a new secret in Canon, under Integrations, Calendar. Then your calendar comes back by itself.`;
    case "blocked": return google ? "Your organisation's Google Workspace settings keep Canon from your calendar. Ask your Google Workspace administrator to trust the app, in the Admin console under Security, API controls."
      : "Your organisation's Microsoft 365 settings keep Canon from your calendar. Ask your Microsoft 365 administrator to open the app in Entra ID, under API permissions, add Calendars.ReadBasic and press Grant admin consent.";
    case "api_off": return "The Google Calendar API is turned off for this install's app at Google. Whoever set the app up opens its project in Google Cloud, under APIs & Services, Library, and turns on the Google Calendar API.";
    case "no_calendar": return google ? "Google Calendar isn't turned on for this Google account. Sign in with the account your calendar is in." : "This Microsoft account has no Outlook calendar Canon can use. Sign in with the account your calendar is in.";
    case "unreachable": return `${name} didn't answer Canon, or asked it to wait. Try again in a minute.`;
  }
}

/** The same on the hosted app, where Canon reads the calendar through Unipile, and the person's own administrator allows that. */
export function hostedProblemText(problem: SignInProblem, provider: SignInProvider): string {
  const google = provider === "google", name = google ? GOOGLE : MICROSOFT;
  switch (problem) {
    case "blocked": return google
      ? "Google didn't let Canon read your calendar. Either the box for it wasn't ticked, or your company doesn't allow it. Sign in again and tick the box. If there is none, ask your Google Workspace administrator to allow Unipile, the service Canon reads calendars through, to see Google Calendar. Your mailbox isn't affected."
      : "Microsoft didn't let Canon read your calendar. Your company may have to allow it first. Ask your Microsoft 365 administrator to approve Unipile, the service Canon reads calendars through, for Calendars.Read, then sign in again. Your mailbox isn't affected.";
    case "app": case "api_off": return "Canon can't open calendars this way right now. That is Canon's to fix, not yours. Until then, paste your calendar's private link.";
    case "signin": case "no_calendar": case "unreachable": return signInProblemText(problem, provider);
  }
}

/** Why the login on the hosted app brought someone back with nothing: all that is known is that it ended early. */
export const hostedEndText = (provider: SignInProvider) => (provider === "google"
  ? "You came back from Google before your calendar was connected. If Google said your administrator blocks it, ask them to allow Unipile, the service Canon reads calendars through, to see Google Calendar. Your mailbox isn't affected."
  : "You came back from Microsoft before your calendar was connected. If Microsoft asked for an administrator's approval, ask your Microsoft 365 administrator to approve Unipile, the service Canon reads calendars through, for Calendars.Read. Your mailbox isn't affected.");

/** What stopped a calendar that was signed in to, and what signing in again can't mend. Null for one read from its link. */
export function stopOfSignedIn({ link, hosted, provider, problem }: { link?: unknown; hosted?: unknown; provider: SignInProvider | "other"; problem?: string }): { reason: string; adminFix?: AdminFix } | null {
  if (link !== undefined || provider === "other") return null;
  if (hosted === undefined) return { reason: signedInStopText(problem, provider), adminFix: calendarFix(problem) };
  const known = SIGN_IN_PROBLEMS.find((p) => p === problem);
  // Nobody here runs the app at Google or Microsoft: signing in again stays on offer.
  return { reason: known ? hostedProblemText(known, provider) : signedInStopText(problem, provider) };
}

/** The same once it has lasted, for whoever's calendar it is. */
export const signedInStopText = (problem: string | undefined, provider: SignInProvider): string => {
  const known = [...SIGN_IN_PROBLEMS, "unreachable" as const].find((p) => p === problem);
  return known === "unreachable" ? `${provider === "google" ? GOOGLE : MICROSOFT} has not answered Canon. Canon keeps trying.` : known ? signInProblemText(known, provider) : "Your calendar comes back empty.";
};
