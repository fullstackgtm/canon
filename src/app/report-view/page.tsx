import { ConvexClientProvider } from "@/components/convex-provider";
import { ReportView } from "@/components/reports/report-view";

// Rendered per request: the Convex/Clerk provider has no keys at build time.
export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default function Page() {
  return <ConvexClientProvider waitForAuth={false}><ReportView /></ConvexClientProvider>;
}
