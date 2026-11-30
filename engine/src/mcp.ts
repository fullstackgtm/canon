import type { ZodRawShape } from "zod/v4";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The MCP peers resolve normally when installed alongside this package, but
 * `npx -p fullstackgtm -p @modelcontextprotocol/sdk -p zod` skips installing
 * peers into the npx cache when the invoking project's node_modules already
 * satisfies them — and the cache can't reach the project's tree. Fall back to
 * resolving from the working directory: peer dependencies' natural home.
 */
async function importPeer<T>(specifier: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (error) {
    try {
      // Last-resort fallback to the invoking project's node_modules (the npx
      // landmine: peers there, fullstackgtm in the npx cache). This loads code
      // from the current working directory, so make it VISIBLE — running the
      // MCP server in an untrusted directory could otherwise silently load a
      // malicious `zod`/SDK from its node_modules.
      const projectRequire = createRequire(join(process.cwd(), "package.json"));
      const resolved = projectRequire.resolve(specifier);
      console.error(`fullstackgtm-mcp: loading peer "${specifier}" from the current directory (${resolved}). Only run the MCP server in a directory you trust.`);
      return (await import(pathToFileURL(resolved).href)) as T;
    } catch {
      throw error; // the original error carries the missing-peer signal mcp-bin reports on
    }
  }
}

const { McpServer } = await importPeer<typeof import("@modelcontextprotocol/sdk/server/mcp.js")>(
  "@modelcontextprotocol/sdk/server/mcp.js",
);
const { StdioServerTransport } = await importPeer<typeof import("@modelcontextprotocol/sdk/server/stdio.js")>(
  "@modelcontextprotocol/sdk/server/stdio.js",
);
const { z } = await importPeer<typeof import("zod/v4")>("zod/v4");
import { auditSnapshot, defaultPolicy } from "./audit.ts";
import { assertCanonicalSnapshot } from "./cli/shared.ts";
import { nearest } from "./cli/suggest.ts";
import { loadConfig, mergePolicy, resolveConfiguredRules } from "./config.ts";
import { applyPatchPlan } from "./connector.ts";
import { createHubspotConnector } from "./connectors/hubspot.ts";
import { createSalesforceConnector } from "./connectors/salesforce.ts";
import { createStripeConnector } from "./connectors/stripe.ts";
import {
  baseHomeDir,
  getCredential,
  resolveHubspotAccessToken,
  resolveSalesforceConnection,
} from "./credentials.ts";
import { generateDemoSnapshot } from "./demo.ts";
import type { FieldMappings } from "./mappings.ts";
import { formatPatchPlanRun, patchPlanToMarkdown } from "./format.ts";
import { verifyApprovalDigests } from "./integrity.ts";
import { createFilePlanStore } from "./planStore.ts";
import { builtinAuditRules } from "./rules.ts";
import { sampleSnapshot } from "./sampleData.ts";
import { normalizeTranscript, parseCall } from "./calls.ts";
import { extractInsightsLlm, resolveLlmCredential } from "./llm.ts";

import {
  computeFrontStates,
  createFileObservationStore,
  loadCaptureTexts,
  loadMarketConfig,
  validateObservationSet,
  verifyEvidenceSpans,
  type ObservationSet,
} from "./market.ts";
import { buildWorksheet } from "./marketClassify.ts";
import { resolveRecord } from "./resolve.ts";
import { suggestValues } from "./suggest.ts";
import { AGENT_SOURCE_KINDS, readFactBatch, submitFactBatch } from "./hostedFacts.ts";
import type { CanonicalGtmSnapshot, GtmConnector, PatchPlan } from "./types.ts";

