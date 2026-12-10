import React from 'react';
import { CalendarEvent } from '../../utils/calendarFeedsService';

interface CalendarEventTitleProps {
    event: Pick<CalendarEvent, 'title' | 'link'>;
    className?: string;
}

// An event title that opens the event's meeting or calendar link in a new
// tab when the feed gives one.
const CalendarEventTitle: React.FC<CalendarEventTitleProps> = ({
    event,
    className = '',
}) => {
    if (!event.link || !/^https?:\/\//i.test(event.link)) {
        return <span className={className}>{event.title}</span>;
    }
    return (
        <a
            href={event.link}
            target="_blank"
            rel="noopener noreferrer"
            className={`${className} hover:underline`}
            data-testid="calendar-event-link"
        >
            {event.title}
        </a>
    );
};

// Several titles on one line, separated by commas, each opening its own link.
export const CalendarEventTitles: React.FC<{ events: CalendarEvent[] }> = ({
    events,
}) => (
    <>
        {events.map((event, index) => (
            <React.Fragment
                key={`${event.feed_uid}-${event.uid}-${event.start}`}
            >
                {index > 0 && ', '}
                <CalendarEventTitle event={event} />
            </React.Fragment>
        ))}
    </>
);

export default CalendarEventTitle;
