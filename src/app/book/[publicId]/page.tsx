import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { api } from "../../../../convex/_generated/api";
import { PUBLIC_ID } from "../../../../convex/lib/calendar/bookings";
import { formsReachable, renderFormToken } from "../../../lib/formHttp";
import { evidenceSigner } from "../../../lib/moduleEvidence";
import { authBrokerClient } from "../../api/cli/_lib";
import { PickTime } from "./pick-time";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: { absolute: "Pick a time" }, robots: { index: false } };

/** A member's booking link, for whoever opens it (docs/calendar-meetings.md, "The booking link"). */
export default async function BookPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = await params, signer = evidenceSigner();
  if (!signer || !formsReachable(process.env) || !PUBLIC_ID.test(publicId)) notFound();
  const link = await authBrokerClient().query(api.bookings.page, { publicId });
  if (!link) notFound();
  return <main className="mx-auto max-w-2xl px-4 py-8 sm:py-12"><PickTime {...link} publicId={publicId} token={renderFormToken(signer, publicId, undefined, "canon-booking")} /></main>;
}
