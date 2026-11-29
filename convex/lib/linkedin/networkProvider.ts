import type { Job } from "./warmPaths";
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Obj : {};
const str = (x: unknown) => typeof x === "string" ? x : typeof x === "number" ? String(x) : "";
function month(value: unknown): number | null {
  const d = obj(value);
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})/.exec(value) : null;
  const year = Number(match?.[1] ?? d.year), m = Number(match?.[2] ?? d.month ?? 1);
  return Number.isInteger(year) && year >= 1900 && year <= 2200 && Number.isInteger(m) && m >= 1 && m <= 12 ? year * 12 + m - 1 : null;
}
export function providerJobs(body: unknown, source: "blitz" | "fetchin"): Job[] {
  if (source === "fetchin") {
    const data = obj(body), rows = data.experiences;
    return Array.isArray(rows) ? rows.slice(0, 200).map(value => {
      const e = obj(value), company = obj(e.company), period = obj(e.timePeriod);
      return { cid: str(company.companyId), co: str(e.name), t: str(e.jobTitle), start: month(period.startDate), end: month(period.endDate) };
    }) : [];
  }
  let jobs: unknown[] = [];
  function visit(value: unknown, depth: number) {
    if (depth > 10) return;
    if (Array.isArray(value)) {
      if (value.some(x => "company_name" in obj(x)) && value.length > jobs.length) jobs = value;
      for (const item of value) visit(item, depth + 1);
    } else for (const item of Object.values(obj(value))) visit(item, depth + 1);
  }
  visit(body, 0);
  return jobs.slice(0, 200).map(value => {
    const e = obj(value);
    return { cid: str(e.company_linkedin_id), co: str(e.company_name), t: str(e.job_title), start: month(e.job_start_date), end: e.job_is_current ? null : month(e.job_end_date) };
  });
}
