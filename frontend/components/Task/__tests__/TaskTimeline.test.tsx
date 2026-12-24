import React from 'react';
import { render, screen } from '@testing-library/react';
import TaskTimeline from '../TaskTimeline';
import { getTaskTimeline } from '../../../utils/taskEventService';

const t = (key: string, fallback?: string) => fallback ?? key;

jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t }),
    initReactI18next: { type: '3rdParty', init: jest.fn() },
}));

jest.mock('../../../utils/taskEventService', () => ({
    getTaskTimeline: jest.fn(),
    getEventTypeLabel: (type: string) => type,
    getPriorityLabel: (priority: number) => String(priority),
}));

const DAY_FORMAT: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
};

const renderEndDateChange = (oldEnd: string | null, newEnd: string | null) => {
    (getTaskTimeline as jest.Mock).mockResolvedValue([
        {
            id: 1,
            task_id: 1,
            user_id: 1,
            event_type: 'recurrence_end_date_changed',
            old_value: { recurrence_end_date: oldEnd },
            new_value: { recurrence_end_date: newEnd },
            created_at: '2026-01-01T00:00:00.000Z',
        },
    ]);
    render(<TaskTimeline taskUid="abc" />);
};

describe('TaskTimeline recurrence end date changes', () => {
    // Fails west of UTC (TZ=America/New_York) if the date is read in local time.
    it('shows the old and new end days in any timezone', async () => {
        renderEndDateChange(
            '2030-04-10T00:00:00.000Z',
            '2030-05-20T00:00:00.000Z'
        );

        const oldDay = new Date(2030, 3, 10).toLocaleDateString(
            undefined,
            DAY_FORMAT
        );
        const newDay = new Date(2030, 4, 20).toLocaleDateString(
            undefined,
            DAY_FORMAT
        );
        expect(
            await screen.findByText(
                `timeline.events.recurrenceEndDate: ${oldDay} → ${newDay}`
            )
        ).toBeInTheDocument();
    });

    // Catches a lost timezone option even when the tests run in UTC.
    it('reads a stored end day in UTC and an older imported time in local time', async () => {
        const format = jest.spyOn(Date.prototype, 'toLocaleDateString');
        try {
            renderEndDateChange(
                '2030-04-11T03:59:59.999Z',
                '2030-05-20T00:00:00.000Z'
            );
            await screen.findByText(/^timeline\.events\.recurrenceEndDate: /);

            expect(format).toHaveBeenCalledWith(undefined, {
                ...DAY_FORMAT,
                timeZone: undefined,
            });
            expect(format).toHaveBeenCalledWith(undefined, {
                ...DAY_FORMAT,
                timeZone: 'UTC',
            });
        } finally {
            format.mockRestore();
        }
    });

    it('says none for the missing side when an end date is added', async () => {
        renderEndDateChange(null, '2030-05-20T00:00:00.000Z');

        expect(
            await screen.findByText(
                /^timeline\.events\.recurrenceEndDate: timeline\.events\.none → .*2030/
            )
        ).toBeInTheDocument();
    });

    it('falls back to a plain label when neither side has a date', async () => {
        renderEndDateChange(null, null);

        expect(
            await screen.findByText('timeline.events.recurrenceEndDateChanged')
        ).toBeInTheDocument();
    });
});
