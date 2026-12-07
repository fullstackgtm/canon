import type { PageSection } from "../../../../recipes/index.ts";
import { pageOf } from "../../../../recipes/kernel.ts";
import type { SectionRef } from "../../../../recipes/md/edit.ts";
import { parseRecipe } from "../../../../recipes/md/parse.ts";
import { lensFor, readLens } from "./lens.ts";

/**
 * Where `section`, as the page shows it under `title`, sits in another version of the page (`markdown`): the same
 * component under the same title. A member editing beside a version they set aside edits that saved version, so a
 * direct section edit is applied there, never to a copy of the workspace page. Null when that version lacks it.
 */
export function sectionIn(markdown: string, object: string, section: PageSection, title: string): SectionRef | null {
  const page = pageOf(parseRecipe(markdown).recipe, object), lens = lensFor(page, readLens(markdown, object));
  const k = page.findIndex((s, n) => s.component === section.component && (s.title ?? lens[n]?.title ?? s.component) === title);
  return k < 0 ? null : { component: page[k].component, nth: page.slice(0, k).filter((s) => s.component === page[k].component).length };
}
