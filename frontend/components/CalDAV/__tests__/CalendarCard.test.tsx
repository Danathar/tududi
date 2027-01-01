import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import CalendarCard from '../CalendarCard';
import type { CalDAVCalendar } from '../../../utils/caldavService';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, fallback?: string, options?: { count: number }) =>
            (fallback ?? key).replace('{{count}}', String(options?.count)),
    }),
}));

jest.mock('../EditCalendarModal', () => () => null);

const onViewConflicts = jest.fn();

// The shape GET /api/caldav/calendars sends: the calendar row with the result
// of SyncStateRepository.getSyncStats under `stats`.
const serverCalendar = (conflict: number): CalDAVCalendar => ({
    id: 3,
    uid: 'calendar-uid',
    user_id: 1,
    name: 'Home',
    description: null,
    color: null,
    ctag: null,
    sync_token: null,
    enabled: true,
    sync_direction: 'bidirectional',
    sync_interval_minutes: 15,
    last_sync_at: null,
    last_sync_status: 'success',
    conflict_resolution: 'manual',
    created_at: '2027-01-01T12:00:00.000Z',
    updated_at: '2027-01-01T12:00:00.000Z',
    stats: {
        total: 5,
        synced: 5 - conflict,
        pending: 0,
        conflict,
        error: 0,
        lastSyncedAt: null,
    },
});

const renderCard = (conflict: number) =>
    render(
        <CalendarCard
            calendar={serverCalendar(conflict)}
            onSync={jest.fn()}
            onDelete={jest.fn()}
            onViewConflicts={onViewConflicts}
            onUpdated={jest.fn()}
            isSyncing={false}
            isDeleting={false}
        />
    );

describe('CalendarCard conflicts', () => {
    beforeEach(() => jest.clearAllMocks());

    it('warns about conflicts and opens them', () => {
        renderCard(2);

        expect(screen.getByTitle('Has conflicts')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '2 conflict(s)' }));
        expect(onViewConflicts).toHaveBeenCalledWith(3);
    });

    it('shows no warning when there are none', () => {
        renderCard(0);

        expect(screen.queryByTitle('Has conflicts')).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', { name: /conflict/ })
        ).not.toBeInTheDocument();
    });
});
