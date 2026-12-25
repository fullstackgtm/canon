import { callGate } from "./callGate.ts";
import { DEFAULT_MODELS, forcedToolCall, type LlmCallOptions } from "./llm.ts";
import {
  loadCaptureTexts,
  observationId,
  verifyEvidenceSpans,
  type CaptureEntry,
  type MarketClaim,
  type MarketConfig,
  type MarketObservation,
  type MarketStore,
  type ObservationSet,
  type SpanVerificationFailure,
} from "./market.ts";
import { MARKET_CAPTURE_STAGES, nullProgressEmitter, type ProgressEmitter } from "./progress.ts";

/**
 * LLM intensity classification for the market map — the same
 * semi-deterministic posture as call extraction, with one upgrade calls
 * can't have: because the source pages are stored captures, every quoted
 * span is verified mechanically against the capture it cites before the
 * observation is accepted. A reading whose quote isn't verbatim on the page
 * bounces back to the model once with the failures named; if it still can't
 * quote the page, classification fails rather than storing unverifiable
 * evidence.
 *
 * Deterministic parts stay deterministic: vendors with no usable captures
 * score UNOBSERVABLE on every claim without an LLM call, and front states
 * downstream are computed from the store, never from model output.
 */

// Bound cost and context: a vendor's pages are classified in one call.
const MAX_DOSSIER_CHARS = 48_000;
/** Vendors classified at once, one model call each. */
const VENDORS_AT_ONCE = 4;

const CLASSIFY_INSTRUCTIONS = `Classify this vendor's messaging intensity for EVERY claim listed.
Rules:
- Judge ONLY from the captured pages below. Do not use outside knowledge of the vendor.
- intensity per the surface rule: "loud" = hero copy or a top-level-nav named product/program with a dedicated page; "quiet" = present on any page below that; "absent" = nowhere in the captures.
- evidence quotes MUST be verbatim spans copied exactly from the captured text (≤300 chars). Every loud or quiet reading needs at least one quote. If you cannot quote it, the reading is absent.
- An explicit disavowal ("we do not offer X", "call 988") is absent — put the disavowal quote in reason, it is informative signal.
- url must be the page the quote came from, exactly as given in the page headers below.
- reason: one reviewer-facing sentence.
- Return a reading for every claim id. Never invent claim ids.`;

const classifySchema = (claimIds: string[]) =>
  ({
    type: "object",
    required: ["readings"],
    properties: {
      readings: {
        type: "array",
        items: {
          type: "object",
          required: ["claimId", "intensity", "confidence", "reason", "evidence"],
          properties: {
            claimId: { type: "string", enum: claimIds },
            intensity: { type: "string", enum: ["loud", "quiet", "absent"] },
            confidence: { type: "string", enum: ["high", "medium", "low"] },
            reason: { type: "string", description: "One reviewer-facing sentence." },
            evidence: {
              type: "array",
              items: {
                type: "object",
                required: ["quote", "url"],
                properties: {
                  quote: { type: "string", description: "VERBATIM span copied exactly from the captured page text. Never paraphrase." },
                  url: { type: "string", description: "The page URL the quote came from, exactly as shown in the page header." },
                },
              },
            },
          },
        },
      },
    },
  }) as const;

type LlmReading = {
  claimId: string;
  intensity: "loud" | "quiet" | "absent";
  confidence: "high" | "medium" | "low";
  reason: string;
  evidence: Array<{ quote: string; url: string }>;
};

function buildDossier(entries: CaptureEntry[], textByHash: Map<string, string>): string {
  const pages = entries
    .filter((entry) => entry.captureHash && textByHash.has(entry.captureHash))
    .map((entry) => ({ entry, text: textByHash.get(entry.captureHash as string) as string }));
  if (pages.length === 0) return "";
  const budget = Math.floor(MAX_DOSSIER_CHARS / pages.length);
  return pages
    .map(({ entry, text }) => {
      const body =
        text.length <= budget
          ? text
          : `${text.slice(0, budget / 2)}\n[... middle of page truncated ...]\n${text.slice(-budget / 2)}`;
      return `=== PAGE (${entry.kind}) ${entry.url} ===\n${body}`;
    })
    .join("\n\n");
}

function claimsBlock(claims: MarketClaim[]): string {
  return claims
    .map((claim) => `- ${claim.id}: ${claim.capability}\n  How to judge: ${claim.definition}`)
    .join("\n");
}

