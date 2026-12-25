const PLANNED = "@meetings.canoncrm.com";
/** The iCalendar UID of a meeting planned in Canon: the same in every calendar file made for it, so a moved one replaces the first. */
export const plannedUid = (streamId: string) => `${streamId}${PLANNED}`;
export const isPlannedUid = (uid: string) => uid.endsWith(PLANNED);
