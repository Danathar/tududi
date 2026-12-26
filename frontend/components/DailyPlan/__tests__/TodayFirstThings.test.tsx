import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import TodayFirstThings from '../TodayFirstThings';
import { analyzeInboxText } from '../../../utils/inboxService';
import { createTask } from '../../../utils/tasksService';
import { createProject } from '../../../utils/projectsService';
import { createArea } from '../../../utils/areasService';
import {
    carryOverTasks,
    startDailyPlan,
} from '../../../utils/dailyPlanService';

let mockLanguage = 'en';
jest.mock('react-i18next', () => {
    const t = (_key: string, fallback: string) => fallback;
    return {
        useTranslation: () => ({ t, i18n: { language: mockLanguage } }),
    };
});

jest.mock('../../../utils/inboxService', () => ({
    ...jest.requireActual('../../../utils/inboxService'),
    analyzeInboxText: jest.fn(),
}));

let mockProjects: { uid: string; name: string }[] = [];
let mockAreas: { uid: string; name: string }[] = [];
const mockSetProjects = jest.fn((next: typeof mockProjects) => {
    mockProjects = next;
});
jest.mock('../../../store/useStore', () => ({
    useStore: {
        getState: () => ({
            areasStore: {
                areas: mockAreas,
                setAreas: (next: typeof mockAreas) => {
                    mockAreas = next;
                },
            },
            projectsStore: {
                projects: mockProjects,
                setProjects: mockSetProjects,
            },
        }),
    },
}));

jest.mock('../../../utils/tasksService', () => ({
    createTask: jest.fn(),
}));

jest.mock('../../../utils/projectsService', () => ({
    createProject: jest.fn(),
}));

jest.mock('../../../utils/areasService', () => ({
    createArea: jest.fn(),
}));

jest.mock('../../../utils/dailyPlanService', () => ({
    carryOverTasks: jest.fn(),
    startDailyPlan: jest.fn(),
}));

const TODAY = '2026-12-26';

const analysis = (text: string, extra: Record<string, unknown> = {}) => ({
    parsed_tags: [],
    parsed_projects: [],
    cleaned_content: text,
    parsed_due_date: null,
    parsed_due_time: null,
    parsed_reminder_at: null,
    parsed_date_text: null,
    parsed_recurrence: null,
    parsed_person: null,
    parsed_assignee: null,
    parsed_area: null,
    suggested_type: 'task',
    suggested_reason: null,
    ...extra,
});

const type = (text: string) => {
    const input = screen.getByTestId('first-things-input');
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: 'Enter' });
};

