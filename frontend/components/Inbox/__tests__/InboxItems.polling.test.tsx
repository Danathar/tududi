import React from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import InboxItems from '../InboxItems';
import { startVisiblePolling } from '../../../utils/visiblePolling';
import { useStore } from '../../../store/useStore';

jest.mock('../../../utils/visiblePolling', () => ({
    startVisiblePolling: jest.fn(),
}));
jest.mock('../../../utils/inboxService', () => ({
    loadInboxItemsToStore: jest.fn(),
}));
jest.mock('../../../utils/areasService', () => ({
    fetchAreas: jest.fn(async () => []),
}));
jest.mock('../../../utils/projectsService', () => ({
    fetchProjects: jest.fn(async () => []),
}));
jest.mock('../../../utils/profileService', () => ({
    getInboxRecentlyCapturedExpanded: jest.fn(async () => false),
}));
jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('../../Shared/ToastContext', () => ({
    useToast: () => ({
        showSuccessToast: jest.fn(),
        showErrorToast: jest.fn(),
    }),
}));
jest.mock('../InboxItemDetail', () => () => null);
jest.mock('../QuickCaptureInput', () => () => null);
jest.mock('../../Project/ProjectModal', () => () => null);
jest.mock('../../Note/NoteModal', () => () => null);

describe('InboxItems polling', () => {
    it('stops polling when the inbox is closed', () => {
        const stop = jest.fn();
        jest.mocked(startVisiblePolling).mockReturnValue(stop);
        // Loading with an empty list renders only the loading screen, which
        // is enough to run the mount and unmount effects.
        useStore.setState((state) => ({
            inboxStore: { ...state.inboxStore, isLoading: true },
            tagsStore: { ...state.tagsStore, hasLoaded: true },
        }));

        const { unmount } = render(
            <MemoryRouter>
                <InboxItems />
            </MemoryRouter>
        );
        expect(stop).not.toHaveBeenCalled();

        unmount();
        expect(stop).toHaveBeenCalledTimes(1);
    });
});
