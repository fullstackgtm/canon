"use client";

import { Fragment, type ReactNode } from "react";
import { Search } from "lucide-react";
import { SelectField } from "@/components/ui/select";

export type ListToolbarFilter = { key: string } & ({ control: ReactNode } | {
  label: string;
  ariaLabel?: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
});

export function ListToolbar({ search, actions, clearFilters, filters, extras }: {
  search: { label: string; placeholder: string; value: string; onChange: (value: string) => void };
  actions?: ReactNode;
  clearFilters?: ReactNode;
  filters: readonly ListToolbarFilter[];
  extras?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-full max-w-full sm:w-64">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            aria-label={search.label}
            placeholder={search.placeholder}
            value={search.value}
            onChange={(event) => search.onChange(event.target.value)}
            className="h-8 w-full border border-border bg-background pr-2.5 pl-8 text-xs outline-none placeholder:text-muted-foreground hover:border-foreground/30 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/30"
          />
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {actions}
          {clearFilters}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {filters.map((filter) => "control" in filter ? <Fragment key={filter.key}>{filter.control}</Fragment> : (
          <SelectField
            key={filter.key}
            aria-label={filter.ariaLabel ?? filter.label}
            value={filter.value}
            options={filter.options}
            onValueChange={filter.onChange}
            valuePrefix={<span className="shrink-0 text-muted-foreground">{filter.label}:</span>}
            className="max-w-[min(100%,16rem)] gap-1.5 *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate"
          />
        ))}
        {extras}
      </div>
    </div>
  );
}
