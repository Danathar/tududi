import React from 'react';
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter, useLocation } from 'react-router-dom';
import InboxItems from '../InboxItems';
import SidebarAreas from '../../Sidebar/SidebarAreas';
import { createArea } from '../../../utils/areasService';
import { useStore } from '../../../store/useStore';

const mockAreas = [
    { id: 1, uid: 'area-home', name: 'Home' },
    { id: 2, uid: 'area-work', name: 'Work' },
];
const mockToast = {
    showSuccessToast: jest.fn(),
    showErrorToast: jest.fn(),
};

jest.mock('../../../utils/visiblePolling', () => ({
    startVisiblePolling: () => () => undefined,
}));
jest.mock('../../../utils/csrfService', () => ({
    getCsrfToken: async () => 'token',
}));
jest.mock('../../../utils/areasService', () => ({
    fetchAreas: async () => mockAreas,
    createArea: jest.fn(),
}));
jest.mock('../../../utils/projectsService', () => ({
    fetchProjects: async () => [{ uid: 'project-site', name: 'Site' }],
}));
jest.mock('../../../utils/profileService', () => ({
    getInboxRecentlyCapturedExpanded: async () => true,
    updateUiSettings: async () => undefined,
}));
// The mount effect depends on `t` and `showSuccessToast`, so both must keep
// the same identity across renders.
jest.mock('react-i18next', () => {
    const translation = {
        t: (key: string, fallback?: unknown) =>
            typeof fallback === 'string' ? fallback : key,
    };
    return { useTranslation: () => translation };
});
jest.mock('../../Shared/ToastContext', () => ({ useToast: () => mockToast }));
jest.mock('../QuickCaptureInput', () => ({
    __esModule: true,
    default: ({ mode }: { mode?: string }) =>
        mode === 'edit' ? <textarea data-testid="composer" /> : null,
}));
jest.mock('../../Project/ProjectModal', () => () => null);
jest.mock('../../Note/NoteModal', () => () => null);

const TEXT = 'Send report tomorrow';
const item = {
    uid: 'inbox-1',
    content: `${TEXT} #urgent +Site ~Elsewhere`,
    title: null as string | null,
    created_at: '2026-12-30T09:00:00.000Z',
    attachments: [] as unknown[],
};
// What the server reads in the item's text. The area is one that does not
// exist yet, which the ordinary conversion would create.
const analysis = {
    parsed_tags: ['urgent'],
    parsed_projects: ['Site'],
    cleaned_content: 'Send report',
    parsed_due_date: '2026-12-31',
    parsed_due_time: null as string | null,
    parsed_reminder_at: null as string | null,
    parsed_date_text: 'tomorrow',
    parsed_recurrence: { recurrence_type: 'weekly', recurrence_interval: 1 },
    parsed_person: 'Ana',
    parsed_assignee: { uid: 'person-ana', name: 'Ana' },
    parsed_area: { uid: null as string | null, name: 'Elsewhere' },
    suggested_type: 'task',
    suggested_reason: null as string | null,
};

type Reply = { status?: number; body: unknown };
type Request = { method: string; path: string; body: any };

let requests: Request[];
let replyToCreate: () => Reply | Promise<Reply>;
let underPointer: Element[];
const handleNavClick = jest.fn();

const originalFetch = globalThis.fetch;
const originalElementsFromPoint = document.elementsFromPoint;

const reply = async (request: Request): Promise<Reply> => {
    const { method, path } = request;
    if (method === 'POST' && path.endsWith('/inbox/analyze-text')) {
        return { body: analysis };
    }
    if (method === 'POST' && path.endsWith('/task')) return replyToCreate();
    if (method === 'PATCH' && path.endsWith('/inbox/inbox-1/process')) {
        return { body: { ...item, status: 'processed' } };
    }
    if (method === 'GET' && path.includes('/inbox?')) {
        return {
            body: {
                items: [item],
                pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
            },
        };
    }
    return { body: [] };
};

const sent = (method: string, end: string) =>
    requests.filter((r) => r.method === method && r.path.endsWith(end));

const CurrentPath = () => <output>{useLocation().pathname}</output>;

const renderInbox = async () => {
    const view = render(
        <MemoryRouter initialEntries={['/inbox']}>
            <SidebarAreas
                handleNavClick={handleNavClick}
                location={{ pathname: '/inbox' } as any}
                isDarkMode={false}
                openAreaModal={jest.fn()}
                areas={mockAreas}
            />
            <InboxItems />
            <CurrentPath />
        </MemoryRouter>
    );
    await screen.findByText(TEXT, { exact: false });
    return view;
};

