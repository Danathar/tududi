import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom';
import App from '../App';

const mockI18n = {
    isInitialized: false,
    language: 'en',
    t: (_key: string, fallback: string) => fallback,
    addResourceBundle: jest.fn(),
};
jest.mock('react-i18next', () => ({
    useTranslation: () => ({ i18n: mockI18n }),
}));
jest.mock(
    '../components/Shared/LoadingScreen',
    () =>
        function MockLoadingScreen() {
            return <div>Translations loading</div>;
        }
);

// The pages are not under test.
jest.mock('../components/Login', () => () => null);
jest.mock('../components/Register', () => () => null);
jest.mock('../components/Auth/ForgotPassword', () => () => null);
jest.mock('../components/Auth/ResetPassword', () => () => null);
jest.mock('../components/Auth/SignInLink', () => () => null);
jest.mock('../components/Auth/OIDCCallback', () => () => null);
jest.mock('../components/Shared/NotFound', () => () => null);
jest.mock('../components/Project/ProjectDetails', () => () => null);
jest.mock('../components/Projects', () => () => null);
jest.mock('../components/Area/AreaDetails', () => () => null);
jest.mock('../components/Areas', () => () => null);
jest.mock('../components/Tag/TagDetails', () => () => null);
jest.mock('../components/Tags', () => () => null);
jest.mock('../components/Goal/GoalDetails', () => () => null);
jest.mock('../components/Goals', () => () => null);
jest.mock('../components/Views', () => () => null);
jest.mock('../components/ViewDetail', () => () => null);
jest.mock('../components/Notes', () => () => null);
jest.mock('../components/Calendar', () => () => null);
jest.mock('../components/Profile/ProfileSettings', () => () => null);
jest.mock('../components/About', () => () => null);
jest.mock('../components/Backup/BackupRestore', () => () => null);
jest.mock('../Layout', () => () => null);
jest.mock('../components/Billing/SubscriptionGate', () => () => null);
jest.mock('../components/DemoEntry', () => () => null);
jest.mock('../components/DailyPlan/TodayPage', () => () => null);
jest.mock('../components/Task/TaskDetails', () => () => null);
jest.mock('../components/Task/TaskLinkRedirect', () => () => null);
jest.mock('../components/Inbox/InboxItems', () => () => null);
jest.mock('../components/Habits/Habits', () => () => null);
jest.mock('../components/Habits/HabitDetails', () => () => null);
jest.mock('../components/Eisenhower/EisenhowerMatrix', () => () => null);
jest.mock('../components/Kanban/KanbanBoard', () => () => null);
jest.mock('../components/Insights/ProductivityPage', () => () => null);
jest.mock('../components/Insights/ReportsPage', () => () => null);
jest.mock('../components/Insights/DailyBriefPage', () => () => null);
jest.mock('../components/People/PeopleList', () => () => null);
jest.mock('../components/People/PersonDetails', () => () => null);
jest.mock('../components/Everyone/EveryoneDashboard', () => () => null);
jest.mock('../components/Roadmap/Roadmap', () => () => null);
jest.mock('../components/Groups/GroupPage', () => () => null);
jest.mock('../components/Templates/Templates', () => () => null);

describe('App while translations load', () => {
    beforeEach(() => {
        mockI18n.isInitialized = false;
        window.matchMedia = jest.fn().mockReturnValue({
            matches: false,
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
        });
        // Neither the user nor the translation file ever arrives.
        global.fetch = jest.fn(() => new Promise<Response>(() => {}));
    });

    it('moves on from the loading screen once translations are ready', () => {
        const tree = () => (
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );
        const { rerender } = render(tree());
        expect(screen.getByText('Translations loading')).toBeInTheDocument();

        mockI18n.isInitialized = true;
        rerender(tree());

        expect(
            screen.queryByText('Translations loading')
        ).not.toBeInTheDocument();
        expect(
            screen.getByText('Loading application... Please wait.')
        ).toBeInTheDocument();
    });
});
