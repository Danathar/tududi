import React from 'react';
import {
    render,
    screen,
    fireEvent,
    waitFor,
    act,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import TaskDetails from '../TaskDetails';
import { TASK_PANEL_DELETED_EVENT } from '../../../store/taskPanelStore';
import {
    deleteTask,
    fetchSubtasks,
    fetchTaskByUid,
} from '../../../utils/tasksService';

jest.mock('../../Shared/MarkdownRenderer', () => ({
    __esModule: true,
    default: () => null,
}));

const mockNavigate = jest.fn();
let mockLocationState: any = {};

jest.mock('react-router-dom', () => ({
    useParams: () => ({ uid: 'task-1' }),
    useNavigate: () => mockNavigate,
    useLocation: () => ({
        pathname: '/task/task-1',
        state: mockLocationState,
    }),
}));

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (_key: string, fallback?: string) => fallback ?? _key,
    }),
    initReactI18next: { type: '3rdParty', init: () => {} },
}));

// dateUtils imports the real i18n singleton (i18next.use(Backend)...) purely
// for its `language` field; stub it out so requiring TaskDetails doesn't
// spin up the real i18next/http-backend/language-detector chain.
jest.mock('../../../i18n', () => ({
    __esModule: true,
    default: { language: 'en' },
}));

jest.mock('../../Shared/ToastContext', () => ({
    useToast: () => ({
        showSuccessToast: jest.fn(),
        showErrorToast: jest.fn(),
        showUndoToast: jest.fn(),
    }),
}));

jest.mock('../../Shared/LoadingScreen', () => ({
    __esModule: true,
    default: () => <div data-testid="loading-screen" />,
}));

jest.mock('../../Shared/ConfirmDialog', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../../AI/TaskAIInsights', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../TaskTimeline', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../../../utils/projectsService', () => ({
    createProject: jest.fn(),
}));

jest.mock('../../../utils/attachmentsService', () => ({
    fetchAttachments: jest.fn().mockResolvedValue([]),
}));

const mockSubtaskInStore = {
    id: 2,
    uid: 'subtask-1',
    name: 'Subtask A',
    status: 'not_started',
    parent_task_id: 1,
};

const mockParentTaskInStore = {
    id: 1,
    uid: 'task-1',
    name: 'Parent Task',
    status: 'not_started',
    priority: 'medium',
    project_id: null,
    subtasks: [mockSubtaskInStore],
};

const mockUpdateTask = jest.fn();
const mockCreateTask = jest.fn();

jest.mock('../../../utils/tasksService', () => ({
    createTask: (...args: any[]) => mockCreateTask(...args),
    updateTask: (...args: any[]) => mockUpdateTask(...args),
    deleteTask: jest.fn(),
    // Deferred lookups (not `.mockResolvedValue(mockParentTaskInStore)`) so
    // this factory doesn't dereference the outer consts before they're
    // initialized - jest.mock factories run as soon as the mocked module is
    // first required, which happens before this file's own top-level code.
    fetchTaskByUid: jest.fn(() => Promise.resolve(mockParentTaskInStore)),
    fetchTaskNextIterations: jest.fn().mockResolvedValue([]),
    fetchSubtasks: jest.fn(() => Promise.resolve([mockSubtaskInStore])),
    toggleTaskCompletion: jest.fn(),
}));

// Stub every TaskDetails/ card except TaskSubtasksCard, which we render
// interactively so we can trigger the real handleSubtaskUpdate wiring from
// TaskDetails.tsx - the same path a user hits from the subtask status
// dropdown.
jest.mock('../TaskDetails/', () => ({
    TaskDetailsHeader: () => null,
    TaskContentCard: () => null,
    TaskProjectCard: ({ projects }: any) => (
        <div data-testid="task-project-card-projects">
            {projects.map((p: any) => p.name).join(',')}
        </div>
    ),
    TaskTagsCard: () => null,
    TaskRelationsCard: () => null,
    TaskSubtasksCard: ({ subtasks, onSubtaskUpdate, onQuickAdd }: any) => (
        <div>
            <button onClick={() => onQuickAdd('Subtask B')}>Add subtask</button>
            {subtasks.map((s: any) => (
                <button
                    key={s.uid}
                    onClick={() =>
                        onSubtaskUpdate({ ...s, status: 'in_progress' })
                    }
                >
                    Change status of {s.name}
                </button>
            ))}
        </div>
    ),
    TaskRecurrenceCard: () => null,
    TaskDueDateCard: () => null,
    TaskStartDateCard: () => null,
    TaskDeferUntilCard: () => null,
    TaskEstimateCard: () => null,
    TaskAttachmentsCard: () => null,
    TaskAreaCard: () => null,
    TaskAssignedToCard: () => null,
    TaskGoalCard: () => null,
}));

