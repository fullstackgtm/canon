import type { HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { httpAction, type ActionCtx } from "../_generated/server";
import { waitForRunCompletion } from "../programmaticOnboardingActions";
import { constantTimeEqual } from "./encryption";
import {
  extractXMentionEventsFromWebhook,
  type OnboardingReplyStatus,
  type OnboardingRunSource,
  type OnboardingRunStatus,
} from "./programmaticOnboarding";
import { computeXWebhookCrcResponse, verifyXWebhookSignature } from "./xClient";

const MAX_API_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 512 * 1024;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function authorizeProgrammaticRequest(
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Response | null {
  const expected = env.PROGRAMMATIC_ONBOARDING_TOKEN?.trim();
  if (!expected) {
    return json({ error: "Programmatic onboarding API is not configured (set PROGRAMMATIC_ONBOARDING_TOKEN)." }, 503);
  }
  const header = request.headers.get("authorization") ?? "";
  if (!constantTimeEqual(header, `Bearer ${expected}`)) {
    return json({ error: "Unauthorized" }, 401);
  }
  return null;
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return json({ error: "Payload too large" }, 413);
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return json({ error: "Could not read request body" }, 400);
  }
  if (text.length > maxBytes) return json({ error: "Payload too large" }, 413);
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ error: "JSON body must be an object" }, 400);
    }
    return parsed as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseSource(value: unknown): OnboardingRunSource | undefined {
  if (value === "api" || value === "internal" || value === "x_mention" || value === "grokbot") return value;
  return undefined;
}

function parseStatus(value: unknown): OnboardingRunStatus | undefined {
  if (value === "running" || value === "completed" || value === "failed") return value;
  return undefined;
}

function parseReplyStatus(value: unknown): OnboardingReplyStatus | undefined {
  if (value === "none" || value === "pending" || value === "draft" || value === "sent" || value === "failed") {
    return value;
  }
  return undefined;
}

function convexErrorStatus(error: unknown): { status: number; message: string } {
  const message = error instanceof ConvexError ? String(error.data) : error instanceof Error ? error.message : "Request failed";
  const status = /rate limit/i.test(message) ? 429 : /not found/i.test(message) ? 404 : 400;
  return { status, message };
}

export async function handleStartProgrammaticRun(ctx: ActionCtx, request: Request): Promise<Response> {
  const authError = authorizeProgrammaticRequest(request);
  if (authError) return authError;

  const body = await readJsonBody(request, MAX_API_BYTES);
  if (body instanceof Response) return body;

  const domain = asOptionalString(body.domain);
  if (!domain) return json({ error: "Field `domain` is required." }, 400);

  const wait = body.wait === true;
  const timeoutMs = asOptionalNumber(body.timeoutMs);

  try {
    const started = await ctx.runMutation(internal.programmaticOnboarding.startRun, {
      domain,
      leadCount: asOptionalNumber(body.leadCount),
      forceRefresh: asOptionalBoolean(body.forceRefresh),
      waitForBrief: asOptionalBoolean(body.waitForBrief),
      source: parseSource(body.source) ?? "api",
      externalId: asOptionalString(body.externalId),
    });

    if (wait) {
      const { run, timedOut } = await waitForRunCompletion(ctx, started.runId, timeoutMs);
      return json({ started, run, timedOut }, run?.status === "completed" ? 200 : 202);
    }

    const run = await ctx.runQuery(internal.programmaticOnboarding.getRun, { runId: started.runId });
    return json({ started, run }, started.status === "completed" ? 200 : 202);
  } catch (error) {
    const { status, message } = convexErrorStatus(error);
    return json({ error: message }, status);
  }
}

export async function handleGetProgrammaticRuns(ctx: ActionCtx, request: Request): Promise<Response> {
  const authError = authorizeProgrammaticRequest(request);
  if (authError) return authError;

  const params = new URL(request.url).searchParams;
  const runId = params.get("runId")?.trim();
  const externalId = params.get("externalId")?.trim();

  try {
    if (runId) {
      const run = await ctx.runQuery(internal.programmaticOnboarding.getRun, {
        runId: runId as Id<"onboardingRuns">,
      });
      if (!run) return json({ error: "Onboarding run not found." }, 404);
      return json({ run }, 200);
    }

    if (externalId) {
      const run = await ctx.runQuery(internal.programmaticOnboarding.getRunByExternalId, { externalId });
      if (!run) return json({ error: "Onboarding run not found." }, 404);
      return json({ run }, 200);
    }

    const limitParam = params.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    const runs = await ctx.runQuery(internal.programmaticOnboarding.listRuns, {
      domain: params.get("domain")?.trim() || undefined,
      source: parseSource(params.get("source")),
      status: parseStatus(params.get("status")),
      limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
    });
    return json({ runs }, 200);
  } catch (error) {
    const { status, message } = convexErrorStatus(error);
    return json({ error: message }, status);
  }
}

