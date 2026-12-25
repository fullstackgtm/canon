"use client";

/** The calendars of the date boxes, downloaded when one opens (date-input.tsx, modules/date-range-input.tsx). */
import { DayPicker, type DateRange } from "react-day-picker";

/** One month, to pick a day in. */
export function DayCalendar({ selected, min, onSelect }: { selected: Date | undefined; min: Date | undefined; onSelect: (day: Date | undefined) => void }) {
  return (
    <DayPicker
      mode="single"
      selected={selected}
      onSelect={onSelect}
      defaultMonth={selected ?? new Date()}
      disabled={min ? { before: min } : undefined}
      classNames={{
        months: "relative flex flex-col sm:flex-row gap-2",
        month: "flex flex-col gap-4",
        month_caption: "flex h-7 items-center justify-center text-sm font-medium",
        nav: "absolute inset-x-0 top-0 flex items-center justify-between",
        button_previous: "size-7 bg-transparent p-0 opacity-50 hover:opacity-100 inline-flex items-center justify-center",
        button_next: "size-7 bg-transparent p-0 opacity-50 hover:opacity-100 inline-flex items-center justify-center",
        month_grid: "w-full border-collapse",
        weekdays: "flex",
        weekday: "text-muted-foreground rounded-md w-8 font-normal text-[0.8rem]",
        week: "flex w-full mt-1",
        day: "size-8 text-center text-sm p-0 relative",
        day_button: "size-8 p-0 font-normal inline-flex items-center justify-center rounded-md hover:bg-accent hover:text-accent-foreground transition-colors",
        selected: "[&>button]:bg-primary [&>button]:text-primary-foreground [&>button]:hover:bg-primary [&>button]:hover:text-primary-foreground",
        today: "[&>button]:bg-accent [&>button]:text-accent-foreground",
        outside: "text-muted-foreground opacity-50",
        disabled: "text-muted-foreground opacity-50",
      }}
    />
  );
}

/** Two months, to pick a range in. */
export function RangeCalendar({ selected, onSelect, month, onMonthChange }: {
  selected: { from: Date | undefined; to: Date | undefined } | undefined; onSelect: (range: DateRange | undefined) => void;
  month: Date; onMonthChange: (month: Date) => void;
}) {
  return (
    <DayPicker
      mode="range"
      numberOfMonths={2}
      selected={selected}
      onSelect={onSelect}
      month={month}
      onMonthChange={onMonthChange}
      classNames={{
        months: "flex flex-col gap-6 sm:flex-row relative",
        month: "flex flex-col gap-3",
        month_caption: "flex h-7 items-center justify-center text-sm font-medium",
        nav: "absolute inset-x-0 top-0 flex items-center justify-between",
        button_previous: "size-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground",
        button_next: "size-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground",
        month_grid: "border-collapse",
        weekdays: "flex",
        weekday: "w-8 text-[11px] font-normal text-muted-foreground",
        week: "mt-0.5 flex",
        day: "size-8 p-0 text-center text-sm",
        day_button: "size-8 inline-flex items-center justify-center hover:bg-muted",
        range_middle: "bg-primary/10 [&>button]:hover:bg-primary/20",
        range_start: "[&>button]:bg-primary [&>button]:text-primary-foreground",
        range_end: "[&>button]:bg-primary [&>button]:text-primary-foreground",
        selected: "font-medium",
        today: "[&>button]:underline [&>button]:underline-offset-4",
        outside: "text-muted-foreground opacity-40",
      }}
    />
  );
}
