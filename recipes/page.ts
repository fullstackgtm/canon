/**
 * How a page is read to draw it: its sections by object, the ones that sit inside or beside others, their fields and
 * their actions. Every list and record page loads this file and none of the recipe parser, so it imports only types.
 * recipes/kernel.ts exports it all again.
 */
import type { PageAction, Panel } from "./actions.ts";
import type { PageComponent, PageObject } from "./blocks.ts";
import type { FieldsSection, PageSection, PageSpec, RecipeDefinition } from "./kernel.ts";

/**
 * A section that draws inside the one before it when it follows it: the score history sits in the fit's panel, and
 * the fit bar beside the record's title. Placed anywhere else, each draws on its own.
 */
export const HOLDS: Partial<Record<PageComponent, readonly PageComponent[]>> = { header: ["fitBar"], whyFit: ["scoreHistory"] };
/** The sections that read beside a run of fields sections, in the right-hand column; any other section takes the page's width. */
export const BESIDE: Readonly<Record<PageObject, readonly PageComponent[]>> = {
  deal: ["timeline", "history"],
  account: ["timeline", "history", "whyFit", "scoreHistory", "topSignals"],
  contact: ["timeline", "history", "aiFields", "related", "callPanel", "composeEmail"],
};

/** Whether `section` draws `part`. */
export const showsPart = (section: PageSection, part: string): boolean => !section.show || section.show.includes(part);

/** What a deal page drew around its recipe before C1, and every recipe since places itself. */
export const DEAL_FRAME: readonly PageComponent[] = ["header", "products", "splits", "apps"];

/** In a `fields` section's list, every field of the object that no section of the page names. */
export const REST_FIELDS = "rest";

/** Where a recipe definition holds each object's page. */
export const PAGE_KEYS = { deal: "dealPage", account: "accountPage", contact: "contactPage" } as const satisfies Record<PageObject, string>;
/** A recipe's page for `object`, empty when it lays out none. */
export const pageOf = (recipe: Partial<Pick<RecipeDefinition, (typeof PAGE_KEYS)[PageObject] | "workspacePages">>, object: string): PageSpec => !Object.hasOwn(PAGE_KEYS, object) ? recipe.workspacePages?.find((p) => p.slug === object)?.sections ?? [] : recipe[PAGE_KEYS[object as PageObject]] ?? [];

export const isFieldsSection = (s: PageSection): s is FieldsSection => s.component === "fields";

/** A section's own actions, outside any panel. */
export const sectionActions = (section: PageSection): readonly PageAction[] => (section.actions ?? []).filter((a) => !a.panel);
/** A panel's actions, from whichever section of the page holds them: the draft panel also opens outside its section. */
export const panelActions = (page: PageSpec, panel: Panel): readonly PageAction[] => page.flatMap((s) => (s.actions ?? []).filter((a) => a.panel === panel));

/** A page's `fields` section filled from the object's fields. */
export type FieldGroup<F> = { section: FieldsSection; fields: F[] };

/**
 * The page's field sections filled from `fields` (the object's shown fields, in their order), in section order.
 * `rest` takes every field no section names, so a custom field always shows; a name the object lacks is skipped.
 */
export function groupFields<F extends { apiName: string }>(page: PageSpec, fields: readonly F[]): FieldGroup<F>[] {
  const sections = page.filter(isFieldsSection);
  const named = new Set(sections.flatMap((s) => s.fields));
  const byName = new Map(fields.map((f) => [f.apiName, f]));
  return sections.map((section) => ({
    section,
    fields: section.fields.flatMap((name) => (name === REST_FIELDS ? fields.filter((f) => !named.has(f.apiName)) : byName.has(name) ? [byName.get(name)!] : [])),
  }));
}
