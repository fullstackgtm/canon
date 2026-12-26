"use client";

import { Suspense, useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, ChevronRight } from "lucide-react";
import { ViewFrame } from "@/components/dashboard";
import { cn } from "@/lib/utils";
import { InstallBackupsSection } from "@/components/shell/install-backups";
import { InstalledReleaseSection } from "./installed-release";
import { SETTINGS_AREAS, legacyTabHref, selectedArea, visibleTabs, type SettingsArea, type SettingsDef } from "./catalog";
import { useSettingsSummaries, useSettingsViewer, type SettingsSummary } from "./settings-ui";

/**
 * Settings: five areas, one row each. Selecting a row shows what it holds in the right rail, with the way into each of
 * its pages. A page is a tab of its area, and a tab only a module needs (targets, feeds, outbound) joins when one
 * that is on calls for it. Pipelines, the data model and the pages on the sidebar are on Customization.
 */
function SettingsContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const viewer = useSettingsViewer();
  const summaries = useSettingsSummaries(viewer);

  // Old ?tab= links (Stripe returns, onboarding, emails) go to where that tab lives now.
  const legacy = legacyTabHref(searchParams.get("tab"), searchParams);
  useEffect(() => {
    if (legacy) router.replace(legacy);
  }, [legacy, router]);

  const areas = SETTINGS_AREAS.map((area) => ({ area, tabs: visibleTabs(area, viewer) })).filter(({ tabs }) => tabs.length);
  const requested = selectedArea(searchParams.get("selected"));
  const current = areas.find(({ area }) => area.key === requested) ?? areas[0];

  return (
    <ViewFrame title="Settings">
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <nav className="overflow-hidden border border-border bg-card" aria-label="Settings">
          {areas.map(({ area, tabs }) => {
            const active = area.key === current?.area.key;
            const value = summaries[area.key].value;
            return (
              <button
                key={area.key}
                type="button"
                aria-current={active ? "true" : undefined}
                data-testid={`settings-row-${area.key}`}
                onClick={() => router.replace(`${pathname}?selected=${area.key}`, { scroll: false })}
                onDoubleClick={() => router.push(tabs[0].href)}
                className={cn(
                  "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b border-border px-4 py-4 text-left transition-colors last:border-b-0 hover:bg-muted/50",
                  active && "bg-muted/70 shadow-[inset_2px_0_0_var(--primary)]",
                )}
              >
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{area.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{area.summary}</span>
                </span>
                <span className="flex items-center gap-3">
                  {value === undefined ? (
                    <span className="h-3 w-20 animate-pulse bg-muted" />
                  ) : (
                    <span className="hidden whitespace-nowrap text-xs text-muted-foreground sm:inline">{value}</span>
                  )}
                  <ChevronRight className={cn("h-4 w-4 text-muted-foreground/60", active && "text-foreground")} />
                </span>
              </button>
            );
          })}
        </nav>

        {current && <SettingsRail area={current.area} tabs={current.tabs} summary={summaries[current.area.key]} />}
      </div>
      <InstallBackupsSection />
      <InstalledReleaseSection />
    </ViewFrame>
  );
}

/** The right rail: what the selected area covers, each of its pages, and where it stands. */
function SettingsRail({ area, tabs, summary }: { area: SettingsArea; tabs: SettingsDef[]; summary: SettingsSummary }) {
  return (
    <aside aria-label={`${area.name} details`} className="border border-border bg-card lg:sticky lg:top-28" data-testid="settings-rail">
      <div className="px-5 py-5">
        <h2 className="text-lg font-semibold">{area.name}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{area.description}</p>
        <Link
          href={tabs[0].href}
          data-testid={`settings-open-${area.key}`}
          className="mt-4 inline-flex w-full items-center justify-center gap-2 bg-primary px-4 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/85"
        >
          Open {area.name} <ArrowRight className="h-3.5 w-3.5" />
        </Link>
        {tabs.length > 1 && (
          <ul className="mt-3 divide-y divide-border border border-border" aria-label={`${area.name} pages`}>
            {tabs.map((tab) => (
              <li key={tab.key}>
                <Link href={tab.href} data-testid={`settings-page-${tab.key}`} className="flex items-center justify-between gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted/50">
                  {tab.name} <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      {summary.facts.length > 0 && (
        <section className="border-t border-border px-5 py-4">
          <h3 className="eyebrow mb-3 text-muted-foreground">Now</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            {summary.facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words text-right font-medium">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </aside>
  );
}

export default function SettingsIndexPage() {
  return (
    <Suspense fallback={<ViewFrame title="Settings"><p className="text-sm text-muted-foreground">Loading settings...</p></ViewFrame>}>
      <SettingsContent />
    </Suspense>
  );
}
