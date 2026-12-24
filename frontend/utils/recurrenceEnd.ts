/**
 * The timezone to show a recurrence end date in. It is a day stored as midnight
 * UTC, so it is read in UTC: west of UTC the local date is the day before. Any
 * other time is an instant from an older CalDAV import, shown in local time.
 */
export const recurrenceEndTimeZone = (
    dateString: string
): string | undefined => {
    const date = new Date(dateString);
    return date.getTime() % 86400000 === 0 ? 'UTC' : undefined;
};