let mockTasksInStore: any[];
const mockSetTasks = jest.fn((updated: any[]) => {
    mockTasksInStore = updated;
});

let mockProjectsInStore: any[] = [];

jest.mock('../../../store/useStore', () => {
    const mockUseStore: any = (selector: any) =>
        selector({
            get projectsStore() {
                return { projects: mockProjectsInStore };
            },
            tagsStore: {
                tags: [],
                hasLoaded: true,
                isLoading: false,
                loadTags: jest.fn(),
            },
            tasksStore: {
                // A snapshot, as in the real store: a list read at render
                // does not change under the handler.
                tasks: mockTasksInStore,
                setTasks: mockSetTasks,
            },
            areasStore: {
                areas: [],
                hasLoaded: true,
                isLoading: false,
                loadAreas: jest.fn(),
            },
            goalsStore: {
                goals: [],
                hasLoaded: true,
                isLoading: false,
                loadGoals: jest.fn(),
            },
            userSettingsStore: { aiAssistantEnabled: false },
        });
    mockUseStore.getState = () => ({
        tasksStore: { tasks: mockTasksInStore, setTasks: mockSetTasks },
    });
    return { useStore: mockUseStore };
});

describe('TaskDetails subtask status updates', () => {
    beforeEach(() => {
        mockTasksInStore = [
            {
                ...mockParentTaskInStore,
                subtasks: [{ ...mockSubtaskInStore }],
            },
        ];
        mockUpdateTask.mockReset();
        mockUpdateTask.mockResolvedValue({
            ...mockSubtaskInStore,
            status: 'in_progress',
        });
        mockSetTasks.mockClear();
    });

    it('persists a subtask status change via the API instead of only updating local state', async () => {
        render(<TaskDetails />);

        const button = await screen.findByText('Change status of Subtask A');
        fireEvent.click(button);

        // Regression guard for #1420: changing a subtask's status must PATCH
        // the backend, not just mutate the in-memory tasksStore - otherwise
        // the change is lost on refresh.
        await waitFor(() => {
            expect(mockUpdateTask).toHaveBeenCalledWith(
                'subtask-1',
                expect.objectContaining({ status: 'in_progress' })
            );
        });
    });

    it('adds a subtask without sending the list it has loaded', async () => {
        render(<TaskDetails />);

        fireEvent.click(await screen.findByText('Add subtask'));

        await waitFor(() =>
            expect(mockCreateTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: 'Subtask B',
                    parent_task_id: mockParentTaskInStore.id,
                })
            )
        );
        expect(mockUpdateTask).not.toHaveBeenCalled();
    });

    it('reflects the server-saved subtask in the tasks store after the update', async () => {
        render(<TaskDetails />);

        const button = await screen.findByText('Change status of Subtask A');
        fireEvent.click(button);

        await waitFor(() => {
            const lastCall =
                mockSetTasks.mock.calls[mockSetTasks.mock.calls.length - 1];
            const updatedTasks = lastCall?.[0];
            const updatedParent = updatedTasks?.find(
                (t: any) => t.uid === 'task-1'
            );
            expect(updatedParent?.subtasks?.[0]?.status).toBe('in_progress');
        });
    });
});

describe('TaskDetails project selection', () => {
    beforeEach(() => {
        mockTasksInStore = [
            {
                ...mockParentTaskInStore,
                subtasks: [{ ...mockSubtaskInStore }],
            },
        ];
        mockProjectsInStore = [
            { id: 1, uid: 'p1', name: 'Active Project', status: 'in_progress' },
            { id: 2, uid: 'p2', name: 'Done Project', status: 'done' },
            {
                id: 3,
                uid: 'p3',
                name: 'Cancelled Project',
                status: 'cancelled',
            },
        ];
    });

    it('excludes done and cancelled projects from the project picker', async () => {
        render(<TaskDetails />);

        const list = await screen.findByTestId('task-project-card-projects');
        expect(list.textContent).toBe('Active Project');
    });
});

