"use client";

import { useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { CheckCircle2, Sparkles } from "lucide-react";
import { LoadingRows } from "@/components/dashboard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/lib/toast";
import { api } from "../../../../convex/_generated/api";

export function ClaudeConnect() {
  const status = useQuery(api.claudeAuth.status);
  const save = useMutation(api.claudeAuth.save);
  const disconnect = useMutation(api.claudeAuth.disconnect);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function connect() {
    const token = input.current?.value.trim();
    if (!token) return;
    input.current!.value = "";
    setBusy(true);
    try {
      await save({ token });
      toast.success("Claude plan connected");
    } catch {
      toast.error("Could not connect Claude. Check that you pasted the token from claude setup-token.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      await disconnect({});
      toast.success("Claude disconnected");
    } catch {
      toast.error("Could not disconnect Claude.");
    } finally {
      setBusy(false);
    }
  }

  if (status === undefined) return <LoadingRows count={2} height="h-24" />;
  if (status === null) return null;

  return (
    <section className="max-w-2xl rounded-xl border border-border bg-card p-6">
      <div className="flex items-center gap-2">
        <Sparkles className="h-5 w-5 text-muted-foreground" />
        <h2 className="text-lg font-semibold">Connect your Claude plan</h2>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        When you start a supported action with Claude, Canon uses Claude Code on your own account.
        Runs count toward your plan limits. Your use is subject to{" "}
        <a href="https://www.anthropic.com/legal" target="_blank" rel="noreferrer" className="underline">Anthropic&apos;s terms</a>.
      </p>
      <div className="mt-5 border-t border-border pt-5">
        {status.status === "connected" ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="h-4 w-4 text-primary" />
              Connected · Token ending in {status.last4}
            </span>
            <Button variant="outline" disabled={busy} onClick={() => void remove()}>Disconnect</Button>
          </div>
        ) : (
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void connect(); }}>
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              <li><a href="https://code.claude.com/docs/en/overview" target="_blank" rel="noreferrer" className="underline">Install Claude Code</a>.</li>
              <li>Run <code>claude setup-token</code> in your terminal and follow its sign-in steps.</li>
              <li>Paste the token below. Canon stores it encrypted.</li>
            </ol>
            <label htmlFor="claude-setup-token" className="block text-sm font-medium">Claude setup token</label>
            <Input id="claude-setup-token" ref={input} type="password" autoComplete="off" required disabled={busy} />
            <Button type="submit" disabled={busy}>{busy ? "Connecting…" : "Connect Claude"}</Button>
          </form>
        )}
      </div>
    </section>
  );
}
