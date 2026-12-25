const PLANNED = "@meetings.canoncrm.com";
/** The iCalendar UID of a meeting planned in Canon: the same in every calendar file made for it, so a moved one replaces the first. */
export const plannedUid = (streamId: string) => `${streamId}${PLANNED}`;
/** Google splits a series at "this and following events" into one with the first's UID and `_R<start>` before the @. This is the UID both parts share. */
export const seriesOf = (uid: string) => uid.replace(/_R\d{8}(T\d{6}Z?)?(?=@)/, "");
export const isPlannedUid = (uid: string) => uid.endsWith(PLANNED);
