import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";

export const industries = [
  "Software",
  "Fintech",
  "Healthcare",
  "Manufacturing",
  "Retail",
  "Logistics",
  "Media",
  "Education",
  "Energy",
  "Insurance",
];
export const countries = [
  "US",
  "GB",
  "DE",
  "CA",
  "FR",
  "AU",
  "NL",
  "SE",
  "JP",
  "IN",
];
export const stages = [
  "prospecting",
  "qualification",
  "proposal",
  "negotiation",
  "closed_won",
  "closed_lost",
  "discovery",
];
export const epoch = Date.UTC(2026, 10, 1);
export const idFor = (domain: string) =>
  "acc_" + createHash("sha256").update(domain).digest("hex").slice(0, 20);
function hash(i: number, seed: number) {
  let x = (i ^ seed) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return (x ^ (x >>> 16)) >>> 0;
}
export function account(i: number, seed = 42) {
  const r = hash(i, seed),
    domain = `co-${String(i).padStart(9, "0")}.example.com`;
  return {
    id: idFor(domain),
    domain,
    name: `${r % 15 === 0 ? "Nova" : "Company"} ${String(i).padStart(9, "0")}`,
    industry: industries[r % 10],
    country: countries[r % 100 < 40 ? 0 : 1 + (Math.floor(r / 100) % 9)],
    employees:
      5 +
      Math.floor(Math.pow((hash(i, seed + 1) % 100000) / 100000, 3) * 20000),
    annualRevenue: (r % 10000) * 100000,
    ownerId: `owner-${hash(i, seed + 2) % 25}`,
    segmentIds: [`seg-${r % 20}`],
    createdAt: epoch - (r % 1000) * 86400000,
    updatedAt: epoch,
  };
}
export function contacts(i: number, seed = 42) {
  const a = account(i, seed);
  return i % 5
    ? []
    : [0, 1, 2].map((j) => ({
        id:
          "con_" +
          createHash("sha256")
            .update(`e:p${j}@${a.domain}`)
            .digest("hex")
            .slice(0, 20),
        accountId: a.id,
        accountDomain: a.domain,
        email: `p${j}@${a.domain}`,
        fullName: `${hash(i, seed) % 17 === 0 ? "Nova" : "Person"} ${String(i).padStart(9, "0")}-${j}`,
        title: ["VP Sales", "Director Engineering", "CEO Marketing"][j],
        ownerId: a.ownerId,
        lifecycleStage: ["lead", "customer", "prospect"][j],
      }));
}
export function deal(i: number, seed = 42) {
  const a = account(i * 4, seed),
    r = hash(i, seed + 3),
    s = r % 7;
  return {
    id: `deal-${i}`,
    name: `Deal ${i}`,
    companyId: a.id,
    ownerId: `owner-${hash(i, seed + 4) % 25}`,
    stage: stages[s],
    amount: 100 * (1 + (r % 10000)),
    probability: [0.125, 0.25, 0.5, 0.75, 1, 0, 0.125][s],
    closeDate: `${2024 + Math.floor((r % 36) / 12)}-${String(1 + (r % 12)).padStart(2, "0")}-01`,
    isClosed: s === 4 || s === 5,
    isWon: s === 4,
    currency: "USD",
    dealType: "new_business",
    createdAt: a.createdAt,
  };
}
export const inIcp = (a: ReturnType<typeof account>) =>
  a.industry === "Software" &&
  a.country === "US" &&
  a.employees >= 200 &&
  a.employees <= 2000;
export const segment = (a: ReturnType<typeof account>) =>
  industries.slice(0, 3).includes(a.industry) &&
  ["US", "GB"].includes(a.country) &&
  a.employees >= 200 &&
  a.employees <= 2000;