function content(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

async function connectorFor(provider: string): Promise<GtmConnector> {
  if (provider === "hubspot") {
    const token = process.env.HUBSPOT_ACCESS_TOKEN ?? (await resolveHubspotAccessToken());
    if (!token) {
      throw new Error(
        "No HubSpot credentials. Run `fullstackgtm login hubspot` or set HUBSPOT_ACCESS_TOKEN in the MCP server environment.",
      );
    }
    return createHubspotConnector({
      getAccessToken: () => token,
      apiBaseUrl: process.env.HUBSPOT_API_BASE_URL,
    });
  }
  if (provider === "salesforce") {
    const connection =
      process.env.SALESFORCE_ACCESS_TOKEN && process.env.SALESFORCE_INSTANCE_URL
        ? {
            accessToken: process.env.SALESFORCE_ACCESS_TOKEN,
            instanceUrl: process.env.SALESFORCE_INSTANCE_URL,
          }
        : await resolveSalesforceConnection();
    if (!connection) {
      throw new Error(
        "No Salesforce credentials. Run `fullstackgtm login salesforce` or set SALESFORCE_ACCESS_TOKEN and SALESFORCE_INSTANCE_URL in the MCP server environment.",
      );
    }
    return createSalesforceConnector({
      getConnection: () => connection,
      fieldMappings:
        ((connection as { fieldMappings?: unknown }).fieldMappings as
          | FieldMappings
          | undefined) ?? undefined,
    });
  }
  if (provider === "stripe") {
    const key = process.env.STRIPE_SECRET_KEY ?? getCredential("stripe")?.accessToken;
    if (!key) {
      throw new Error(
        "No Stripe credentials. Run `fullstackgtm login stripe` or set STRIPE_SECRET_KEY in the MCP server environment.",
      );
    }
    return createStripeConnector({ getApiKey: () => key });
  }
  const providerSuggestion = nearest(provider.toLowerCase(), ["hubspot", "salesforce", "stripe"], 3);
  throw new Error(
    `Unknown provider: ${provider}.${providerSuggestion ? ` Did you mean ${providerSuggestion}?` : ""} ` +
      "Supported providers: hubspot, salesforce, stripe",
  );
}

function isWithin(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

function resolveMcpInputPath(input: string): string {
  const cwd = realpathSync(process.cwd());
  const requested = resolve(cwd, input);
  if (!isWithin(cwd, requested)) {
    throw new Error("MCP file inputs must be non-credential files inside the working directory.");
  }
  const file = realpathSync(requested);
  const home = resolve(baseHomeDir());
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const secret = /^(?:\.env|\.?credentials?(?:[._-]|$)|\.?secrets?(?:[._-]|$)|id_(?:rsa|dsa|ecdsa|ed25519)|\.plan-signing-key$|\.(?:ssh|aws|gnupg|netrc|npmrc|pypirc)$|service[-_]account(?:[._-]|$))|\.(?:key|pem|p12|pfx|keystore)$/i;
  for (const path of [requested, file]) {
    if (!isWithin(cwd, path) || isWithin(home, path) || isWithin(realHome, path) ||
        relative(cwd, path).split(sep).some((part) => secret.test(part))) {
      throw new Error("MCP file inputs must be non-credential files inside the working directory.");
    }
  }
  if (!statSync(file).isFile()) throw new Error("MCP file inputs must be regular files.");
  return file;
}

async function readSnapshot(
  provider?: string,
  inputPath?: string,
): Promise<CanonicalGtmSnapshot> {
  if (provider === "demo") return generateDemoSnapshot();
  if (provider && provider !== "sample") {
    const connector = await connectorFor(provider);
    return connector.fetchSnapshot();
  }
  if (!inputPath) return sampleSnapshot;
  return assertCanonicalSnapshot(
    JSON.parse(readFileSync(resolveMcpInputPath(inputPath), "utf8")),
    inputPath,
  );
}

function packageVersion() {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function strictSchema<T extends ZodRawShape>(shape: T) {
  return z.object(shape).strict();
}

type ToolDefinition = {
  name: string;
  // Whether the tool can write to a CRM. Everything else reads, or writes
  // only local workspace state (market_observe appends to the local
  // observation store).
  writesCrm: boolean;
  config: { title: string; description: string; inputSchema?: unknown };
  // Args are validated by the SDK against config.inputSchema before the
  // handler runs; the loose typing here is what lets one table drive a
  // registration loop instead of per-call generics.
  handler: (args: any) => Promise<ReturnType<typeof content>> | ReturnType<typeof content>;
};

// Single registration table. startMcpServer() registers exactly this list,
// and fullstackgtm_capabilities reports its names from the same array — the
// advertised inventory cannot drift from what is actually registered.
// (A hand-written parallel tool list was a core defect of the first pass at
// a capabilities tool, which reported 4 of the 8 registered tools.)
const toolDefinitions: ToolDefinition[] = [
  {
    name: "fullstackgtm_audit",
    writesCrm: false,
    config: {
      title: "GTM Ops Audit",
      description:
        "Run a dry-run GTM hygiene audit and return a reviewable patch plan. " +
        "Sources: the realistic zero-credential demo CRM (provider: \"demo\" — richest test data), " +
        "the minimal sample dataset, a snapshot file, or a live provider.",
      inputSchema: strictSchema({
        provider: z.enum(["sample", "demo", "hubspot", "salesforce", "stripe"]).optional(),
        inputPath: z.string().optional(),
        configPath: z.string().optional(),
        rules: z.array(z.string()).optional(),
        output: z.enum(["json", "markdown"]).optional(),
        today: z.string().optional(),
        staleDealDays: z.number().int().positive().optional(),
      }),
    },
    handler: async ({ provider, inputPath, configPath, rules, output, today, staleDealDays }) => {
      const loaded = configPath ? loadConfig(resolveMcpInputPath(configPath)) : null;
      if (loaded?.config.rulePackages?.length) {
        throw new Error(
          "MCP refuses executable rulePackages from tool-call configPath. " +
            "MCP plugin execution is disabled because mutable tool-call paths are not a durable code-trust boundary. " +
            "Run reviewed plugins through the CLI with --config <path> --allow-plugins instead.",
        );
      }
      const policy = mergePolicy(defaultPolicy(today), loaded?.config);
      if (today) policy.today = today;
      if (staleDealDays !== undefined) policy.staleDealDays = staleDealDays;
      const ruleSet = await resolveConfiguredRules(loaded, undefined, {
        disableRulePackages: true,
      });
      const selected = rules?.length
        ? ruleSet.filter((rule: { id: string }) => rules.includes(rule.id))
        : ruleSet;
      const plan = auditSnapshot(await readSnapshot(provider, inputPath), policy, selected);
      return content(output === "markdown" ? patchPlanToMarkdown(plan) : plan);
    },
  },
  {
    name: "fullstackgtm_suggest",
    writesCrm: false,
    config: {
      title: "Suggest Placeholder Values",
      description:
        "Derive values for a plan's requires_human_* placeholder operations from snapshot " +
        "evidence (account-name matching, contact associations), with confidence levels and " +
        "reasons. Read-only; feed accepted values into fullstackgtm_apply's valueOverrides.",
      inputSchema: strictSchema({
        planPath: z.string(),
        provider: z.enum(["sample", "demo", "hubspot", "salesforce", "stripe"]).optional(),
        inputPath: z.string().optional(),
      }),
    },
    handler: async ({ planPath, provider, inputPath }) => {
      const plan = JSON.parse(readFileSync(resolveMcpInputPath(planPath), "utf8")) as PatchPlan;
      const snapshot = await readSnapshot(provider, inputPath);
      return content({ suggestions: suggestValues(plan, snapshot) });
    },
  },
  {
    name: "fullstackgtm_call_parse",
    writesCrm: false,
    config: {
      title: "Parse Call Transcript",
      description:
        "Parse a call transcript (Speaker:/[Speaker]: lines or Granola utterance JSON) into " +
        "canonical segments, insights, and GtmEvidence records. extractor: 'auto' (default) " +
        "uses LLM extraction when an Anthropic/OpenAI key is configured in the server " +
        "environment or credential store, else the free deterministic keyword baseline; " +
        "'llm' and 'deterministic' force either. Read-only; every insight is provenance-marked.",
      inputSchema: strictSchema({
        transcript: z.string().optional(),
        transcriptPath: z.string().optional(),
        title: z.string().optional(),
        source: z.enum(["gong", "chorus", "fathom", "avoma", "manual", "csv", "unknown"]).optional(),
        extractor: z.enum(["auto", "llm", "deterministic"]).optional(),
        model: z.string().optional(),
      }),
    },
    handler: async ({ transcript, transcriptPath, title, source, extractor, model }) => {
      const raw =
        transcript ??
        (transcriptPath ? readFileSync(resolveMcpInputPath(transcriptPath), "utf8") : null);
      if (!raw) throw new Error("Provide transcript (text) or transcriptPath (file).");
      const mode = extractor ?? "auto";
      const credential = mode === "deterministic" ? null : resolveLlmCredential();
      if (mode === "llm" && !credential) {
        throw new Error(
          "extractor 'llm' needs an API key: set ANTHROPIC_API_KEY or OPENAI_API_KEY in the MCP server environment, or store one with `fullstackgtm login anthropic|openai`.",
        );
      }
      if (credential) {
        const normalized = normalizeTranscript(raw);
        const { insights, model: used } = await extractInsightsLlm(normalized, {
          ...credential,
          model,
          title,
        });
        return content(
          parseCall(raw, { title, sourceSystem: source, insights, extractor: `llm:${credential.provider}:${used}` }),
        );
      }
      return content(parseCall(raw, { title, sourceSystem: source }));
    },
  },
  {
    name: "fullstackgtm_resolve",
    writesCrm: false,
    config: {
      title: "Resolve Record (create gate)",
      description:
        "Before creating a CRM record, check whether it already exists. Returns a verdict " +
        "(exists | ambiguous | safe_to_create) with matches and a reason, using the same " +
        "identity keys as the audit/merge engines (account domain, contact email, open-deal " +
        "key). Read-only. Never create on 'exists' or 'ambiguous'.",
      inputSchema: strictSchema({
        objectType: z.enum(["account", "contact", "deal"]),
        name: z.string().optional(),
        domain: z.string().optional(),
        email: z.string().optional(),
        accountId: z.string().optional(),
        provider: z.enum(["sample", "demo", "hubspot", "salesforce", "stripe"]).optional(),
        inputPath: z.string().optional(),
      }),
    },
    handler: async ({ objectType, name, domain, email, accountId, provider, inputPath }) => {
      const snapshot = await readSnapshot(provider, inputPath);
      return content(resolveRecord(snapshot, { objectType, name, domain, email, accountId }));
    },
  },
  {
    name: "fullstackgtm_rules",
    writesCrm: false,
    config: {
      title: "List Audit Rules",
      description: "List the built-in deterministic audit rules with ids and descriptions.",
      inputSchema: strictSchema({}),
    },
    handler: async () => {
      return content(
        builtinAuditRules.map(({ id, title, description }) => ({ id, title, description })),
      );
    },
  },
  {
    name: "fullstackgtm_apply",
    writesCrm: true,
    config: {
      title: "Apply Approved Patch Operations",
      description:
        "Apply a stored, human-approved patch plan through a provider connector. The plan, " +
        "approved operation ids, and concrete placeholder values are loaded exclusively from " +
        "the local plan store and verified against its HMAC approval digests. Callers cannot " +
        "supply or widen approvals. Every apply run is recorded so `plans show` and " +
        "`audit-log export` include it.",
      inputSchema: strictSchema({
        provider: z.enum(["hubspot", "salesforce"]),
        planId: z.string().regex(/^[\w.-]+$/),
        output: z.enum(["json", "markdown"]).optional(),
      }),
    },
    handler: async ({ provider, planId, output }) => {
      // The store is the only authority accepted over MCP. In particular, do
      // not accept a plan body/path, approval ids, or value overrides from the
      // agent call: combining proposal and approval in one call defeats the
      // human approval boundary the plan lifecycle is meant to enforce.
      const store = createFilePlanStore();
      const stored = await store.get(planId);
      if (!stored) {
        throw new Error(
          `No stored plan with id ${planId}. Save it with \`fullstackgtm audit --save\`, then approve it with \`fullstackgtm plans approve\`.`,
        );
      }
      if (stored.status !== "approved") {
        throw new Error(
          `Plan ${planId} is ${stored.status}; approve operations first with ` +
            `\`fullstackgtm plans approve ${planId} --operations <ids|all>\`.`,
        );
      }
      if (stored.approvedOperationIds.length === 0) {
        throw new Error(`Plan ${planId} has no approved operations.`);
      }
      if (!stored.approvalDigests) {
        throw new Error(
          `Refusing to apply plan ${planId}: it was approved without integrity signatures ` +
            "(approved before 0.26.0, or its signatures were removed). Re-approve it with " +
            `\`fullstackgtm plans approve ${planId} --operations <ids|all>\`.`,
        );
      }
      const verification = verifyApprovalDigests(
        stored.plan,
        stored.approvedOperationIds,
        stored.valueOverrides,
        stored.approvalDigests,
      );
      if (!verification.ok) {
        const detail =
          verification.reason === "no_key"
            ? "the plan-signing key is missing (was this plan approved on another machine?). Re-approve it here with `fullstackgtm plans approve`."
            : `these operations differ from what was approved: ${verification.tampered.join(", ")}. ` +
              "The stored plan or approved values changed after approval — review and re-approve.";
        throw new Error(`Refusing to apply plan ${planId}: ${detail}`);
      }

      const connector = await connectorFor(provider);
      // Claim only after all preflight checks and credential resolution. The
      // atomic store transition prevents a second CLI/MCP process from
      // applying the same approval concurrently.
      const claimed = await store.claimApply(planId, { provider, source: "mcp" });
      const claimedVerification = verifyApprovalDigests(
        claimed.stored.plan,
        claimed.stored.approvedOperationIds,
        claimed.stored.valueOverrides,
        claimed.stored.approvalDigests,
      );
      if (!claimedVerification.ok) {
        await store.abortApplyPreflight(
          planId,
          claimed.claimId,
          "Approval integrity verification failed after the claim and before provider I/O.",
        );
        throw new Error(
          `Refusing to apply plan ${planId}: the claimed plan differs from what was approved: ` +
            `${claimedVerification.tampered.join(", ") || "signing key unavailable"}.`,
        );
      }
      let run;
      try {
        run = await applyPatchPlan(connector, claimed.stored.plan, {
          approvedOperationIds: claimed.stored.approvedOperationIds,
          valueOverrides: claimed.stored.valueOverrides,
        });
      } catch (error) {
        await store.markApplyUncertain(planId, claimed.claimId);
        throw error;
      }
      await store.recordRun(claimed.stored.plan.id, run, claimed.claimId);
      const governance = {
        planSource: "store" as const,
        approvalDigestsVerified: true,
        runRecorded: true,
      };
      if (output === "markdown") {
        return content(
          `${formatPatchPlanRun(run)}\n\nGovernance: plan source ${governance.planSource}; ` +
            "approval digests verified; run recorded on the stored plan (audit-log export includes it).",
        );
      }
      return content({ ...run, governance });
    },
  },
  {
    name: "fullstackgtm_market_worksheet",
    writesCrm: false,
    config: {
      title: "Market Map Classification Worksheet",
      description:
        "Get everything needed to classify ONE vendor's messaging intensity for a market map: " +
        "the claim taxonomy with judging definitions, the surface rule, and the captured page " +
        "texts. Read each claim's definition, judge loud/quiet/absent from the page texts only, " +
        "and quote verbatim spans (≤300 chars) for every loud/quiet reading. Submit the full " +
        "ObservationSet via fullstackgtm_market_observe — quotes are verified character-for-" +
        "character against the captures, so never paraphrase.",
      inputSchema: strictSchema({
        vendorId: z.string(),
        configPath: z.string().optional().describe("Path to market.config.json (default ./market.config.json)"),
        captureRun: z.string().optional(),
      }),
    },
    handler: async ({ vendorId, configPath, captureRun }) => {
      const config = loadMarketConfigOrHint(configPath ?? "market.config.json");
      return content(buildWorksheet(config, vendorId, { captureRun }));
    },
  },
  {
    name: "fullstackgtm_market_observe",
    writesCrm: false,
    config: {
      title: "Submit Market Map Observations",
      description:
        "Submit a complete ObservationSet (every vendor × claim cell) for a market map run. " +
        "Validates coverage, the verbatim-evidence rule, and mechanically verifies every quoted " +
        "span against the stored capture it cites. Returns problems if rejected; nothing is " +
        "stored unless the whole set passes. Observations are append-only — use a new runLabel.",
      inputSchema: strictSchema({
        observationsPath: z.string().describe("Path to the ObservationSet JSON file"),
        configPath: z.string().optional().describe("Path to market.config.json (default ./market.config.json)"),
      }),
    },
    handler: async ({ observationsPath, configPath }) => {
      const config = loadMarketConfigOrHint(configPath ?? "market.config.json");
      const set = JSON.parse(readFileSync(resolveMcpInputPath(observationsPath), "utf8")) as ObservationSet;
      const problems = validateObservationSet(config, set);
      const failures = verifyEvidenceSpans(set.observations, loadCaptureTexts(config.category));
      if (problems.length > 0 || failures.length > 0) {
        return content({
          accepted: false,
          problems,
          spanFailures: failures.map((failure) => `${failure.vendorId} × ${failure.claimId}: ${failure.problem}`),
        });
      }
      await createFileObservationStore(config.category).append(set);
      const fronts = computeFrontStates(config, set);
      return content({ accepted: true, runLabel: set.runLabel, observations: set.observations.length, fronts });
    },
  },
  {
    name: "fullstackgtm_propose_facts",
    writesCrm: false,
    config: {
      title: "Propose Facts",
      description:
        "Submit a batch of proposed facts about deals, accounts or contacts (entityType; an account or contact " +
        "named by its recordId that isn't in Canon yet goes on the ledger first, when you see it and may edit it) to " +
        "the paired CanonCRM workspace's review queue " +
        "(the agent write gate). Proposed facts change no canonical value and write nothing to a CRM " +
        "until a person accepts them, or an org's auto-accept rule accepts them after an independent " +
        "check against their evidence. Facts for fields the source does not own (by default a deal's owner, " +
        "amount, stage, forecast category, closed/won; an account's name, domain, owner) are rejected. Accounts and contacts " +
        "take custom.<slug> attributes. Include evidence (a quote, call " +
        "segment or URL) with every fact. Requires `fullstackgtm login`.",
      inputSchema: strictSchema({
        agentId: z.string().min(1).max(200),
        sourceKind: z.enum(AGENT_SOURCE_KINDS),
        title: z.string().min(1).max(200),
        reason: z.string().max(2000).optional(),
        facts: z.array(z.object({
          entityType: z.enum(["opportunity", "account", "contact"]).optional(),
          dealId: z.string().optional(),
          accountId: z.string().optional(),
          contactId: z.string().optional(),
          crmProvider: z.enum(["salesforce", "hubspot"]).optional(),
          crmId: z.string().optional(),
          entityId: z.string().optional(),
          recordId: z.string().optional(),
          domain: z.string().optional(),
          email: z.string().optional(),
          attribute: z.string(),
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
          evidence: z.string().max(4000).optional(),
          confidence: z.number().min(0).max(1).optional(),
          validFrom: z.number().int().optional(),
        }).strict()).min(1).max(500),
      }),
    },
    handler: async (batch) => {
      const out = await submitFactBatch(batch);
      if (out.status === "unpaired") throw new Error("Not paired with the hosted app; run `fullstackgtm login`.");
      if (out.status === "error") throw new Error(out.reason);
      return content(out.result);
    },
  },
  {
    name: "fullstackgtm_fact_batch_status",
    writesCrm: false,
    config: {
      title: "Proposed Fact Batch Status",
      description: "Read a proposed-fact batch's review status: how many facts are proposed, accepted or rejected, and each fact's decision.",
      inputSchema: strictSchema({ batchId: z.string().min(1).max(100) }),
    },
    handler: async ({ batchId }) => {
      const out = await readFactBatch(batchId);
      if (out.status === "unpaired") throw new Error("Not paired with the hosted app; run `fullstackgtm login`.");
      if (out.status === "error") throw new Error(out.reason);
      return content(out.result);
    },
  },
];

// Registered first so agents that list tools see the contract entry up top.
// Its payload closes over the registration table, so the reported inventory
// is derived, not hand-maintained.
toolDefinitions.unshift({
  name: "fullstackgtm_capabilities",
  writesCrm: false,
  config: {
    title: "CanonCRM Capabilities",
    description:
      "Machine-readable contract for this MCP server: the tool inventory (derived from the " +
      "server's own registration table, with per-tool CRM-write flags), safety defaults, and " +
      "the CLI entrypoints for everything the tools don't cover.",
    inputSchema: strictSchema({}),
  },
  handler: async () =>
    content({
      ok: true,
      tool: "fullstackgtm",
      version: packageVersion(),
      planFirst: true,
      mcpTools: toolDefinitions.map(({ name, writesCrm, config }) => ({
        name,
        title: config.title,
        writesCrm,
      })),
      safety:
        "Only tools flagged writesCrm can reach a CRM; fullstackgtm_apply writes only operations " +
        "from a stored plan whose ids and values were human-approved and HMAC-verified.",
      server: { command: "npx -y fullstackgtm-mcp" },
      cli: {
        command: "npx fullstackgtm <command> [--json]",
        capabilities: "npx fullstackgtm capabilities --json",
        agentGuide: "npx fullstackgtm robot-docs",
      },
      examples: [
        "npx -y fullstackgtm-mcp",
        "npx fullstackgtm capabilities --json",
        "npx fullstackgtm audit --demo --json",
      ],
    }),
});

/** The server with every tool registered, unconnected (tests connect it in-process). */
export function createMcpServer(): InstanceType<typeof McpServer> {
  const server = new McpServer({
    name: "fullstackgtm",
    version: packageVersion(),
  });

  for (const tool of toolDefinitions) {
    // The table is loosely typed so it can drive one loop; the SDK still
    // validates every call against the zod inputSchema at runtime.
    server.registerTool(tool.name, tool.config as never, tool.handler as never);
  }
  return server;
}

export async function startMcpServer() {
  await createMcpServer().connect(new StdioServerTransport());
}

function loadMarketConfigOrHint(path: string): ReturnType<typeof loadMarketConfig> {
  try {
    return loadMarketConfig(resolveMcpInputPath(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No market config at ${path} — run \`fullstackgtm market init --category <name>\` in that directory first, or pass configPath.`,
      );
    }
    throw error;
  }
}
