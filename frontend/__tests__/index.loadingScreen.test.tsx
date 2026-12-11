import React from 'react';
import { act, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// An app that is still waiting for its translations: it suspends.
jest.mock('../App', () => () => {
    throw new Promise(() => {});
});
jest.mock(
    '../components/Shared/LoadingScreen',
    () =>
        function MockLoadingScreen() {
            return <div>Translations loading</div>;
        }
);
jest.mock('../i18n', () => ({}));
jest.mock('../components/Blog/BlogApp', () => () => null);
jest.mock('../components/Shared/ToastContext', () => ({
    ToastProvider: ({ children }: any) => children,
}));
jest.mock('../contexts/TelegramStatusContext', () => ({
    TelegramStatusProvider: ({ children }: any) => children,
}));
jest.mock('../utils/notesService', () => ({
    prefetchNoteFromPath: jest.fn(),
}));
jest.mock('../utils/shareTargetService', () => ({
    captureSharedPayload: jest.fn(),
}));

describe('first render of the app', () => {
    it('shows the loading screen, not a blank page', async () => {
        window.matchMedia = jest.fn().mockReturnValue({ matches: false });
        document.body.innerHTML = '<div id="root"></div>';

        await act(async () => {
            jest.requireActual('../index');
        });

        expect(screen.getByText('Translations loading')).toBeInTheDocument();
    });
});