export async function handleProgrammaticXMention(ctx: ActionCtx, request: Request): Promise<Response> {
  const authError = authorizeProgrammaticRequest(request);
  if (authError) return authError;

  const body = await readJsonBody(request, MAX_API_BYTES);
  if (body instanceof Response) return body;

  const tweetId = asOptionalString(body.tweetId);
  const text = asOptionalString(body.text);
  const authorHandle = asOptionalString(body.authorHandle) ?? "";
  if (!tweetId || !text) {
    return json({ error: "Fields `tweetId` and `text` are required." }, 400);
  }

  const source = body.source === "grokbot" ? "grokbot" : "x_mention";
  const replyMode = body.replyMode === "external" ? "external" : "auto";
  const wait = body.wait === true;
  const timeoutMs = asOptionalNumber(body.timeoutMs);

  try {
    const intake = await ctx.runMutation(internal.programmaticOnboarding.ingestXMention, {
      tweetId,
      text,
      authorHandle,
      authorId: asOptionalString(body.authorId),
      source,
      replyMode,
      includeLinkInReply: asOptionalBoolean(body.includeLinkInReply),
      forceRefresh: asOptionalBoolean(body.forceRefresh),
      waitForBrief: asOptionalBoolean(body.waitForBrief),
    });

    if (!intake.accepted) {
      const status = /rate_limited/.test(intake.reason) ? 429 : 200;
      return json(intake, status);
    }

    if (wait) {
      const { run, timedOut } = await waitForRunCompletion(ctx, intake.runId, timeoutMs);
      return json({ ...intake, run, timedOut }, run?.status === "completed" ? 200 : 202);
    }

    const run = await ctx.runQuery(internal.programmaticOnboarding.getRun, { runId: intake.runId });
    return json({ ...intake, run }, intake.status === "completed" ? 200 : 202);
  } catch (error) {
    const { status, message } = convexErrorStatus(error);
    return json({ error: message }, status);
  }
}

export async function handleMarkXMentionReplied(ctx: ActionCtx, request: Request): Promise<Response> {
  const authError = authorizeProgrammaticRequest(request);
  if (authError) return authError;

  const body = await readJsonBody(request, MAX_API_BYTES);
  if (body instanceof Response) return body;

  const rawRunId = asOptionalString(body.runId);
  const tweetId = asOptionalString(body.tweetId);
  let runId: Id<"onboardingRuns"> | null = rawRunId ? (rawRunId as Id<"onboardingRuns">) : null;

  if (!runId && tweetId) {
    const run = await ctx.runQuery(internal.programmaticOnboarding.getRunByExternalId, {
      externalId: tweetId.startsWith("x:") ? tweetId : `x:${tweetId}`,
    });
    runId = run?.runId ?? null;
  }

  if (!runId) return json({ error: "Provide `runId` or `tweetId` for an existing run." }, 404);

  const replyStatus = parseReplyStatus(body.status) ?? "sent";
  try {
    await ctx.runMutation(internal.programmaticOnboarding.markReplyOutcome, {
      runId,
      replyStatus,
      replyTweetId: asOptionalString(body.replyTweetId),
      replyError: asOptionalString(body.error),
    });
    return json({ ok: true, runId, replyStatus }, 200);
  } catch (error) {
    const { status, message } = convexErrorStatus(error);
    return json({ error: message }, status);
  }
}

function xWebhookSecret(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  return env.X_WEBHOOK_SECRET?.trim() || env.X_API_SECRET?.trim() || null;
}

const X_CRC_TOKEN_RE = /^[A-Za-z0-9._~-]{16,128}$/;

export async function handleXWebhookCrc(
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Response> {
  const secret = xWebhookSecret(env);
  if (!secret) return json({ error: "X webhook is not configured." }, 503);
  const crcToken = new URL(request.url).searchParams.get("crc_token")?.trim();
  if (!crcToken || !X_CRC_TOKEN_RE.test(crcToken)) {
    return json({ error: "Invalid crc_token" }, 400);
  }
  const responseToken = await computeXWebhookCrcResponse(crcToken, secret);
  return json({ response_token: responseToken }, 200);
}

export async function handleXWebhookPost(
  ctx: ActionCtx,
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Response> {
  const secret = xWebhookSecret(env);
  if (!secret) return json({ error: "X webhook is not configured." }, 503);

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BYTES) {
    return json({ error: "Payload too large" }, 413);
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_WEBHOOK_BYTES) return json({ error: "Payload too large" }, 413);

  const signature = request.headers.get("x-twitter-webhooks-signature");
  if (!(await verifyXWebhookSignature(rawBody, signature, secret))) {
    return json({ error: "Invalid signature" }, 401);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const mentions = extractXMentionEventsFromWebhook(payload);
  let accepted = 0;
  let ignored = 0;
  for (const mention of mentions) {
    const outcome = await ctx.runMutation(internal.programmaticOnboarding.ingestXMention, {
      tweetId: mention.tweetId,
      text: mention.text,
      authorHandle: mention.authorHandle,
      authorId: mention.authorId,
      source: "x_mention",
      replyMode: "auto",
    });
    if (outcome.accepted) accepted += 1;
    else ignored += 1;
  }

  return json({ ok: true, received: mentions.length, accepted, ignored }, 202);
}

export function registerProgrammaticOnboardingRoutes(router: HttpRouter): void {
  router.route({
    path: "/api/programmatic-onboarding/runs",
    method: "POST",
    handler: httpAction(handleStartProgrammaticRun),
  });
  router.route({
    path: "/api/programmatic-onboarding/runs",
    method: "GET",
    handler: httpAction(handleGetProgrammaticRuns),
  });
  router.route({
    path: "/api/programmatic-onboarding/x-mention",
    method: "POST",
    handler: httpAction(handleProgrammaticXMention),
  });
  router.route({
    path: "/api/programmatic-onboarding/x-mention/replied",
    method: "POST",
    handler: httpAction(handleMarkXMentionReplied),
  });
  router.route({
    path: "/api/x/webhook",
    method: "GET",
    handler: httpAction(async (_ctx, request) => handleXWebhookCrc(request)),
  });
  router.route({
    path: "/api/x/webhook",
    method: "POST",
    handler: httpAction(async (ctx, request) => handleXWebhookPost(ctx, request)),
  });
}
