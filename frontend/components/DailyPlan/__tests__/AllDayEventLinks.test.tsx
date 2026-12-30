import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import TodayPlanned from '../TodayPlanned';
import DayTimeline from '../DayTimeline';
import { CalendarEventTitles } from '../CalendarEventTitle';
import { CalendarEvent } from '../../../utils/calendarFeedsService';

jest.mock('react-i18next', () => {
    const t = (_key: string, fallback: string) => fallback;
    return { useTranslation: () => ({ t }) };
});
// Only the all-day line is under test.
jest.mock('../NowCard', () => () => null);
jest.mock('../AgendaList', () => () => null);
jest.mock('../NotPlannedDrawer', () => () => null);

const allDay = (title: string, link: string | null): CalendarEvent => ({
    uid: title,
    title,
    link,
    all_day: true,
    busy: false,
    start: '2026-03-02',
    end: '2026-03-03',
    start_minute: null,
    end_minute: null,
    feed_uid: 'f-1',
    feed_name: 'Work',
    color: null,
});
const events = [
    allDay('Offsite', 'https://example.com/offsite'),
    allDay('Holiday', null),
];
const noop = jest.fn();

const expectLinkedLine = () => {
    const link = screen.getByRole('link', { name: 'Offsite' });
    expect(link).toHaveAttribute('href', 'https://example.com/offsite');
    expect(link.parentElement?.textContent).toBe('All day: Offsite, Holiday');
    expect(screen.getAllByRole('link')).toHaveLength(1);
};

describe('all-day event links', () => {
    it('links the titles on a planned Today', () => {
        render(
            <TodayPlanned
                items={[]}
                events={events}
                candidates={null}
                now={0}
                busyUid={null}
                onToggleDone={noop}
                onHabitCheckIn={noop}
                onHabitUndo={noop}
                onPushLater={noop}
                onAdd={noop}
                projects={[]}
                onPlannedTaskUpdate={noop}
                onPlannedTaskComplete={noop}
                onPlannedTaskDelete={noop}
                onReorderUntimed={noop}
                onCandidateUpdate={noop}
                onCandidateDelete={noop}
                tips={[]}
                onMoveMissed={noop}
                onPlaceTip={noop}
                wrapUp={{
                    show: false,
                    date: '2026-03-02',
                    value: null,
                    onGenerated: noop,
                }}
            />
        );
        expectLinkedLine();
    });

    it('links the titles above the timeline', () => {
        render(
            <DayTimeline
                items={[]}
                events={events}
                range={{ start: 480, end: 1080 }}
                now={null}
                onResize={noop}
                onRemove={noop}
            />
        );
        expectLinkedLine();
    });

    it('keeps each link with its own event when the order changes', () => {
        const first = allDay('Offsite', 'https://example.com/offsite');
        const second = allDay('Review', 'https://example.com/review');
        const { rerender } = render(
            <CalendarEventTitles events={[first, second]} />
        );
        const link = screen.getByRole('link', { name: 'Offsite' });

        rerender(<CalendarEventTitles events={[second, first]} />);

        expect(screen.getByRole('link', { name: 'Offsite' })).toBe(link);
    });
});
