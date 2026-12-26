/** What a visitor told the website form, kept in their own tab for the booking page it leads to. */
export type Prefill = { name?: string; email?: string; company?: string; note?: string };
export const bookingKey = (publicId: string) => `canon-booking:${publicId}`;
