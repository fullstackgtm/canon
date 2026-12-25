"use client";

import Link from "next/link";
import { Columns3 } from "lucide-react";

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

/** From a page with set columns to the list of the same records with every field: any of them can be a column, a filter or the order. */
export function AllFieldsLink({ object }: { object: "account" | "contact" | "deal" }) {
  return <Link href={customColumnsHref(object)} className="view-action"><Columns3 className="h-3 w-3" aria-hidden /> All fields</Link>;
}
