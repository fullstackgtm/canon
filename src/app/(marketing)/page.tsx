import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { CanonSections } from "@/components/marketing/canon-sections";
import { INSTALL_GUIDE } from "../../../convex/lib/installGuide";
import { DomainStartForm } from "@/components/marketing/domain-start-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "CanonCRM: a CRM that fills itself and stays clean" },
  description: "Canon builds your market from your website, keeps your edits when a CRM syncs, and changes its pages to fit how you work.",
};

export default async function HomePage() {
  if (process.env.NEXT_PUBLIC_CANON_SELFHOST === "true" || process.env.CANON_AUTH === "local") {
    if (process.env.CANON_AUTH === "local") {
      const { localSession } = await import("@/lib/localAuth");
      const session = await localSession().catch(() => null);
      redirect(session ? "/dashboard" : "/sign-in");
    }
    redirect("/dashboard");
  }

  return (
    <>
      <section className="home-hero" id="start">
        <div className="container">
          <h1>A CRM that fills itself and stays clean.</h1>
          <p className="home-hero-copy">
            Canon reads your website, works out who you sell to and fills your CRM with the companies
            and people that fit. Your edits hold when Salesforce or HubSpot syncs, and you can change
            the pages by describing how you work.
          </p>
          <DomainStartForm />
          <p className="domain-note">
            You can also run Canon on your own computer or server, for free. <a className="underline" href={INSTALL_GUIDE}>Read the install guide</a>.
          </p>
        </div>
      </section>
      <CanonSections />
    </>
  );
}
