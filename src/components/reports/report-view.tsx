"use client";
import { useState, useSyncExternalStore } from "react";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";

const subscribeHash = (notify: () => void) => {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
};
export function ReportView() {
  const token = useSyncExternalStore(subscribeHash, () => window.location.hash.slice(1), () => null);
  const [version, setVersion] = useState<number>();
  const result = useQuery(api.reportViews.read, token ? { token, version } : "skip");
  if (token === "") return <p className="p-6 text-sm">This link is incomplete. Open the full link you were sent again.</p>;
  if (result === undefined) return <p className="p-6 text-sm">Opening shared report…</p>;
  if (!result) return <p className="p-6 text-sm">This report is unavailable. Workspace links require a signed-in member.</p>;
  return <main className="mx-auto max-w-5xl space-y-4 p-6">
    <h1 className="font-display text-2xl">{result.title}</h1>
    <div className="flex gap-3 text-sm">
      <label>Version <input aria-label="Version" type="number" min={1} max={result.latest} className="w-20 border bg-background px-2" value={version ?? result.latest} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n > 0 && n <= result.latest) setVersion(n); }} /></label>
      <button className="underline" onClick={() => setVersion(undefined)}>Latest</button>
      <span>{new Date(result.publishedAt).toLocaleString()}</span>
    </div>
    <div className="overflow-auto"><table className="w-full text-left text-sm"><thead><tr>{result.headers.map((h, i) => <th className="border-b p-2" key={i}>{h}</th>)}</tr></thead>
      <tbody>{result.rows.map((r, i) => <tr key={i}>{r.map((cell, j) => <td className="border-b p-2" key={j}>{cell}</td>)}</tr>)}</tbody>
      <tfoot><tr>{result.headers.length > result.total.length && <td className="p-2" colSpan={result.headers.length - result.total.length}>Total</td>}{result.total.map((cell, i) => <td className="p-2" key={i}>{cell}</td>)}</tr></tfoot>
    </table></div>
    <p className="text-xs text-muted-foreground">Snapshot from publication or refresh.{result.truncated ? " Showing top groups; totals include all visible records." : ""}{result.note ? ` ${result.note}` : ""}</p>
  </main>;
}
