/** The active dashboard session's token and evidence subject; null means sign-in is required. */
export async function serverSession(): Promise<{ token: string | null; subject: string | null } | null> {
  if (process.env.CANON_AUTH === "convex") {
    const { convexAuthNextjsToken } = await import("@convex-dev/auth/nextjs/server");
    const token = await convexAuthNextjsToken();
    if (!token) return null;
    // Convex verifies the token. Reading its subject here only binds signed evidence to that same session.
    try {
      const claims: { sub?: unknown } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      return typeof claims.sub === "string" ? { token, subject: claims.sub } : null;
    } catch { return null; }
  }
  if (process.env.CANON_AUTH === "local") {
    const { localSession, mintLocalToken } = await import("./localAuth.ts");
    const session = await localSession();
    return session ? { token: mintLocalToken(session), subject: session.user.clerkUserId } : null;
  }
  if (process.env.NODE_ENV !== "production" && !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) return { token: null, subject: null };
  const { auth } = await import("@clerk/nextjs/server");
  const session = await auth();
  const token = await clerkConvexToken(session);
  return token && session.userId ? { token, subject: session.userId } : null;
}

type ClerkSession = Pick<Awaited<ReturnType<typeof import("@clerk/nextjs/server").auth>>, "sessionClaims" | "getToken" | "orgId">;
export function clerkConvexToken(session: Omit<ClerkSession, "orgId">) {
  // The same token the dashboard's Convex client uses (convex/react-clerk ConvexProviderWithClerk): Clerk's native
  // Convex integration when the session is issued for Convex, else the "convex" JWT template. Either way the token
  // names the session's active organization, so a server call acts in the workspace the page shows.
  return session.sessionClaims?.aud === "convex" ? session.getToken() : session.getToken({ template: "convex" });
}

/**
 * The same token, or null unless it names the session's active organization. Convex reads a token without one as the
 * person's home workspace (activeClerkOrgIdFromIdentity in convex/lib.ts); the dashboard shows nothing until they match.
 */
export async function clerkWorkspaceToken(session: ClerkSession) {
  const token = session.orgId ? await clerkConvexToken(session) : null;
  if (!token) return null;
  const claims: { org_id?: unknown; o?: { id?: unknown } } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  return (claims.org_id || claims.o?.id) === session.orgId ? token : null;
}
