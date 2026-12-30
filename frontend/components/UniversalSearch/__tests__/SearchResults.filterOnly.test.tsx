import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import SearchResults from '../SearchResults';
import { searchUniversal } from '../../../utils/searchService';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
    }),
}));

jest.mock('../../../utils/focus', () => ({
    useFocus: () => null,
    focusKey: () => '',
    focusScopeParams: () => ({}),
}));

jest.mock('../../../utils/searchService', () => ({
    searchUniversal: jest.fn(),
}));

const mockSearchUniversal = searchUniversal as jest.MockedFunction<
    typeof searchUniversal
>;

describe('SearchResults with only a filter selected', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockSearchUniversal.mockResolvedValue({
            results: [{ type: 'Task', id: 1, name: 'Unfiled task' }],
        } as any);
    });

    it.each([
        ['has no Area', { selectedExtras: ['no_area'] }],
        ['defer', { selectedDefer: 'today' }],
        ['a tag', { selectedTags: ['work'] }],
    ])('shows results when only %s is selected', async (_label, selection) => {
        render(
            <MemoryRouter>
                <SearchResults
                    searchQuery=""
                    selectedFilters={[]}
                    selectedPriority={null}
                    selectedStatus={null}
                    selectedDue={null}
                    selectedDefer={null}
                    selectedTags={[]}
                    selectedExtras={[]}
                    onClose={jest.fn()}
                    {...selection}
                />
            </MemoryRouter>
        );

        expect(
            await screen.findByText('Unfiled task', {}, { timeout: 3000 })
        ).toBeInTheDocument();
        expect(screen.queryByTestId('search-empty')).not.toBeInTheDocument();
    });
});
