/**
 * Minimal X API v2 client + webhook verification using Web Crypto and fetch.
 * Runs in both Convex default runtime and Node without external packages.
 */
import { constantTimeEqual } from "./encryption.ts";
import { expandXTextUrls, type IncomingXMention, type XUrlEntity } from "./programmaticOnboarding.ts";

const X_API_BASE = "https://api.x.com/2";

export type XReplyAuth =
  | { kind: "oauth2"; accessToken: string }
  | {
      kind: "oauth1";
      apiKey: string;
      apiSecret: string;
      accessToken: string;
      accessTokenSecret: string;
    };

export function resolveXReplyAuth(env: Readonly<Record<string, string | undefined>> = process.env): XReplyAuth | null {
  const oauth2 = env.X_BOT_ACCESS_TOKEN?.trim();
  if (oauth2) return { kind: "oauth2", accessToken: oauth2 };
  const apiKey = env.X_API_KEY?.trim();
  const apiSecret = env.X_API_SECRET?.trim();
  const accessToken = env.X_ACCESS_TOKEN?.trim();
  const accessTokenSecret = env.X_ACCESS_TOKEN_SECRET?.trim();
  if (apiKey && apiSecret && accessToken && accessTokenSecret) {
    return { kind: "oauth1", apiKey, apiSecret, accessToken, accessTokenSecret };
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** RFC 5849 percent-encoding required for OAuth 1.0a signatures. */
export function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function hmacBase64(algorithm: "SHA-1" | "SHA-256", keyText: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: algorithm }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return bytesToBase64(sig);
}

export async function buildOAuth1Header(opts: {
  method: string;
  url: string;
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessTokenSecret: string;
  timestamp?: string;
  nonce?: string;
}): Promise<string> {
  const parsed = new URL(opts.url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: opts.apiKey,
    oauth_nonce:
      opts.nonce ??
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: opts.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_token: opts.accessToken,
    oauth_version: "1.0",
  };

  const pairs: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(oauthParams)) pairs.push([percentEncode(k), percentEncode(v)]);
  for (const [k, v] of parsed.searchParams.entries()) pairs.push([percentEncode(k), percentEncode(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const signatureBase = [opts.method.toUpperCase(), percentEncode(baseUrl), percentEncode(paramString)].join("&");
  const signingKey = `${percentEncode(opts.apiSecret)}&${percentEncode(opts.accessTokenSecret)}`;
  const signature = await hmacBase64("SHA-1", signingKey, signatureBase);

  const headerParams = { ...oauthParams, oauth_signature: signature };
  const rendered = Object.keys(headerParams)
    .sort()
    .map((k) => `${percentEncode(k)}="${percentEncode(headerParams[k as keyof typeof headerParams])}"`)
    .join(", ");
  return `OAuth ${rendered}`;
}

export async function fetchRecentMentions(opts: {
  userId: string;
  bearerToken: string;
  sinceId?: string;
  maxResults?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ mentions: IncomingXMention[]; newestId: string | null }> {
  const base = (opts.baseUrl ?? X_API_BASE).replace(/\/+$/, "");
  const url = new URL(`${base}/users/${encodeURIComponent(opts.userId)}/mentions`);
  url.searchParams.set("max_results", String(Math.min(Math.max(opts.maxResults ?? 25, 5), 100)));
  url.searchParams.set("tweet.fields", "author_id,created_at,referenced_tweets,entities");
  url.searchParams.set("expansions", "author_id");
  url.searchParams.set("user.fields", "username");
  if (opts.sinceId) url.searchParams.set("since_id", opts.sinceId);

  const response = await (opts.fetchImpl ?? fetch)(url.toString(), {
    method: "GET",
    headers: { Authorization: `Bearer ${opts.bearerToken}` },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`X mentions fetch failed: HTTP ${response.status} ${body.slice(0, 200)}`);
  }
  const payload = (await response.json()) as {
    data?: Array<{ id?: string; text?: string; author_id?: string; entities?: { urls?: XUrlEntity[] } }>;
    includes?: { users?: Array<{ id?: string; username?: string }> };
    meta?: { newest_id?: string };
  };
  const usersById = new Map<string, string>();
  for (const user of payload.includes?.users ?? []) {
    if (user.id && user.username) usersById.set(user.id, user.username);
  }
  const mentions: IncomingXMention[] = [];
  for (const tweet of payload.data ?? []) {
    if (!tweet.id || !tweet.text) continue;
    mentions.push({
      tweetId: tweet.id,
      text: expandXTextUrls(tweet.text, tweet.entities?.urls),
      authorId: tweet.author_id,
      authorHandle: (tweet.author_id ? usersById.get(tweet.author_id) : undefined) ?? "",
    });
  }
  return { mentions, newestId: payload.meta?.newest_id ?? mentions[0]?.tweetId ?? null };
}

export async function postXReply(opts: {
  text: string;
  inReplyToTweetId: string;
  auth: XReplyAuth;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ tweetId: string }> {
  const base = (opts.baseUrl ?? X_API_BASE).replace(/\/+$/, "");
  const url = `${base}/tweets`;
  const authorization =
    opts.auth.kind === "oauth2"
      ? `Bearer ${opts.auth.accessToken}`
      : await buildOAuth1Header({
          method: "POST",
          url,
          apiKey: opts.auth.apiKey,
          apiSecret: opts.auth.apiSecret,
          accessToken: opts.auth.accessToken,
          accessTokenSecret: opts.auth.accessTokenSecret,
        });

  const response = await (opts.fetchImpl ?? fetch)(url, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: opts.text,
      reply: { in_reply_to_tweet_id: opts.inReplyToTweetId },
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`X reply post failed: HTTP ${response.status} ${body.slice(0, 200)}`);
  }
  const payload = (await response.json()) as { data?: { id?: string } };
  const tweetId = payload.data?.id;
  if (!tweetId) throw new Error("X reply post returned no tweet id.");
  return { tweetId };
}

/** X webhook CRC response: `sha256=<base64-HMAC-SHA256(consumerSecret, crcToken)>`. */
export async function computeXWebhookCrcResponse(crcToken: string, consumerSecret: string): Promise<string> {
  return `sha256=${await hmacBase64("SHA-256", consumerSecret, crcToken)}`;
}

export async function verifyXWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  consumerSecret: string,
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = `sha256=${await hmacBase64("SHA-256", consumerSecret, rawBody)}`;
  return constantTimeEqual(signatureHeader, expected);
}
