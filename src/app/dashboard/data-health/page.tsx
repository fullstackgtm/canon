"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import { ViewFrame } from "@/components/dashboard";
import { useViewerSession } from "@/components/shell/viewer-session";

type Report = FunctionReturnType<typeof api.dataHealth.read>;
const number = (n: number) => n.toLocaleString("en-US");
const groupCount = ({ count, exact }: { count: number; exact: boolean }) => (exact ? "" : "At least ") + number(count);
const unavailable = "We couldn't load these counts. Refresh to try again.";

function Section({ title, link, children }: { title: string; link?: ReactNode; children: ReactNode }) {
  return <section className="space-y-2 py-5">
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 className="text-base font-semibold">{title}</h2>
      {link}
    </div>
    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2">{children}</div>
  </section>;
}

function Row({ value, children }: { value: string | number; children: ReactNode }) {
  return <p className="col-span-full grid grid-cols-subgrid items-baseline">
    <strong className="min-w-12 whitespace-nowrap font-medium tabular-nums">{typeof value === "number" ? number(value) : value}</strong>
    <span className="text-muted-foreground">{children}</span>
  </p>;
}

function Counts({ imports, checks, emails, duplicates }: NonNullable<Report>) {
  const merges = duplicates?.merges;
  return <div className="max-w-2xl divide-y divide-border text-sm [&_a]:underline [&_a]:underline-offset-4">
    <Section title="Imports, last 30 days" link={<Link href="/dashboard/runs">View imports in Runs</Link>}>
      {!imports ? unavailable : "moreThan" in imports ? `More than ${number(imports.moreThan)} jobs. Import totals unavailable.`
        : imports.found + imports.empty + imports.failed + imports.stopped + imports.unsaved === 0 ? "No finished imports in the last 30 days." : <>
          <Row value={imports.found}>Finished with people or companies</Row>
          <Row value={imports.empty}>Finished with nothing new</Row>
          {imports.stopped > 0 && <Row value={imports.stopped}>Stopped by somebody</Row>}
          {imports.unsaved > 0 && <Row value={imports.unsaved}>Finished before Canon kept results</Row>}
          <Row value={imports.failed}>Failed</Row>
          <Row value={imports.retried}>Finished after a retry</Row>
        </>}
    </Section>
    <Section title="Job checks, last 90 days">
      {!checks ? unavailable : "moreThan" in checks ? `More than ${number(checks.moreThan)} attempts. Check totals unavailable.`
        : !checks.active ? "No active people to check."
          : <Row value={`${number(checks.checked)} of ${number(checks.active)}`}>Active people checked</Row>}
    </Section>
    <Section title="Work emails">
      {!emails ? unavailable : !emails.total ? "No one has a primary company in an active ICP." :
        <Row value={`${number(emails.verified)} of ${number(emails.total)}`}>People with a verified work email, out of everyone whose primary company is in an active ICP</Row>}
    </Section>
    <Section title="Duplicates">
      {!duplicates || !merges ? unavailable : <>
        <Row value={groupCount(duplicates.people)}><Link href="/dashboard/duplicates?object=contact">Groups of people to review</Link></Row>
        <Row value={groupCount(duplicates.companies)}><Link href="/dashboard/duplicates">Groups of companies to review</Link></Row>
        {"moreThan" in merges ? <p className="col-span-full">More than {number(merges.moreThan)} merges in the last 30 days.</p> : <>
          <Row value={merges.total}>Merges in the last 30 days</Row>
          <Row value={merges.undone}>Merges since undone</Row>
        </>}
      </>}
    </Section>
  </div>;
}

export default function DataHealthPage() {
  const session = useViewerSession();
  const [report, setReport] = useState<Report | "error">();
  useEffect(() => {
    let live = true;
    void session.run(client => client.action(api.dataHealth.read, {}),
      value => { if (live) setReport(value); }, () => { if (live) setReport("error"); });
    return () => { live = false; };
  }, [session]);
  return <ViewFrame title="Data health" description={report && report !== "error" ? `Workspace counts as of ${new Date(report.at).toLocaleString()}.` : undefined}>
    {report === undefined ? "Counting records…" : report === "error" ? unavailable : report === null
      ? "You need access to all workspace records to see data health." : <Counts {...report} />}
  </ViewFrame>;
}
