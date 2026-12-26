export const INTEGRATIONS_AVAILABLE = {
  billing: { label: "Stripe billing", keys: ["STRIPE_BILLING_KEY"] },
  claude: { label: "Claude Code", keys: ["TOKEN_ENCRYPTION_KEY", "RECORD_SERVICE_URL", "RECORD_SERVICE_TOKEN"] },
  chatgpt: { label: "ChatGPT", keys: ["TOKEN_ENCRYPTION_KEY"] },
  // A person's own OpenAI, Anthropic or OpenRouter key (convex/aiKey.ts).
  aiKey: { label: "Your own AI key", keys: ["TOKEN_ENCRYPTION_KEY"] },
  openrouter: { label: "OpenRouter AI", keys: ["OPENROUTER_API_KEY"] },
  treg: { label: "treg data", keys: ["TREG_TOKEN"] },
  unipile: { label: "Gmail, Outlook and LinkedIn", keys: ["UNIPILE_API_KEY", "UNIPILE_DSN"] },
  // Bringing in a calendar by signing in (convex/hostedCalendar.ts): on once Canon's Unipile account has calendars turned on.
  unipileCalendar: { label: "Calendar sign-in", keys: ["UNIPILE_API_KEY", "UNIPILE_DSN"], flag: "UNIPILE_CALENDAR", value: "on" },
  // A person's own mailbox, linked directly (convex/ownMailbox.ts), on a self-hosted install only. Linking one refuses
  // without TOKEN_ENCRYPTION_KEY; the page stays, so a mailbox linked before the key was lost can still be unlinked.
  ownMailbox: { label: "Your own mailbox", keys: [], flag: "APP_ENVIRONMENT", value: "selfhost" },
  dialer: { label: "Telnyx dialer", keys: ["TELNYX_API_KEY", "TELNYX_CONNECTION_ID"] },
  // Only the CRMs' OAuth buttons: a workspace can always connect with a key it makes in HubSpot or Salesforce.
  hubspot: { label: "HubSpot sign-in", keys: ["HUBSPOT_CLIENT_ID", "HUBSPOT_CLIENT_SECRET"] },
  salesforce: { label: "Salesforce sign-in", keys: ["SALESFORCE_CLIENT_ID"] },
  email: { label: "Postmark email", keys: ["POSTMARK_SERVER_TOKEN", "POSTMARK_FROM_ADDRESS"] },
  // convex/emailLog.ts: the domain whose mail reaches /email-log/*, and the secret its adapter sends.
  emailLog: { label: "Email logging by BCC", keys: ["EMAIL_LOG_DOMAIN", "EMAIL_LOG_SECRET"] },
  scrapingbee: { label: "ScrapingBee", keys: ["SCRAPINGBEE_API_KEY"] },
  jev: { label: "Jev", keys: ["JEV_API_KEY"] },
  metronome: { label: "Metronome credits", keys: ["METRONOME_API_KEY"] },
  pi: { label: "Pi research", keys: ["CANON_PI_URL", "CANON_PI_SECRET"], flag: "CANON_PI_RESEARCH_ENABLED", value: "true" },
  recipeRuntime: { label: "Recipe runtime", keys: ["RECIPE_RUNTIME_URL", "RECIPE_RUNTIME_SECRET"] },
  recordService: { label: "Record service", keys: ["RECORD_SERVICE_URL", "RECORD_SERVICE_TOKEN"] },
} as const satisfies Record<string, { label: string; keys: readonly string[]; flag?: string; value?: string }>;

/** Either way a person links a mailbox: through Canon's Unipile account, or their own on a self-hosted install. */
export const MAILBOX_FEATURES = ["unipile", "ownMailbox"] as const satisfies readonly IntegrationFeature[];

export type IntegrationFeature = keyof typeof INTEGRATIONS_AVAILABLE;
export type IntegrationAvailability = Record<IntegrationFeature, boolean>;
export type IntegrationEnv = Readonly<Record<string, string | undefined>>;

export function integrationEnabled(feature: IntegrationFeature, env: IntegrationEnv = process.env): boolean {
  const definition: { keys: readonly string[]; flag?: string; value?: string } = INTEGRATIONS_AVAILABLE[feature];
  return definition.keys.every((key) => Boolean(env[key]?.trim())) &&
    (!definition.flag || env[definition.flag] === definition.value);
}

/** Whether a person can link a mailbox here at all. */
export const mailboxEnabled = (env: IntegrationEnv = process.env) => MAILBOX_FEATURES.some((feature) => integrationEnabled(feature, env));

export function integrationsAvailable(env: IntegrationEnv = process.env): IntegrationAvailability {
  return Object.fromEntries(Object.keys(INTEGRATIONS_AVAILABLE).map((key) => {
    const feature = key as IntegrationFeature;
    return [feature, integrationEnabled(feature, env)];
  })) as IntegrationAvailability;
}

export function integrationNeeds(feature: IntegrationFeature): string {
  const definition: { keys: readonly string[]; flag?: string; value?: string } = INTEGRATIONS_AVAILABLE[feature];
  return `Needs ${[...definition.keys, ...(definition.flag ? [`${definition.flag}=${definition.value}`] : [])].join(" and ")}`;
}

export const ACTION_INTEGRATIONS: Readonly<Record<string, IntegrationFeature | readonly IntegrationFeature[]>> = {
  "kernel.researchAccount": ["chatgpt", "openrouter"],
  "kernel.researchPeople": ["chatgpt", "openrouter"],
  "kernel.firstTouches": ["chatgpt", "claude"],
  "kernel.firstTouch": ["chatgpt", "claude"],
  "kernel.draftStep": ["chatgpt", "claude"],
  "kernel.redraftStep": ["chatgpt", "claude"],
  "kernel.checkNow": "chatgpt",
  "kernel.sendEmail": MAILBOX_FEATURES,
  "kernel.saveGmailDraft": MAILBOX_FEATURES,
  "kernel.callContact": "dialer",
  "kernel.checkSignals": "treg",
  "kernel.toggleSignals": "treg",
};

export function moduleRuntimeAvailable(manifest: { server?: string }, env: IntegrationEnv = process.env): boolean {
  return !manifest.server || integrationEnabled("recipeRuntime", env);
}

/**
 * True on self-hosted deployments (Docker image, selfhost-deploy, or local/convex auth).
 * Literal `process.env.*` accesses keep `scripts/selfhost/entrypoint.mjs`'s env scanner aware of them.
 */
export function isSelfHost(env?: IntegrationEnv): boolean {
  const appEnvironment = env ? env.APP_ENVIRONMENT : process.env.APP_ENVIRONMENT;
  const selfHostFlag = env ? env.NEXT_PUBLIC_CANON_SELFHOST : process.env.NEXT_PUBLIC_CANON_SELFHOST;
  const auth = env ? env.CANON_AUTH : process.env.CANON_AUTH;
  return appEnvironment === "selfhost" || selfHostFlag === "true" || auth === "local" || auth === "convex";
}
