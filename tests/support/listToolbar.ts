import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { createElement, type ReactNode } from "react";
import ts from "typescript";
import { LIST_FILTERS } from "../../recipes/blocks.ts";
import { pageOf, RECIPES, type PageSection } from "../../recipes/index.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../../src/components/records/list-toolbar.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});

export const listToolbar = { ListToolbar: undefined };
runInNewContext(outputText, {
  exports: listToolbar,
  require: (id: string) => id === "@/components/ui/select" ? {
    SelectField: ({ "aria-label": label, valuePrefix, options, value }: {
      "aria-label": string; valuePrefix: ReactNode; options: { value: string; label: string }[]; value: string;
    }) => createElement("button", { type: "button", role: "combobox", "aria-label": label }, valuePrefix, options.find((option) => option.value === value)?.label),
  } : require(id),
});

const listPage = ts.transpileModule(
  readFileSync(new URL("../../src/components/records/list-page-blocks.tsx", import.meta.url), "utf8"),
  { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } },
);
const listStubs: Record<string, unknown> = {
  "convex/react": { useQuery: () => null },
  "../../../convex/_generated/api": { api: { recipeViews: {} } },
  "../../../recipes/blocks": { LIST_FILTERS },
  "../../../recipes": { pageOf, RECIPES },
  "./list-toolbar": listToolbar,
  "./page-sections": { PageSections: ({ page, renderers }: { page: PageSection[]; renderers: Record<string, (section: PageSection) => ReactNode> }) => renderers[page[0].component](page[0]) },
  "@/components/customize/customize-mode": { useCustomizeMode: () => null },
  "./shape/shape-mode": { useShapeMode: ({ base }: { base: readonly PageSection[] }) => ({ page: base, provider: (child: ReactNode) => child }) },
};
export const listPageBlocks = {};
runInNewContext(listPage.outputText, {
  exports: listPageBlocks,
  require: (id: string) => Object.hasOwn(listStubs, id) ? listStubs[id] : require(id),
});
