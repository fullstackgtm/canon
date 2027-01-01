import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference, type FunctionReturnType, type OptionalRestArgs } from "convex/server";
import { closeActionCache, invalidateActionCache } from "./action-cache.ts";
import { ConnectionLost, isConnectionLost } from "./connection-lost.ts";

/**
 * Actions that write nothing, and at most have the record service catch up with the ledger (`nudgeProjector`), which is
 * the same however often it is asked. One the connection cut off is asked again.
 */
const REPEATABLE_READS: ReadonlySet<string> = new Set([
  "accountHandovers:toStart",
  "activityTargets:forRecord",
  "addRecords:chosenAccounts",
  "addRecords:lookup",
  "associations:related",
  "associations:relatedBatch",
  "audienceActions:exportViewCsv",
  "audienceActions:previewDefinition",
  "buyerReplies:forHome",
  "callImports:forMeetingScoped",
  "callImports:statusScoped",
  "callList:forHome",
  "canonEntities:fitCitationsScoped",
  "canonGate:entityReceiptsScoped",
  "canonGate:reviewQueueScoped",
  "companyPeople:read",
  "companySystems:cachedForAccount",
  "companyWebFacts:cachedForAccount",
  "conversationView:forRecord",
  "conversationView:threadScoped",
  "dataHealth:read",
  "dealCommittee:forCompany",
  "dealCommittee:forDeal",
  "dealEmails:forDealScoped",
  "dealEmails:openFile",
  "dealEmails:unconfirmedScoped",
  "dealPlays:get",
  "dealPlays:list",
  "dealQuarter:outlook",
  "deals:forCompanyScoped",
  "deals:overview",
  "deals:search",
  "dialer:contactCallsScoped",
  "duplicates:list",
  "emailHistory:language",
  "emailHistory:lastNote",
  "employmentChecks:forPerson",
  "employmentChecks:suggestions",
  "enquiries:forHome",
  "firstEmails:forHome",
  "followUps:forHome",
  "granola:meetingsScoped",
  "importUndo:preview",
  "leadConversion:preview",
  "lostBuyers:forHome",
  "meetingInvitations:look",
  "meetings:about",
  "meetings:forHome",
  "modules:pacing",
  "modules:pickCallScoped",
  "modules:previewDevelopment",
  "modules:previewInstall",
  "modules:readiness",
  "modules:records",
  "modules:transcriptScoped",
  "objects:groups",
  "objects:historyScoped",
  "objects:job",
  "objects:list",
  "objects:read",
  "objects:search",
  "objects:searchText",
  "observations:firstLinkedinScoped",
  "observations:forContactScoped",
  "outreach:answers",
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
  "signals:forAccountScoped",
  "signals:heatByDomainScoped",
  "signals:logScoped",
  "stageHistory:run",
  "suppressions:forPerson",
  "suppressions:mayContact",
  "unanswered:forHome",
  "unanswered:last",
]);

/**
 * Reads that write on the side, though nothing a cached read shows: a daily allowance, a renewed mailbox sign-in, a kept
 * count, a lookup they start. Never asked twice for one request. A read that reaches any write belongs here.
 */
const READS_THAT_WRITE: ReadonlySet<string> = new Set([
  "addRecords:marketSizes",
  "addRecords:previewMarket",
  "audienceActions:preview",
  "calendarFeedActions:free",
  "callImportActions:look",
  "csvImports:preview",
  "dealTwins:list",
  "emailThreads:withPerson",
  "icps:rankingGaps",
  "moduleTrials:run",
  "modules:pagePdf",
  "modules:report",
  "theirEmail:read",
]);

/** How often a read the connection cut off is asked again. Each time takes another restart of the connection. */
const REPEATS = 3;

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
        // Any action in neither set may write (e.g. objects:writeScoped, records:bulkRegister), so invalidate before and after.
        action: (ref, ...args) => {
          const name = actionName(ref);
          const repeatable = REPEATABLE_READS.has(name);
          const mutates = !repeatable && !READS_THAT_WRITE.has(name);
          const ask = (left: number): Promise<FunctionReturnType<typeof ref>> => transport.action(ref, ...args).catch((cause: unknown) => {
            if (!isConnectionLost(cause)) throw cause;
            if (left === 0 || !open()) throw new ConnectionLost({ read: !mutates, repeatable }, cause);
            return ask(left - 1);
          });
          if (mutates) invalidateActionCache(session);
          const pending = step(() => ask(repeatable ? REPEATS : 0));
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
