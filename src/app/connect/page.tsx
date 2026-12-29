import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import "../(marketing)/marketing.css";
import { Footer } from "@/components/marketing/footer";
import { Header } from "@/components/marketing/header";
import { PublicConnectAgent } from "@/components/marketing/connect-agent";
import { ownInstall } from "@/lib/ownInstall";

// Whether this is an own install is known when it runs, not when it is built.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "Connect your agent | CanonCRM" },
  description: "Set up and run Canon from Claude Code, Codex, Cursor, the Claude app or ChatGPT.",
  alternates: { canonical: "/connect" },
};

export default function ConnectPage() {
  if (ownInstall()) redirect("/dashboard/cli-auth");
  // The card is the app's, so it stays outside .marketing, whose reset would strip its spacing.
  return (
    <>
      <div className="marketing"><Header /></div>
      <main className="mx-auto max-w-[1120px] px-6 py-16 sm:py-24">
        <h1 className="font-serif text-4xl font-medium tracking-tight sm:text-6xl">Connect your agent</h1>
        <p className="mt-5 mb-8 max-w-xl text-lg text-muted-foreground">
          Claude Code or Codex can set Canon up for you and work in it with you. Add Canon, sign in, then paste the first prompt.
        </p>
        <PublicConnectAgent />
        <p className="mt-4 text-sm text-muted-foreground">
          No account yet? <Link className="text-primary underline" href="/#start">Start with your website</Link>. Agents can read <a className="text-primary underline" href="/llms.txt">llms.txt</a>.
        </p>
      </main>
      <div className="marketing"><Footer /></div>
    </>
  );
}
