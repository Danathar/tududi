import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import ConflictResolver from '../ConflictResolver';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, fallback?: any) =>
            typeof fallback === 'string' ? fallback : key,
    }),
}));

const showSuccessToast = jest.fn();
const showErrorToast = jest.fn();
jest.mock('../../Shared/ToastContext', () => ({
    useToast: () => ({ showSuccessToast, showErrorToast }),
}));

const fetchConflicts = jest.fn();
const resolveConflict = jest.fn();
jest.mock('../../../utils/caldavService', () => ({
    fetchConflicts: (...args: any[]) => fetchConflicts(...args),
    resolveConflict: (...args: any[]) => resolveConflict(...args),
}));

const CALENDAR_ID = 3;

const version = (fields = {}) => ({
    name: 'Pay rent',
    status: 0,
    priority: null,
    due_date: '2027-03-10T12:00:00.000Z',
    due_has_time: false,
    note: null,
    completed_at: null,
    ...fields,
});

const conflict = (local: any, remote: any, id = 1) => ({
    id,
    task_id: id + 100,
    calendar_id: CALENDAR_ID,
    conflict_local_version: local,
    conflict_remote_version: remote,
    conflict_detected_at: local ? '2027-03-01T12:00:00.000Z' : null,
});

const onResolved = jest.fn();

const open = async (conflicts: any[], pushOnly = false) => {
    fetchConflicts.mockResolvedValue(conflicts);
    render(
        <ConflictResolver
            isOpen={true}
            calendarId={CALENDAR_ID}
            pushOnly={pushOnly}
            onClose={jest.fn()}
            onResolved={onResolved}
        />
    );
    await screen.findByText('Resolve Sync Conflicts');
};

const button = (name: string) => screen.getByRole('button', { name });

describe('ConflictResolver', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        resolveConflict.mockResolvedValue({ success: true });
    });

    it('shows a due date difference', async () => {
        await open([
            conflict(
                version(),
                version({ due_date: '2027-03-20T12:00:00.000Z' })
            ),
        ]);

        expect(screen.getByText('Due Date')).toBeInTheDocument();
        expect(screen.getByText('March 10th, 2027')).toBeInTheDocument();
        expect(screen.getByText('March 20th, 2027')).toBeInTheDocument();
    });

    it('submits nothing until every conflict has an explicit choice', async () => {
        await open([
            conflict(version(), version({ name: 'Pay the rent' })),
            conflict(version(), version({ name: 'Pay rent today' }), 2),
        ]);

        fireEvent.click(button('Use all local'));
        fireEvent.click(button('Apply Resolutions'));
        expect(resolveConflict).not.toHaveBeenCalled();
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Pay rent today')).toBeInTheDocument();

        fireEvent.click(button('Use all remote'));
        fireEvent.click(button('Apply Resolutions'));
        await waitFor(() => expect(onResolved).toHaveBeenCalled());
        expect(resolveConflict.mock.calls).toEqual([
            [101, CALENDAR_ID, 'local'],
            [102, CALENDAR_ID, 'remote'],
        ]);
    });

    it('submits nothing until a version is chosen when no field differs', async () => {
        await open([conflict(version(), version({ order: 2 }))]);

        fireEvent.click(button('Apply Resolutions'));
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(resolveConflict).not.toHaveBeenCalled();

        fireEvent.click(button('Use all remote'));
        fireEvent.click(button('Apply Resolutions'));
        await waitFor(() => expect(onResolved).toHaveBeenCalled());
        expect(resolveConflict).toHaveBeenCalledTimes(1);
        expect(resolveConflict).toHaveBeenCalledWith(
            101,
            CALENDAR_ID,
            'remote'
        );
    });

    it('asks for a choice when the task was deleted on the server', async () => {
        await open([conflict(version(), null)]);

        expect(
            screen.getByText(/This task was deleted on the server/)
        ).toBeInTheDocument();
        fireEvent.click(button('Apply Resolutions'));
        expect(resolveConflict).not.toHaveBeenCalled();

        fireEvent.click(button('Use all local'));
        fireEvent.click(button('Apply Resolutions'));
        await waitFor(() => expect(onResolved).toHaveBeenCalled());
        expect(resolveConflict).toHaveBeenCalledWith(101, CALENDAR_ID, 'local');
    });

    it('does not offer a choice before the server version is downloaded', async () => {
        await open([conflict(null, null)]);

        expect(
            screen.getByText(/has not been downloaded yet/)
        ).toBeInTheDocument();
        expect(button('Use all local')).toBeDisabled();
        expect(button('Use all remote')).toBeDisabled();
        expect(button('Apply Resolutions')).toBeDisabled();
    });

    it('resolves the other conflicts while one waits for a sync', async () => {
        await open([
            conflict(version(), version({ name: 'Pay the rent' })),
            conflict(null, null, 2),
        ]);

        fireEvent.click(button('Use all remote'));
        fireEvent.click(button('Apply Resolutions'));
        await waitFor(() => expect(onResolved).toHaveBeenCalled());
        expect(resolveConflict).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).toHaveBeenCalledWith(
            'Conflicts resolved, except those still waiting for a sync'
        );
    });

    it('lets a push-only calendar keep only the local version', async () => {
        await open([conflict(null, null)], true);

        expect(button('Use all remote')).toBeDisabled();
        fireEvent.click(button('Use all local'));
        fireEvent.click(button('Apply Resolutions'));
        await waitFor(() => expect(onResolved).toHaveBeenCalled());
        expect(resolveConflict).toHaveBeenCalledWith(101, CALENDAR_ID, 'local');
    });
});