export type ClassifyMarketOptions = {
  llm: LlmCallOptions;
  /** Observation run label to produce; must be new (the store is append-only). */
  runLabel: string;
  /** Capture run to classify; defaults to the most recent run in the manifest. */
  captureRun?: string;
  /** Restrict to these vendor ids (e.g. one new vendor); defaults to all. */
  vendors?: string[];
  /** Captures directory override (tests); defaults to the profile market home. */
  capturesDir?: string;
  /** Storage seam: when given, captures are read through it instead of the file layout. */
  store?: MarketStore;
  now?: () => Date;
  /** Called as each vendor starts, with how many are done (presentation only — a throwing callback never fails the run). */
  onVendor?: (done: number, total: number, vendorId: string) => void;
  /**
   * Progress emission over MARKET_CAPTURE_STAGES (the "classify" stage, items
   * per vendor). Presentation-only: a throwing listener never fails the run.
   */
  progress?: ProgressEmitter;
};

export type ClassifyMarketResult = {
  set: ObservationSet;
  model: string;
  /** Cells where the model's quote failed mechanical verification and the retry fixed it. */
  retriedVendorIds: string[];
};

export async function classifyMarket(
  config: MarketConfig,
  options: ClassifyMarketOptions,
): Promise<ClassifyMarketResult> {
  const model = options.llm.model ?? DEFAULT_MODELS[options.llm.provider];
  const progress = options.progress ?? nullProgressEmitter();
  const { entries, textByHash } = options.store
    ? await options.store.loadCaptureTexts()
    : loadCaptureTexts(config.category, options.capturesDir);
  if (entries.length === 0) {
    throw new Error(`No captures for ${config.category} — run \`market capture\` first`);
  }
  const captureRun = options.captureRun ?? entries[entries.length - 1].runLabel;
  const runEntries = entries.filter((entry) => entry.runLabel === captureRun);
  if (runEntries.length === 0) {
    throw new Error(`No captures for run "${captureRun}" — available: ${[...new Set(entries.map((e) => e.runLabel))].join(", ")}`);
  }
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  const vendorIds = options.vendors ?? config.vendors.map((vendor) => vendor.id);
  const claimIds = config.claims.map((claim) => claim.id);

  const unknown = vendorIds.find((id) => !config.vendors.some((vendor) => vendor.id === id));
  if (unknown !== undefined) throw new Error(`Unknown vendor "${unknown}"`);

  // One vendor that can't be classified fails the whole set, so its failure also ends every other call.
  const stop = new AbortController();
  const gate = callGate(options.llm, VENDORS_AT_ONCE, { signal: stop.signal });
  const send = options.llm.fetchImpl ?? fetch;
  const llm: LlmCallOptions = {
    ...options.llm,
    fetchImpl: (input, init) => send(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal }),
  };
  let done = 0;
  const started = (vendorId: string) => {
    try {
      options.onVendor?.(done, vendorIds.length, vendorId);
    } catch {
      // progress is presentation-only
    }
    progress.note(vendorId);
  };

  const classifyVendor = async (vendor: MarketConfig["vendors"][number]): Promise<{ observations: MarketObservation[]; retried: boolean }> => {
    const vendorId = vendor.id;
    const vendorEntries = runEntries.filter((entry) => entry.vendorId === vendorId);
    const hashByUrl = new Map(
      vendorEntries.filter((entry) => entry.captureHash).map((entry) => [entry.url, entry.captureHash as string]),
    );
    const dossier = buildDossier(vendorEntries, textByHash);

    if (!dossier) {
      // Deterministic: no usable captures means UNOBSERVABLE everywhere — never
      // ask a model to judge pages that were never read.
      started(vendorId);
      const observations = config.claims.map((claim): MarketObservation => ({
        id: observationId(config.category, options.runLabel, vendorId, claim.id),
        vendorId,
        claimId: claim.id,
        observedAt,
        intensity: "unobservable",
        confidence: "high",
        reason: `No usable captures for ${vendor.name} in run ${captureRun} — cannot judge.`,
        evidence: [],
      }));
      return { observations, retried: false };
    }

    const prompt = (feedback: string) =>
      `${CLASSIFY_INSTRUCTIONS}\n\nSurface rule for this category:\n${config.surfaceRule ?? "(default rule above)"}\n\nClaims to classify (all of them):\n${claimsBlock(config.claims)}\n${feedback}\nVendor: ${vendor.name}\nCaptured pages:\n${dossier}`;

    let reported = false;
    const attempt = async (feedback: string): Promise<{ readings: LlmReading[]; problems: string[]; failures: SpanVerificationFailure[] }> => {
      const result = (await gate(() => {
        // Once, though the gate may make the call again.
        if (!reported) started(vendorId);
        reported = true;
        return forcedToolCall(prompt(feedback), "classify_market_claims", classifySchema(claimIds), model, llm);
      }, feedback !== "")) as { readings?: LlmReading[] };
      const readings = (result.readings ?? []).filter((reading) => claimIds.includes(reading.claimId));
      const seen = new Set(readings.map((reading) => reading.claimId));
      const problems = claimIds.filter((claimId) => !seen.has(claimId)).map((claimId) => `missing reading for ${claimId}`);
      const candidate = readings.map((reading) => toObservation(reading, vendorId));
      const failures = verifyEvidenceSpans(candidate, { entries: vendorEntries, textByHash });
      return { readings, problems, failures };
    };

    const toObservation = (reading: LlmReading, vendor: string): MarketObservation => ({
      id: observationId(config.category, options.runLabel, vendor, reading.claimId),
      vendorId: vendor,
      claimId: reading.claimId,
      observedAt,
      intensity: reading.intensity,
      confidence: reading.confidence,
      reason: reading.reason,
      evidence: (reading.evidence ?? []).map((item, index) => ({
        id: `${observationId(config.category, options.runLabel, vendor, reading.claimId)}_ev${index}`,
        sourceSystem: "web" as const,
        sourceObjectType: "page",
        sourceObjectId: item.url,
        text: item.quote,
        observedAt,
        metadata: { url: item.url, captureHash: hashByUrl.get(item.url) ?? "" },
      })),
    });

    let outcome = await attempt("");
    const retried = outcome.problems.length > 0 || outcome.failures.length > 0;
    if (retried) {
      const failureLines = [
        ...outcome.problems,
        ...outcome.failures.map((failure) => `${failure.claimId}: ${failure.problem} (your quote: "${failure.quote.slice(0, 80)}")`),
      ].join("\n- ");
      outcome = await attempt(
        `\nYour previous answer had problems. Fix exactly these and answer again in full:\n- ${failureLines}\nQuotes must be copied character-for-character from the captured text.\n`,
      );
    }
    if (outcome.problems.length > 0 || outcome.failures.length > 0) {
      const detail = [...outcome.problems, ...outcome.failures.map((failure) => `${failure.claimId}: ${failure.problem}`)].slice(0, 10);
      throw new Error(
        `Classification for ${vendor.name} failed mechanical verification after a retry:\n  ${detail.join("\n  ")}\nNothing was stored. Re-run, try another --model, or classify this vendor by hand via the worksheet.`,
      );
    }
    return { observations: outcome.readings.map((reading) => toObservation(reading, vendorId)), retried };
  };

  progress.stage(MARKET_CAPTURE_STAGES[2], 2, MARKET_CAPTURE_STAGES.length);
  const results = await Promise.all(vendorIds.map(async (id) => {
    try {
      const result = await classifyVendor(config.vendors.find((vendor) => vendor.id === id)!);
      progress.items(++done, vendorIds.length);
      return result;
    } catch (error) {
      stop.abort(error);
      return null;
    }
  }));
  progress.flush();
  // The first failure: the calls it ended failed with the same error.
  stop.signal.throwIfAborted();
  const classified = results.map((result) => result!);

  return {
    set: {
      id: `set_${config.category}_${options.runLabel}`,
      category: config.category,
      runLabel: options.runLabel,
      runAt: observedAt,
      extractor: `llm:${options.llm.provider}:${model}`,
      observations: classified.flatMap((vendor) => vendor.observations),
    },
    model,
    retriedVendorIds: vendorIds.filter((_, i) => classified[i].retried),
  };
}

