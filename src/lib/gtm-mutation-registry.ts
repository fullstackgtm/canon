import type { FunctionReference } from "convex/server";
import { api } from "../../convex/_generated/api.js";
export const gtmMutationRegistry = {
  "api.modules.revokeLink": api.modules.revokeLink,
  "api.modules.extendLink": api.modules.extendLink,
  "api.abm.addAccount": api.abm.addAccount,
  "api.signalBacktest.setStrong": api.signalBacktest.setStrong,
  "api.signalBacktest.run": api.signalBacktest.run,
  "api.audiences.update": api.audiences.update,
  "api.audiences.createFromIcp": api.audiences.createFromIcp,
  "api.agents.setOwner": api.agents.setOwner,
  "api.agents.setPaused": api.agents.setPaused,
  "api.leadScoring.updateRoutingRule": api.leadScoring.updateRoutingRule,
  "api.agentTurns.create": api.agentTurns.create,
  "api.agentTurns.archive": api.agentTurns.archive,
  "api.agentTurns.testRun": api.agentTurns.testRun,
  "api.agentTurns.setRouting": api.agentTurns.setRouting,
  "api.agentTurns.setCrmTrigger": api.agentTurns.setCrmTrigger,
  "api.agentTurns.setSlack": api.agentTurns.setSlack,
  "api.abm.createList": api.abm.createList,
  "api.abm.generateFromCrm": api.abm.generateFromCrm,
  "api.callIntelligence.analyzeCall": api.callIntelligence.analyzeCall,
  "api.callIntelligence.ingestAndAnalyzeDemo": api.callIntelligence.ingestAndAnalyzeDemo,
  "api.callIntelligence.ingestTranscript": api.callIntelligence.ingestTranscript,
  "api.callIntelligence.proposeDealNextStepPatchPlan": api.callIntelligence.proposeDealNextStepPatchPlan,
  "api.callProviders.connect": api.callProviders.connect,
  "api.callProviders.disconnect": api.callProviders.disconnect,
  "api.competitive.createCompetitor": api.competitive.createCompetitor,
  "api.competitive.generateFromDeals": api.competitive.generateFromDeals,
  "api.customerHealth.generateFromCrm": api.customerHealth.generateFromCrm,
  "api.deals.updateForecast": api.deals.updateForecast,
  "api.dealLineItems.replace": api.dealLineItems.replace,
  "api.dealGapActions.checkNow": api.dealGapActions.checkNow,
  "api.dealGapActions.scanMine": api.dealGapActions.scanMine,
  "api.dealGapActions.search": api.dealGapActions.search,
  "api.dealLineItems.useAsAmount": api.dealLineItems.useAsAmount,
  "api.gtm.proposeDo": api.gtm.proposeDo,
  "api.hubspot.disconnect": api.hubspot.disconnect,
  "api.enrichFreeFill.coverage": api.enrichFreeFill.coverage,
  "api.enrichFreeFill.createPlan": api.enrichFreeFill.createPlan,
  "api.accountHierarchy.startScan": api.accountHierarchy.startScan,
  "api.accountHierarchy.startResearch": api.accountHierarchy.startResearch,
  "api.fieldConsolidations.create": api.fieldConsolidations.create,
  "api.fieldConsolidations.rediscover": api.fieldConsolidations.rediscover,
  "api.fieldConsolidations.rename": api.fieldConsolidations.rename,
  "api.fieldConsolidations.remove": api.fieldConsolidations.remove,
  "api.fieldConsolidations.define": api.fieldConsolidations.define,
  "api.fieldConsolidations.setDestinations": api.fieldConsolidations.setDestinations,
  "api.fieldConsolidations.setSources": api.fieldConsolidations.setSources,
  "api.fieldConsolidations.setMap": api.fieldConsolidations.setMap,
  "api.fieldConsolidations.setScales": api.fieldConsolidations.setScales,
  "api.fieldConsolidations.setPolicy": api.fieldConsolidations.setPolicy,
  "api.fieldConsolidationActions.suggest": api.fieldConsolidationActions.suggest,
  "api.fieldConsolidationActions.preview": api.fieldConsolidationActions.preview,
  "api.fieldConsolidations.applyRun": api.fieldConsolidations.applyRun,
  "api.fieldConsolidations.undoRun": api.fieldConsolidations.undoRun,
  "api.fieldConsolidationActions.createUndoPlan": api.fieldConsolidationActions.createUndoPlan,
  "api.stripe.disconnect": api.stripe.disconnect,
  "api.stripeActions.importRevenue": api.stripeActions.importRevenue,
  "api.stripeBookings.preview": api.stripeBookings.preview,
  "api.icp.createProfile": api.icp.createProfile,
  "api.icps.create": api.icps.create,
  "api.icps.update": api.icps.update,
  "api.icps.setDefault": api.icps.setDefault,
  "api.icps.remove": api.icps.remove,
  "api.icps.importFromResearch": api.icps.importFromResearch,
  "api.icps.createFromFindings": api.icps.createFromFindings,
  "api.icpSuggestions.request": api.icpSuggestions.request,
  "api.icpSuggestions.accept": api.icpSuggestions.accept,
  "api.icpSuggestions.dismiss": api.icpSuggestions.dismiss,
  "api.icpTree.createNode": api.icpTree.createNode,
  "api.icpTree.updateNode": api.icpTree.updateNode,
  "api.icpTree.removeNode": api.icpTree.removeNode,
  "api.integrations.updateSettings": api.integrations.updateSettings,
  "api.linkedinCadences.create": api.linkedinCadences.create,
  "api.linkedinCadences.update": api.linkedinCadences.update,
  "api.linkedinCadences.setStatus": api.linkedinCadences.setStatus,
  "api.linkedinCadences.stopEnrollment": api.linkedinCadences.stopEnrollment,
  "api.leadScoring.createModel": api.leadScoring.createModel,
  "api.leadScoring.createRoutingRule": api.leadScoring.createRoutingRule,
  "api.onboarding.skipStep": api.onboarding.skipStep,
  "api.onboarding.completePlanTask": api.onboarding.completePlanTask,
  "api.opportunities.dismiss": api.opportunities.dismiss,
  "api.market.createMap": api.market.createMap,
  "api.canonGate.decide": api.canonGate.decide,
  "api.canonGate.resolveContested": api.canonGate.resolveContested,
  "api.canonGate.setAutoAcceptRule": api.canonGate.setAutoAcceptRule,
  "api.canonGate.setOwnership": api.canonGate.setOwnership,
  "api.market.updateMap": api.market.updateMap,
  "api.market.deleteMap": api.market.deleteMap,
  "api.organizations.updateSettings": api.organizations.updateSettings,
  "api.patchPlans.approve": api.patchPlans.approve,
  "api.patchPlans.revokeApproval": api.patchPlans.revokeApproval,
  "api.populateActions.stop": api.populateActions.stop,
  "api.research.generateFromCrm": api.research.generateFromCrm,
  "api.researchAgents.create": api.researchAgents.create,
  "api.researchAgents.setAutoAccept": api.researchAgents.setAutoAccept,
  "api.researchAgents.setRefresh": api.researchAgents.setRefresh,
  "api.researchAgents.remove": api.researchAgents.remove,
  "api.researchAgents.startRun": api.researchAgents.startRun,
  "api.researchAgents.startProbe": api.researchAgents.startProbe,
  "api.researchAgents.cancelRun": api.researchAgents.cancelRun,
  "api.salesforce.disconnect": api.salesforce.disconnect,
  "api.staging.approve": api.staging.approve,
  "api.staging.choose": api.staging.choose,
  "api.staging.discard": api.staging.discard,
  "api.users.update": api.users.update,
} as const;