const areaRow = (uid: string) =>
    document.querySelector(`[data-area-drop-uid="${uid}"]`) as HTMLElement;

const row = () => screen.getByText(TEXT, { exact: false });

const moveOver = (element: Element | null, x: number) => {
    underPointer = element ? [element] : [];
    fireEvent.mouseMove(document, { clientX: x, clientY: 5 });
};

const pickUp = () => {
    fireEvent.mouseDown(row(), { button: 0, clientX: 5, clientY: 5 });
    moveOver(null, 30);
};

const release = () => fireEvent.mouseUp(document);

const dropOn = (uid: string) => {
    pickUp();
    moveOver(areaRow(uid), 60);
    release();
};

beforeEach(() => {
    jest.clearAllMocks();
    localStorage.setItem('sidebarSectionExpanded:areas', 'true');
    requests = [];
    underPointer = [];
    replyToCreate = () => ({
        status: 201,
        body: { uid: 'task-1', name: 'Send report' },
    });
    document.elementsFromPoint = () => underPointer;
    globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
        const request = {
            method: init.method ?? 'GET',
            path,
            body: init.body ? JSON.parse(init.body as string) : undefined,
        };
        requests.push(request);
        const { status = 200, body } = await reply(request);
        return {
            ok: status < 400,
            status,
            headers: { get: (): string | null => null },
            json: async () => body,
        };
    }) as unknown as typeof fetch;
    useStore.setState((state) => ({
        inboxStore: {
            ...state.inboxStore,
            inboxItems: [],
            isLoading: false,
        },
        tagsStore: { ...state.tagsStore, hasLoaded: true },
        userSettingsStore: { ...state.userSettingsStore, focus: null },
    }));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
    // dnd-kit keeps swallowing clicks for a moment after a drag.
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
    });
    jest.restoreAllMocks();
    globalThis.fetch = originalFetch;
    document.elementsFromPoint = originalElementsFromPoint;
    localStorage.clear();
});