/**
 * The agent-driven alternative to LLM classification: a worksheet carrying
 * everything needed to classify one vendor by hand or by an agent driving
 * the CLI/MCP — claims with judging definitions, the surface rule, and the
 * captured page texts. Submissions come back through `market observe`,
 * which runs the same validation and span verification as `classify`.
 */
export type MarketWorksheet = {
  category: string;
  captureRun: string;
  surfaceRule?: string;
  vendor: { id: string; name: string };
  claims: MarketClaim[];
  pages: Array<{ kind: CaptureEntry["kind"]; url: string; captureHash: string; text: string }>;
  /** Deterministic retrieval hints: page lines that contain claim terms. These are not labels. */
  claimHints: Array<{
    claimId: string;
    matches: Array<{ url: string; captureHash: string; term: string; quote: string }>;
  }>;
  instructions: string;
};

const HINT_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "your", "you", "are", "but", "not", "when", "how", "use", "uses", "using",
  "claim", "claims", "vendor", "vendors", "page", "pages", "loud", "quiet", "absent", "capability", "specific", "differentiating",
  "unknown", "buyer", "buyers", "pricing", "structure", "category", "support", "supported", "primary", "secondary", "mentioned", "mentions",
]);

function normalizeHintText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function claimHintTerms(claim: MarketClaim): string[] {
  const exact = [claim.id.replace(/[-_]+/g, " "), claim.capability, ...(claim.terms ?? [])]
    .map(normalizeHintText)
    .filter((term) => term.length >= 3);
  const tokenSource = normalizeHintText(`${claim.capability} ${claim.definition} ${(claim.terms ?? []).join(" ")}`)
    .split(" ")
    .filter((term) => term.length >= 4 && !HINT_STOPWORDS.has(term));
  return Array.from(new Set([...exact, ...tokenSource])).slice(0, 24);
}

