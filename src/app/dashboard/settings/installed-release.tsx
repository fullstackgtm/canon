"use client";

import { useEffect, useState } from "react";
import type { InstalledRelease } from "@/lib/releaseCheck";
import { useSettingsAccess } from "./settings-ui";

const SELFHOST = process.env.NEXT_PUBLIC_CANON_SELFHOST === "true";

/** Self-hosted installs, admins only: the version that runs, and what a newer signed release brings. */
export function InstalledReleaseSection() {
  const { isAdmin } = useSettingsAccess();
  const [installed, setInstalled] = useState<InstalledRelease | null>(null);
  useEffect(() => {
    if (!SELFHOST || !isAdmin) return;
    const stop = new AbortController();
    fetch("/api/selfhost/release", { signal: stop.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then(setInstalled, () => {});
    return () => stop.abort();
  }, [isAdmin]);
  if (!SELFHOST || !isAdmin || !installed) return null;

  const { release, commit, newer, checks } = installed;
  const running = release ? `Canon release ${release}` : commit ? `Canon at commit ${commit.slice(0, 12)}` : "Canon built from source";
  return (
    <section aria-label="Version" data-testid="installed-release" className="mt-8 max-w-3xl space-y-3 border-t border-border pt-5 text-sm">
      <p className="text-muted-foreground">
        This install runs {running}.{newer?.length === 0 && " It is the newest release."}{!checks && " Checking for newer releases is switched off."}
      </p>
      {!!newer?.length && (
        <>
          <h2 className="font-medium">Release {newer[0].date} is out</h2>
          {newer.map(({ date, notes }) => (
            <details key={date} open={date === newer[0].date}>
              <summary className="cursor-pointer text-muted-foreground">What {date} brings</summary>
              <p className="mt-2 whitespace-pre-wrap break-words">{notes}</p>
            </details>
          ))}
          <p>To update, run this in the folder Canon was installed in. It backs up your data first, and goes back by itself if the new version doesn&apos;t start.</p>
          <code className="block break-all bg-muted px-2 py-1 font-mono text-xs">sh scripts/selfhost/update.sh</code>
          <p className="text-muted-foreground">
            On Render, Railway or a build of your own, follow{" "}
            <a className="underline" href="https://github.com/fullstackgtm/canon/blob/main/docs/updating.md" target="_blank" rel="noreferrer">the update guide</a>.
          </p>
        </>
      )}
    </section>
  );
}
