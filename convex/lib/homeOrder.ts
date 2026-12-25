/**
 * Who comes first on Home, and that nobody is listed twice. Home (src/app/dashboard/home/call-list.tsx) and an agent's
 * canon_home (src/app/mcp/_canonHomeTool.ts) both take their order from here, so they say the same thing. Pure.
 */
type About = { contactId: string };

export function homeOrder<U extends About, A extends { person: { id: string } | null }, C extends { person: { id: string } | null; task: { dueDate: string | null } | null }>({ replies: wrote, enquiries = [], unanswered, accounts = [], calls = [] }: {
  replies: readonly About[]; enquiries?: ReadonlyArray<{ contactId: string | null }>; unanswered: readonly U[]; accounts?: readonly A[]; calls?: readonly C[];
}): { accounts: A[]; unanswered: U[]; calls: C[] } {
  const about = (rows: readonly About[], id: string | undefined) => rows.some((r) => r.contactId === id);
  // Someone who wrote to us, a reply or a website enquiry, comes before all.
  const replies = [...wrote, ...enquiries.flatMap((e) => (e.contactId ? [{ contactId: e.contactId }] : []))];
  const written = unanswered.filter((row) => !about(replies, row.contactId));
  // A follow-up on a listed deal comes before writing again.
  const silent = written.filter((row) => !calls.some((c) => c.task?.dueDate && c.person?.id === row.contactId));
  return {
    accounts: accounts.filter((row) => !about(replies, row.person?.id) && !about(written, row.person?.id)),
    unanswered: silent,
    calls: calls.filter((row) => !about(replies, row.person?.id) && !about(silent, row.person?.id)),
  };
}
