/** Whether mail in this stretch Canon has not read could answer an email. Pure. */
export const couldAnswer = (gap: { until: number | null }, sentAt: number) => gap.until === null || gap.until > sentAt;