describe('TaskDetails side panel delete', () => {
    beforeEach(() => {
        (fetchTaskByUid as jest.Mock).mockImplementation(() =>
            Promise.resolve(mockParentTaskInStore)
        );
        mockTasksInStore = [{ ...mockParentTaskInStore }];
        mockLocationState = {};
    });

    const panelDeletes = (uid: string) =>
        act(() => {
            window.dispatchEvent(
                new CustomEvent(TASK_PANEL_DELETED_EVENT, { detail: { uid } })
            );
        });

    it('leaves the page only when the side panel deletes its task', async () => {
        render(<TaskDetails />);
        await screen.findByText('Change status of Subtask A');
        mockNavigate.mockClear();

        panelDeletes('other');
        expect(mockNavigate).not.toHaveBeenCalled();

        panelDeletes('task-1');
        expect(mockNavigate).toHaveBeenCalledWith('/today');
    });

    const renderLoaded = async () => {
        const view = render(<TaskDetails />);
        await screen.findByText('Change status of Subtask A');
        mockNavigate.mockClear();
        return view;
    };

    const parentOf = (uid: string) => ({ id: 9, uid, name: uid });

    it('leaves the page when the side panel deletes the parent task', async () => {
        mockTasksInStore = [
            { ...mockParentTaskInStore, parent_task: parentOf('parent-1') },
        ];
        // The ancestor chain cannot be loaded: the task still names its parent
        (fetchTaskByUid as jest.Mock).mockImplementation((uid: string) =>
            uid === 'task-1'
                ? Promise.resolve(mockTasksInStore[0])
                : new Promise(() => {})
        );
        await renderLoaded();

        panelDeletes('parent-1');

        expect(mockNavigate).toHaveBeenCalledWith('/today');
    });

    it('leaves the page when the side panel deletes a higher ancestor', async () => {
        mockTasksInStore = [
            { ...mockParentTaskInStore, parent_task: parentOf('parent-1') },
        ];
        (fetchTaskByUid as jest.Mock).mockImplementation((uid: string) =>
            Promise.resolve(
                uid === 'parent-1'
                    ? { uid, parent_task: parentOf('grandparent-1') }
                    : uid === 'task-1'
                      ? mockTasksInStore[0]
                      : { uid }
            )
        );
        await renderLoaded();
        await waitFor(() =>
            expect(fetchTaskByUid).toHaveBeenCalledWith('grandparent-1')
        );
        // Let the chain reach state
        await act(async () => {});

        panelDeletes('grandparent-1');

        expect(mockNavigate).toHaveBeenCalledWith('/today');
    });

    it('ignores a delete event that names no task', async () => {
        const onError = jest.fn((event: ErrorEvent) => event.preventDefault());
        window.addEventListener('error', onError);
        await renderLoaded();

        act(() => {
            window.dispatchEvent(new CustomEvent(TASK_PANEL_DELETED_EVENT));
        });

        expect(onError).not.toHaveBeenCalled();
        expect(mockNavigate).not.toHaveBeenCalled();
        window.removeEventListener('error', onError);
    });

    it('goes to today when the page has no navigation state', async () => {
        mockLocationState = null;
        await renderLoaded();

        panelDeletes('task-1');

        expect(mockNavigate).toHaveBeenCalledWith('/today');
    });

    it('goes back to where the current navigation state came from', async () => {
        mockLocationState = { from: '/inbox' };
        const { rerender } = await renderLoaded();
        mockLocationState = { from: '/upcoming' };
        rerender(<TaskDetails />);

        panelDeletes('task-1');

        expect(mockNavigate).toHaveBeenCalledWith('/upcoming');
    });

    it('does not delete a new task again on leaving after a panel delete', async () => {
        (deleteTask as jest.Mock).mockClear();
        (deleteTask as jest.Mock).mockResolvedValue(undefined);
        mockLocationState = { isNew: true };
        const { unmount } = await renderLoaded();

        panelDeletes('task-1');
        unmount();

        expect(deleteTask).not.toHaveBeenCalled();
    });

    describe('before the task has loaded', () => {
        // Opened from a link, the task is not in the store yet: the page
        // shows the loading screen until the fetch returns
        beforeEach(() => {
            mockTasksInStore = [];
            mockNavigate.mockClear();
            (fetchTaskByUid as jest.Mock).mockImplementation(
                () => new Promise(() => {})
            );
        });

        it('shows the loading screen', () => {
            render(<TaskDetails />);

            expect(screen.getByTestId('loading-screen')).toBeInTheDocument();
        });

        it('leaves the page when the side panel deletes its task', () => {
            const onError = jest.fn((event: ErrorEvent) =>
                event.preventDefault()
            );
            window.addEventListener('error', onError);
            render(<TaskDetails />);

            panelDeletes('task-1');

            window.removeEventListener('error', onError);
            expect(onError).not.toHaveBeenCalled();
            expect(mockNavigate).toHaveBeenCalledWith('/today');
        });
    });

    it('stops listening for panel deletes once the page is left', async () => {
        const { unmount } = await renderLoaded();
        unmount();

        panelDeletes('task-1');

        expect(mockNavigate).not.toHaveBeenCalled();
    });
});

