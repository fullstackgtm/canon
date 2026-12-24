import { api } from "../../../convex/_generated/api.js";
import { groupTool, m, q } from "./_canonJobTools.ts";

export const canonCreditTools = [groupTool("canon_credits", "Workspace credit usage and monthly spending controls. Credits include free and purchased credits. Outstanding holds count against the UTC monthly cap.", {
  balance: q(api.credits.summary, "{} -> purchased and free balances"),
  nightly_emails: q(api.credits.nightlyEmailSettings, "{} -> enabled, peopleEnabled, peopleCredits, canManage, emails and free credits used this month, lastRun with lookups, found and stop reason, peopleLastRun with attempts, completed and stop reason"),
  set_nightly_people: m(api.credits.setNightlyPeople, "{ enabled: boolean }. Admin only. Check where people work nightly, up to 100 free credits per month."),
  set_nightly_emails: m(api.credits.setNightlyEmails, "{ enabled: boolean }. Admin only. Look up verified emails for best-fit buyers nightly as you, up to 200 free credits per month."),
  limits: q(api.credits.limits, "{} -> monthlyCap, used (including holds), lowBalance, capPercent, blocked, canManage (admins and managers)"),
  actions: q(api.credits.actions, "{} -> last 30 days by action; complete=false means export the ledger instead"),
  ledger: q(api.credits.ledger, "{ since: epoch ms, until: epoch ms, paginationOpts: {numItems: 100, cursor: null | continueCursor} } -> page, isDone, continueCursor (admins and managers)"),
  set_limits: m(api.credits.setLimits, "{ monthlyCap: credits | null (off), lowBalance: credits | null (off), capPercent: 0 < percent <= 100 | null (off) }. Admin only. Replaces all three settings."),
})];