describe('TodayFirstThings', () => {
    let nextUid: number;

    beforeEach(() => {
        jest.clearAllMocks();
        nextUid = 1;
        mockProjects = [];
        mockAreas = [];
        mockLanguage = 'en';
        (analyzeInboxText as jest.Mock).mockImplementation(
            async (text: string) => {
                if (text === 'Call the dentist tomorrow') {
                    return analysis('Call the dentist', {
                        parsed_due_date: '2026-12-27',
                    });
                }
                if (text === 'Draft the budget +Work #money') {
                    return analysis('Draft the budget', {
                        parsed_projects: ['Work'],
                        parsed_tags: ['money'],
                    });
                }
                if (text.endsWith(' ~Health')) {
                    return analysis(text.replace(' ~Health', ''), {
                        parsed_area: { uid: null, name: 'Health' },
                    });
                }
                return analysis(text);
            }
        );
        (createTask as jest.Mock).mockImplementation(async (task) => ({
            ...task,
            uid: `t${nextUid++}`,
        }));
        (createProject as jest.Mock).mockResolvedValue({
            uid: 'p1',
            name: 'Work',
        });
        (createArea as jest.Mock).mockResolvedValue({
            uid: 'a1',
            name: 'Health',
        });
        (carryOverTasks as jest.Mock).mockResolvedValue({});
        (startDailyPlan as jest.Mock).mockResolvedValue({});
    });

    it('turns each line into a task and starts today with them', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Buy milk');
        type('Draft the budget +Work #money');
        await screen.findByText('Draft the budget');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledTimes(2);
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'Draft the budget',
                project_uid: 'p1',
                tags: [{ name: 'money' }],
            })
        );
        expect(carryOverTasks).toHaveBeenCalledWith(TODAY, ['t1', 't2']);
        expect(startDailyPlan).toHaveBeenCalledWith(TODAY);
    });

    it('makes a task for a line dated another day but keeps it off today', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Buy milk');
        type('Call the dentist tomorrow');
        await screen.findByText('Call the dentist');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'Call the dentist',
                due_date: '2026-12-27',
            })
        );
        expect(carryOverTasks).toHaveBeenCalledWith(TODAY, ['t1']);
    });

    it.each([
        ['jp', 'ja'],
        ['ua', 'uk'],
    ])('shows another day in the %s language', async (language, locale) => {
        mockLanguage = language;
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);

        type('Call the dentist tomorrow');

        const day = new Intl.DateTimeFormat(locale, {
            weekday: 'short',
            day: 'numeric',
            month: 'short',
        }).format(new Date(2026, 11, 27));
        expect(await screen.findByText(day)).toBeInTheDocument();
    });

    it('does not start the day when every line is for another day', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Call the dentist tomorrow');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledTimes(1);
        expect(carryOverTasks).not.toHaveBeenCalled();
        expect(startDailyPlan).not.toHaveBeenCalled();
    });

    it('counts what is still typed in the box as a line', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        fireEvent.change(screen.getByTestId('first-things-input'), {
            target: { value: 'Water the plants' },
        });
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'Water the plants' })
        );
    });

    it('uses a project that already exists instead of making another', async () => {
        mockProjects = [{ uid: 'existing', name: 'work' }];
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Draft the budget +Work #money');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createProject).not.toHaveBeenCalled();
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({ project_uid: 'existing' })
        );
    });

    it('adds a new project to the shared list, keeping the others', async () => {
        mockProjects = [{ uid: 'other', name: 'Garden' }];
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Draft the budget +Work #money');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(mockSetProjects).toHaveBeenCalledTimes(1);
        expect(mockProjects).toEqual([
            { uid: 'other', name: 'Garden' },
            { uid: 'p1', name: 'Work' },
        ]);
    });

    it('creates a new area once and puts each task that names it there', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Book a checkup ~Health');
        type('Buy vitamins ~Health');
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createArea).toHaveBeenCalledTimes(1);
        expect(createArea).toHaveBeenCalledWith({ name: 'Health' });
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'Book a checkup', area_uid: 'a1' })
        );
        expect(createTask).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'Buy vitamins', area_uid: 'a1' })
        );
    });

    it('never makes the same area twice when trying again after an error', async () => {
        (createTask as jest.Mock).mockRejectedValueOnce(
            new Error('Network down')
        );
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Book a checkup ~Health');
        fireEvent.click(screen.getByTestId('first-things-submit'));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Network down'
        );

        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createArea).toHaveBeenCalledTimes(1);
        expect(createTask).toHaveBeenLastCalledWith(
            expect.objectContaining({ area_uid: 'a1' })
        );
    });

    it('keeps pasted lines that do not fit in the box and says so', async () => {
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);
        const pasted = Array.from({ length: 32 }, (_, i) => `Thing ${i + 1}`);

        fireEvent.paste(screen.getByTestId('first-things-input'), {
            clipboardData: { getData: () => pasted.join('\n') },
        });

        expect(await screen.findByText('Thing 30')).toBeInTheDocument();
        expect(screen.getAllByRole('listitem')).toHaveLength(30);
        expect(screen.getByTestId('first-things-input')).toHaveValue(
            'Thing 31\nThing 32'
        );
        expect(screen.getByTestId('first-things-overflow')).toBeInTheDocument();

        // Adding now would close the box with text still in it.
        fireEvent.click(screen.getByTestId('first-things-submit'));
        expect(createTask).not.toHaveBeenCalled();
        expect(screen.getByTestId('first-things-input')).toHaveValue(
            'Thing 31\nThing 32'
        );

        // With room made, the rest goes in and everything is added.
        const remove = screen.getAllByRole('button', { name: 'Remove' });
        fireEvent.click(remove[0]);
        fireEvent.click(remove[1]);
        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledTimes(30);
        expect(createTask).toHaveBeenLastCalledWith(
            expect.objectContaining({ name: 'Thing 32' })
        );
    });

    it('adds each line of a pasted list', async () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);

        fireEvent.paste(screen.getByTestId('first-things-input'), {
            clipboardData: { getData: () => 'One\nTwo\n\nThree' },
        });

        expect(await screen.findByText('One')).toBeInTheDocument();
        expect(screen.getByText('Two')).toBeInTheDocument();
        expect(screen.getByText('Three')).toBeInTheDocument();
    });

    it('never makes the same task twice when trying again after an error', async () => {
        (carryOverTasks as jest.Mock)
            .mockRejectedValueOnce(new Error('Network down'))
            .mockResolvedValueOnce({});
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Buy milk');
        type('Pay rent');
        fireEvent.click(screen.getByTestId('first-things-submit'));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Network down'
        );
        expect(createTask).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createTask).toHaveBeenCalledTimes(2);
        expect(carryOverTasks).toHaveBeenLastCalledWith(TODAY, ['t1', 't2']);
    });

    it('never makes the same project twice when trying again after an error', async () => {
        (createTask as jest.Mock).mockRejectedValueOnce(
            new Error('Network down')
        );
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Draft the budget +Work #money');
        fireEvent.click(screen.getByTestId('first-things-submit'));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Network down'
        );

        fireEvent.click(screen.getByTestId('first-things-submit'));

        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(createProject).toHaveBeenCalledTimes(1);
        expect(createTask).toHaveBeenLastCalledWith(
            expect.objectContaining({ project_uid: 'p1' })
        );
    });

    it('changes the prompt as lines are added', () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);
        const input = screen.getByTestId('first-things-input');

        for (const prompt of [
            'Something from work',
            'Something at home',
            'The thing you keep putting off',
        ]) {
            expect(input).toHaveAttribute('placeholder', prompt);
            type('Buy milk');
        }
        expect(input).toHaveAttribute('placeholder', 'Anything else?');
    });

    it('adds a line on Enter only, without typing a newline', () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);
        const input = screen.getByTestId('first-things-input');
        fireEvent.change(input, { target: { value: 'Buy milk' } });

        fireEvent.keyDown(input, { key: 'a' });
        expect(screen.queryByRole('listitem')).not.toBeInTheDocument();

        // fireEvent returns false when the default action was prevented.
        expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
        expect(screen.getAllByRole('listitem')).toHaveLength(1);
    });

    it('leaves a pasted single line in the box', () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);

        const allowed = fireEvent.paste(
            screen.getByTestId('first-things-input'),
            { clipboardData: { getData: () => 'Buy milk\n' } }
        );

        expect(allowed).toBe(true);
        expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
    });

    it('shows the project and tags of a line', async () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);

        type('Draft the budget +Work #money');

        expect(await screen.findByText('Work')).toBeInTheDocument();
        expect(screen.getByText('#money')).toBeInTheDocument();
    });

    it('shows no date on a line dated today with a time', async () => {
        (analyzeInboxText as jest.Mock).mockResolvedValue(
            analysis('Stand-up', { parsed_due_date: `${TODAY}T09:00:00` })
        );
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Stand-up today at 9');
        await screen.findByText('Stand-up');

        expect(
            screen.queryByTitle('Stays off today: it is for another day')
        ).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('first-things-submit'));
        await waitFor(() => expect(onDone).toHaveBeenCalled());
        expect(carryOverTasks).toHaveBeenCalledWith(TODAY, ['t1']);
    });

    it('explains a failure with no message and clears it on the next try', async () => {
        (createTask as jest.Mock).mockRejectedValueOnce('offline');
        const onDone = jest.fn();
        render(<TodayFirstThings date={TODAY} onDone={onDone} />);

        type('Buy milk');
        fireEvent.click(screen.getByTestId('first-things-submit'));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Could not add these. Try again.'
        );

        fireEvent.click(screen.getByTestId('first-things-submit'));

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        await waitFor(() => expect(onDone).toHaveBeenCalled());
    });

    it('cannot be sent empty', () => {
        render(<TodayFirstThings date={TODAY} onDone={jest.fn()} />);

        expect(screen.getByTestId('first-things-submit')).toBeDisabled();
    });
});
