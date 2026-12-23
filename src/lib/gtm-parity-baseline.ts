/** Read-only actions called from the dashboard but absent from hosted /mcp.
 * The audit flags entries that gain a tool or leave the dashboard. */
export const gtmParityBaseline: Readonly<Record<string, "read">> = {
  "api.addRecords.lookup": "read",
  "api.addRecords.marketSizes": "read",
  // A record's conversations; their /mcp tools are docs/conversation-intake.md CI5.
  "api.conversationView.forRecord": "read",
  // The Opportunities page's totals, charts and account search; agents read the same deals with canon_reports and list filters.
  "api.deals.accountMatches": "read",
  "api.deals.overview": "read",
  "api.hubspotImportActions.portalCounts": "read",
  "api.icps.sizes": "read",
  "api.leadConversion.preview": "read",
  "api.marketSize.facets": "read",
  "api.records.chart": "read",
  "api.records.count": "read",
  "api.records.list": "read",
  "api.records.listContacts": "read",
  // A dashboard's tiles in one call; agents run the same reports with canon_reports run { reportId }.
  "api.reports.runBatch": "read",
  "api.researchAgentActions.previewRun": "read",
};
