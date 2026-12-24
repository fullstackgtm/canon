// Programmatic Headless Product Driver for CanonCRM.
// Lets tests and coding agents control the entire product deterministically without a browser:
// CRM records, HubSpot, Salesforce, Stripe Revenue + Billing/Credits, Slack, Unipile Gmail/Outlook/LinkedIn,
// Granola & call providers, Telnyx dialer, Outbound sequencers & Explee, Signals, AI, and HTTP routes.
import { api, app, convexSiteUrl, eventually, nextUrl, twins } from "./harness.ts";

export type AccountRow = { id: string; name: string; domain?: string; [k: string]: unknown };
export type ContactRow = { id: string; fullName?: string; email?: string; phone?: string; accountId?: string; [k: string]: unknown };

export type SyncRun = { provider: string; trigger: string; status: string; startedAt: number; counts?: Record<string, number>; error?: string };

export function createDriver() {
  const client = app();

  return {
    client,
    twins,
    eventually,

    /** Wait for the sync that connecting starts by itself. A scheduled poll may land in the same window, so it returns every run since `since`, none still going. */
    syncsSettled: (provider: string, since: number, timeoutMs = 120_000) =>
      eventually(`${provider} sync to finish`, async () => {
        const { syncRuns } = (await client.query(api.integrations.context, {})) as { syncRuns: SyncRun[] };
        const runs = syncRuns.filter((r) => r.provider === provider && r.startedAt >= since);
        return runs.some((r) => r.trigger !== "scheduled") && runs.every((r) => r.status !== "in_progress") && runs;
      }, timeoutMs),

    crm: {
      async upsertAccount(record: { name: string; domain: string; industry?: string; employees?: number; status?: string }, idempotencyKey: string) {
        return client.action(api.records.upsert, {
          object: "account",
          accounts: [record],
          idempotencyKey,
        }) as Promise<{ ids: string[] }>;
      },
      async upsertContact(
        record: { fullName: string; email?: string; phone?: string; title?: string; accountId?: string; linkedinUrl?: string },
        idempotencyKey: string,
      ) {
        return client.action(api.records.upsert, {
          object: "contact",
          contacts: [record],
          idempotencyKey,
        }) as Promise<{ ids: string[] }>;
      },
      async findAccounts(q: string, limit = 25): Promise<AccountRow[]> {
        const page = (await client.action(api.records.list, { filter: { q }, limit })) as { rows: AccountRow[] };
        return page.rows;
      },
      async findContacts(q: string, limit = 25): Promise<ContactRow[]> {
        const page = (await client.action(api.records.listContacts, { q, limit })) as { rows: ContactRow[] };
        return page.rows;
      },
    },

    hubspot: {
      connectWithToken: (token: string) => client.action(api.hubspotActions.connectWithToken, { token }),
      getAuthUrl: () => client.action(api.hubspotActions.getAuthUrl, {}) as Promise<{ authUrl: string }>,
      completeOAuth: (code: string, state: string) => client.action(api.hubspotActions.completeOAuth, { code, state }),
      syncAll: (full = false) => client.action(api.hubspotActions.syncAll, { full }),
      connection: () => client.query(api.hubspot.getConnection, {}),
      disconnect: () => client.mutation(api.hubspot.disconnect, {}),
    },

    salesforce: {
      connectWithCredentials: (args: { domainUrl: string; clientId: string; clientSecret: string }) =>
        client.action(api.salesforceActions.connectWithClientCredentials, args),
      getAuthUrl: () => client.action(api.salesforceActions.getAuthUrl, {}) as Promise<{ authUrl: string }>,
      completeOAuth: (code: string, state: string) => client.action(api.salesforceActions.completeOAuth, { code, state }),
      syncAll: () => client.action(api.salesforceActions.syncAll, {}),
      connection: () => client.query(api.salesforce.getConnection, {}),
      disconnect: () => client.mutation(api.salesforce.disconnect, {}),
    },

    stripe: {
      connectKey: (secretKey: string) => client.action(api.stripeActions.connect, { secretKey }),
      getAuthUrl: () => client.action(api.stripeActions.getAuthUrl, {}) as Promise<{ authUrl: string }>,
      completeOAuth: (code: string, state: string) => client.action(api.stripeActions.completeOAuth, { code, state }),
      backfillPreview: (args: { sinceIso?: string; pipeline?: string } = {}) => client.action(api.stripeActions.backfillPreview, args),
      status: () => client.query(api.stripe.status, {}),
      disconnect: () => client.mutation(api.stripe.disconnect, {}),
      billingSummary: () => client.query(api.billing.summary, {}),
      openPortal: () => client.action(api.billing.openPortal, {}) as Promise<{ url: string | null }>,
      creditsSummary: () => client.query(api.credits.summary, {}),
      buyCredits: (pack: number) => client.action(api.credits.buy, { pack }) as Promise<{ url: string | null }>,
    },

    slack: {
      connect: (url: string) => client.action(api.agentSlack.connect, { url }),
      status: () => client.query(api.agentSlack.status, {}),
      sendTest: () => client.action(api.agentSlack.sendTest, {}),
      disconnect: () => client.mutation(api.agentSlack.disconnect, {}),
    },

    email: {
      startConnect: (provider: "google" | "microsoft" = "google", contactId?: string) =>
        client.action(api.emailActions.startConnect, { provider, ...(contactId ? { contactId } : {}) }) as Promise<{ url: string | null }>,
      accounts: () => client.query(api.emailAccounts.mine, {}),
      sendToContact: (args: { accountId: string; contactId: string; subject: string; body: string }) =>
        client.action(api.emailActions.sendToContact, args),
      draftToContact: (args: { accountId: string; contactId: string; subject: string; body: string }) =>
        client.action(api.emailActions.draftToContact, args),
      disconnect: (accountId: string) => client.mutation(api.emailAccounts.disconnect, { accountId }),
      loggingMine: () => client.query(api.emailLog.mine, {}),
      regenerateLogging: () => client.mutation(api.emailLog.regenerate, {}),
    },

    linkedin: {
      startConnect: (args: { acceptRisk: true; riskTextVersion: string; timezone: string }) =>
        client.action(api.linkedinActions.startConnect, args) as Promise<{ url: string | null }>,
      mine: () => client.query(api.linkedin.mine, {}),
      disconnect: (accountId: string) => client.mutation(api.linkedin.disconnect, { accountId }),
    },

    calls: {
      connectProvider: (args: { provider: "granola" | "avoma" | "chorus" | "fathom"; apiKey: string; instanceUrl?: string; callsPath?: string }) =>
        client.mutation(api.callProviders.connect, args),
      disconnectProvider: (provider: "granola" | "avoma" | "chorus" | "fathom") =>
        client.mutation(api.callProviders.disconnect, { provider }),
      syncProvider: (provider: "granola" | "avoma" | "chorus" | "fathom") =>
        client.action(api.callProviderActions.syncProvider, { provider }),
      granolaStatus: () => client.query(api.granola.status, {}),
      listCalls: (limit = 50) => client.query(api.callIntelligence.listCalls, { limit }),
    },

    outbound: {
      connectSequencer: (args: { provider: "instantly" | "smartlead" | "emailbison"; apiKey: string; instanceUrl?: string }) =>
        client.action(api.audienceActions.connectSequencer, args),
      disconnectSequencer: (provider: "instantly" | "smartlead" | "emailbison") =>
        client.mutation(api.audiences.disconnectSequencer, { provider }),
      campaigns: (provider: "instantly" | "smartlead" | "emailbison") =>
        client.action(api.audienceActions.campaigns, { provider }),
      createAudience: (args: { name: string; filter: Array<Record<string, unknown>> }) =>
        client.mutation(api.audiences.create, args),
      pushAudience: (args: { audienceId: string; campaignId: string; expectToSend: number; provider: "instantly" | "smartlead" | "emailbison" }) =>
        client.action(api.audienceActions.push, args),
      connectExplee: (apiKey: string) => client.action(api.expleeActions.connect, { apiKey }),
      syncExpleeNow: () => client.action(api.expleeActions.syncNow, {}),
      expleeStatus: () => client.query(api.explee.status, {}),
      disconnectExplee: () => client.mutation(api.explee.disconnect, {}),
    },

    dialer: {
      addNumber: (number: string, label?: string) => client.mutation(api.dialer.addNumber, { number, ...(label ? { label } : {}) }),
      startSession: (args: { agentPhone?: string; numberId?: string; audio?: "phone" | "browser" }) =>
        client.mutation(api.dialer.startSession, args),
      callContact: (contactId: string) => client.action(api.dialerActions.callContact, { contactId }),
      endSession: () => client.mutation(api.dialer.endSession, {}),
      state: () => client.query(api.dialer.overview, {}),
    },

    signals: {
      status: () => client.query(api.signals.status, {}),
      setEnabled: (enabled: boolean) => client.mutation(api.signals.setEnabled, { enabled }),
      checkNow: () => client.mutation(api.signals.checkNow, {}),
      forAccount: (domain: string) => client.query(api.signals.forAccount, { domain }),
    },

    http: {
      get: (path: string, headers: Record<string, string> = {}) =>
        fetch(`${convexSiteUrl()}${path}`, { method: "GET", headers, redirect: "manual" }),
      post: (path: string, body: string, headers: Record<string, string> = {}) =>
        fetch(`${convexSiteUrl()}${path}`, { method: "POST", headers, body, redirect: "manual" }),
    },

    next: {
      get: (path: string, headers: Record<string, string> = {}) =>
        fetch(`${nextUrl()}${path}`, { method: "GET", headers, redirect: "manual" }),
    },
  };
}

export type CanonDriver = ReturnType<typeof createDriver>;
