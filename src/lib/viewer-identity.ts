import type { ObjectPermission } from "../../convex/lib/access.ts";
import { canonicalJson } from "../../convex/lib/artifactVersioning.ts";

type ViewerSource = {
  auth: { mode: "local" | "convex" | "dev" } | {
    mode: "clerk";
    userId: string | null | undefined;
    organizationId: string | null | undefined;
    current: { _id: string; clerkOrgId: string } | null | undefined;
  };
  me: {
    _id: string;
    orgId: string;
    role: string;
    isActive?: boolean;
    clerkUserId?: string;
    capabilities?: readonly string[];
  } | null | undefined;
  mine: {
    orgId?: string;
    scope?: string;
    role: string;
    preview: { asUserId: string } | null;
    objects: Record<string, ObjectPermission>;
  } | null | undefined;
};

/** Only the intended preview destination belongs to the caller. The viewer owns all other dashboard state. */
export function classifyViewer({ me, mine, auth }: ViewerSource) {
  if (!me?._id || !me.orgId || !me.role || me.isActive === false || !mine?.role) return null;
  if (auth.mode === "clerk") {
    const { userId, organizationId, current } = auth;
    if (!userId || !organizationId || current?._id !== me.orgId || current.clerkOrgId !== organizationId) return null;
    if (me.clerkUserId !== userId && !me.clerkUserId?.endsWith(`|${userId}`)) return null;
  }
  if (mine.orgId !== undefined && mine.orgId !== me.orgId) return null;
  if (mine.preview ? me.role !== "admin" || !mine.preview.asUserId : mine.role !== me.role) return null;
  if (mine.scope === undefined ? !mine.objects : !mine.scope || !mine.orgId) return null;

  const callerKey = JSON.stringify([auth.mode, me._id, me.orgId]);
  const grants = mine.scope === undefined ? { legacy: mine.objects } : { scope: mine.scope };
  const viewerKey = canonicalJson([
    callerKey, me.role, [...new Set(me.capabilities)].sort(), mine.role, mine.preview?.asUserId ?? null, grants,
  ]);
  return { callerKey, viewerKey };
}
