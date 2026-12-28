import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference, type FunctionReturnType, type OptionalRestArgs } from "convex/server";
import { closeActionCache, invalidateActionCache } from "./action-cache.ts";

/** Actions known to be strictly read-only; every other action invalidates the session's ActionCache (fail-closed). */
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "accountHandovers:toStart",
  "activityTargets:forRecord",
  "addRecords:chosenAccounts",
  "addRecords:lookup",
  "addRecords:marketSizes",
  "addRecords:previewMarket",
  "associations:related",
  "associations:relatedBatch",
  "audienceActions:exportViewCsv",
  // Renews an audience's kept count, which no cached action returns.
  "audienceActions:preview",
  "audienceActions:previewDefinition",
  "buyerReplies:forHome",
  "callImportActions:look",
  "callImports:forMeetingScoped",
  "callImports:statusScoped",
  "calendarFeedActions:free",
  "callList:forHome",
  "companyPeople:read",
  "companySystems:cachedForAccount",
  "companyWebFacts:cachedForAccount",
  "conversationView:forRecord",
  "csvImports:preview",
  "dataHealth:read",
  "dealQuarter:outlook",
  "outreach:answers",
  "dealCommittee:forCompany",
  "dealCommittee:forDeal",
  "dealEmails:forDealScoped",
  "dealEmails:openFile",
  "dealEmails:unconfirmedScoped",
  "dealPlays:get",
  "dealPlays:list",
  "deals:forCompanyScoped",
  "deals:overview",
  "deals:search",
  "dealTwins:list",
  "duplicates:list",
  "emailHistory:language",
  "emailHistory:lastNote",
  "emailThreads:withPerson",
  "employmentChecks:forPerson",
  "employmentChecks:suggestions",
  "enquiries:forHome",
  "firstEmails:forHome",
  "followUps:forHome",
  "granola:meetingsScoped",
  "icps:rankingGaps",
  "importUndo:preview",
  "leadConversion:preview",
  "lostBuyers:forHome",
  "meetingInvitations:look",
  "meetings:about",
  "meetings:forHome",
  "modules:pacing",
  "modules:pagePdf",
  "modules:pickCallScoped",
  "modules:previewDevelopment",
  "modules:previewInstall",
  "modules:readiness",
  "modules:records",
  "modules:report",
  "modules:transcriptScoped",
  "moduleTrials:run",
  "objects:groups",
  "objects:historyScoped",
  "objects:job",
  "objects:list",
  "objects:read",
  "objects:search",
  "objects:searchText",
  "recordMerges:preview",
  "records:chart",
  "records:get",
  "records:list",
  "records:listContacts",
  "renewals:forHome",
  "reportPacing:run",
  "reports:run",
  "reports:runBatch",
  "researchAgents:contactAnswersScoped",
  "salesforceImport:spotCheck",
  "signals:heatByDomainScoped",
  "stageHistory:run",
  "suppressions:forPerson",
  "suppressions:mayContact",
  "theirEmail:read",
  "unanswered:forHome",
  "unanswered:last",
]);

function actionName(ref: unknown): string {
  if (typeof ref === "string") return ref.replace(".", ":");
  try {
    return getFunctionName(ref as FunctionReference<"action">);
  } catch {
    return "";
  }
}

export type ViewerTransport = Pick<ConvexReactClient, "query" | "action" | "mutation">;
export type ViewerOutcome = "published" | "failed" | "cancelled";

export interface ViewerClient extends Pick<ViewerTransport, "query" | "action"> {
  mutation<F extends FunctionReference<"mutation">>(ref: F, ...args: OptionalRestArgs<F>): Promise<FunctionReturnType<F>>;
  /** Start each external await here, including file reads and uploads. */
  step<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export interface ViewerSession {
  isActive(): boolean;
  /** Await all requests in work and reserve its finally for cleanup. Delivery is synchronous and a throwing callback rejects run. */
  run<T>(
    work: (client: ViewerClient) => Promise<T>,
    publish: (value: T) => undefined,
    onError: (cause: unknown) => undefined,
  ): Promise<ViewerOutcome>;
}

/** Revocation stops further dispatch and delivery. It cannot recall a request already handed to Convex. */
export function createViewerSession(transport: ViewerTransport, lifetime?: AbortSignal) {
  const cancelled = Symbol("viewer cancelled");
  const operations = new Set<() => void>();
  let active = true;
  const isActive = () => active && !lifetime?.aborted;

  function revoke() {
    if (!active) return;
    active = false;
    lifetime?.removeEventListener("abort", revoke);
    closeActionCache(session);
    for (const cancel of operations) cancel();
    operations.clear();
  }

  const session: ViewerSession = {
    isActive,
    async run(work, publish, onError) {
      if (!isActive()) return "cancelled";
      const controller = new AbortController();
      const pending = new Set<(cause: unknown) => void>();
      function cancel() {
        for (const reject of pending) reject(cancelled);
        pending.clear();
        controller.abort(cancelled);
      }
      operations.add(cancel);
      const open = () => isActive() && operations.has(cancel);

      function step<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (!open()) return Promise.reject(cancelled);
        let interrupt!: (cause: unknown) => void;
        const result = new Promise<T>((resolve, reject) => {
          interrupt = reject;
          pending.add(reject);
          start(controller.signal).then(resolve, reject);
        });
        return result.finally(() => {
          pending.delete(interrupt);
          if (!open()) throw cancelled;
        });
      }

      const client: ViewerClient = {
        query: (ref, ...args) => step(() => transport.query(ref, ...args)),
        // Any action not in READ_ONLY_ACTIONS may write (e.g. objects:writeScoped, records:bulkRegister), so invalidate before and after.
        action: (ref, ...args) => {
          const mutates = !READ_ONLY_ACTIONS.has(actionName(ref));
          if (mutates) invalidateActionCache(session);
          const pending = step(() => transport.action(ref, ...args));
          return mutates ? pending.finally(() => invalidateActionCache(session)) : pending;
        },
        // A write, answered or not, may change what the session's cached reads showed (action-cache.ts).
        mutation: (ref, ...args) => {
          invalidateActionCache(session);
          return step(() => transport.mutation(ref, ...args)).finally(() => invalidateActionCache(session));
        },
        step,
      };
      const result = await step(() => work(client)).then(
        value => ({ ok: true, value } as const),
        cause => ({ ok: false, cause } as const),
      );
      operations.delete(cancel);
      if (pending.size) cancel();
      if (!isActive()) return "cancelled";
      if (!result.ok) {
        onError(result.cause);
        return "failed";
      }
      publish(result.value);
      return "published";
    },
  };
  if (lifetime?.aborted) revoke();
  else lifetime?.addEventListener("abort", revoke, { once: true });
  return { session, revoke };
}
