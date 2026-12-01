/**
 * Canon tools for LinkedIn cadences (docs/linkedin-cadences.md): read a
 * cadence's funnel and its results by segment, as the LinkedIn page shows
 * them. Same Convex functions, run as the caller. Sending, enrolling and
 * editing stay in the app.
 */
import { api } from "../../../convex/_generated/api.js";
import type { CanonTool } from "./_canonTools.ts";
import { a, readAction, groupTool, m, q } from "./_canonJobTools.ts";

export const canonLinkedinTools: CanonTool[] = [
  groupTool(
    "canon_linkedin_cadences",
    "LinkedIn cadences: an invite then up to five messages, sent from one connected LinkedIn account. Read each cadence's funnel, and its acceptance and response rates split by a trait of its people. Response rate is replies out of everyone connected. People's names show only to the cadence's sender and to roles that see every record.",
    {
      list: q(api.linkedinCadences.list, "{} -> [{ _id, name, status, steps, sender, funnel: { enrolled, invited, pending, accepted, alreadyConnected, messaged, replied } | null, funnelTruncated }]"),
      get: q(api.linkedinCadences.get, "{ cadenceId } -> { name, status, steps, activeWithinDays, counts, funnel, queue, enrollments } | null"),
      segments: readAction(api.linkedinCadences.segments, "{ cadenceId, by: \"title\" | \"company\" | \"seniority\" | \"tenure\" (time in current role) | \"activity\" (recent LinkedIn posts or comments) } -> { rows: [{ segment, people, invited, accepted, connected, replied, acceptRate, responseRate }], truncated } | null (null: the caller may not see who is in it)"),
    },
  ),
  groupTool(
    "canon_linkedin_network",
    "The workspace's LinkedIn colleagues, ranked by shared-job strength. Each person is a connection of the listed member and worked with them at the same company for at least three months.",
    {
      summary: q(api.linkedinNetworkColleagues.summary, "{} -> { totalMembers, mappedMembers: [{ userId, name }], generation, indexing }"),
      list: q(api.linkedinNetworkColleagues.list, "{ generation (from summary), memberId?, paginationOpts: { numItems: 1..6, cursor: string | null } } -> { page, isDone, continueCursor }; advance with continueCursor even if a filtered page is empty"),
    },
  ),
  groupTool(
    "canon_linkedin_warm_paths",
    "Warm paths to a person (docs/module-plans/linkedin-warm-paths.md): an org member worked with X, and X worked with this person, each a shared job at the same LinkedIn company with at least 3 overlapping months. Built from the org's stored LinkedIn network; strongest path first.",
    {
      networkStatus: q(api.linkedinNetworkMap.status, "{} -> own network counts, credit estimate and live mapping progress"),
      indexNetwork: m(api.linkedinNetworkColleagues.ensureIndexed, "{}. Build the colleague index for existing networks if absent. Uses stored data only."),
      mapNetwork: m(api.linkedinNetworkMap.start, "{ confirmedCap: number }. Confirm the current estimate in workspace credits; pull your connections and enrich under this cap. Enables monthly changed-headline refresh under the same cap."),
      recountNetwork: m(api.linkedinNetworkMap.recount, "{}. Refresh your stored network counts in the background; networkStatus shows counting until done."),
      cancelNetwork: m(api.linkedinNetworkMap.cancel, "{}. Cancel your network mapping and monthly refresh; the in-flight call settles first."),
      forContact: a(api.linkedinWarmPaths.forContact, "{ contactId } -> { identifier, stored (the person's job history is stored), paths: [{ score, member, via, name, first: hop, second: hop }] } (each hop: the shared company, overlap months and both titles)"),
      fetchHistory: a(api.linkedinWarmPaths.fetchHistory, "{ contactId } -> { message }. Fetches the person's job history from a paid provider and charges credits; needs edit access to the person."),
    },
  ),
];
