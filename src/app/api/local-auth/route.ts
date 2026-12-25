import { isJsonContentType, publicOrigin } from "../../../lib/httpOrigin.ts";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ConvexError } from "convex/values";
import { api } from "../../../../convex/_generated/api";
import { LOCAL_SESSION_COOKIE } from "@/lib/authMode";
import { hashLocalSecret, hashPassword, localAuthBroker, localSession, mintLocalToken, newLocalSecret, SESSION_SECONDS, verifyPassword } from "@/lib/localAuth";
import { isLocalAuthOriginAllowed, localAuthCookieSecure } from "@/lib/localAuthOrigin";
import { setupCodeMatches } from "@/lib/setupCode";
import { clientIp, rateLimit } from "../cli/_lib";

export const dynamic = "force-dynamic";

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(12).max(256);
const secret = z.string().regex(/^[\w-]{43}$/);
const bodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("register"), email, password, name: z.string().trim().min(1).max(100), workspaceName: z.string().trim().max(100).optional(), setupCode: z.string().max(64).optional(), invite: secret.optional() }),
  z.object({ kind: z.literal("sign-in"), email, password: z.string().min(1).max(256) }),
  z.object({ kind: z.literal("sign-out") }),
  z.object({ kind: z.literal("password-link"), link: z.string().min(1).max(256) }),
  z.object({ kind: z.literal("reset-password"), link: z.string().min(1).max(256), password, disconnect: z.boolean() }),
  z.object({ kind: z.literal("change-password"), currentPassword: z.string().min(1).max(256), password, disconnect: z.boolean() }),
]);

export async function GET() {
  if (process.env.CANON_AUTH !== "local") return new Response(null, { status: 404 });
  const session = await localSession();
  return NextResponse.json(session ? { token: mintLocalToken(session) } : { token: null }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (process.env.CANON_AUTH !== "local") return new Response(null, { status: 404 });
  // Someone who kept the old address of an install that has moved lands here.
  if (!isLocalAuthOriginAllowed(request)) return Response.json({ error: `Canon’s address is ${publicOrigin(request)}. Sign in there.` }, { status: 403 });
  if (!isJsonContentType(request)) return new Response(null, { status: 403 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success && !rateLimit(request, "/api/local-auth/invalid", 15)) return Response.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
  if (!parsed.success) return Response.json({ error: "Check what you entered. An email must be complete, and a new password needs at least 12 characters." }, { status: 400 });
  const body = parsed.data;
  const cookie = body.kind !== "sign-out" && body.kind !== "change-password" ? undefined
    : secret.safeParse((await cookies()).get(LOCAL_SESSION_COOKIE)?.value).data;
  const account = "email" in body ? hashLocalSecret(body.email) : "link" in body ? hashLocalSecret(body.link)
    : body.kind === "sign-out" ? "sign-out" : hashLocalSecret(cookie ?? "");
  // Without trusted ingress IPs, the normalized account isolates legitimate sign-ins from another account's flood.
  const ip = clientIp(request);
  if (!rateLimit(request, "/api/local-auth", 15, 60_000, ip === "unknown" ? `unknown:${account}` : ip)) {
    return Response.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
  }
  if (body.kind !== "sign-out" && !rateLimit(request, "/api/local-auth/account", 15, 60_000, account)) {
    return Response.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
  }
  const broker = localAuthBroker();
  const secure = localAuthCookieSecure(request);
  try {
    if (body.kind === "sign-out") {
      if (cookie) await broker.mutation(api.localAuth.signOut, { tokenHash: hashLocalSecret(cookie) });
      const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      response.cookies.set(LOCAL_SESSION_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax", secure });
      return response;
    }
    if (body.kind === "password-link") {
      return NextResponse.json(await broker.query(api.localAuth.linkedMember, { linkHash: account }), { headers: { "Cache-Control": "no-store" } });
    }
    const token = newLocalSecret();
    const session = { tokenHash: hashLocalSecret(token), expiresAt: Date.now() + SESSION_SECONDS * 1000 };
    if (body.kind === "register") {
      // The first owner needs the code from the install's logs or settings; members need an invitation.
      if (!body.invite && !setupCodeMatches(body.setupCode, process.env.CANON_SETUP_CODE)) {
        return Response.json({ error: process.env.CANON_SETUP_CODE ? "The setup code is incorrect. Find it in this install's logs." : "This install has no setup code. Set CANON_SETUP_CODE and restart." }, { status: 403 });
      }
      await broker.mutation(api.localAuth.register, {
        email: body.email, name: body.name, passwordHash: await hashPassword(body.password), subject: `local_${randomUUID()}`,
        ...(body.workspaceName ? { workspaceName: body.workspaceName } : {}), ...(body.invite ? { inviteHash: hashLocalSecret(body.invite) } : {}), ...session,
      });
    } else if (body.kind === "reset-password") {
      // A dead link is refused before the slow hash, and again where the password is stored.
      await broker.query(api.localAuth.linkedMember, { linkHash: account });
      await broker.mutation(api.localAuth.resetPassword, { linkHash: account, passwordHash: await hashPassword(body.password), disconnect: body.disconnect, ...session });
    } else if (body.kind === "change-password") {
      const own = cookie ? await broker.query(api.localAuth.ownCredential, { tokenHash: account }) : null;
      if (!own) return Response.json({ error: "Sign in again, then change your password." }, { status: 401 });
      // Guesses here count with guesses on the sign-in form.
      if (!rateLimit(request, "/api/local-auth/account", 15, 60_000, hashLocalSecret(own.email))) {
        return Response.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
      }
      if (!await verifyPassword(body.currentPassword, own.passwordHash)) return Response.json({ error: "Your current password is incorrect" }, { status: 403 });
      await broker.mutation(api.localAuth.changePassword, { sessionHash: account, currentHash: own.passwordHash, passwordHash: await hashPassword(body.password), disconnect: body.disconnect, ...session });
    } else {
      const credential = await broker.query(api.localAuth.credential, { email: body.email });
      // An unknown email still runs scrypt, so account existence does not skip the expensive work.
      const valid = await verifyPassword(body.password, credential?.passwordHash ?? `scrypt:${"0".repeat(32)}:${"0".repeat(128)}`);
      if (!credential || !valid) return Response.json({ error: "Email or password is incorrect" }, { status: 401 });
      await broker.mutation(api.localAuth.signIn, { credentialId: credential._id, passwordHash: credential.passwordHash, ...session });
    }
    const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(LOCAL_SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: SESSION_SECONDS });
    return response;
  } catch (error) {
    if (!(error instanceof ConvexError)) throw error;
    return Response.json({ error: typeof error.data === "string" ? error.data : "Sign-in failed" }, { status: 400 });
  }
}
