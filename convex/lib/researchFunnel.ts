/**
 * Operator view of the /start funnel (docs/operator-tools.md): which domains
 * were researched, how far each run got, and who joined the waitlist.
 * Pure so it can be tested without Convex.
 */

export type FunnelSession = {
  id: string;
  domain: string;
  status: string;
  createdAt: number;
  tamTotal?: number;
  cached?: boolean;
  claimedAt?: number;
  firstResultAt?: number;
  waitlistedAt?: number;
  error?: string;
  feedback?: Array<{ step: string; vote: "up" | "down" }>;
};

export type FunnelWaitlist = {
  sessionId: string;
  email: string;
  role?: string;
  teamSize?: string;
  createdAt: number;
};

export type FunnelDay = {
  day: string;
  runs: number;
  domains: number;
  ready: number;
  failed: number;
  waitlisted: number;
  claimed: number;
};

const DAY_MS = 24 * 60 * 60_000;

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** One row per UTC day in [now - days, now], newest first, zero-filled. */
export function summarizeFunnel(
  sessions: FunnelSession[],
  waitlist: FunnelWaitlist[],
  now: number,
  days: number,
) {
  const since = now - days * DAY_MS;
  const inRange = sessions.filter((session) => session.createdAt >= since);
  const waitlistBySession = new Map(waitlist.map((entry) => [entry.sessionId, entry]));
  const byDay = new Map<string, FunnelDay & { domainSet: Set<string> }>();
  for (let at = now; at >= since; at -= DAY_MS) {
    const day = utcDay(at);
    byDay.set(day, { day, runs: 0, domains: 0, ready: 0, failed: 0, waitlisted: 0, claimed: 0, domainSet: new Set() });
  }
  const downVotes = new Map<string, number>();
  for (const session of inRange) {
    const row = byDay.get(utcDay(session.createdAt));
    if (row) {
      row.runs += 1;
      row.domainSet.add(session.domain);
      if (session.status === "ready") row.ready += 1;
      if (session.status === "failed") row.failed += 1;
      if (session.waitlistedAt !== undefined || waitlistBySession.has(session.id)) row.waitlisted += 1;
      if (session.claimedAt !== undefined) row.claimed += 1;
    }
    for (const vote of session.feedback ?? []) {
      if (vote.vote === "down") downVotes.set(vote.step, (downVotes.get(vote.step) ?? 0) + 1);
    }
  }
  const daysOut = [...byDay.values()].map(({ domainSet, ...row }) => ({ ...row, domains: domainSet.size }));
  const totals = {
    runs: inRange.length,
    domains: new Set(inRange.map((session) => session.domain)).size,
    ready: inRange.filter((session) => session.status === "ready").length,
    failed: inRange.filter((session) => session.status === "failed").length,
    waitlisted: inRange.filter((session) => session.waitlistedAt !== undefined || waitlistBySession.has(session.id)).length,
    claimed: inRange.filter((session) => session.claimedAt !== undefined).length,
  };
  const recent = [...sessions]
    .sort((left, right) => right.createdAt - left.createdAt)
    .map((session) => {
      const joined = waitlistBySession.get(session.id);
      const savedAt = session.waitlistedAt ?? joined?.createdAt;
      return {
        firstResultMs: session.firstResultAt === undefined ? null : session.firstResultAt - session.createdAt,
        savedMs: savedAt === undefined ? null : savedAt - session.createdAt,
        id: session.id,
        domain: session.domain,
        status: session.status,
        createdAt: session.createdAt,
        tamTotal: session.tamTotal ?? null,
        cached: session.cached === true,
        claimed: session.claimedAt !== undefined,
        error: session.status === "failed" ? session.error ?? null : null,
        downSteps: (session.feedback ?? []).filter((vote) => vote.vote === "down").map((vote) => vote.step),
        waitlist: joined ? { email: joined.email, role: joined.role ?? null, teamSize: joined.teamSize ?? null } : null,
      };
    });
  return {
    days: daysOut,
    totals,
    downVotes: [...downVotes.entries()].map(([step, count]) => ({ step, count })).sort((a, b) => b.count - a.count),
    recent,
  };
}
