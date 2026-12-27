/** Also read by the CLI's workspace importer. Keep this independent of the policy registry and Convex runtime. */
// Core uses the same per-source preference as modules, with a key no module can register.
export const APPROVAL_SOURCE = "core:agent-approvals";
/** The daily email about imports that wait for a person (convex/overnightEmail.ts). */
export const IMPORT_SOURCE = "core:daily-import";
/** A member's tasks: due this morning (convex/dueTasks.ts), or given to them by a teammate. Its email is on until they turn it off. */
export const TASK_SOURCE = "core:tasks";
/** What waits on Home in the morning (convex/homeMorning.ts). On until a member turns it off. */
export const HOME_SOURCE = "core:home-morning";
/** A mailbox, CRM or ChatGPT plan that needs a new sign-in (convex/lib/connectionStops.ts). */
export const CONNECTION_SOURCE = "core:connections";
/** Someone filled in the workspace's website form (convex/enquiryEmail.ts). */
export const ENQUIRY_SOURCE = "core:enquiries";
/** Someone booked a time from a member's link (convex/bookings.ts). */
export const BOOKING_SOURCE = "core:bookings";
// Maximum calls to close per page when a pairing ends.
export const COUNT_LIMIT = 10;
