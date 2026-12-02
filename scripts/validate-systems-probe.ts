/**
 * Measure the CRM probe (engine/src/systemsProbe.ts) against TheirStack labels.
 *
 *   node --experimental-strip-types scripts/validate-systems-probe.ts --sample <cache.json> [--per-tech 50] [--out report.json]
 *
 * Pulls `--per-tech` US companies TheirStack says use Salesforce and as many it says use
 * HubSpot, plus each one's full technology list, through treg (TheirStack charges $0.06
 * per company per call). The pull is cached in `--sample`, so reruns spend nothing. Then
 * it probes every domain and prints hit rates and agreement in both directions.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { probeSystems, type SystemsProbeResult, type SystemsVendor } from "../engine/src/systemsProbe.ts";

const { values } = parseArgs({
  options: {
    sample: { type: "string" },
    "per-tech": { type: "string", default: "50" },
    out: { type: "string" },
    concurrency: { type: "string", default: "6" },
  },
});
if (!values.sample) throw new Error("--sample <cache.json> is required");

type Labeled = {
  name?: string;
  domain: string;
  employeeCount?: number;
  /** Which TheirStack search returned it. */
  label: SystemsVendor;
  /** Every technology slug TheirStack lists for it (undefined when the lookup failed). */
  technologies?: string[];
};

/** One TheirStack call through treg (the key stays on treg's server). */
function treg(id: string, body: unknown): { result: any; charged: number } {
  const out = execFileSync("treg", ["--json", "call", id, "--method", "POST", "--data", "@-"], {
    input: JSON.stringify(body),
    encoding: "utf8",
    // A 50-company search answer runs past 1 MB (keyword slugs); the default buffer drops a paid answer.
    maxBuffer: 256 * 1024 * 1024,
  });
  const parsed = JSON.parse(out);
  const status = parsed._treg?.http_status ?? 200;
  if (status >= 300) throw new Error(`${id}: HTTP ${status} ${out.slice(0, 300)}`);
  return { result: parsed.result, charged: parsed._treg?.charged_micro ?? 0 };
}

let sample: Labeled[];
if (existsSync(values.sample)) {
  sample = JSON.parse(readFileSync(values.sample, "utf8"));
  console.error(`Using cached sample (${sample.length} companies, nothing spent).`);
} else {
  const per = Number(values["per-tech"]);
  let spent = 0;
  sample = [];
  for (const label of ["salesforce", "hubspot"] as const) {
    const { result, charged } = treg("theirstack.companies.search", {
      company_technology_slug_or: [label],
      company_country_code_or: ["US"],
      min_employee_count: 50,
      max_employee_count: 5000,
      limit: per,
      page: 0,
    });
    spent += charged;
    for (const row of result.data ?? [])
      if (row.domain) sample.push({ name: row.name, domain: row.domain, employeeCount: row.employee_count, label });
  }
  for (const c of sample) {
    try {
      const { result, charged } = treg("theirstack.companies.technologies", { company_domain: c.domain, limit: 100 });
      spent += charged;
      c.technologies = (result.data ?? []).map((r: any) => r.technology?.slug).filter(Boolean);
    } catch (e) {
      console.error(String(e));
    }
  }
  writeFileSync(values.sample, JSON.stringify(sample, null, 2));
  console.error(`Pulled ${sample.length} companies through treg, charged $${(spent / 1e6).toFixed(2)}.`);
}

const results: Array<{ company: Labeled; probe?: SystemsProbeResult; error?: string }> = [];
const queue = [...sample];
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        results.push({ company: c, probe: await probeSystems({ domain: c.domain, companyName: c.name }) });
      } catch (e) {
        results.push({ company: c, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }),
);

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "n/a");
const hit = (v?: string) => v === "confirmed" || v === "likely";
const labeled = results.filter((r) => r.company.technologies);
const probed = labeled.filter((r) => r.probe);
const lines: string[] = [
  `Companies ${results.length}; with TheirStack tech lists ${labeled.length}; probed without exception ${results.filter((r) => r.probe).length} (labeled and probed ${probed.length}).`,
];
for (const vendor of ["salesforce", "hubspot"] as const) {
  // Inconclusive probes (a lookup failed and nothing was found) are neither hits nor misses.
  const unknown = probed.filter((r) => r.probe![vendor].verdict === "unknown");
  const decided = probed.filter((r) => r.probe![vendor].verdict !== "unknown");
  // TheirStack's full tech list is the label in both directions.
  const theirsYes = decided.filter((r) => r.company.technologies!.includes(vendor));
  const theirsNo = decided.filter((r) => !r.company.technologies!.includes(vendor));
  lines.push(`${vendor}: ${unknown.length} inconclusive (excluded): ${unknown.map((r) => r.company.domain).join(", ")}`);
  const tp = theirsYes.filter((r) => hit(r.probe![vendor].verdict));
  const tpConf = theirsYes.filter((r) => r.probe![vendor].verdict === "confirmed");
  const fp = theirsNo.filter((r) => hit(r.probe![vendor].verdict));
  const fpConf = theirsNo.filter((r) => r.probe![vendor].verdict === "confirmed");
  const kinds = new Map<string, number>();
  for (const r of theirsYes) for (const s of r.probe![vendor].signals) kinds.set(s.kind, (kinds.get(s.kind) ?? 0) + 1);
  lines.push(
    `${vendor}: TheirStack yes n=${theirsYes.length}; probe finds ${tp.length} (${pct(tp.length, theirsYes.length)}), confirmed ${tpConf.length} (${pct(tpConf.length, theirsYes.length)})`,
    `  TheirStack no n=${theirsNo.length}; probe finds anyway ${fp.length} (${pct(fp.length, theirsNo.length)}), confirmed ${fpConf.length}: ${fp.map((r) => r.company.domain).join(", ")}`,
    `  signal kinds on TheirStack-yes: ${[...kinds].map(([k, n]) => `${k}=${n}`).join(", ") || "none"}`,
  );
}
const thrown = results.filter((r) => r.error);
const partial = results.filter((r) => r.probe?.errors.length).length;
lines.push(
  `Probe threw on ${thrown.length}${thrown.length ? ` (${thrown.map((r) => `${r.company.domain}: ${r.error}`).join("; ")})` : ""}; partial lookup failures on ${partial}.`,
);
console.log(lines.join("\n"));
if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2));
