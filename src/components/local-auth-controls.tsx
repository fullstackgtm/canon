"use client";

import { useEffect, useState } from "react";
import { useQuery } from "convex/react";
import { Building2, CircleUserRound, KeyRound, LogOut } from "lucide-react";
import { api } from "../../convex/_generated/api";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LOCAL_LINK_EVENT, type LocalLink } from "@/lib/localLinks";
import { OnlyThisComputer } from "./only-this-computer";
import { ChangePasswordDialog } from "./local-password-forms";

/** Shows an admin the link they just made: an invitation, or a member's new password link. */
export function LocalLinkDialog() {
  const [shown, setShown] = useState<LocalLink | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const listener = (event: Event) => {
      if (event instanceof CustomEvent) { setShown(event.detail as LocalLink); setCopied(false); }
    };
    window.addEventListener(LOCAL_LINK_EVENT, listener);
    return () => window.removeEventListener(LOCAL_LINK_EVENT, listener);
  }, []);
  if (!shown) return null;
  const { link, resets } = shown;
  return <Dialog open onOpenChange={(open) => { if (!open) setShown(null); }}>
    <DialogContent><DialogHeader><DialogTitle>{resets ? `New password link for ${resets}` : "Invitation link"}</DialogTitle><DialogDescription>{resets
      ? "Send this link to them privately: whoever opens it chooses the password and signs in as them. It expires in 24 hours and can be used once. Creating another link replaces it. Their current password works until then."
      : "Canon doesn’t send this for you: share the link with the member yourself. It expires in seven days and can be used once. Creating another link replaces it."}</DialogDescription></DialogHeader>
      <OnlyThisComputer />
      <input aria-label={resets ? "New password link" : "Invitation link"} className="w-full border border-input bg-background p-2 text-sm" readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
      <Button onClick={async () => { try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setCopied(false); } }}>{copied ? "Copied" : resets ? "Copy new password link" : "Copy invitation link"}</Button>
    </DialogContent>
  </Dialog>;
}

export function LocalUserButton({ collapsed }: { collapsed?: boolean }) {
  const me = useQuery(api.users.me, collapsed ? "skip" : {});
  const [error, setError] = useState("");
  const [changing, setChanging] = useState(false);
  const signOut = async () => {
      try {
        const result = await fetch("/api/local-auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "sign-out" }) });
        if (!result.ok) throw new Error();
        window.location.assign("/sign-in");
      } catch { setError("Sign-out failed. Try again."); }
  };
  return <div>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="flex items-center gap-2 text-sm text-sidebar-foreground/70" aria-label="Your account"><CircleUserRound className="size-4" />{!collapsed && <span>{me?.name ?? "Your account"}</span>}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => setChanging(true)}><KeyRound className="size-4" />Change password</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void signOut()}><LogOut className="size-4" />Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {changing && <ChangePasswordDialog onClose={() => setChanging(false)} />}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}

export function LocalOrgSwitcher({ collapsed }: { collapsed?: boolean }) {
  const org = useQuery(api.shell.organization);
  return <div className={cn("flex items-center gap-2 border-b border-sidebar-border px-4 py-3 text-sm text-sidebar-foreground/70", collapsed && "justify-center px-0")} title={org?.name}>
    <Building2 className="size-4 shrink-0" />{!collapsed && <span className="truncate">{org?.name ?? "Workspace"}</span>}
  </div>;
}