function lineSnippet(line: string, term: string): string {
  const clean = line.trim().replace(/\s+/g, " ");
  if (clean.length <= 300) return clean;
  const lower = clean.toLowerCase();
  const idx = lower.indexOf(term.toLowerCase().split(" ")[0] ?? "");
  const start = Math.max(0, idx < 0 ? 0 : idx - 120);
  return clean.slice(start, start + 300).trim();
}

function buildClaimHints(
  claims: MarketClaim[],
  pages: Array<{ kind: CaptureEntry["kind"]; url: string; captureHash: string; text: string }>,
): MarketWorksheet["claimHints"] {
  return claims.map((claim) => {
    const terms = claimHintTerms(claim);
    const matches: Array<{ url: string; captureHash: string; term: string; quote: string }> = [];
    for (const page of pages) {
      const lines = page.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      for (const term of terms) {
        const normalizedTerm = normalizeHintText(term);
        const line = lines.find((candidate) => normalizeHintText(candidate).includes(normalizedTerm));
        if (!line) continue;
        const quote = lineSnippet(line, term);
        if (quote && !matches.some((m) => m.quote === quote && m.url === page.url)) {
          matches.push({ url: page.url, captureHash: page.captureHash, term, quote });
        }
        if (matches.length >= 4) break;
      }
      if (matches.length >= 4) break;
    }
    return { claimId: claim.id, matches };
  });
}

export function buildWorksheet(
  config: MarketConfig,
  vendorId: string,
  options: { captureRun?: string; capturesDir?: string } = {},
): MarketWorksheet {
  const vendor = config.vendors.find((candidate) => candidate.id === vendorId);
  if (!vendor) throw new Error(`Unknown vendor "${vendorId}"`);
  const { entries, textByHash } = loadCaptureTexts(config.category, options.capturesDir);
  const captureRun = options.captureRun ?? entries[entries.length - 1]?.runLabel;
  if (!captureRun) throw new Error(`No captures for ${config.category} — run \`market capture\` first`);
  const pages = entries
    .filter((entry) => entry.runLabel === captureRun && entry.vendorId === vendorId && entry.captureHash)
    .map((entry) => ({
      kind: entry.kind,
      url: entry.url,
      captureHash: entry.captureHash as string,
      text: textByHash.get(entry.captureHash as string) ?? "",
    }));
  return {
    category: config.category,
    captureRun,
    surfaceRule: config.surfaceRule,
    vendor: { id: vendor.id, name: vendor.name },
    claims: config.claims,
    pages,
    claimHints: buildClaimHints(config.claims, pages),
    instructions:
      "Produce one observation per claim from these pages only. Intensity rubric: loud = hero copy, primary positioning, or a named/dedicated product area; quiet = supported by a verbatim page quote but secondary, qualified, or merely available; absent = the pages do not support the claim; unobservable = no usable captured page exists for this vendor, not a synonym for absent. claimHints are deterministic retrieval hints only: use them to find candidate support, but do not mark a claim loud/quiet unless the quote truly supports the claim. Every loud/quiet reading must quote a verbatim span (≤300 chars) from a page's text, with that page's url and captureHash in evidence metadata. Submit as an ObservationSet via `market observe --from <file>` — quotes are mechanically verified against the captures.",
  };
}
