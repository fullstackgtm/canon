/** Also read by the CLI's workspace importer. Keep this independent of the policy registry and Convex runtime. */
// Core uses the same per-source preference as modules, with a key no module can register.
export const APPROVAL_SOURCE = "core:agent-approvals";
// Maximum calls to close per page when a pairing ends.
export const COUNT_LIMIT = 10;
