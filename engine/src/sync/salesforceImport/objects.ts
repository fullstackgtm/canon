/** The Salesforce objects a run reads and their order. No imports: read by modules that need only the names. */
export const CONTACT_ROLE = "OpportunityContactRole";
/** Stage and field history (OpportunityHistory and OpportunityFieldHistory), read with their opportunities like contact roles. */
export const DEAL_HISTORY = "OpportunityHistory";
/** Activities and documents, after the records they are about. */
export const ACTIVITY_SOURCES = ["Task", "Event", "Note", "ContentDocument"] as const;
export const DEFAULT_STANDARD_OBJECTS = ["Account", "Contact", "Lead", "Opportunity", CONTACT_ROLE, DEAL_HISTORY, ...ACTIVITY_SOURCES] as const;
export const LEAD = "Lead";
/** Who nobody has won yet, whom a workspace spoke to and what is planned: what the scheduled sync leaves out and connecting brings in (convex/crmHistory.ts). */
export const HISTORY_OBJECTS = [LEAD, CONTACT_ROLE, ...ACTIVITY_SOURCES] as const;
