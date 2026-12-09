import React from 'react';
import { render, screen, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import SidebarAreas from '../SidebarAreas';
import SidebarBookmarks from '../SidebarBookmarks';
import SidebarGoals from '../SidebarGoals';
import SidebarPeople from '../SidebarPeople';
import SidebarProjects from '../SidebarProjects';
import SidebarTags from '../SidebarTags';
import SidebarViews from '../SidebarViews';
import { useStore } from '../../../store/useStore';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, fallback?: any) =>
            typeof fallback === 'string' ? fallback : key,
    }),
}));

const location = {
    pathname: '/today',
    search: '',
    hash: '',
    state: null,
    key: 'k',
} as any;

const noop = jest.fn();

const cases = [
    {
        name: 'areas',
        item: 'My area',
        node: (
            <SidebarAreas
                handleNavClick={noop}
                location={location}
                isDarkMode={false}
                openAreaModal={noop}
                areas={[{ uid: 'a1', name: 'My area' } as any]}
            />
        ),
    },
    {
        name: 'favorites',
        item: 'My project',
        node: <SidebarBookmarks handleNavClick={noop} location={location} />,
    },
    {
        name: 'goals',
        item: 'My goal',
        node: (
            <SidebarGoals
                handleNavClick={noop}
                location={location}
                openGoalModal={noop}
            />
        ),
    },
    {
        name: 'people',
        item: 'My person',
        node: (
            <SidebarPeople
                handleNavClick={noop}
                location={location}
                openPersonModal={noop}
            />
        ),
    },
    {
        name: 'projects',
        item: 'My project',
        node: (
            <SidebarProjects
                handleNavClick={noop}
                location={location}
                isDarkMode={false}
                openProjectModal={noop}
            />
        ),
    },
    {
        name: 'tags',
        item: 'My tag',
        node: (
            <SidebarTags
                handleNavClick={noop}
                location={location}
                isDarkMode={false}
                openTagModal={noop}
                tags={[]}
            />
        ),
    },
    {
        name: 'views',
        item: 'My view',
        node: (
            <SidebarViews
                handleNavClick={noop}
                location={location}
                isDarkMode={false}
            />
        ),
    },
];

describe('expanded sidebar section lists', () => {
    beforeEach(() => {
        for (const { name } of cases) {
            localStorage.setItem(`sidebarSectionExpanded:${name}`, 'true');
        }
        localStorage.setItem('bookmarksSidebarCollapsed', 'false');

        act(() => {
            useStore.setState((state: any) => ({
                projectsStore: {
                    ...state.projectsStore,
                    projects: [
                        {
                            uid: 'p1',
                            name: 'My project',
                            pin_to_sidebar: true,
                        },
                    ],
                    hasLoaded: true,
                },
                goalsStore: {
                    ...state.goalsStore,
                    goals: [{ uid: 'g1', title: 'My goal', status: 'active' }],
                    hasLoaded: true,
                },
                peopleStore: {
                    ...state.peopleStore,
                    people: [{ uid: 'h1', name: 'My person' }],
                    hasLoaded: true,
                },
                tagsStore: {
                    ...state.tagsStore,
                    tags: [{ uid: 't1', name: 'My tag' }],
                    hasLoaded: true,
                },
            }));
        });

        global.fetch = jest.fn((url: string) =>
            Promise.resolve({
                ok: true,
                json: () =>
                    Promise.resolve(
                        url.includes('views/pinned')
                            ? [{ id: 1, uid: 'v1', name: 'My view' }]
                            : {}
                    ),
            })
        ) as any;
    });

    afterEach(() => {
        localStorage.clear();
    });

    // overscroll-behavior: contain keeps the wheel inside the list, and
    // Firefox applies it even when the list has nothing to scroll, so the
    // sidebar would not move while the pointer is over an item.
    it.each(cases)(
        'lets the wheel scroll the sidebar over $name items',
        async ({ item, node }) => {
            render(node);

            const row = await screen.findByText(item);
            const list = row.closest('.overflow-y-auto');
            expect(list).toBeInTheDocument();
            expect(list).not.toHaveClass('overscroll-y-contain');
        }
    );
});
