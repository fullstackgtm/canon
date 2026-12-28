import { getFunctionName } from "convex/server";
import { api } from "../../convex/_generated/api";

/**
 * Actions that only load what a page shows. Leaving the page while one runs loses nothing, so the browser doesn't ask
 * first (components/convex-auth-lifetime.ts). An action missing here is treated as unsaved work, the safe mistake.
 */
const READS = [
  // Home's Today.
  api.accountHandovers.toStart, api.buyerReplies.forHome, api.callList.forHome, api.dealReview.list, api.enquiries.forHome, api.firstEmails.forHome, api.followUps.forHome, api.lostBuyers.forHome, api.meetings.forHome, api.renewals.forHome, api.unanswered.forHome,
  api.activityTargets.forRecord, api.askCanon.read, api.associations.related, api.associations.relatedBatch,
  api.audienceActions.preview, api.audienceActions.previewDefinition, api.canonEntities.findScoped,
  api.calendarFeedActions.free, api.callImports.forMeetingScoped, api.callImports.statusScoped, api.canonGate.entityReceiptsScoped, api.canonGate.myBatchStatusScoped, api.canonGate.reviewQueueScoped,
  api.companyPeople.read, api.companySystems.cachedForAccount, api.companyWebFacts.cachedForAccount,
  api.conversationView.forRecord, api.dataHealth.read, api.dealCommittee.forCompany, api.dealCommittee.forDeal, api.dealEmails.forDealScoped, api.dealEmails.openFile, api.dealEmails.unconfirmedScoped, api.dealPlays.get,
  api.dealPlays.list, api.dealQuarter.outlook, api.deals.forCompanyScoped, api.deals.overview, api.deals.search, api.duplicates.list, api.icps.sizes, api.icpTree.counts,
  api.emailHistory.language, api.emailHistory.lastNote, api.emailThreads.withPerson, api.employmentChecks.forPerson, api.employmentChecks.suggestions, api.granola.meetingsScoped,
  api.icpWinners.read, api.linkedinWarmPaths.forContact, api.meetingBrief.forMeeting, api.meetingInvitations.look, api.marketSize.facets, api.marketSources.read,
  api.modules.pacing, api.outreach.answers, api.modules.pickCallScoped, api.modules.readiness, api.modules.records, api.modules.report, api.modules.transcriptScoped, api.objects.groups,
  api.objects.historyScoped, api.objects.job, api.objects.list, api.objects.read, api.objects.search, api.objects.searchText,
  api.records.chart, api.records.count, api.records.get, api.records.list, api.records.listContacts,
  api.reportPacing.run, api.reports.run, api.reports.runBatch, api.researchAgents.answersScoped,
  api.researchAgents.contactAnswersScoped, api.signals.heatByDomainScoped, api.staging.countSelection,
  api.tam.facets, api.targets.history, api.theirEmail.read,
];

export const READ_ACTIONS: ReadonlySet<string> = new Set(READS.map((ref) => getFunctionName(ref)));
