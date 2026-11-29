import { hops, type NetworkProfile } from "./warmPaths.ts";

export type CompanyCount = { companyId: string; people: number };

export function colleagueCompanyCounts(profile: NetworkProfile): CompanyCount[] {
  return [...new Set(profile.jobs.map((job) => job.cid).filter((id) => id.length > 0 && id.length <= 200))]
    .map((companyId) => ({ companyId, people: 0 }));
}

export function countColleagueCompanies(counts: CompanyCount[], profiles: NetworkProfile[]): CompanyCount[] {
  const sizes = new Map(counts.map(({ companyId, people }) => [companyId, people]));
  for (const profile of profiles) {
    for (const companyId of new Set(profile.jobs.map((job) => job.cid))) {
      const size = sizes.get(companyId);
      if (size !== undefined) sizes.set(companyId, size + 1);
    }
  }
  return [...sizes].map(([companyId, people]) => ({ companyId, people }));
}

export function strongestColleague(member: NetworkProfile, person: NetworkProfile, sizes: ReadonlyMap<string, number>, now: number, headcounts?: ReadonlyMap<string, number>) {
  if (member.publicIdentifier === person.publicIdentifier) return null;
  const best = hops(member, person, sizes, now, headcounts).find((hop) => hop.cid.length <= 200);
  if (!best) return null;
  return { companyId: best.cid, company: best.company, months: best.months, score: best.score };
}

export function hasColleagueEvidence(member: NetworkProfile, person: NetworkProfile, evidence: { companyId: string; months: number }, now: number) {
  const atCompany = (profile: NetworkProfile) => ({ ...profile, jobs: profile.jobs.filter((job) => job.cid === evidence.companyId) });
  return member.publicIdentifier !== person.publicIdentifier
    && hops(atCompany(member), atCompany(person), new Map(), now).some((hop) => hop.months >= evidence.months);
}