export function band(n: number) {
  return n <= 10
    ? "1-10"
    : n <= 50
      ? "11-50"
      : n <= 200
        ? "51-200"
        : n <= 500
          ? "201-500"
          : n <= 1000
            ? "501-1000"
            : n <= 5000
              ? "1001-5000"
              : n <= 10000
                ? "5001-10000"
                : "10001+";
}
export async function generate(dir: string, n: number, seed = 42) {
  for (const kind of ["accounts", "contacts", "deals", "activities"]) {
    const nd = createWriteStream(join(dir, kind + ".ndjson")),
      csv = createWriteStream(join(dir, kind + ".csv"));
    for (let i = 0; i < n; i++) {
      const rows =
        kind === "accounts"
          ? [account(i, seed)]
          : kind === "contacts"
            ? contacts(i, seed)
            : kind === "deals"
              ? i < Math.floor(n / 4)
                ? [deal(i, seed)]
                : []
              : n >= 10000000
                ? Array.from({ length: 5 }, (_, j) => ({
                    id: `activity-${i}-${j}`,
                    type: "call",
                    recordId: account(i, seed).id,
                    ownerId: `owner-${i % 25}`,
                    timestamp: epoch - j * 86400000,
                  }))
                : [];
      for (const row of rows) {
        const line = JSON.stringify(row);
        if (!nd.write(line + "\n")) await once(nd, "drain");
        if (!csv.write('"' + line.replaceAll('"', '""') + '"\n'))
          await once(csv, "drain");
      }
    }
    nd.end();
    csv.end();
    await Promise.all([once(nd, "finish"), once(csv, "finish")]);
  }
}
export function reference(n: number, seed = 42) {
  const q1: { domain: string; employees: number }[] = [],
    facets: Record<string, Record<string, number>> = {},
    q6: Record<string, number[]> = {},
    q7: Record<string, number[]> = {};
  let q4 = 0,
    q8 = 0,
    q9 = 0,
    q3 = 0,
    q3b = 0;
  for (const dim of ["industry", "country", "sizeBand", "ownerId"])
    facets[dim] = {};
  for (let i = 0; i < n; i++) {
    const a = account(i, seed);
    if (i === 0) a.ownerId = "change-49";
    if (a.industry === "Software" && a.country === "US" && a.employees >= 200)
      q1.push({ domain: a.domain, employees: a.employees });
    if (segment(a)) {
      q4++;
      for (const dim of Object.keys(facets)) {
        const k =
          dim === "sizeBand" ? band(a.employees) : String(a[dim as "industry"]);
        facets[dim][k] = (facets[dim][k] ?? 0) + 1;
      }
    }
    if (inIcp(a)) {
      q8++;
      q9 += contacts(i, seed).filter((c) => c.title === "VP Sales").length;
    }
    if (a.name.toLowerCase().includes("nova")) q3++;
    q3 += contacts(i, seed).filter((c) =>
      (c.fullName + " " + c.email).toLowerCase().includes("nova"),
    ).length;
    if (a.name.toLowerCase().includes("ova")) q3b++;
    q3b += contacts(i, seed).filter((c) =>
      (c.fullName + " " + c.email).toLowerCase().includes("ova"),
    ).length;
    if (i < Math.floor(n / 4)) {
      const d = deal(i, seed);
      const target = !d.isClosed
        ? q6
        : d.isWon && d.closeDate >= "2024-11-01" && d.closeDate < "2026-11-01"
          ? q7
          : null;
      if (target) {
        const key = target === q6 ? `${d.stage}|${d.ownerId}` : d.closeDate;
        const v = (target[key] ??= [0, 0, 0]);
        v[0]++;
        v[1] += d.amount;
        v[2] += d.amount * d.probability;
      }
    }
  }
  q1.sort(
    (a, b) =>
      b.employees - a.employees ||
      idFor(a.domain).localeCompare(idFor(b.domain)),
  );
  return {
    Q1: { total: q1.length, rows: q1.slice(0, 50) },
    Q2: {
      domain: account(0, seed).domain,
      contacts: contacts(0, seed)
        .map((c) => c.email)
        .sort(),
      deals: [{ id: "deal-0", amount: deal(0, seed).amount }],
      changes: Array.from({ length: 50 }, (_, i) => `change-${49 - i}`),
    },
    Q3: Math.min(25, q3),
    Q3b: Math.min(25, q3b),
    Q4: q4,
    Q5: facets,
    Q6: q6,
    Q7: Object.fromEntries(
      Object.entries(q7).map(([k, v]) => [k, v.slice(0, 2)]),
    ),
    Q8: q8,
    Q9: q9,
  };
}
