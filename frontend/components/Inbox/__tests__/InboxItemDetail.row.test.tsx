import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import InboxItemDetail from '../InboxItemDetail';
import { ensureAnalysisArea } from '../../../utils/inboxService';

// Returns both the key and the fallback, so a test notices either changing.
jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, fallback: string) => `${key}:${fallback}`,
    }),
}));

jest.mock('../../../store/useStore', () => ({
    useStore: Object.assign(() => ({ tagsStore: { tags: [] } }), {
        getState: () => ({ areasStore: { areas: [] } }),
    }),
}));

// The Focus gives the new task an area of its own.
jest.mock('../../../utils/focus', () => ({
    getFocus: (): null => null,
    focusAreaIdForTask: () => 7,
    mergeFocusTags: (names: string[]) => names,
}));

jest.mock('../../../utils/inboxService', () => ({
    ...jest.requireActual('../../../utils/inboxService'),
    analyzeInboxText: jest.fn(async () => ({
        cleaned_content: 'Plan offsite',
        parsed_area: null,
    })),
    ensureAnalysisArea: jest.fn(async (analysis) => analysis),
}));

jest.mock('../QuickCaptureInput', () => ({
    __esModule: true,
    default: function MockQuickCaptureInput({
        renderFooterActions,
    }: {
        renderFooterActions: (context: unknown) => React.ReactNode;
    }) {
        return (
            <div data-testid="composer">
                {renderFooterActions({ text: 'Plan offsite' })}
            </div>
        );
    },
}));

const noop = () => {};
const ROW_CLASSES = 'group flex items-start gap-2.5 px-4 py-3 cursor-pointer';

const renderItem = (
    content: string,
    { isNew = false, openTaskModal = jest.fn() } = {}
) =>
    render(
        <InboxItemDetail
            item={{ uid: 'abc123', content, title: null }}
            onDelete={noop}
            openTaskModal={openTaskModal}
            openProjectModal={noop}
            openNoteModal={noop}
            projects={[]}
            isNew={isNew}
        />
    );

const rowOf = (text: string) =>
    screen.getByText(text).closest('[role="button"]') as HTMLElement;

describe('InboxItemDetail - closed row', () => {
    beforeEach(() => jest.clearAllMocks());

    it('animates only a newly added row', () => {
        const { unmount } = renderItem('Plan offsite');
        expect(rowOf('Plan offsite').className).toBe(ROW_CLASSES);
        unmount();

        renderItem('Plan offsite', { isNew: true });
        expect(rowOf('Plan offsite').className).toBe(
            `${ROW_CLASSES} animate-inbox-row-in`
        );
    });

    it.each(['Enter', ' '])('opens the editor on the "%s" key', (key) => {
        renderItem('Plan offsite');

        // fireEvent returns false when the default action was prevented.
        expect(fireEvent.keyDown(rowOf('Plan offsite'), { key })).toBe(false);
        expect(screen.getByTestId('composer')).toBeInTheDocument();
    });

    it('stays closed on any other key', () => {
        renderItem('Plan offsite');

        expect(fireEvent.keyDown(rowOf('Plan offsite'), { key: 'a' })).toBe(
            true
        );
        expect(screen.queryByTestId('composer')).not.toBeInTheDocument();
    });

    it('shows a placeholder for a blank item', () => {
        renderItem('   ');

        expect(
            screen.getByText('inbox.emptyItem:(Empty item)')
        ).toBeInTheDocument();
    });

    it.each([
        ['First', null],
        ['First\nSecond', '+1 inbox.line:line'],
        ['First\nSecond\n\nThird', '+2 inbox.lines:lines'],
    ])('counts the lines after the first of %j', (content, expected) => {
        const { container } = renderItem(content);

        const count = container.querySelector('p > span.ml-2');

        expect(count?.textContent ?? null).toBe(expected);
    });

    it('asks to delete without opening the editor', () => {
        renderItem('Plan offsite');

        fireEvent.click(
            screen.getByRole('button', { name: 'common.delete:Delete' })
        );

        expect(
            screen.getByText('inbox.deleteConfirmTitle:Delete Item')
        ).toBeInTheDocument();
        expect(screen.queryByTestId('composer')).not.toBeInTheDocument();
    });

    it('converts from the editor with the named area made and the Focus area kept', async () => {
        const openTaskModal = jest.fn();
        renderItem('Plan offsite', { openTaskModal });
        fireEvent.click(rowOf('Plan offsite'));

        fireEvent.click(
            screen.getByRole('button', { name: 'inbox.createTask:Task' })
        );

        await waitFor(() => expect(openTaskModal).toHaveBeenCalledTimes(1));
        expect(ensureAnalysisArea).toHaveBeenCalledTimes(1);
        expect(openTaskModal.mock.calls[0][0].area_id).toBe(7);
    });
});
