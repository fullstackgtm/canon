"use client";

import { useViewerSession } from "@/components/shell/viewer-session";
import { useViewerSnapshot } from "@/components/shell/viewer-snapshot";

import { useEffect, useState } from "react";
import { useQuery } from "convex/react";
import { Loader2, Plus, Sparkles } from "lucide-react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import type { AudienceSuggestion } from "../../../convex/lib/outbound/audienceSuggestions";
import { viewerToast } from "@/lib/viewer-toast";
import { cn, getErrorMessage } from "@/lib/utils";

type Preview = { total: number; withEmail: number; limit: number; sample: Array<{ id: string; fullName: string; title: string | null; company: string | null }> };

/** "Suggested audiences": ready-made audiences from the workspace's active ICPs, each with its live size and a few people. */
export function SuggestedAudiences({ onSaved, className }: { onSaved?: (id: Id<"audiences">) => void; className?: string }) {
  const suggestions = useQuery(api.audiences.suggestions);
  // Whose eyes the counts are for: an admin's "view as" preview changes them, so cards recount when it starts or ends.
  const { mine } = useViewerSnapshot();
  const viewKey = mine.preview?.asUserId ?? "self";
  if (!suggestions?.length) return null;
  return (
    <section className={className} data-testid="suggested-audiences">
      <h2 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" /> Suggested audiences</h2>
      <p className="mt-1 text-xs text-muted-foreground">From your ICPs. Save one to export it or push it to a campaign; its members are read again each time.</p>
      <ul className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {suggestions.map((s) => <li key={s.id}><SuggestionCard key={viewKey} suggestion={s} onSaved={onSaved} /></li>)}
      </ul>
    </section>
  );
}

function SuggestionCard({ suggestion, onSaved }: { suggestion: AudienceSuggestion; onSaved?: (id: Id<"audiences">) => void }) {
  const session = useViewerSession();
  const [result, setResult] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const filterJson = JSON.stringify(suggestion.filter);

  useEffect(() => {
    let live = true;
    void session.run((client) => client.action(api.audienceActions.previewDefinition, { filter: JSON.parse(filterJson) }),
      (r) => { if (live) setResult(r); },
      (cause) => { if (live) setError(getErrorMessage(cause)); });
    return () => { live = false; };
  }, [session, filterJson]);

  const empty = result !== null && result.total === 0;
  return (
    <article className={cn("flex h-full flex-col border border-border bg-card p-4", empty && "opacity-70")}>
      <h3 className="text-sm font-medium">{suggestion.name}</h3>
      <p className="mt-1 text-xs text-muted-foreground">{suggestion.why}</p>
      <div className="mt-3 text-sm" data-testid="suggestion-count">
        {error ? <span className="text-destructive">{error}</span>
          : result === null ? <span className="flex items-center gap-1 text-muted-foreground"><Loader2 className="size-3 animate-spin" /> Counting…</span>
          : <>{result.total.toLocaleString()} {result.total === 1 ? "person" : "people"}, {result.withEmail.toLocaleString()} with an email
            {result.total > result.limit && <span className="block text-xs text-muted-foreground">Over the {result.limit.toLocaleString()}-person audience limit. Save it, then narrow its filter.</span>}</>}
      </div>
      {result && result.sample.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5 text-xs text-muted-foreground">
          {result.sample.slice(0, 3).map((p) => <li key={p.id} className="truncate">{p.fullName}{p.title ? `, ${p.title}` : ""}{p.company ? ` · ${p.company}` : ""}</li>)}
        </ul>
      )}
      <div className="mt-auto pt-3">
        <button
          type="button"
          disabled={saving || empty}
          className="inline-flex items-center gap-1 border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
          onClick={() => {
            if (!session.isActive()) return;
            setSaving(true);
            void session.run((client) => client.mutation(api.audiences.create, { name: suggestion.name, filter: suggestion.filter }), (id) => {
              setSaving(false);
              void viewerToast(session).success(`Saved ${suggestion.name}`);
              onSaved?.(id);
            }, (cause) => {
              setSaving(false);
              void viewerToast(session).error(getErrorMessage(cause));
            });
          }}
        >
          <Plus className="size-3" /> Save audience
        </button>
      </div>
    </article>
  );
}
