/** The keys a page's sections have in its layout tree, and the tree with every section in it. Pages load it without the layout schemas (recipes/layout.ts). */
import type { LayoutNode, LayoutTree } from "./layout.ts";

export const sectionKey = (ref: { component: string; nth?: number }) => `${ref.component}#${ref.nth ?? 0}`;
export function pageKeys(page: readonly { component: string }[]): string[] {
  return page.map((s, i) => sectionKey({ component: s.component, nth: page.slice(0, i).filter((x) => x.component === s.component).length }));
}
export function completeTree(tree: LayoutTree | undefined, keys: readonly string[]): LayoutTree {
  const used = new Set<string>();
  const visit = (n: LayoutNode) => { if ("section" in n) used.add(n.section); else n.children.forEach(visit); };
  if (tree) visit(tree);
  return { ...(tree ?? { kind: "stack", id: "root" }), children: [...(tree?.children ?? []), ...keys.filter((k) => !used.has(k)).map((section) => ({ section }))] };
}
