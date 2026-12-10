import React from 'react';
import {
    render,
    screen,
    fireEvent,
    act,
    waitFor,
} from '@testing-library/react';
import EveryoneTimeline from '../EveryoneTimeline';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, fallback?: any) =>
            typeof fallback === 'string' ? fallback : key,
    }),
}));

jest.mock('../../../i18n', () => ({
    __esModule: true,
    default: { t: (key: string) => key, language: 'en' },
}));

jest.mock('../../Task/TaskModal', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../../Shared/ToastContext', () => ({
    useToast: () => ({ showErrorToast: jest.fn() }),
}));

const fetchEveryoneTimeline = jest.fn();
jest.mock('../../../utils/everyoneService', () => ({
    ...jest.requireActual('../../../utils/everyoneService'),
    fetchEveryoneTimeline: (...a: any[]) => fetchEveryoneTimeline(...a),
}));

const deleteFromPanel = () =>
    act(() => {
        window.dispatchEvent(
            new CustomEvent('taskPanelDeleted', { detail: { uid: 't1' } })
        );
    });

describe('EveryoneTimeline', () => {
    beforeAll(() => {
        global.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    });

    it('reloads after a side panel delete, until it unmounts', async () => {
        // Never settles: only the requests matter here
        fetchEveryoneTimeline.mockReturnValue(new Promise(() => {}));
        const { unmount } = render(<EveryoneTimeline header={null} />);
        await waitFor(() =>
            expect(fetchEveryoneTimeline).toHaveBeenCalledTimes(1)
        );

        deleteFromPanel();
        expect(fetchEveryoneTimeline).toHaveBeenCalledTimes(2);

        unmount();
        deleteFromPanel();
        expect(fetchEveryoneTimeline).toHaveBeenCalledTimes(2);
    });

    it('reloads the date range on screen after paging to other dates', async () => {
        fetchEveryoneTimeline.mockReset();
        fetchEveryoneTimeline.mockReturnValue(new Promise(() => {}));
        render(<EveryoneTimeline header={null} />);
        await waitFor(() =>
            expect(fetchEveryoneTimeline).toHaveBeenCalledTimes(1)
        );
        const initial = fetchEveryoneTimeline.mock.calls[0];

        fireEvent.click(screen.getByLabelText('Later'));
        const paged = fetchEveryoneTimeline.mock.calls[1];
        expect(paged).not.toEqual(initial);

        deleteFromPanel();
        expect(fetchEveryoneTimeline.mock.calls[2]).toEqual(paged);
    });
});