describe('InboxItems - dropping an item on a sidebar area', () => {
    it('files the item in that area as the task it converts to', async () => {
        await renderInbox();

        dropOn('area-work');

        await waitFor(() =>
            expect(useStore.getState().inboxStore.inboxItems).toEqual([])
        );
        const created = sent('POST', '/task');
        expect(created).toHaveLength(1);
        expect(created[0].body).toMatchObject({
            name: 'Send report',
            tags: [{ name: 'urgent' }],
            project_uid: 'project-site',
            due_date: '2026-12-31',
            recurrence_type: 'weekly',
            recurrence_interval: 1,
            assigned_to: 'person-ana',
            area_uid: 'area-work',
        });
        // Naming the task moves the item's files onto it.
        expect(sent('PATCH', '/inbox/inbox-1/process')[0].body).toEqual({
            task_uid: 'task-1',
        });
        expect(useStore.getState().inboxStore.pagination.total).toBe(0);
        expect(mockToast.showSuccessToast).toHaveBeenCalledTimes(1);
        expect(mockToast.showErrorToast).not.toHaveBeenCalled();
        expect(screen.getByText('/inbox')).toBeInTheDocument();
        expect(handleNavClick).not.toHaveBeenCalled();
    });

    it('does not create the area named in the text', async () => {
        await renderInbox();

        dropOn('area-work');

        await waitFor(() => expect(sent('POST', '/task')).toHaveLength(1));
        expect(createArea).not.toHaveBeenCalled();
    });

    it('puts the drop before the Focus area', async () => {
        const { parsed_area: named, parsed_projects: projects } = analysis;
        const { content } = item;
        analysis.parsed_area = null;
        analysis.parsed_projects = [];
        item.content = TEXT;
        useStore.setState((state) => ({
            userSettingsStore: {
                ...state.userSettingsStore,
                focus: { area_uid: 'area-home' },
            },
        }));
        try {
            await renderInbox();

            dropOn('area-work');

            await waitFor(() => expect(sent('POST', '/task')).toHaveLength(1));
            const { body } = sent('POST', '/task')[0];
            expect(body.area_uid).toBe('area-work');
            expect(body.area_id).toBeUndefined();
        } finally {
            analysis.parsed_area = named;
            analysis.parsed_projects = projects;
            item.content = content;
        }
    });

    it('highlights only the area under the pointer', async () => {
        await renderInbox();

        pickUp();
        moveOver(areaRow('area-home'), 60);
        expect(areaRow('area-home')).toHaveClass('ring-2');
        expect(areaRow('area-work')).not.toHaveClass('ring-2');

        moveOver(null, 90);
        expect(areaRow('area-home')).not.toHaveClass('ring-2');

        moveOver(areaRow('area-work'), 120);
        expect(areaRow('area-work')).toHaveClass('ring-2');

        release();
        expect(areaRow('area-work')).not.toHaveClass('ring-2');
        await waitFor(() =>
            expect(useStore.getState().inboxStore.inboxItems).toEqual([])
        );
    });

    it('keeps the item and shows an error when the task is not saved', async () => {
        replyToCreate = () => ({
            status: 400,
            body: { error: 'Invalid area.' },
        });
        await renderInbox();

        dropOn('area-work');

        await waitFor(() =>
            expect(mockToast.showErrorToast).toHaveBeenCalledWith(
                'task.createError'
            )
        );
        expect(row()).toBeInTheDocument();
        expect(sent('PATCH', '/process')).toHaveLength(0);
        expect(mockToast.showSuccessToast).not.toHaveBeenCalled();
    });

    it('lifts the row under the pointer while it is dragged', async () => {
        await renderInbox();
        const dragged = row().closest('[role="button"]')!
            .parentElement as HTMLElement;

        pickUp();
        moveOver(null, 60);

        expect(dragged.style.transform).toContain('translate3d(55px');
        expect(dragged).toHaveClass('relative', 'z-20', 'ring-2');
        expect(document.body.style.cursor).toBe('grabbing');
        // What a screen reader hears names the item.
        expect(document.body).toHaveTextContent(/draggable item inbox-1/i);

        release();

        expect(dragged).not.toHaveClass('ring-2');
        expect(document.body.style.cursor).toBe('');
    });

    it('swallows the click that ends a drag', async () => {
        await renderInbox();

        pickUp();
        release();

        // fireEvent returns false when the default action was prevented.
        expect(fireEvent.click(document.body)).toBe(false);
    });

    it('can be dropped again after the task was not saved', async () => {
        replyToCreate = () => ({
            status: 400,
            body: { error: 'Invalid area.' },
        });
        await renderInbox();

        dropOn('area-work');
        await waitFor(() =>
            expect(mockToast.showErrorToast).toHaveBeenCalledTimes(1)
        );
        await act(async () => undefined);
        dropOn('area-home');

        await waitFor(() => expect(sent('POST', '/task')).toHaveLength(2));
    });

    it('makes one task when the item is dropped again before it is saved', async () => {
        let save: (value: Reply) => void = () => undefined;
        replyToCreate = () =>
            new Promise<Reply>((resolve) => {
                save = resolve;
            });
        await renderInbox();

        dropOn('area-work');
        await waitFor(() => expect(sent('POST', '/task')).toHaveLength(1));
        dropOn('area-home');
        save({ status: 201, body: { uid: 'task-1', name: 'Send report' } });

        await waitFor(() =>
            expect(useStore.getState().inboxStore.inboxItems).toEqual([])
        );
        expect(sent('POST', '/inbox/analyze-text')).toHaveLength(1);
        expect(sent('POST', '/task')).toHaveLength(1);
    });

    it('does nothing when the item is released elsewhere', async () => {
        await renderInbox();

        pickUp();
        moveOver(areaRow('area-work'), 60);
        moveOver(null, 90);
        release();
        await act(async () => undefined);

        expect(sent('POST', '/inbox/analyze-text')).toHaveLength(0);
        expect(sent('POST', '/task')).toHaveLength(0);
        expect(row()).toBeInTheDocument();
    });

    it('still opens the item on a click, and an open item cannot be dragged', async () => {
        await renderInbox();

        fireEvent.mouseDown(row(), { button: 0, clientX: 5, clientY: 5 });
        fireEvent.mouseUp(row());
        fireEvent.click(row());
        const composer = await screen.findByTestId('composer');

        fireEvent.mouseDown(composer, { button: 0, clientX: 5, clientY: 5 });
        moveOver(null, 30);
        moveOver(areaRow('area-work'), 60);
        expect(areaRow('area-work')).not.toHaveClass('ring-2');
        release();
        await act(async () => undefined);

        expect(sent('POST', '/task')).toHaveLength(0);
    });
});
