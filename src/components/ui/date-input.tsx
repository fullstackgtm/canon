"use client";

import * as React from "react";
import { useState, useRef, useCallback, useEffect } from "react";
import { CalendarIcon, Loader2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { lazyPart, PartFailed, useMovedOn } from "@/lib/lazy-part";
import { localDay } from "@/lib/my-tasks";
import { shownDay, toDate, typedDay } from "@/lib/typed-day";
import { cn } from "@/lib/utils";

const calendarPart = lazyPart(() => import("@/components/ui/calendar"));

interface DateInputProps {
  /** ISO date string YYYY-MM-DD */
  value: string;
  onChange: (isoDate: string) => void;
  placeholder?: string;
  className?: string;
  min?: string;
}

export function DateInput({ value, onChange, placeholder = "MM/DD/YYYY", className, min }: DateInputProps) {
  const [text, setText] = useState(() => shownDay(value));
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const prevValueRef = useRef(value);

  // Sync external value changes into text
  useEffect(() => {
    if (value !== prevValueRef.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync draft to external value
      setText(shownDay(value));
      prevValueRef.current = value;
    }
  }, [value]);

  const commitText = useCallback((raw: string) => {
    if (!raw.trim()) {
      onChange("");
      return;
    }
    const iso = typedDay(raw);
    if (iso) {
      onChange(iso);
      setText(shownDay(iso));
      prevValueRef.current = iso;
    } else {
      // Revert to last valid value
      setText(shownDay(value));
    }
  }, [onChange, value]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitText(text);
      inputRef.current?.blur();
    }
    if (e.key === "Escape") {
      setText(shownDay(value));
      inputRef.current?.blur();
    }
  };

  const handleCalendarSelect = (date: Date | undefined) => {
    if (date) {
      const iso = localDay(date);
      onChange(iso);
      setText(shownDay(iso));
      prevValueRef.current = iso;
    }
    setOpen(false);
    // Refocus the text input after calendar selection
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const { part: calendar, failed } = calendarPart.usePart(open);
  const loading = open && !calendar && !failed;
  const button = useRef<HTMLButtonElement>(null);
  useMovedOn(loading, button, () => setOpen(false));

  return (
    <div className="relative flex items-center">
      <input
        ref={inputRef}
        type="text"
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => commitText(text)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        className={cn(
          "file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground [:root_&]:bg-input/30 border-input h-9 w-full min-w-0 rounded-md border bg-transparent px-3 py-1 pr-8 text-base shadow-xs transition-[color,box-shadow] outline-none disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
          "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]",
          className,
        )}
      />
      {/* Opens whole, once the calendar has loaded. A second press, or going elsewhere, before then cancels. */}
      <Popover open={open && !loading} onOpenChange={(next) => setOpen(next && !loading)}>
        <PopoverTrigger asChild>
          <button
            ref={button}
            type="button"
            className="absolute right-1.5 flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground transition-colors"
            tabIndex={-1}
            aria-label="Open calendar"
            aria-busy={loading}
            onPointerEnter={calendarPart.warm}
            onFocus={calendarPart.warm}
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <CalendarIcon className="size-3.5" />}
          </button>
        </PopoverTrigger>
        <PopoverContent className="max-h-(--available-height) w-auto max-w-[calc(100vw-2rem)] overflow-y-auto p-3" align="end" collisionPadding={12}>
          {calendar ? <calendar.DayCalendar selected={toDate(value)} min={toDate(min)} onSelect={handleCalendarSelect} /> : <PartFailed name="The calendar" />}
        </PopoverContent>
      </Popover>
    </div>
  );
}
