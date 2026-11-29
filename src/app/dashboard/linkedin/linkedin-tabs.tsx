import Link from "next/link";
import { cn } from "@/lib/utils";

export function LinkedInTabs({ current }: { current: "cadences" | "network" }) {
  return (
    <nav aria-label="LinkedIn pages" className="mb-5 flex gap-4 border-b border-border">
      {([
        ["cadences", "Cadences", "/dashboard/linkedin"],
        ["network", "Network", "/dashboard/linkedin/network"],
      ] as const).map(([id, label, href]) => (
        <Link key={id} href={href} aria-current={current === id ? "page" : undefined} className={cn(
          "-mb-px border-b-2 px-1 pb-2 text-sm font-medium",
          current === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
        )}>{label}</Link>
      ))}
    </nav>
  );
}
