"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import Link from "next/link";
import { ArrowRight, MessageSquare, RefreshCw } from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { LoadingRows } from "@/components/dashboard";
import { IntegrationGate } from "@/components/integration-gate";
import { recordHref } from "@/components/records/record-target";
import { useLookupTitles } from "@/components/records/lookup-field";
import { useObjectList } from "@/components/records/use-object-list";
import { useLocalDay } from "@/components/tasks/use-local-day";
import { formatExactDealAmount } from "@/lib/deal-money";
import { openAskCanon, openRecordBrief, SELLER_PROMPTS } from "@/lib/open-ask-canon";

export function DailyBriefs() {
  const session = useViewerSession();
  const plan = useQuery(api.chatgptAuth.status);
  if (plan?.status !== "connected") return null;
  return <IntegrationGate feature="chatgpt">
    <section aria-label="Ask Canon" className="border border-border p-4">
      <h2 className="flex items-center gap-2 text-sm font-medium"><MessageSquare className="size-4" /> Ask Canon</h2>
      <p className="mt-1 text-xs text-muted-foreground">Edit a question before sending. These briefs are read-only.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {SELLER_PROMPTS.map(({ label, draft }) => (
          <button key={label} type="button" className="view-action" onClick={() => openAskCanon(session, { draft })}>{label}</button>
        ))}
      </div>
    </section>
  </IntegrationGate>;
}

export function Pipeline({ href }: { href: string }) {
  const viewer = useQuery(api.permissions.mine);
  const access = viewer?.objects.deal;
  if (!viewer?.scope || !access?.read || access.fields.isClosed === "hidden" || access.fields.closeDate === "hidden") return null;
  const account = viewer.objects.account;
  const showCompanies = account?.read && account.visibility === "all" && account.fields.name !== "hidden" && access.fields.companyId !== "hidden";
  return <OpenDeals key={viewer.scope} href={href} showCompanies={showCompanies} />;
}

function OpenDeals({ href, showCompanies }: { href: string; showCompanies: boolean }) {
  const session = useViewerSession();
  const plan = useQuery(api.chatgptAuth.status);
  const description = useQuery(api.objects.describe, { object: "deal", includeMethods: false });
  const field = (name: string) => description?.fields.find(f => f.apiName === name);
  const stage = field("stage");
  const canList = description?.readable && field("isClosed") && field("closeDate");
  const { rows, error, reload } = useObjectList(canList ? {
    object: "deal", limit: 5, filter: [{ field: "isClosed", op: "eq", value: false }], sort: { field: "closeDate", dir: "asc" },
  } : null, { watch: ["closeDate", "isClosed"] });
  const company = showCompanies && field("companyId");
  const companies = useLookupTitles(company ? [company] : [], rows);
  const today = useLocalDay();
  if (!canList) return null;
  const open = rows?.filter(row => row.status === "active" && row.values.isClosed === false);
  const dealTitle = ({ title, values }: NonNullable<typeof open>[number]) => {
    const buyer = company && typeof values.companyId === "string" ? companies[values.companyId] : null;
    return buyer ? `${buyer} · ${title}` : title;
  };
  return (
    <section aria-label="Open pipeline" className="min-w-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Open pipeline</h2>
        <Link className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline" href={href}>
          All {description.pluralLabel.toLowerCase()} <ArrowRight className="size-3.5" />
        </Link>
      </div>
      {error ? (
        <div className="flex flex-wrap items-center gap-2 border border-border p-4 text-sm" role="alert">
          Couldn’t load the pipeline.
          <button type="button" className="view-action" onClick={() => void reload()}><RefreshCw className="size-3" /> Retry</button>
        </div>
      ) : !open ? <LoadingRows count={3} /> : !open.length ? (
        <p className="border border-border p-4 text-sm text-muted-foreground">No open {description.pluralLabel.toLowerCase()}. <Link className="underline" href={href}>View pipeline</Link></p>
      ) : (
        <>
          <p className="mb-2 text-xs text-muted-foreground">Earliest close dates first · Up to five {description.pluralLabel.toLowerCase()}</p>
          <ul className="divide-y divide-border border border-border">
            {open.map(deal => {
              const { id, values } = deal;
              const title = dealTitle(deal);
              const duplicates = open.filter(row => row.id !== id && dealTitle(row) === title);
              const ref = duplicates.some(row => row.id.slice(-6) === id.slice(-6)) ? id : id.slice(-6);
              const label = duplicates.length ? `${title} · #${ref}` : title;
              const close = typeof values.closeDate === "string" ? values.closeDate : "";
              const late = close && close < today;
              const amount = field("amount") && field("currency") ? formatExactDealAmount(values, "code") : null;
              const stageLabel = stage && "options" in stage && typeof values.stage === "string"
                ? stage.options.find(option => option.value === values.stage)?.label ?? values.stage : null;
              const next = typeof values.nextStep === "string" ? values.nextStep.trim() : "";
              return (
                <li key={id} className="flex items-center gap-3 px-3 py-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <Link href={recordHref("deal", id)} title={label} className="line-clamp-2 break-words font-medium hover:underline">{label}</Link>
                    <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className={late ? "text-destructive" : undefined}>
                        {!close ? "No close date" : close === today ? "Closes today" : late ? `Overdue · ${close}` : `Closes ${close}`}
                      </span>
                      {stageLabel && <span>{stageLabel}</span>}
                      {amount && <span className="tabular-nums">{amount}</span>}
                    </div>
                    {field("nextStep") && next && <p className="mt-1 truncate text-xs text-muted-foreground" title={next || undefined}>
                      Next · {next}
                    </p>}
                  </div>
                  {plan?.status === "connected" && <IntegrationGate feature="chatgpt">
                    <button type="button" aria-label={`Brief me on ${label}`} className="view-action shrink-0"
                      onClick={() => openRecordBrief(session, { object: "deal", id, title: label })}>Brief me</button>
                  </IntegrationGate>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
