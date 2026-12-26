/** The same for a link that was turned off, got a new address, or never was one. */
export default function NoBookingLink() {
  return (
    <main className="mx-auto max-w-2xl px-4 py-12">
      <h1 className="font-display text-2xl font-semibold">This link isn’t taking bookings</h1>
      <p className="mt-3">It was turned off, or its address changed. Ask whoever gave it to you for a new one, or write to them.</p>
    </main>
  );
}
