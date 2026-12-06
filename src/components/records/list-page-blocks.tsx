"use client";

import { useCallback, useState, type ComponentProps, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { LIST_FILTERS, type ListPage, type RecordProps } from "../../../recipes/blocks";
import { pageOf, RECIPES, type PageSection } from "../../../recipes";
import { ListToolbar } from "./list-toolbar";
import { PageSections, type Renderers } from "./page-sections";
import { useCustomizeMode } from "@/components/customize/customize-mode";
import { useShapeMode } from "./shape/shape-mode";

type ToolbarProps = RecordProps<"listToolbar">;
type ChartProps = RecordProps<"listChart">;
const inputClass = "w-full rounded border border-white/20 bg-stone-900 px-2 py-1.5";
const applyClass = "rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white";
const moveClass = "px-2 disabled:opacity-30";

export function useListPageBlocks(object: ListPage, defaultPlaceholder: string) {
  const customizing = useCustomizeMode()?.customizing;
  const spec = useQuery(api.recipes.listPage, { slug: object });
  const catalogue: Readonly<Record<string, string>> = LIST_FILTERS[object];
  const sectionEditor = useCallback((section: PageSection, apply: (props: RecordProps) => void) => {
    if (section.component === "listToolbar") {
      return <ToolbarEditor key={JSON.stringify(section.props)} props={section.props} catalogue={catalogue} defaultPlaceholder={defaultPlaceholder} apply={apply} />;
    }
    if (section.component === "listChart") {
      return <ChartEditor key={JSON.stringify(section.props)} props={section.props} accounts={object === "accounts"} apply={apply} />;
    }
    return null;
  }, [object, catalogue, defaultPlaceholder]);
  const shape = useShapeMode({
    object,
    base: spec?.sections ?? pageOf(RECIPES["canon-base"], object),
    recipeId: spec?.recipeId ?? null,
    recipeTitle: spec?.title,
    markdown: null,
    revision: null,
    sectionEditor,
  });
  const toolbar = shape.page.find((section) => section.component === "listToolbar");
  const chart = shape.page.find((section) => section.component === "listChart");
  const filters = toolbar?.props.filters ?? Object.keys(catalogue);

  function render(section: typeof toolbar | typeof chart, renderers: Partial<Renderers<"listToolbar" | "listChart">>) {
    if (!section) return null;
    return shape.provider(<PageSections object={object} page={[section]} stage={null} className="contents" renderers={{
      listToolbar: renderers.listToolbar ?? (() => null),
      listChart: renderers.listChart ?? (() => null),
    }} />);
  }

  return {
    axis: chart?.props.axis ?? "auto",
    showsFilter: (key: string) => filters.includes(key),
    toolbar: ({ search, filters: available, ...props }: Omit<ComponentProps<typeof ListToolbar>, "search"> & {
      search: Omit<ComponentProps<typeof ListToolbar>["search"], "placeholder">;
    }) => render(toolbar, {
      listToolbar: ({ props: settings }) => {
        const byKey = new Map(available.map((filter) => [filter.key, filter]));
        return <ListToolbar {...props} search={{ ...search, placeholder: settings.searchPlaceholder ?? defaultPlaceholder }}
          filters={filters.flatMap((key) => byKey.get(key) ?? [])} />;
      },
    }),
    chart: (body: ReactNode) => {
      const visible = chart?.props.enabled !== false;
      const content = (visible && body) || (customizing && (
        <div className="mb-2 rounded border border-dashed border-border p-2 text-xs text-muted-foreground">
          {visible ? "Chart · no records to plot" : "Chart hidden"}
        </div>
      ));
      return content ? render(chart, { listChart: () => content }) : null;
    },
  };
}

function ToolbarEditor({ props, catalogue, defaultPlaceholder, apply }: {
  props: ToolbarProps;
  catalogue: Readonly<Record<string, string>>;
  defaultPlaceholder: string;
  apply: (props: ToolbarProps) => void;
}) {
  const [filters, setFilters] = useState(() => props.filters ?? Object.keys(catalogue));
  const [placeholder, setPlaceholder] = useState(props.searchPlaceholder ?? defaultPlaceholder);
  function move(index: number, offset: number) {
    const order = [...filters];
    [order[index], order[index + offset]] = [order[index + offset], order[index]];
    setFilters(order);
  }
  return <form className="space-y-3 text-xs" onSubmit={(event) => {
    event.preventDefault();
    apply({ filters, ...(placeholder.trim() && placeholder.trim() !== defaultPlaceholder ? { searchPlaceholder: placeholder.trim() } : {}) });
  }}>
    <label className="block space-y-1">
      <span>Search placeholder</span>
      <input autoFocus className={inputClass} value={placeholder} onChange={(event) => setPlaceholder(event.target.value)} maxLength={80} />
    </label>
    <fieldset className="space-y-1">
      <legend className="mb-1">Filters</legend>
      {[...filters, ...Object.keys(catalogue).filter((key) => !filters.includes(key))].map((key, index) => (
        <div key={key} className="flex items-center gap-1">
          <label className="flex flex-1 items-center gap-2">
            <input type="checkbox" checked={index < filters.length} onChange={(event) =>
              setFilters(event.target.checked ? [...filters, key] : filters.filter((filter) => filter !== key))} />
            {catalogue[key]}
          </label>
          {index < filters.length && <>
            <button type="button" aria-label={`Move ${catalogue[key]} up`} title="Move up" disabled={index === 0} className={moveClass} onClick={() => move(index, -1)}>↑</button>
            <button type="button" aria-label={`Move ${catalogue[key]} down`} title="Move down" disabled={index === filters.length - 1} className={moveClass} onClick={() => move(index, 1)}>↓</button>
          </>}
        </div>
      ))}
    </fieldset>
    <button type="submit" className={applyClass}>Apply toolbar changes</button>
  </form>;
}

function ChartEditor({ props, accounts, apply }: { props: ChartProps; accounts: boolean; apply: (props: ChartProps) => void }) {
  const [enabled, setEnabled] = useState(props.enabled !== false);
  return <form className="space-y-3 text-xs" onSubmit={(event) => {
    event.preventDefault();
    const axis = new FormData(event.currentTarget).get("axis");
    apply({ enabled, ...(axis === "auto" || axis === "size" || axis === "heat" ? { axis } : {}) });
  }}>
    <label className="flex items-center gap-2">
      <input autoFocus type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> Show chart
    </label>
    {accounts && <label className="block space-y-1">
      <span>Vertical axis</span>
      <select className={inputClass} name="axis" defaultValue={props.axis ?? "auto"}>
        <option value="auto">Automatic</option>
        <option value="size">Company size</option>
        <option value="heat">Heat</option>
      </select>
    </label>}
    <button type="submit" className={applyClass}>Apply chart changes</button>
  </form>;
}
