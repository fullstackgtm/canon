"use client";

import { useState } from "react";
import { INSTALL_GUIDE, INSTALL_NEEDS } from "../../../convex/lib/installGuide";
import { findingsText } from "../../../convex/lib/researchFindings";
import { useOrigin } from "@/hooks/use-origin";
import type { ResearchSession } from "./research-content";

/** A copy button beside the text it copies, which stays selectable where the browser has no clipboard. */
function CopyText({ text, label }: { text: string; label: string }) {
  const [said, setSaid] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setSaid("Copied.");
    } catch {
      setSaid("Couldn’t copy. Select the text and copy it by hand.");
    }
  }
  return (
    <>
      <button type="button" className="research-text-button" onClick={() => void copy()}>
        {label}
      </button>
      <span role="status" className="research-meta">{said}</span>
    </>
  );
}

/** What someone on the waitlist can do now: come back to this research, or run Canon themselves with it. */
export function AfterWaitlist({ session, emailed }: { session: ResearchSession; emailed: boolean }) {
  const origin = useOrigin();
  const link = `${origin}/start/${session.token}`;
  const findings = findingsText(session);
  return (
    <div className="research-after">
      <section>
        <h3>Your way back to this research</h3>
        <div className="research-link-row">
          <input
            readOnly
            aria-label="Link to your research"
            value={origin && link}
            onFocus={(event) => event.target.select()}
          />
          <CopyText text={link} label="Copy link" />
        </div>
        <p className="research-meta">
          Keep it: it opens your research on any device, for anyone who has it.
          {emailed && " We email each address at most one link, so copy this one."}
        </p>
      </section>
      <section>
        <h3>Or run Canon yourself today</h3>
        <p>
          It’s free on your own computer or server, with no invitation. You need {INSTALL_NEEDS}.
          If you’ve never used Docker, the waitlist is the easier way.
        </p>
        <p>
          <a className="research-text-button" href={INSTALL_GUIDE} target="_blank" rel="noreferrer">
            Read the install guide
          </a>
        </p>
        {findings && (
          <>
            <p>
              Take this research with you: copy it, then paste it on your own Canon’s ICPs page, under
              “Who do you sell to?”.
            </p>
            <details>
              <summary>See what you’ll copy</summary>
              <pre>{findings}</pre>
            </details>
            <p>
              <CopyText text={findings} label="Copy research" />
            </p>
          </>
        )}
      </section>
    </div>
  );
}
