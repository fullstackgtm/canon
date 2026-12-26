"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

import { viewerToast } from "@/lib/viewer-toast";
import { useId, useState } from "react";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn, getErrorMessage } from "@/lib/utils";
import { FieldInput, type CellValue, type ObjectDescription, type TeamMember } from "./fields";
import { useWorkspaceMoney } from "./money";
import { RecordPicker, type PickedRecord } from "./lookup-field";
import { SelectField } from "@/components/ui/select";

const FIELDS = ["name", "amount", "currency", "closeDate", "dealType", "ownerId"];
const REQUIRED = new Set(["name", "currency", "closeDate"]);
const btn = "inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const label = "text-xs font-medium text-muted-foreground";

export type DealCreated = FunctionReturnType<typeof api.deals.create>;
type Pipelines = NonNullable<FunctionReturnType<typeof api.pipelines.list>>;

const firstStage = (pipelines: Pipelines | undefined, index: number) => pipelines?.[index]?.stages.find((s) => s.active)?.value ?? "";
const scalar = (value: CellValue | undefined) => (Array.isArray(value) ? null : value ?? null);
const text = (value: CellValue | undefined) => (typeof value === "string" ? value : undefined);

/** New deal: its required fields, a pipeline, one of that pipeline's stages, and optionally its company and buyer (`company` and `buyer` prefill them, and `dealType` its type). */
export function DealCreateDialog({ desc, open, company: prefill, buyer: buyerPrefill, dealType = "new_business", onClose, onCreated }: {
  desc: ObjectDescription;
  open: boolean;
  company?: PickedRecord;
  buyer?: PickedRecord;
  dealType?: string;
  onClose: () => void;
  onCreated: (created: DealCreated) => void;
}) {
  const formId = useId();
  const [company, setCompany] = useState<PickedRecord | null>(prefill ?? null);
  const [buyer, setBuyer] = useState<PickedRecord | null>(buyerPrefill ?? null);
  const [companySearch, setCompanySearch] = useState("");
  const [buyerSearch, setBuyerSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const source = open ? JSON.stringify([prefill?.id, prefill?.title, prefill?.domain, buyerPrefill?.id, buyerPrefill?.title]) : null;
  const [lastSource, setLastSource] = useState(source);
  if (source !== lastSource) {
    setLastSource(source);
    if (open) {
      setError(null);
      setCompany(prefill ?? null);
      setBuyer(buyerPrefill ?? null);
      setCompanySearch("");
      setBuyerSearch("");
    }
  }
  // Through the action, which admits the company for a role that sees only some (CP14).
  const session = useViewerSession();
  const pipelines = useQuery(api.pipelines.list, open ? {} : "skip") ?? undefined;
  const team = useQuery(api.users.list, open ? {} : "skip") as TeamMember[] | undefined;
  const { me, mine } = useViewerSnapshot();
  // The deal starts in the workspace's currency until the person types another.
  const { currency } = useWorkspaceMoney();
  const [values, setValues] = useState<Record<string, CellValue>>({ dealType });
  const [pipeline, setPipeline] = useState(0);
  const [stage, setStage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A required custom field (CP7b) must be filled to create a deal; optional custom fields are edited on the deal.
  const requiredCustom = desc.fields.filter((f) => f.required && f.apiName.startsWith("custom.") && f.archivedAt === undefined && f.type !== "formula");
  const fields = [...FIELDS.flatMap((name) => desc.fields.filter((f) => f.apiName === name)), ...requiredCustom];
  const chosenStage = stage ?? firstStage(pipelines, pipeline);

  async function submit() {
    const chosen = pipelines?.[pipeline];
    if ((!company && companySearch.trim()) || (!buyer && buyerSearch.trim())) {
      setError("Select or add the record you searched for, or clear the search to skip it.");
      return;
    }
    if (busy || !chosen || !session.isActive() || mine.preview) return;
    // An amount the field could not read as a number is refused rather than dropped, so a deal never loses it silently.
    const amount = values.amount;
    if (amount !== undefined && amount !== null && amount !== "" && typeof amount !== "number") {
      setError("Amount must be a number, for example 42000");
      return;
    }
    setBusy(true);
    await session.run(async (client) => {
      const created = await client.action(api.deals.createScoped, {
        name: text(values.name) ?? "",
        ...(typeof values.amount === "number" ? { amount: values.amount } : {}),
        currency: text(values.currency),
        closeDate: text(values.closeDate) ?? "",
        dealType: text(values.dealType),
        // Left blank, the deal is the caller's.
        ...(text(values.ownerId) ? { primaryRepId: text(values.ownerId) as Id<"users"> } : {}),
        pipelineId: chosen.id,
        stage: chosenStage,
        ...(company ? { companyId: company.id } : {}),
        ...(requiredCustom.length ? { custom: Object.fromEntries(requiredCustom.map((f) => [f.apiName, scalar(values[f.apiName])])) } : {}),
      });
      if (buyer) {
        try {
          await client.action(api.dealCommittee.setRole, { streamId: created.streamId, contactId: buyer.id, role: "involved" });
        } catch (cause) {
          return { created, warning: `Deal saved. Could not link ${buyer.title}. Open the deal and use Add person. ${getErrorMessage(cause)}` };
        }
      }
      return { created };
    }, ({ created, warning }) => {
      if (warning) void viewerToast(session).warning(warning);
      setBusy(false);
      setValues({ dealType });
      setStage(null);
      setError(null);
      onCreated(created);
    }, (cause) => {
      setBusy(false);
      setError(getErrorMessage(cause));
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New deal</DialogTitle>
          <DialogDescription>Fields marked * are required.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
            <form id={formId} onSubmit={(e) => { e.preventDefault(); void submit(); }} className="contents">
              {fields.map((f) => (
                <label key={f.fieldId} className="flex flex-col gap-1">
                  <span className={label}>{f.label}{REQUIRED.has(f.apiName) || f.required ? " *" : ""}</span>
                  <FieldInput field={f} value={values[f.apiName] ?? (f.apiName === "ownerId" ? me._id : f.apiName === "currency" && values.currency === undefined ? currency : null)} team={team} onChange={(next) => setValues((cur) => ({ ...cur, [f.apiName]: next }))} />
                </label>
              ))}
            </form>
            <div className="flex flex-col gap-1">
              <span className={label}>Company</span>
              {company ? (
                <div className="flex items-center gap-3 text-sm">
                  <span>{company.title || company.id}</span>
                  <button type="button" onClick={() => { setCompany(null); setCompanySearch(""); if (buyer) { setBuyer(null); setBuyerSearch(""); } }} className="text-xs text-muted-foreground underline hover:text-foreground">Change</button>
                </div>
              ) : (
                <RecordPicker object="account" label="Search companies" allowAdd onSearch={(q) => { setCompanySearch(q); setError(null); }} onPick={(p) => { setCompany(p); setError(null); }} />
              )}
            </div>
            {desc.writable && mine.objects.contact?.read && (
              <div className="flex flex-col gap-1">
                <span className={label}>Buyer</span>
                {buyer ? (
                  <div className="flex items-center gap-3 text-sm">
                    <span>{buyer.title || buyer.id}</span>
                    <button type="button" onClick={() => { setBuyer(null); setBuyerSearch(""); }} className="text-xs text-muted-foreground underline">Change</button>
                  </div>
                ) : <RecordPicker object="contact" label="Search people" allowAdd company={company?.domain} onSearch={(q) => { setBuyerSearch(q); setError(null); }} onPick={(p) => { setBuyer(p); setError(null); }} />}
              </div>
            )}
            <label className="flex flex-col gap-1">
              <span className={label}>Pipeline *</span>
              <SelectField aria-label="Pipeline" className="w-full" value={String(pipeline)} onValueChange={(v) => { setPipeline(Number(v)); setStage(null); }}
                options={(pipelines ?? []).map((p, i) => ({ value: String(i), label: p.name }))} />
            </label>
            <label className="flex flex-col gap-1">
              <span className={label}>Stage *</span>
              <SelectField aria-label="Stage" className="w-full" value={chosenStage ?? ""} onValueChange={setStage}
                options={(pipelines?.[pipeline]?.stages ?? []).filter((s) => s.active).map((s) => ({ value: s.value, label: s.label }))} />
            </label>
          </fieldset>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <button type="button" disabled={busy} onClick={onClose} className={btn}>Cancel</button>
            <button type="submit" form={formId} disabled={busy || !pipelines} className={cn(btn, "bg-primary text-primary-foreground hover:bg-primary/85")}>{busy ? "Saving…" : "Create"}</button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
