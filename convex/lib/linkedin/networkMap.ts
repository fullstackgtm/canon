export const NETWORK_STALE_MS = 30 * 24 * 60 * 60 * 1000;
// A recent profile counts as fetched even with no jobs: both providers already came back empty for it.
export function needsNetworkHistory(profile: { jobs: unknown[]; fetchedAt: number; headline?: string } | null, headline: string | undefined, refresh: boolean, now: number): boolean {
  const stale = !profile || profile.fetchedAt < now - NETWORK_STALE_MS;
  return refresh ? !!profile && stale && headline !== undefined && profile.headline !== headline : !profile || stale;
}
export function networkEstimate(stored: number, missingOrStale: number, connectionCount: number): number {
  return Math.max(0, missingOrStale + Math.max(0, connectionCount - stored));
}
export function canReserveNetwork(cap: number, reserved: number): boolean {
  return Number.isSafeInteger(cap) && Number.isSafeInteger(reserved) && reserved >= 0 && reserved < cap;
}
