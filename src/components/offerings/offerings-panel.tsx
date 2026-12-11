"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery } from "convex/react";
import { Loader2, Package, Plus } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import { STANDARD_OBJECTS } from "../../../convex/lib/objects/registry";
import { useObjectLabels } from "@/components/records/object-labels";
import { recordHref, recordListOf } from "@/components/records/record-target";
import { moneyText, useWorkspaceMoney, type Money } from "@/components/records/money";
import { toast } from "@/lib/toast";
import { cn, getErrorMessage } from "@/lib/utils";

const btn = "inline-flex items-center gap-1 border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary = cn(btn, "border-primary bg-primary text-primary-foreground hover:bg-primary/85");

const OFFERING_FIELDS = STANDARD_OBJECTS.offering.fields;
const optionLabel = (apiName: "pricingModel" | "billingPeriod", value: unknown): string | null => {
  const field = OFFERING_FIELDS.find((f) => f.apiName === apiName);
  if (!field || !("options" in field) || typeof value !== "string") return null;
  return field.options.find((o) => o.value === value)?.label ?? value;
};
const linesOf = (value: unknown): string[] => (typeof value === "string" ? value.split("\n").map((l) => l.trim()).filter(Boolean) : []);

/** "Per seat · from $49 monthly": the offering's price as one line, or null when nothing about it is known. */
export function pricingLine(values: Record<string, unknown>, money: Money): string | null {
  const model = optionLabel("pricingModel", values.pricingModel);
  const period = optionLabel("billingPeriod", values.billingPeriod);
  const price = typeof values.startingPrice === "number" ? `from ${moneyText(values.startingPrice, money)}${period ? ` ${period.toLowerCase()}` : ""}` : null;
  const parts = [model, price].filter((p): p is string => Boolean(p));
  return parts.length ? parts.join(" · ") : null;
}

/**
 * The top of the ICPs page (docs/offerings.md): what the workspace sells, which its ICPs are for. Each offering opens
 * its record page; a workspace with none can start one from its signup research or add one.
 */
export function OfferingsPanel({ className }: { className?: string }) {
  const data = useQuery(api.offerings.list);
  const names = useObjectLabels();
  const money = useWorkspaceMoney();
  const router = useRouter();
  const fromResearch = useMutation(api.offerings.fromResearch);
  const [busy, setBusy] = useState(false);
  if (!data) return null;
  const label = names("offering") ?? STANDARD_OBJECTS.offering;
  const list = recordListOf("offering", label.pluralLabel);
  if (!data.offerings.length && !data.canCreate) return null;

  async function startFromResearch() {
    setBusy(true);
    try {
      const streamId = await fromResearch({});
      router.push(recordHref("offering", streamId));
    } catch (cause) {
      void toast.error(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={cn("mb-6", className)} data-testid="offerings-panel" aria-labelledby="offerings-heading">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id="offerings-heading" className="text-sm font-semibold">What you sell</h2>
        <div className="flex items-center gap-3 text-xs">
          {data.offerings.length > 0 && <Link href={list.href} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">All {label.pluralLabel.toLowerCase()}</Link>}
          {data.offerings.length > 0 && data.canCreate && <Link href={`${list.href}?new=1`} className={btn}><Plus className="size-3" /> Add {label.label.toLowerCase()}</Link>}
        </div>
      </div>
      {data.offerings.length === 0 ? (
        <div className="border border-dashed border-border p-4 text-sm">
          <p className="flex items-center gap-2 font-medium"><Package className="size-4 text-muted-foreground" /> Start with what you sell</p>
          <p className="mt-1 max-w-2xl text-muted-foreground">
            Name your {label.label.toLowerCase()}, its price and who you compete with. Your ICPs below are the companies it is for.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {data.research && (
              <button type="button" className={primary} disabled={busy} onClick={() => void startFromResearch()}>
                {busy && <Loader2 className="size-3 animate-spin" />} Fill from what we found on {data.research.domain}
              </button>
            )}
            <Link href={`${list.href}?new=1`} className={data.research ? btn : primary}><Plus className="size-3" /> Add {label.label.toLowerCase()}</Link>
          </div>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {data.offerings.map((o) => {
            const pricing = pricingLine(o.values, money);
            const competitors = linesOf(o.values.competitors);
            const category = typeof o.values.category === "string" && o.values.category.trim() ? o.values.category : null;
            return (
              <li key={o.streamId}>
                <Link href={recordHref("offering", o.streamId)} className="block h-full border border-border bg-card p-3 hover:border-primary/60" data-testid="offering-card">
                  <p className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-medium">{o.title || "Untitled"}</span>
                    {category && <span className="shrink-0 text-xs text-muted-foreground">{category}</span>}
                  </p>
                  {typeof o.values.summary === "string" && o.values.summary && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{o.values.summary}</p>}
                  <dl className="mt-2 space-y-0.5 text-xs">
                    <div className="flex gap-2"><dt className="w-20 shrink-0 text-muted-foreground">Price</dt><dd className="min-w-0 truncate">{pricing ?? <span className="text-muted-foreground">Not set</span>}</dd></div>
                    <div className="flex gap-2">
                      <dt className="w-20 shrink-0 text-muted-foreground">Competitors</dt>
                      <dd className="min-w-0 truncate">{competitors.length ? competitors.slice(0, 3).join(", ") + (competitors.length > 3 ? ` +${competitors.length - 3}` : "") : <span className="text-muted-foreground">Not set</span>}</dd>
                    </div>
                  </dl>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {data.more && <p className="mt-2 text-xs text-muted-foreground">Showing the first {data.offerings.length}. <Link href={list.href} className="underline underline-offset-2">See all</Link>.</p>}
    </section>
  );
}
