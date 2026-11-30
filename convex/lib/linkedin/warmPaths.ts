export type Job = { cid: string; co: string; t: string; url?: string; start: number | null; end: number | null };
export type NetworkProfile = { publicIdentifier: string; name?: string; headline?: string; jobs: Job[] };
export type Hop = { cid: string; company: string; months: number; start: number; end: number; titles: [string, string]; score: number };
export type WarmPath = { member: string; via: string; name: string; first: Hop; second: Hop; score: number };
export const monthNow = (now: number) => new Date(now).getUTCFullYear() * 12 + new Date(now).getUTCMonth();
export function publicIdentifier(value: string): string | null {
  try {
    let id = value.trim();
    if (/^https?:/i.test(id)) {
      const url = new URL(id);
      if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
      id = /^\/in\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? "";
    }
    id = decodeURIComponent(id).normalize("NFC").toLowerCase();
    return id && id.length <= 200 && !/[/:?#\u0000-\u001f]/.test(id) ? id : null;
  } catch { return null; }
}
const employer = (name: string) => Boolean(name.trim()) && !/^(various companies|self[ -]employed|freelance|freelancer|independent)$/i.test(name.trim());
export function employerIds(profile: NetworkProfile) {
  return [...new Set(profile.jobs.map((job) => job.cid).filter((cid) => cid.length > 0 && cid.length <= 200))];
}
export function companySize(headcount: number | undefined, storedPeople: number): number {
  return headcount !== undefined && Number.isFinite(headcount) && headcount > 0
    ? Math.min(1, Math.sqrt(50 / headcount))
    : 1 / Math.sqrt(storedPeople);
}
export function hops(a: NetworkProfile, b: NetworkProfile, sizes: ReadonlyMap<string, number>, now: number, headcounts?: ReadonlyMap<string, number>): Hop[] {
  const result: Hop[] = [];
  for (const x of a.jobs) for (const y of b.jobs) {
    if (!x.cid || x.cid !== y.cid || x.start === null || y.start === null || !employer(x.co) || !employer(y.co)) continue;
    const start = Math.max(x.start, y.start), end = Math.min(x.end ?? now, y.end ?? now, now);
    const months = end - start;
    if (months < 3) continue;
    const age = Math.max(0, now - end);
    const recency = 1 - Math.min(1, Math.max(0, age - 36) / 144) * 0.5;
    result.push({ cid: x.cid, company: [x.co, y.co].sort()[0], months, start, end, titles: [x.t, y.t],
      score: Math.min(months, 36) / 36 * companySize(headcounts?.get(x.cid), sizes.get(x.cid) ?? 1) * recency });
  }
  return result.sort((x, y) => y.score - x.score || JSON.stringify(x).localeCompare(JSON.stringify(y)));
}
export function warmPaths(profiles: NetworkProfile[], members: { publicIdentifier: string; name: string; connections: string[] }[], prospectId: string, now: number, headcounts?: ReadonlyMap<string, number>, storedPeople?: ReadonlyMap<string, number>): WarmPath[] {
  const byId = new Map(profiles.map((p) => [p.publicIdentifier, p]));
  const prospect = byId.get(prospectId);
  if (!prospect) return [];
  const sizes = new Map<string, number>();
  for (const p of profiles) for (const cid of employerIds(p)) sizes.set(cid, (sizes.get(cid) ?? 0) + 1);
  const best = new Map<string, WarmPath>();
  for (const member of members) {
    const me = byId.get(member.publicIdentifier);
    if (!me || me.publicIdentifier === prospectId) continue;
    for (const id of new Set(member.connections)) {
      const via = byId.get(id);
      if (!via || id === prospectId || id === me.publicIdentifier) continue;
      const first = hops(me, via, storedPeople ?? sizes, now, headcounts)[0], second = hops(via, prospect, storedPeople ?? sizes, now, headcounts)[0];
      if (!first || !second) continue;
      const path = { member: member.name, via: id, name: via.name ?? id, first, second, score: Math.min(first.score, second.score) };
      const old = best.get(id);
      if (!old || path.score > old.score || (path.score === old.score && JSON.stringify(path) < JSON.stringify(old))) best.set(id, path);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.via.localeCompare(b.via));
}
