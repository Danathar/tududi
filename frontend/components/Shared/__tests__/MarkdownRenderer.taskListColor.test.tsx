import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import MarkdownRenderer from '../MarkdownRenderer';

// The real react-markdown and remark-gfm run here: they are what put
// "contains-task-list" and "task-list-item" on a task list.
jest.mock('../../../store/useStore', () => {
    const state = { notesStore: { notes: [] } };
    return {
        useStore: (selector: (s: typeof state) => unknown) => selector(state),
    };
});

const TEXT = ['text-gray-700', 'dark:text-gray-300'];
const listClasses = (marker: string) => [
    'mb-3',
    marker,
    'ml-4',
    'pl-5',
    'space-y-1',
];

describe.each([
    ['bulleted', '-', '-', 'list-disc'],
    ['numbered', '1.', '2.', 'list-decimal'],
])('MarkdownRenderer %s list colors', (_kind, first, second, marker) => {
    const tasks = `${first} [ ] First\n${second} [x] Second`;
    const plain = `${first} First\n${second} Second`;

    const classesFor = (content: string, noteColor?: string) => {
        render(<MarkdownRenderer content={content} noteColor={noteColor} />);
        return {
            list: Array.from(screen.getByRole('list').classList),
            items: screen
                .getAllByRole('listitem')
                .map((item) => Array.from(item.classList)),
        };
    };

    it('keeps the text colors on a task list', () => {
        const item = [...TEXT, 'task-list-item'];

        expect(classesFor(tasks)).toEqual({
            list: [...listClasses(marker), ...TEXT, 'contains-task-list'],
            items: [item, item],
        });
    });

    it('styles a plain list as before', () => {
        expect(classesFor(plain)).toEqual({
            list: [...listClasses(marker), ...TEXT],
            items: [TEXT, TEXT],
        });
    });

    it('leaves the text colors to a note color', () => {
        expect(classesFor(tasks, '#fde68a')).toEqual({
            list: [...listClasses(marker), 'contains-task-list'],
            items: [['task-list-item'], ['task-list-item']],
        });
    });
});
