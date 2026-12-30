"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { Columns3, ListFilter } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api } from "../../../convex/_generated/api";
import { savedViewHref } from "./record-target";

/** `?columns=` on a record list: the fields shown first, by apiName, or `custom` for every field the workspace added. */
export const CUSTOM_COLUMNS = "custom";
/** Custom fields `?columns=custom` shows at most; the column chooser has the rest. */
const CUSTOM_COLUMNS_SHOWN = 10;

export const customColumnsHref = (object: string, columns: readonly string[] = [CUSTOM_COLUMNS]) => `/dashboard/records/${object}?columns=${columns.map(encodeURIComponent).join(",")}`;

/** The columns a list opened with `?columns=` starts with: the ones asked for, then its usual ones. */
export function columnsWith(param: string, fields: ReadonlyArray<{ apiName: string; hidden?: boolean }>, usual: readonly string[]): string[] {
  const visible = fields.filter((f) => !f.hidden).map((f) => f.apiName);
  const asked = param === CUSTOM_COLUMNS ? visible.filter((f) => f.startsWith("custom.")).slice(0, CUSTOM_COLUMNS_SHOWN) : param.split(",").filter((f) => visible.includes(f));
  return [...new Set([...asked, ...usual])];
}

/**
 * From a page with set columns to the lists of the same records: the ones saved for this person by name, when there
 * are any, and the one with every field, where any of them can be a column, a filter or the order.
 */
export function ListLinks({ object }: { object: "account" | "contact" | "deal" }) {
  const saved = useQuery(api.savedViews.list, { object });
  return <>
    {!!saved?.length && (
      <DropdownMenu>
        <DropdownMenuTrigger className="view-action"><ListFilter className="h-3 w-3" aria-hidden /> Saved lists</DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-80 max-w-[min(20rem,calc(100vw-2rem))]">
          {saved.map((view) => (
            <DropdownMenuItem key={view._id} asChild>
              <Link href={savedViewHref(object, view._id)}><span className="min-w-0 break-words">{view.name}{view.shared && <span className="text-muted-foreground"> (shared)</span>}</span></Link>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    )}
    <Link href={customColumnsHref(object)} className="view-action"><Columns3 className="h-3 w-3" aria-hidden /> All fields</Link>
  </>;
}
