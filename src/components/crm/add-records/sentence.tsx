"use client";

/** A search as a sentence: tap a part to change it. One picker is open at a time, under the sentence. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Chips, ExcludeFields, IndustryPicker, TagInput, excludeCount } from "@/components/crm/icp-fields";
import { COUNTRIES, DEPARTMENTS, EMPLOYEE_BANDS, LEVELS, canonDepartments } from "../../../../convex/lib/addRecords";
import { industryLabel } from "../../../../modules/kernel/industries";
import type { IcpSpec } from "../../../../modules/kernel/icpSpec";
import { SIZE_BANDS } from "../../../../modules/kernel/dimensions";
import { buyersOf, countryNames, levelsPhrase, oneOf, sizesPhrase } from "./phrases";
import { choice, quiet } from "./shell";

type Part = "industries" | "sizes" | "places" | "levels" | "departments" | "titles" | "based" | "exclude";

const TITLES: Record<Part, string> = {
  industries: "Industries", sizes: "Employees", places: "Company location", levels: "Seniority", departments: "Departments",
  titles: "Job titles", based: "Where the buyer is", exclude: "Leave out",
};
const sizeOptions = EMPLOYEE_BANDS.map((band) => ({ value: band as string, label: SIZE_BANDS.find((b) => b.key === band)?.label ?? band }));

/**
 * `lead` puts first what the page is about. "buyers" has no company part: the companies are the ones already named,
 * and only an ICP's title exclusions apply to them.
 */
export function SearchSentence({ spec, onChange, lead }: { spec: IcpSpec; onChange: (next: IcpSpec) => void; lead: "companies" | "people" | "buyers" }) {
  const [open, setOpen] = useState<Part | null>(null);
  const panel = useId();
  const box = useRef<HTMLDivElement>(null);
  /** The "+" that opened a picker is gone once it is open, and Done goes with the picker: keep the keyboard's place. */
  useEffect(() => {
    if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>(open ? "[role=group]" : "button")?.focus();
  }, [open]);
  const done = () => {
    box.current?.querySelector<HTMLElement>("[aria-expanded=true]")?.focus();
    setOpen(null);
  };
  const { market, persona, exclude } = spec;
  const setMarket = (next: Partial<IcpSpec["market"]>) => onChange({ ...spec, market: { ...market, ...next } });
  const setPersona = (next: Partial<IcpSpec["persona"]>) => onChange({ ...spec, persona: { ...persona, ...next } });
  const departments = canonDepartments(persona.departments);
  const based = persona.countries ?? [];

  const token = (part: Part, text: string) => (
    <button type="button" aria-expanded={open === part} aria-controls={open === part ? panel : undefined} onClick={() => setOpen(open === part ? null : part)}
      className="border-b-2 border-primary px-0.5 py-1 text-left leading-tight font-medium text-primary aria-expanded:bg-primary/10">
      {text}
    </button>
  );
  /** Where titles alone say who, the department they'd widen to is offered below instead. */
  const { named, topics, titlesOnly } = buyersOf(persona);
  const buyers = <>
    {titlesOnly ? <>people titled {token("titles", oneOf(named, ""))}</> : <>
      {token("levels", levelsPhrase(persona.levels))} in {(departments.length > 0 || !topics.length) && token("departments", oneOf(departments, "any department"))}
      {topics.length > 0 && <>{departments.length > 0 && " or "}{token("titles", oneOf(topics, ""))}</>}
      {named.length > 0 && <>, or titled {token("titles", oneOf(named, ""))}</>}
    </>}
    {based.length > 0 && <>, based in {token("based", oneOf(countryNames(based), ""))}</>}
  </>;
  const companies = <>
    {lead === "companies" ? "Companies" : "companies"} in {token("industries", oneOf(market.industries.map(industryLabel), "any industry"))} with {token("sizes", sizesPhrase(market.employeeBands))} employees
    {" "}in {token("places", oneOf(countryNames(market.countries), "any country"))}
  </>;
  const left = lead === "buyers"
    ? exclude.titles
    : [...exclude.industries.map(industryLabel), ...countryNames(exclude.countries), ...exclude.titles];
  const except = left.length > 0 && <>, except {token("exclude", oneOf(left, ""))}</>;

  const offers: Array<[Part, string, boolean]> = [
    ["departments", "Department", titlesOnly || (topics.length > 0 && !departments.length)], ["titles", "Job titles", !persona.titles.length],
    ["based", "Buyer location", !based.length], ["exclude", "Exclusions", !left.length],
  ];

  const pickers: Record<Part, () => ReactNode> = {
    industries: () => <IndustryPicker value={market.industries} onChange={(industries) => setMarket({ industries })} />,
    sizes: () => <Chips options={sizeOptions} value={market.employeeBands} onChange={(employeeBands) => setMarket({ employeeBands })} />,
    places: () => <Chips options={COUNTRIES} value={market.countries} onChange={(countries) => setMarket({ countries })} />,
    // None picked searches the four levels that buy: show them picked, so taking one out does what it looks like.
    levels: () => <Chips options={LEVELS} value={persona.levels.length ? persona.levels : ["cxo", "vp", "head", "director"]} onChange={(levels) => setPersona({ levels })} />,
    departments: () => <Chips options={DEPARTMENTS.map((d) => ({ value: d, label: d }))} value={departments} onChange={(next) => setPersona({ departments: next })} />,
    titles: () => <TagInput label="Add a job title" value={persona.titles} onChange={(titles) => setPersona({ titles })} placeholder="VP Sales, Head of RevOps… then Enter" />,
    based: () => <Chips options={COUNTRIES} value={based} onChange={(countries) => setPersona({ countries })} />,
    exclude: () => lead === "buyers"
      ? <TagInput label="Leave out a job title" value={exclude.titles} onChange={(titles) => onChange({ ...spec, exclude: { ...exclude, titles } })} placeholder="Intern, Assistant… then Enter" />
      : <ExcludeFields value={exclude} onChange={(next) => onChange({ ...spec, exclude: next })} />,
  };

  return (
    <div ref={box}>
      <p className="text-lg leading-[2] sm:text-base sm:leading-[2.1]">
        {lead === "companies" ? <>{companies}, and their buyers: {buyers}{except}</>
          : lead === "people" ? <>{buyers}, at {companies}{except}</>
          : <>{buyers}{except}</>}
      </p>
      {open && (
        <div id={panel} role="group" tabIndex={-1} aria-label={TITLES[open]} className="mt-2 grid gap-2 bg-muted p-3 outline-none">
          <div className="flex items-center justify-between">
            <span className={quiet}>{open === "exclude" && excludeCount(exclude) === 0 ? "Leave out of this search" : TITLES[open]}</span>
            <button type="button" onClick={done} className="min-h-10 px-1 text-sm font-medium text-primary sm:min-h-0">Done</button>
          </div>
          {pickers[open]()}
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {offers.filter(([part, , show]) => show && open !== part).map(([part, text]) => (
          <button key={part} type="button" onClick={() => setOpen(part)} className={`${choice} border-dashed text-muted-foreground hover:text-foreground`}>+ {text}</button>
        ))}
      </div>
    </div>
  );
}
