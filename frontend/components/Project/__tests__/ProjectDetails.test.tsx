import React from 'react';
import {
    render,
    screen,
    fireEvent,
    waitFor,
    act,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import ProjectDetails from '../ProjectDetails';
import {
    fetchProjectBySlug,
    updateProject,
} from '../../../utils/projectsService';

jest.mock('react-router-dom', () => ({
    useParams: () => ({ uidSlug: 'project-slug-123' }),
    useNavigate: () => jest.fn(),
    useLocation: () => ({ pathname: '/projects/project-slug-123', state: {} }),
}));

jest.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, optionsOrDefault?: any, maybeOptions?: any) => {
            const options =
                typeof optionsOrDefault === 'object' &&
                optionsOrDefault !== null
                    ? optionsOrDefault
                    : maybeOptions;

            let template = key;
            if (key === 'modals.deleteProject.message') {
                template =
                    'Czy na pewno chcesz usunąć projekt "{{projectName}}"?';
            } else if (typeof optionsOrDefault === 'string') {
                template = optionsOrDefault;
            } else if (options && typeof options.defaultValue === 'string') {
                template = options.defaultValue;
            }

            if (options && typeof options === 'object') {
                return template.replace(/\{\{(\w+)\}\}/g, (_, varName) =>
                    options[varName] !== undefined
                        ? String(options[varName])
                        : `{{${varName}}}`
                );
            }
            return template;
        },
        i18n: { language: 'pl' },
    }),
    initReactI18next: { type: '3rdParty', init: () => {} },
}));

jest.mock('../../../i18n', () => ({
    __esModule: true,
    default: { language: 'pl' },
}));

jest.mock('../../Shared/MarkdownRenderer', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../../Note/NoteModal', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../ProjectModal', () => ({
    __esModule: true,
    default: ({ project }: { project?: { name: string } }) => (
        <div data-testid="project-edit-panel">{project?.name}</div>
    ),
}));

const mockStoreState = {
    areasStore: {
        areas: [],
        hasLoaded: true,
        isLoading: false,
        loadAreas: jest.fn(),
    },
    projectsStore: {
        projects: [],
        setProjects: jest.fn(),
    },
    userSettingsStore: {
        templatesEnabled: false,
    },
    notesStore: {
        notes: [],
        setNotes: jest.fn(),
    },
    tagsStore: {
        tags: [],
        hasLoaded: true,
        isLoading: false,
        loadTags: jest.fn(),
        addNewTags: jest.fn(),
        getTags: jest.fn().mockReturnValue([]),
    },
};

jest.mock('../../../store/useStore', () => ({
    useStore: Object.assign(() => mockStoreState, {
        getState: () => mockStoreState,
    }),
}));

jest.mock('../../Shared/ToastContext', () => ({
    useToast: () => ({
        showSuccessToast: jest.fn(),
        showErrorToast: jest.fn(),
        showUndoToast: jest.fn(),
    }),
}));

jest.mock('../../../utils/projectsService', () => ({
    fetchProjectBySlug: jest.fn(),
    updateProject: jest.fn(),
    deleteProject: jest.fn(),
    fetchProjects: jest.fn().mockResolvedValue([]),
    saveProjectAsTemplate: jest.fn(),
}));

jest.mock('../../../utils/tasksService', () => ({
    fetchTaskOrder: jest.fn().mockResolvedValue([]),
    createTask: jest.fn(),
    deleteTask: jest.fn(),
    saveTaskOrder: jest.fn(),
}));

jest.mock('../../../utils/notesService', () => ({
    updateNote: jest.fn(),
    deleteNote: jest.fn(),
    createNote: jest.fn(),
}));