describe('TaskDetails adding a subtask', () => {
    const other = { id: 7, uid: 'other-1', name: 'Other Task' };
    const another = { id: 8, uid: 'other-2', name: 'Another Task' };
    const added = { ...mockSubtaskInStore, id: 3, uid: 'subtask-2' };
    const saved = {
        ...mockParentTaskInStore,
        subtasks: [mockSubtaskInStore, added],
    };

    beforeEach(() => {
        mockLocationState = {};
        mockTasksInStore = [{ ...mockParentTaskInStore }];
        mockCreateTask.mockReset();
        mockCreateTask.mockResolvedValue(added);
        mockSetTasks.mockClear();
        (fetchTaskByUid as jest.Mock).mockImplementation(() =>
            Promise.resolve(saved)
        );
        (fetchSubtasks as jest.Mock).mockReset();
        (fetchSubtasks as jest.Mock).mockResolvedValue([]);
    });

    const renderSettled = async () => {
        render(<TaskDetails />);
        await screen.findByText('Add subtask');
        await act(async () => {});
        mockSetTasks.mockClear();
        (fetchSubtasks as jest.Mock).mockClear();
    };

    const addSubtask = () =>
        act(async () => {
            fireEvent.click(screen.getByText('Add subtask'));
        });

    it('adds nothing while the task has no id', async () => {
        mockTasksInStore = [{ ...mockParentTaskInStore, id: undefined }];
        await renderSettled();

        await addSubtask();

        expect(mockCreateTask).not.toHaveBeenCalled();
    });

    it('replaces the task at the start of the store and keeps the rest', async () => {
        mockTasksInStore = [{ ...mockParentTaskInStore }, other];
        await renderSettled();

        await addSubtask();

        expect(mockSetTasks).toHaveBeenLastCalledWith([saved, other]);
    });

    it('replaces only its own task further down the store', async () => {
        mockTasksInStore = [other, { ...mockParentTaskInStore }, another];
        await renderSettled();

        await addSubtask();

        expect(mockSetTasks).toHaveBeenLastCalledWith([other, saved, another]);
    });

    it('leaves the store alone when the task has left it meanwhile', async () => {
        mockCreateTask.mockImplementation(async () => {
            mockTasksInStore = [other];
            return added;
        });
        await renderSettled();

        await addSubtask();

        expect(mockSetTasks).not.toHaveBeenCalled();
    });

    it('stores a reply that carries no subtask list', async () => {
        const bare = { ...mockParentTaskInStore, subtasks: undefined };
        (fetchTaskByUid as jest.Mock).mockImplementation(() =>
            Promise.resolve(bare)
        );
        await renderSettled();

        await addSubtask();

        expect(mockSetTasks).toHaveBeenCalledWith([bare]);
    });

    it('loads the subtasks again if the list is dropped straight after', async () => {
        mockTasksInStore = [{ ...mockParentTaskInStore, subtasks: [] }];
        await renderSettled();
        // Another refresh writes the task without its subtasks over the reply
        mockSetTasks.mockImplementationOnce(() => {
            mockTasksInStore = [{ ...mockParentTaskInStore, subtasks: [] }];
        });

        await addSubtask();

        expect(fetchSubtasks).toHaveBeenCalledWith('task-1');
    });

    it('does not load the subtasks again when the reply has none', async () => {
        mockTasksInStore = [{ ...mockParentTaskInStore, subtasks: [] }];
        (fetchTaskByUid as jest.Mock).mockImplementation(() =>
            Promise.resolve({ ...mockParentTaskInStore, subtasks: [] })
        );
        await renderSettled();

        await addSubtask();

        expect(mockSetTasks).toHaveBeenCalled();
        expect(fetchSubtasks).not.toHaveBeenCalled();
    });

    it('logs why a subtask could not be added', async () => {
        const failure = new Error('down');
        mockCreateTask.mockRejectedValue(failure);
        const log = jest.spyOn(console, 'error').mockImplementation(() => {});
        await renderSettled();

        await addSubtask();

        expect(log).toHaveBeenCalledWith('Error adding subtask:', failure);
        log.mockRestore();
    });
});
