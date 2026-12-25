"use client"

import * as React from "react"
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from "@ui-sdk/react/combobox"

import { EMPTY_VALUE, groupsOf, TRIGGER_CLASS, type SelectFieldOption } from "@/components/ui/select"
import { cn } from "@/lib/utils"

/**
 * SelectField for long lists: the same closed trigger, and a popup that opens
 * with a search box which filters options by label or `keywords`. Options need
 * string labels. Escape or closing returns focus to the trigger.
 */
export function SearchableSelectField({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  size = "sm",
  className,
  searchLabel = "Search",
  searchPlaceholder = "Search…",
  emptyText = "No matches.",
  id,
  "aria-label": ariaLabel,
}: {
  value: string
  onValueChange: (value: string) => void
  options: ReadonlyArray<SelectFieldOption & { label: string }>
  placeholder?: React.ReactNode
  disabled?: boolean
  size?: "sm" | "default"
  className?: string
  searchLabel?: string
  searchPlaceholder?: string
  emptyText?: React.ReactNode
  id?: string
  "aria-label"?: string
}) {
  const [button, setButton] = React.useState<HTMLButtonElement | null>(null)
  const [query, setQuery] = React.useState("")
  // Same as SelectField: an option valued "" is a real choice ("Any"), distinct from no selection.
  const hasEmpty = options.some((o) => o.value === "")
  const toItem = (v: string) => (v === "" ? EMPTY_VALUE : v)
  const labels = React.useMemo(() => new Map(options.map((o) => [toItem(o.value), o.label])), [options])
  return (
    <Combobox<string>
      value={value === "" && !hasEmpty ? null : toItem(value)}
      onValueChange={(next) => { if (next !== null) onValueChange(next === EMPTY_VALUE ? "" : next) }}
      itemToLabel={(v) => labels.get(v) ?? v}
      query={query}
      onQueryChange={setQuery}
      onOpenChange={(open) => { if (open) setQuery("") }}
      // Back to the trigger after Escape or a pick, but never away from a field the user tabbed or clicked into.
      onOpenChangeComplete={(open) => {
        const active = document.activeElement
        if (!open && (!active || active === document.body)) button?.focus()
      }}
      autoHighlight
      disabled={disabled}
    >
      <ComboboxTrigger
        ref={setButton}
        id={id}
        aria-label={ariaLabel}
        data-size={size}
        className={cn(TRIGGER_CLASS, "max-w-full", className)}
      >
        <span data-slot="select-value">
          <ComboboxValue>{(state) => state.label || placeholder}</ComboboxValue>
        </span>
        <ChevronDownIcon aria-hidden="true" className="size-4 opacity-50" />
      </ComboboxTrigger>
      <ComboboxContent
        anchor={button}
        align="start"
        sideOffset={4}
        className="bg-popover text-popover-foreground z-50 flex max-h-[min(24rem,var(--available-height))] w-(--anchor-width) min-w-[16rem] flex-col border border-border shadow-lg"
      >
        <div className="flex items-center gap-2 border-b border-border px-2.5">
          <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <ComboboxInput
            autoFocus
            aria-label={searchLabel}
            placeholder={searchPlaceholder}
            className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        <ComboboxEmpty className="px-2.5 py-3 text-sm text-muted-foreground empty:hidden">{emptyText}</ComboboxEmpty>
        <ComboboxList className="min-h-0 flex-1 overflow-y-auto p-1">
          {groupsOf(options).map(([group, items]) => {
            const rows = items.map((o) => (
              <ComboboxItem
                key={o.value}
                value={toItem(o.value)}
                label={o.label}
                keywords={o.keywords ? [...o.keywords] : undefined}
                disabled={o.disabled}
                className={cn(
                  "data-highlighted:bg-muted data-highlighted:text-foreground data-selected:text-primary relative flex w-full cursor-default items-center py-1.5 pr-8 pl-2 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
                  size === "sm" && "text-xs",
                  o.className,
                )}
              >
                {o.label}
                <ComboboxItemIndicator className="absolute right-2 flex size-3.5 items-center justify-center">
                  <CheckIcon aria-hidden="true" className="size-3.5 text-primary" />
                </ComboboxItemIndicator>
              </ComboboxItem>
            ))
            return group === undefined
              ? <React.Fragment key="">{rows}</React.Fragment>
              : <ComboboxGroup key={`g:${group}`}><ComboboxGroupLabel className="px-2 py-1.5 text-xs text-muted-foreground">{group}</ComboboxGroupLabel>{rows}</ComboboxGroup>
          })}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
}