jest.mock('../../../utils/goalsService', () => ({
    fetchGoals: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../AI/ProjectAIInsights', () => {
    const MockAI = React.forwardRef(() => null);
    MockAI.displayName = 'MockProjectAIInsights';
    return {
        __esModule: true,
        default: MockAI,
    };
});

jest.mock('../ProjectInsightsPanel', () => ({
    __esModule: true,
    default: () => null,
}));

jest.mock('../ProjectOverviewRail', () => ({
    __esModule: true,
    default: ({
        project,
        onUpdate,
    }: {
        project: { area?: { name: string } | null };
        onUpdate: (patch: { area_id: number | null }) => Promise<void>;
    }) => (
        <div>
            <span data-testid="rail-area">{project.area?.name ?? 'none'}</span>
            <button onClick={() => onUpdate({ area_id: null })}>
                Clear area
            </button>
            <button onClick={() => onUpdate({ area_id: 7 })}>Keep area</button>
        </div>
    ),
}));

jest.mock('../Timeline/ProjectTimeline', () => ({
    __esModule: true,
    default: ({ tasks }: { tasks: { uid: string; name: string }[] }) => (
        <ul>
            {tasks.map((task) => (
                <li key={task.uid}>{task.name}</li>
            ))}
        </ul>
    ),
}));

jest.mock('../ProjectTasksSection', () => ({
    __esModule: true,
    default: () => null,
}));

describe('ProjectDetails delete confirmation (#1826)', () => {
    it('interpolates project name in delete confirm dialog and does not display literal placeholder', async () => {
        const testProject = {
            id: 99,
            uid: 'proj-99',
            name: 'Apollo Moon Mission',
            description: '',
            status: 'in_progress',
            tasks: [],
            notes: [],
        };
        (fetchProjectBySlug as jest.Mock).mockResolvedValue(testProject);

        render(<ProjectDetails />);

        await waitFor(() => {
            expect(screen.getByText('Apollo Moon Mission')).toBeInTheDocument();
        });

        fireEvent.click(screen.getByLabelText('More options'));
        fireEvent.click(screen.getByText('Delete'));

        expect(
            screen.getByText(
                'Czy na pewno chcesz usunąć projekt "Apollo Moon Mission"?'
            )
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/\{\{projectName\}\}/)
        ).not.toBeInTheDocument();
    });
});

describe('ProjectDetails edit menu item', () => {
    it('opens the project side panel from the three dot menu', async () => {
        (fetchProjectBySlug as jest.Mock).mockResolvedValue({
            id: 100,
            uid: 'proj-100',
            name: 'Schedule with WBS',
            description: '',
            status: 'in_progress',
            tasks: [],
            notes: [],
        });

        render(<ProjectDetails />);

        await waitFor(() => {
            expect(screen.getByText('Schedule with WBS')).toBeInTheDocument();
        });
        expect(
            screen.queryByTestId('project-edit-panel')
        ).not.toBeInTheDocument();

        fireEvent.click(screen.getByLabelText('More options'));
        fireEvent.click(screen.getByTestId('project-edit'));

        expect(screen.getByTestId('project-edit-panel')).toHaveTextContent(
            'Schedule with WBS'
        );
    });
});

describe('ProjectDetails when the project cannot be loaded (#2022)', () => {
    const failWith = (status: number) => {
        const error = new Error('Request failed');
        (error as any).status = status;
        (fetchProjectBySlug as jest.Mock).mockReset();
        (fetchProjectBySlug as jest.Mock).mockRejectedValue(error);
    };

    it('says you have no access on a 403, and asks once', async () => {
        failWith(403);

        render(<ProjectDetails />);

        expect(
            await screen.findByText("You don't have access to this project")
        ).toBeInTheDocument();
        expect(
            screen.getByText("Ask the project's owner to share it with you.")
        ).toBeInTheDocument();
        expect(screen.getByText('Back to Projects')).toBeInTheDocument();
        expect(
            screen.queryByText('Failed to load project details.')
        ).not.toBeInTheDocument();
        expect(fetchProjectBySlug).toHaveBeenCalledTimes(1);
    });

    it('says the project is gone on a 404', async () => {
        failWith(404);

        render(<ProjectDetails />);

        expect(
            await screen.findByText("This project doesn't exist or was deleted")
        ).toBeInTheDocument();
        expect(fetchProjectBySlug).toHaveBeenCalledTimes(1);
    });

    it('keeps the load failure message for other errors', async () => {
        failWith(500);

        render(<ProjectDetails />);

        expect(
            await screen.findByText('Failed to load project details.')
        ).toBeInTheDocument();
        expect(
            screen.queryByText("You don't have access to this project")
        ).not.toBeInTheDocument();
        expect(fetchProjectBySlug).toHaveBeenCalledTimes(1);
    });
});