export type GtmMutationName = keyof typeof gtmMutationRegistry;

export function gtmMutationNames() {
  return Object.keys(gtmMutationRegistry) as GtmMutationName[];
}

export function getGtmMutationReference(name: string) {
  return Object.hasOwn(gtmMutationRegistry, name) ? gtmMutationRegistry[name as GtmMutationName] : null;
}

export function gtmMutationSurfaceManifest() {
  // previewMode "echo": without apply, the surface echoes the mutation name
  // and args WITHOUT schema validation (the generated Convex `api` carries no
  // runtime arg metadata) — it is not a typed dry-run, and this metadata must
  // not claim one. Only mode=apply executes.
  return {
    ok: true,
    mutations: gtmMutationNames().map((name) => ({
      name,
      previewMode: "echo" as const,
      dryRunDefault: false,
      applyRequires: ["--apply or mode=apply"],
    })),
  };
}

type ActionName = {
  [Name in GtmMutationName]: (typeof gtmMutationRegistry)[Name] extends FunctionReference<"action"> ? Name : never;
}[GtmMutationName];

const actionNames: Record<ActionName, true> = {
  "api.dealGapActions.checkNow": true,
  "api.signalBacktest.run": true,
  "api.dealGapActions.scanMine": true,
  "api.dealGapActions.search": true,
  "api.enrichFreeFill.coverage": true,
  "api.enrichFreeFill.createPlan": true,
  "api.fieldConsolidationActions.suggest": true,
  "api.fieldConsolidationActions.preview": true,
  "api.fieldConsolidationActions.createUndoPlan": true,
  "api.stripeActions.importRevenue": true,
  "api.stripeBookings.preview": true,
};

export function isGtmAction(name: string): name is ActionName {
  return Object.hasOwn(actionNames, name);
}
