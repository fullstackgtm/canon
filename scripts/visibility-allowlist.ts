/**
 * Public Convex functions the visibility inventory (scripts/visibility-inventory.ts)
 * flags that are not judged by permissions.ts or the scoped record client, each
 * under the reason it needs none. tests/visibilityInventory.test.ts fails on a
 * flagged function that is neither judged nor listed here, and on an entry that
 * is no longer flagged-and-unjudged (stale). Add a function here only when none
 * of its answers names a record the caller's role could hide.
 */
export const ALLOWLIST: Record<string, string[]> = {
  "MCP approval hold: stores the caller's own pending call and returns only its id; the held call runs later through the MCP tool, as the caller, where its own functions judge what it reads": [
    "mcpApprovals.hold",
  ],
  "Ask Canon model step: sends the caller's prompt to the caller's own ChatGPT plan and returns the model's step; it reads no records (the route's read tools and /mcp tools judge those)": [
    "askCanon.step",
  ],
  "Audience use metadata only: canSee gates the audience, canChange gates deletion, and audienceUses withholds other members' names and CRM record identities": [
    "audiences.usedIn", "audiences.remove",
  ],
  "Broker-only anonymous form intake: system matching never returns a match result, record identity or eligibility; every match outcome and outage returns only the form-configured success message or redirect": [
    "inboundForms.submit",
  ],
  "Broker-only booking link: a visitor is told the member's name, the length, free times, and their own meeting once booked, before Canon looks for who they are; no match, record or outage of one is told": [
    "bookingActions.times", "bookingActions.book",
  ],
  "The caller's own meetings only (ownMeeting refuses every other owner), answered with nothing; the email carries the meeting's words only when the owner's role has them (ownCalendar.part)": [
    "ownCalendar.release", "ownCalendar.send",
  ],
  "Local auth broker only: requireBroker checks local mode, the service issuer and the dedicated broker subject; reads login credentials or registers a member, never returns CRM records": [
    "localAuth.credential", "localAuth.register",
  ],
  "Import undo numbers: its scope query refuses a member who sees only part of the workspace (requireImportAccess), and the answer is counts by object and reason": [
    "importUndo.preview",
  ],
  "Visitor link handshake: signed visitorScope accepts a self-declared label and returns only public grant metadata, never Canon records": [
    "visits.visitOpen",
  ],
  "Email verification: signed visitorScope admits only a cookie-bound grant session, queues a gated system notice or verifies its single-use code, and returns no records, email eligibility or outbox details": [
    "visits.visitRequestCode", "visits.visitVerifyCode",
  ],
  "Signed visitorScope grants only the declared module projection, operation, transition or file capability; Canon attribution checks and observation writes stay internal": [
    "visits.visitFile", "visits.visitOp", "visits.visitPage", "visits.visitTransition", "visits.visitUpload",
  ],
  "A module's own doc, not a Canon record: moduleScope judges the caller's role, read scope and parents, and returns what modules.view returns of it": [
    "moduleObjects.read",
  ],
  "The caller's own data: their dial session, list preview and calls, their connected accounts": [
    "conversations.deleteRead",
    "dialer.nextOfList", "dialer.overview", "dialer.profile",
    "emailAccounts.mine", "linkedin.mine",
  ],
  "What a reply in the caller's own mailbox says, by the id of their own notice of it: it writes that word on the notice and on the caller's own copy of the email, and returns only whether it did": [
    "buyerReplies.say",
  ],
  "The times the caller offered someone in their own email, by the ids they passed: the rows are theirs alone, and no person or deal is looked up or named": [
    "meetingOffers.open",
  ],
  "Mailbox sign-in link for the caller: `contactId` is only put in the address the browser returns to; no person is looked up, and that page judges its reader": [
    "emailActions.startConnect", "mailboxSignInActions.startLink",
  ],
  "An email the caller wrote: settle answers for their own unconfirmed send and returns what they had written": [
    "dealEmails.settle",
  ],
  "The caller's own cadence (editableCadence: its sender or an admin); returns nothing about its people": [
    "linkedinCadences.setStatus", "linkedinCadences.update",
  ],
  "A CLI token's own write (its checkpoint, artifact or run record); returns its id or revision": [
    "acquisitionCheckpointActions.upsert", "cliArtifactActions.upsert", "cliRunsActions.recordRun",
  ],
  "Workspace settings: `domain` is the workspace's own company domain, not a record's; workspace.edit gates the write and it returns only the workspace id": [
    "organizations.updateSettings",
  ],
  "Aggregate counts or metadata with no record identity": [
    "audiences.history", "canonGate.settings", "cliRuns.listRuns",
    "linkedinCadences.list", "marketSize.facets", "salesforceSync.getState", "usage.summary",
  ],
  "Settings and definitions (admins, or managers for routing and integrations); return no record": [
    "apiSources.save", "canonGate.setAutoAcceptRule", "integrations.updateSettings", "leadScoring.createRoutingRule", "leadScoring.updateRoutingRule",
    "patchPlans.recoverStaleApplyClaim", "researchAgents.create", "users.createMember",
  ],
  "Sample data on dev and local stacks only, for admins: writes fixed sample records and returns only which sample sets are loaded, never a record": [
    "sampleData.load", "sampleData.status",
  ],
  "Starts, stops or runs a workspace job (a sync or import of the connected CRM, a signal check, a suggestion run); returns a job id or counts, and what it writes is judged where it is read": [
    "expleeActions.connect", "granola.disconnect", "granola.setFolders", "providerTests.run",
  ],
  "A website's domain (the user's own company, a homepage visitor's), not a record in the register": [
    "icpActions.deriveFromWebsite", "icpActions.suggestWithClaude", "icpSuggestions.request",
  ],
  "Signup research the caller pasted, saved as the workspace's own ICP under strategy.edit: it returns that ICP's id, never a record": [
    "icps.createFromFindings",
  ],
  "Anonymous waitlist opt-in: an opaque research-session token permits a rate-limited submission and returns only whether it was saved and whether this Canon emails new signups, never workspace records or whether an address is known": [
    "researchSessions.joinWaitlist",
  ],
  "Workspace import: importCaller admits only an import key a human admin created for their own workspace, on a deployment with import switched on; writes that one empty workspace from the uploaded archive and returns counts and refusals, never an existing record": [
    "workspaceImport.begin", "workspaceImport.importPlan",
  ],
  "Do-not-contact by an address or number the caller typed: answers yes or no for it, as a send or a call from Canon would refuse it, and names no record": [
    "dialer.numberStatus", "suppressions.barredCopies", "suppressions.changed",
  ],
  "Dev tools: refused unless the dev auth bypass is on (local stacks only)": [
    "devSeed.ensureWorkspace", "devSeed.seedConversations", "devSeed.seedLinkedinEnrollment", "devSeed.seedSignalHistory",
  ],
};