describe('ProjectDetails area after a save', () => {
    const projectInArea = {
        id: 101,
        uid: 'proj-101',
        name: 'Garden shed',
        description: '',
        status: 'in_progress',
        tasks: [],
        notes: [],
        area_id: 7,
        area: { id: 7, name: 'Home' },
        Area: { id: 7, name: 'Home' },
    };

    const renderWithArea = async () => {
        (fetchProjectBySlug as jest.Mock).mockResolvedValue(projectInArea);
        render(<ProjectDetails />);
        await waitFor(() => {
            expect(screen.getByTestId('rail-area')).toHaveTextContent('Home');
        });
    };

    it('shows no area once the response says it was cleared', async () => {
        await renderWithArea();
        (updateProject as jest.Mock).mockResolvedValue({
            ...projectInArea,
            area_id: null,
            area: undefined,
            Area: null,
        });

        fireEvent.click(screen.getByText('Clear area'));

        await waitFor(() => {
            expect(screen.getByTestId('rail-area')).toHaveTextContent('none');
        });
    });

    it('shows no area when the cleared response carries both fields as null', async () => {
        await renderWithArea();
        (updateProject as jest.Mock).mockResolvedValue({
            id: projectInArea.id,
            uid: projectInArea.uid,
            name: projectInArea.name,
            area_id: null,
            area: null,
            Area: null,
        });

        fireEvent.click(screen.getByText('Clear area'));

        await waitFor(() => {
            expect(screen.getByTestId('rail-area')).toHaveTextContent('none');
        });
    });

    it('keeps the area when the response does not carry it at all', async () => {
        await renderWithArea();
        (updateProject as jest.Mock).mockResolvedValue({
            id: projectInArea.id,
            uid: projectInArea.uid,
            name: projectInArea.name,
        });

        fireEvent.click(screen.getByText('Keep area'));

        await waitFor(() => {
            expect(updateProject).toHaveBeenCalledWith('proj-101', {
                area_id: 7,
            });
        });
        expect(screen.getByTestId('rail-area')).toHaveTextContent('Home');
    });
});

describe('ProjectDetails timeline after a side panel delete', () => {
    afterEach(() => localStorage.removeItem('project_view'));

    it('drops the deleted task and keeps the rest', async () => {
        localStorage.setItem('project_view', 'timeline');
        (fetchProjectBySlug as jest.Mock).mockResolvedValue({
            id: 99,
            uid: 'proj-99',
            name: 'Apollo',
            status: 'in_progress',
            tasks: [
                { id: 1, uid: 't1', name: 'Fuel the rocket' },
                { id: 2, uid: 't2', name: 'Pack lunch' },
            ],
            notes: [],
        });
        render(<ProjectDetails />);
        await screen.findByText('Fuel the rocket');

        act(() => {
            window.dispatchEvent(
                new CustomEvent('taskPanelDeleted', {
                    detail: { uid: 't1' },
                })
            );
        });

        expect(screen.queryByText('Fuel the rocket')).not.toBeInTheDocument();
        expect(screen.getByText('Pack lunch')).toBeInTheDocument();
    });

    it('stops listening for panel deletes once the page is left', () => {
        const added = jest.spyOn(window, 'addEventListener');
        const removed = jest.spyOn(window, 'removeEventListener');
        const { unmount } = render(<ProjectDetails />);
        const listener = added.mock.calls.find(
            ([type]) => type === 'taskPanelDeleted'
        )?.[1];
        expect(listener).toBeDefined();

        unmount();

        expect(removed).toHaveBeenCalledWith('taskPanelDeleted', listener);
        added.mockRestore();
        removed.mockRestore();
    });
});
