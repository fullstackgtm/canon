/** Read-only actions called from the dashboard but absent from hosted /mcp.
 * The audit flags entries that gain a tool or leave the dashboard. */
export const gtmParityBaseline: Readonly<Record<string, "read">> = {
  "api.addRecords.lookup": "read",
  "api.addRecords.marketSizes": "read",
  // What a call's notes would change, read on the person's plan; an agent reads the call and saves the same fields itself.
  "api.callNotesActions.read": "read",
  // A record's conversations; their /mcp tools are docs/conversation-intake.md CI5.
  "api.conversationView.forRecord": "read",
  // The Opportunities page's totals, charts and account search; agents read the same deals with canon_reports and list filters.
  "api.deals.overview": "read",
  "api.deals.search": "read",
  // Home's follow-ups due; canon_home today reads the same ones among the rest of the day.
  "api.followUps.forHome": "read",
  "api.hubspotImportActions.portalCounts": "read",
  "api.icps.sizes": "read",
  "api.leadConversion.preview": "read",
  "api.marketSize.facets": "read",
  // A module page's transcript for a role that sees part of the workspace; agents read a call with canon_conversations call_transcript.
  "api.modules.transcriptScoped": "read",
  "api.records.chart": "read",
  "api.records.count": "read",
  "api.records.list": "read",
  "api.records.listContacts": "read",
  // A dashboard's tiles in one call; agents run the same reports with canon_reports run { reportId }.
  "api.reports.runBatch": "read",
  "api.researchAgentActions.previewRun": "read",
};
