'use strict';

const entitlements = require('../../../services/entitlementsService');
const taskRepository = require('../../tasks/repository');
const {
    serializeTask,
    serializeTasks,
} = require('../../tasks/core/serializers');
const {
    applyViewerProjectAreas,
} = require('../../../services/projectAreaOverrides');
const {
    calculateInitialDueDate,
    applyDueTime,
    applyStart,
    applyReminderAt,
} = require('../../tasks/core/builders');
const { parseEstimatedMinutes } = require('../../tasks/core/parsers');
const {
    handleRecurrenceUpdate,
    skipRecurringOccurrence,
    planOccurrenceAdvance,
    recordOccurrence,
    completeOccurrence,
} = require('../../tasks/operations/recurring');
const { handleCompletionStatus } = require('../../tasks/operations/completion');
const { Op } = require('sequelize');
const { sequelize, Task, Project, Tag, Area } = require('../../../models');
const {
    validateProjectAccess,
    validateParentTaskAccess,
    validateGoalAccess,
    validateDeferUntilAndDueDate,
    validateAreaAccess,
    validateAssignee,
    getRecurringParentEndDate,
} = require('../../tasks/utils/validation');
const { notifyAssignee } = require('../../tasks/operations/assignment');
const {
    placementOf,
    moveSubtasksWithParent,
    hideUnreadableSubtasks,
    nextSubtaskOrder,
} = require('../../tasks/operations/subtasks');
const {
    handleParentChildOnStatusChange,
} = require('../../tasks/operations/parent-child');
const {
    captureOldValues,
    logTaskChanges,
} = require('../../tasks/utils/logging');
const {
    processDueDateForStorage,
    processDeferUntilForStorage,
    getSafeTimezone,
    getTodayBoundsInUTC,
    getStartOfWeekInUTC,
} = require('../../../utils/timezone-utils');
const permissionsService = require('../../../services/permissionsService');
const {
    revokeProjectSharesForItem,
    revokeTaskSharesForMove,
} = require('../../../services/containerShareSync');
const {
    assertOwnerCanFile,
    leaveParentOnProjectMove,
} = require('../../../services/placementGuard');
const { openNewStepsToOwnersAbove } = require('../../../services/stepAccess');
const { resolveTagsForTransaction } = require('./tagResolver');
const relationsService = require('../../tasks/relations/service');
const { deleteTask } = require('../../tasks/operations/deletion');
const { setTagsAndTouch } = require('../../tasks/operations/tags');
const dailyPlanService = require('../../daily-plan/service');
const {
    computeTaskMetrics,
} = require('../../tasks/queries/metrics-computation');
const { filterTasksByParams } = require('../../tasks/queries/query-builders');
const { findCompletions } = require('../../tasks/queries/completions');

const RECURRENCE_TYPES = Object.values(Task.RECURRENCE_TYPE);

const PRIORITY_MAP = {
    none: null,
    low: 0,
    medium: 1,
    high: 2,
};

const RECURRENCE_FIELDS = [
    'recurrence_type',
    'recurrence_interval',
    'recurrence_end_date',
    'recurrence_weekday',
    'recurrence_weekdays',
    'recurrence_month_day',
    'recurrence_week_of_month',
    'completion_based',
];

const recurrenceInputSchemaProperties = {
    recurrence_type: {
        type: 'string',
        enum: RECURRENCE_TYPES,
        description:
            'Recurrence pattern for the task ("none" for a one-off task)',
    },
    recurrence_interval: {
        type: 'number',
        description:
            'Repeat every N days/weeks/months/years, depending on recurrence_type (default 1)',
    },
    recurrence_weekday: {
        type: 'number',
        description:
            'Weekday for "weekly" (single day) or "monthly_weekday" recurrence, 0=Sunday..6=Saturday',
    },
    recurrence_weekdays: {
        type: 'array',
        items: { type: 'number' },
        description:
            'Multiple weekdays for "weekly" recurrence (0=Sunday..6=Saturday); alternative to recurrence_weekday',
    },
    recurrence_month_day: {
        type: 'number',
        description:
            'Day of month for "monthly" recurrence (1-31, or -1 for the last day of the month)',
    },
    recurrence_week_of_month: {
        type: 'number',
        description:
            'Week of month for "monthly_weekday" recurrence (1-5, or -1 for the last)',
    },
    recurrence_end_date: {
        type: 'string',
        description:
            'Optional last day of the recurrence, included (ISO 8601 format); omit for indefinite recurrence',
    },
    completion_based: {
        type: 'boolean',
        description:
            'If true, the next occurrence is scheduled from the completion date instead of the fixed schedule',
    },
};

// Where a task sits. project_uid is the REST spelling of project_id; both
// take an ID or a UID, as the web does.
const placementInputSchemaProperties = {
    project_uid: {
        type: 'string',
        description:
            'Project UID to assign task to (alternative to project_id)',
    },
    parent_task_id: {
        type: ['number', 'string'],
        description:
            'ID of the task this one is a subtask of (null to make it top-level)',
    },
    goal_id: {
        type: ['number', 'string'],
        description: 'Goal ID or UID to link the task to (null to unlink)',
    },
};

// The area set directly on a task (tasks in a project get theirs from it).
const AREA_INCLUDE = {
    model: Area,
    attributes: ['id', 'name', 'uid', 'color'],
    required: false,
};

async function findTaskByIdentifier(identifier) {
    const isNumeric = !isNaN(identifier);

    const includeOptions = [
        { model: Project, as: 'Project' },
        AREA_INCLUDE,
        { model: Tag, as: 'Tags' },
        {
            model: Task,
            as: 'Subtasks',
            required: false,
            include: [
                {
                    model: Tag,
                    as: 'Tags',
                    through: { attributes: [] },
                },
            ],
            separate: true,
            order: [
                ['order', 'ASC NULLS FIRST'],
                ['created_at', 'ASC'],
            ],
        },
    ];

    if (isNumeric) {
        return await taskRepository.findById(parseInt(identifier), {
            include: includeOptions,
        });
    } else {
        return await taskRepository.findByUid(identifier, {
            include: includeOptions,
        });
    }
}

// The same tasks the Today page and the Upcoming view show, as ids.
async function scheduledTaskIds(type, userId, timezone) {
    if (type === 'today') {
        const metrics = await computeTaskMetrics(userId, timezone);
        return [
            ...metrics.tasks_in_progress,
            ...metrics.today_plan_tasks,
            ...metrics.tasks_due_today,
            ...metrics.tasks_overdue,
        ].map((task) => task.id);
    }
    const tasks = await filterTasksByParams({ type }, userId, timezone);
    return tasks.map((task) => task.id);
}

function registerTaskTools(server, context, tools) {
    // 1. list_tasks - List tasks with filtering
    tools.push({
        name: 'list_tasks',
        description: 'List tasks from tududi with optional filtering',
        inputSchema: {
            type: 'object',
            properties: {
                type: {
                    type: 'string',
                    enum: ['today', 'upcoming', 'completed', 'archived', 'all'],
                    description:
                        'Filter tasks by type. today: what the Today page shows (in progress, planned for today, due today, overdue). upcoming: tasks due or deferred in the next 7 days.',
                },
                status: {
                    type: 'string',
                    enum: [
                        'not_started',
                        'pending',
                        'in_progress',
                        'done',
                        'completed',
                        'archived',
                        'waiting',
                        'cancelled',
                        'planned',
                    ],
                    description: 'Filter by status',
                },
                project_id: {
                    type: 'number',
                    description: 'Filter by project ID',
                },
                blocked: {
                    type: 'boolean',
                    description:
                        'true: only tasks with an open blocker. false: only tasks without one. Omit for all tasks.',
                },
                limit: {
                    type: 'number',
                    description: 'Maximum number of tasks to return',
                    default: 50,
                },
            },
        },
        handler: async (params) => {
            const whereClause =
                await permissionsService.ownershipOrPermissionWhere(
                    'task',
                    context.userId
                );
            const limit = params.limit || 50;

            if (params.status) {
                const statusMap = {
                    not_started: 0,
                    pending: 0,
                    in_progress: 1,
                    done: 2,
                    completed: 2,
                    archived: 3,
                    waiting: 4,
                    cancelled: 5,
                    planned: 6,
                };
                whereClause.status = statusMap[params.status];
            }

            if (params.project_id) {
                whereClause.project_id = params.project_id;
            }

            if (typeof params.blocked === 'boolean') {
                whereClause[Op.and] = [
                    ...(Array.isArray(whereClause[Op.and])
                        ? whereClause[Op.and]
                        : []),
                    relationsService.blockedCondition(params.blocked),
                ];
            }

            if (params.type === 'completed') {
                whereClause.status = 2;
            } else if (params.type === 'archived') {
                whereClause.status = 3;
            }

            const scheduled =
                params.type === 'today' || params.type === 'upcoming';
            if (scheduled) {
                const ids = await scheduledTaskIds(
                    params.type,
                    context.userId,
                    context.user.timezone
                );
                whereClause.id = { [Op.in]: [...new Set(ids)] };
                if (!params.status) {
                    whereClause.status = {
                        [Op.notIn]: [
                            Task.STATUS.DONE,
                            Task.STATUS.ARCHIVED,
                            Task.STATUS.CANCELLED,
                        ],
                    };
                }
            }

            const tasks = await taskRepository.findAll(whereClause, {
                include: [
                    { model: Project, as: 'Project' },
                    AREA_INCLUDE,
                    { model: Tag, as: 'Tags' },
                ],
                limit: limit,
                order: scheduled
                    ? [
                          ['due_date', 'ASC NULLS LAST'],
                          ['created_at', 'DESC'],
                      ]
                    : [['created_at', 'DESC']],
            });

            const serializedTasks = await serializeTasks(
                tasks,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            // A shared project shows in the area the caller placed it in,
            // as in the REST API.
            await applyViewerProjectAreas(serializedTasks, context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                count: serializedTasks.length,
                                tasks: serializedTasks,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 2. get_task - Get single task by ID or UID
    tools.push({
        name: 'get_task',
        description: 'Get a specific task by ID or UID with full details',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID (number) or UID (string)',
                },
            },
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);

            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }

            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                task.uid
            );
            if (access === permissionsService.ACCESS.NONE) {
                throw new Error(`Task not found: ${params.id}`);
            }

            await hideUnreadableSubtasks(context.userId, [task]);

            const serialized = await serializeTask(
                task,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(serialized, null, 2),
                    },
                ],
            };
        },
    });

    // 3. create_task - Create new task
    tools.push({
        name: 'create_task',
        description: 'Create a new task in tududi',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Task name (required)',
                },
                description: {
                    type: 'string',
                    description: 'Task note (alias of note)',
                },
                note: {
                    type: 'string',
                    description: 'Task note',
                },
                priority: {
                    type: 'string',
                    enum: ['none', 'low', 'medium', 'high'],
                    description: 'Task priority',
                },
                estimated_minutes: {
                    type: 'number',
                    description:
                        'Estimated duration in minutes (whole number between 5 and 720)',
                },
                due_date: {
                    type: 'string',
                    description:
                        "Due date (YYYY-MM-DD). Treated as the whole day in the user's timezone, matching the web UI.",
                },
                due_time: {
                    type: 'string',
                    description:
                        "Optional time of day (HH:mm, 24-hour) in the user's timezone, applied to due_date. Requires due_date. Omit for a whole-day due date.",
                },
                start_date: {
                    type: 'string',
                    description:
                        "Start date (YYYY-MM-DD) in the user's timezone: when work on the task begins.",
                },
                start_time: {
                    type: 'string',
                    description:
                        "Optional start time (HH:mm, 24-hour) in the user's timezone. Requires start_date. Omit for a whole-day start.",
                },
                reminder_at: {
                    type: 'string',
                    description:
                        'Optional ISO 8601 date-time to send a reminder notification at.',
                },
                defer_until: {
                    type: 'string',
                    description:
                        'Defer until date/time (ISO 8601 format) - task is hidden from view until this point',
                },
                project_id: {
                    type: 'number',
                    description: 'Project ID to assign task to',
                },
                area_id: {
                    type: 'number',
                    description: 'Area ID to assign task to directly',
                },
                ...placementInputSchemaProperties,
                area_uid: {
                    type: 'string',
                    description:
                        'Area UID to assign task to directly (alternative to area_id)',
                },
                assigned_to: {
                    type: 'string',
                    description:
                        'Person UID to assign the task to (see list_people)',
                },
                tags: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Array of tag names',
                },
                ...recurrenceInputSchemaProperties,
            },
            required: ['name'],
        },
        handler: async (params) => {
            if (typeof params.name !== 'string' || !params.name.trim()) {
                throw new Error('Task name is required');
            }

            // Validate project access before creating task
            const resolvedProjectId = await validateProjectAccess(
                params.project_uid || params.project_id,
                context.userId
            );
            const resolvedParentId = await validateParentTaskAccess(
                params.parent_task_id,
                context.userId
            );
            const resolvedGoalId = await validateGoalAccess(
                params.goal_id,
                context.userId
            );
            const resolvedAreaId = await validateAreaAccess(
                params.area_uid || params.area_id,
                context.userId
            );
            const assignedTo = await validateAssignee(
                params.assigned_to,
                context.userId,
                { projectId: resolvedProjectId }
            );

            const recurrenceType = params.recurrence_type || 'none';
            let dueDateInput = params.due_date || null;
            if (recurrenceType !== 'none' && !dueDateInput) {
                // Calculate the first occurrence based on the recurrence pattern,
                // matching the behavior of POST /api/task
                dueDateInput = calculateInitialDueDate(
                    {
                        recurrence_type: recurrenceType,
                        recurrence_month_day: params.recurrence_month_day,
                        recurrence_weekday: params.recurrence_weekday,
                        recurrence_weekdays: params.recurrence_weekdays,
                    },
                    context.user.timezone
                );
            }
            // Normalize to end-of-day in the user's timezone, matching
            // POST /api/task, so a date-only due_date doesn't shift to the
            // previous day for users behind UTC.
            const dueAttrs = {
                due_date: processDueDateForStorage(
                    dueDateInput,
                    context.user.timezone
                ),
            };
            applyDueTime(
                dueAttrs,
                { due_date: dueDateInput, due_time: params.due_time },
                context.user.timezone
            );
            const dueDate = dueAttrs.due_date;
            const deferUntil = processDeferUntilForStorage(
                params.defer_until,
                context.user.timezone
            );

            validateDeferUntilAndDueDate(deferUntil, dueDate);

            const reminderAttrs = {};
            applyReminderAt(reminderAttrs, params);

            const startAttrs = {};
            applyStart(startAttrs, params, context.user.timezone);

            const taskData = {
                ...reminderAttrs,
                user_id: context.userId,
                name: params.name.trim(),
                note: params.note ?? params.description ?? '',
                priority: Object.hasOwn(PRIORITY_MAP, params.priority)
                    ? PRIORITY_MAP[params.priority]
                    : 1,
                status: 0, // pending
                due_date: dueDate,
                due_has_time: dueAttrs.due_has_time ?? false,
                defer_until: deferUntil,
                ...startAttrs,
                project_id: resolvedProjectId,
                parent_task_id: resolvedParentId,
                goal_id: resolvedGoalId,
                area_id: resolvedAreaId,
                assigned_to: assignedTo,
                recurrence_type: recurrenceType,
                recurrence_interval: params.recurrence_interval ?? null,
                recurrence_end_date: params.recurrence_end_date || null,
                recurrence_weekday:
                    params.recurrence_weekday !== undefined
                        ? params.recurrence_weekday
                        : null,
                recurrence_weekdays:
                    params.recurrence_weekdays !== undefined
                        ? params.recurrence_weekdays
                        : null,
                recurrence_month_day:
                    params.recurrence_month_day !== undefined
                        ? params.recurrence_month_day
                        : null,
                recurrence_week_of_month:
                    params.recurrence_week_of_month !== undefined
                        ? params.recurrence_week_of_month
                        : null,
                completion_based: params.completion_based || false,
            };

            if (resolvedParentId) {
                taskData.order = await nextSubtaskOrder(resolvedParentId);
            }

            if (params.estimated_minutes !== undefined) {
                taskData.estimated_minutes = parseEstimatedMinutes(
                    params.estimated_minutes
                );
            }

            await entitlements.assertCanCreate(context.userId, 'task');
            const task = await sequelize.transaction(async (transaction) => {
                const task = await taskRepository.create(taskData, {
                    transaction,
                });

                const tagInstances = await resolveTagsForTransaction(
                    params.tags,
                    context.userId,
                    transaction
                );
                if (tagInstances !== undefined) {
                    await task.setTags(tagInstances, { transaction });
                }

                return task;
            });
            await openNewStepsToOwnersAbove(
                resolvedParentId,
                [task],
                context.userId
            );

            const reloadedTask = await taskRepository.findByIdAndUser(
                task.id,
                context.userId,
                {
                    include: [
                        { model: Project, as: 'Project' },
                        AREA_INCLUDE,
                        { model: Tag, as: 'Tags' },
                    ],
                }
            );

            await notifyAssignee(reloadedTask, null, context.userId);

            const serialized = await serializeTask(
                reloadedTask,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message: 'Task created successfully',
                                task: serialized,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 4. update_task - Update existing task
    const updateTaskProperties = {
        id: {
            type: ['number', 'string'],
            description: 'Task ID or UID',
        },
        name: { type: 'string', description: 'New task name' },
        description: {
            type: 'string',
            description: 'New note (alias of note)',
        },
        note: { type: 'string', description: 'New note' },
        priority: {
            type: 'string',
            enum: ['none', 'low', 'medium', 'high'],
        },
        status: {
            type: 'string',
            enum: [
                'not_started',
                'pending',
                'in_progress',
                'done',
                'completed',
                'archived',
                'waiting',
                'cancelled',
                'planned',
            ],
        },
        estimated_minutes: {
            type: 'number',
            description:
                'Estimated duration in minutes (whole number between 5 and 720; pass null to clear)',
        },
        due_date: {
            type: 'string',
            description:
                "New due date (YYYY-MM-DD). Treated as the whole day in the user's timezone, matching the web UI.",
        },
        due_time: {
            type: 'string',
            description:
                "Time of day (HH:mm, 24-hour) in the user's timezone to apply to the due date. Set null to clear the time and keep the whole day.",
        },
        start_date: {
            type: ['string', 'null'],
            description:
                "New start date (YYYY-MM-DD) in the user's timezone. Pass null to clear it.",
        },
        start_time: {
            type: ['string', 'null'],
            description:
                "Start time (HH:mm, 24-hour) in the user's timezone. Set null to keep a whole-day start.",
        },
        reminder_at: {
            type: 'string',
            description:
                'ISO 8601 date-time to send a reminder notification at. Set null to remove.',
        },
        defer_until: {
            type: 'string',
            description:
                'Defer until date/time (ISO 8601 format) - task is hidden from view until this point; pass null or an empty string to clear it',
        },
        project_id: {
            type: 'number',
            description:
                'Project ID to assign task to (use null to remove project)',
        },
        ...placementInputSchemaProperties,
        area_id: {
            type: 'number',
            description:
                'Area ID to assign task to directly (use null to remove area)',
        },
        area_uid: {
            type: 'string',
            description:
                'Area UID to assign task to directly (alternative to area_id)',
        },
        assigned_to: {
            type: ['string', 'null'],
            description:
                'Person UID to assign the task to (see list_people), or null to unassign',
        },
        today: {
            type: 'boolean',
            description:
                "true adds the task to today's plan, false takes it off",
        },
        tags: {
            type: 'array',
            items: { type: 'string' },
            description:
                'Array of tag names to assign (replaces existing tags)',
        },
        ...recurrenceInputSchemaProperties,
    };

    tools.push({
        name: 'update_task',
        description: 'Update an existing task',
        inputSchema: {
            type: 'object',
            properties: updateTaskProperties,
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);

            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }

            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                task.uid
            );
            const canWrite =
                task.user_id === context.userId ||
                access === permissionsService.ACCESS.RW ||
                access === permissionsService.ACCESS.ADMIN;
            if (!canWrite) {
                throw new Error('Access denied');
            }

            const oldValues = captureOldValues(task);
            const oldPosition = {
                project_id: task.project_id,
                goal_id: task.goal_id,
                parent_task_id: task.parent_task_id,
            };
            const previousAssignedTo = task.assigned_to;
            const updates = {};
            if (params.name !== undefined) {
                if (typeof params.name !== 'string' || !params.name.trim()) {
                    throw new Error('Task name is required');
                }
                updates.name = params.name.trim();
            }
            const incomingNote = params.note ?? params.description;
            if (incomingNote !== undefined) updates.note = incomingNote;
            if (params.priority) {
                updates.priority = PRIORITY_MAP[params.priority];
            }
            if (params.estimated_minutes !== undefined) {
                updates.estimated_minutes = parseEstimatedMinutes(
                    params.estimated_minutes
                );
            }
            if (params.status) {
                const statusMap = {
                    not_started: 0,
                    pending: 0,
                    in_progress: 1,
                    done: 2,
                    completed: 2,
                    archived: 3,
                    waiting: 4,
                    cancelled: 5,
                    planned: 6,
                };
                updates.status = statusMap[params.status];
                await handleCompletionStatus(updates, updates.status, task);
            }
            if (params.due_date !== undefined) {
                // Normalize to end-of-day in the user's timezone, matching
                // PATCH /api/task/:uid, so a date-only due_date doesn't
                // shift to the previous day for users behind UTC.
                const effectiveRecurrenceType =
                    params.recurrence_type !== undefined
                        ? params.recurrence_type
                        : task.recurrence_type;
                const clearsDueDate =
                    params.due_date === null || params.due_date === '';
                const dueDateInput =
                    clearsDueDate &&
                    effectiveRecurrenceType &&
                    effectiveRecurrenceType !== 'none'
                        ? // A recurring task always has a due date: clearing
                          // it picks the first occurrence, as PATCH /api/task/:uid
                          calculateInitialDueDate(
                              {
                                  recurrence_type: effectiveRecurrenceType,
                                  recurrence_month_day:
                                      params.recurrence_month_day !== undefined
                                          ? params.recurrence_month_day
                                          : task.recurrence_month_day,
                                  recurrence_weekday:
                                      params.recurrence_weekday !== undefined
                                          ? params.recurrence_weekday
                                          : task.recurrence_weekday,
                                  recurrence_weekdays:
                                      params.recurrence_weekdays !== undefined
                                          ? params.recurrence_weekdays
                                          : task.recurrence_weekdays,
                              },
                              context.user.timezone
                          )
                        : params.due_date;
                updates.due_date = processDueDateForStorage(
                    dueDateInput,
                    context.user.timezone
                );
            }
            applyDueTime(updates, params, context.user.timezone, task.due_date);
            applyStart(updates, params, context.user.timezone, task.start_date);
            applyReminderAt(updates, params);
            if (params.defer_until !== undefined) {
                updates.defer_until = processDeferUntilForStorage(
                    params.defer_until,
                    context.user.timezone
                );
            }
            const projectIdentifier =
                params.project_uid !== undefined
                    ? params.project_uid
                    : params.project_id;
            if (projectIdentifier !== undefined) {
                updates.project_id = await validateProjectAccess(
                    projectIdentifier,
                    context.userId
                );
            }
            if (params.parent_task_id !== undefined) {
                const parentId = await validateParentTaskAccess(
                    params.parent_task_id,
                    context.userId,
                    task.id
                );
                if (parentId !== null && Number(parentId) === task.id) {
                    throw new Error('A task cannot be its own parent');
                }
                updates.parent_task_id = parentId;
            }
            if (params.goal_id !== undefined) {
                updates.goal_id = await validateGoalAccess(
                    params.goal_id,
                    context.userId
                );
            }
            const areaIdentifier =
                params.area_uid !== undefined
                    ? params.area_uid
                    : params.area_id;
            if (areaIdentifier !== undefined) {
                updates.area_id = await validateAreaAccess(
                    areaIdentifier,
                    context.userId
                );
            }
            await assertOwnerCanFile(task, context.userId, updates);
            await leaveParentOnProjectMove(task, updates);
            if (params.assigned_to !== undefined) {
                updates.assigned_to = await validateAssignee(
                    params.assigned_to,
                    context.userId,
                    {
                        projectId:
                            updates.project_id !== undefined
                                ? updates.project_id
                                : task.project_id,
                        currentAssignedTo: task.assigned_to,
                    }
                );
            }

            if (params.recurrence_type !== undefined)
                updates.recurrence_type = params.recurrence_type;
            if (params.recurrence_interval !== undefined)
                updates.recurrence_interval = params.recurrence_interval;
            if (params.recurrence_end_date !== undefined)
                updates.recurrence_end_date = params.recurrence_end_date;
            if (params.recurrence_weekday !== undefined)
                updates.recurrence_weekday = params.recurrence_weekday;
            if (params.recurrence_weekdays !== undefined)
                updates.recurrence_weekdays = params.recurrence_weekdays;
            if (params.recurrence_month_day !== undefined)
                updates.recurrence_month_day = params.recurrence_month_day;
            if (params.recurrence_week_of_month !== undefined)
                updates.recurrence_week_of_month =
                    params.recurrence_week_of_month;
            if (params.completion_based !== undefined)
                updates.completion_based = params.completion_based;

            const isAddingRecurrence =
                params.recurrence_type !== undefined &&
                params.recurrence_type !== 'none' &&
                (task.recurrence_type === 'none' || !task.recurrence_type);

            if (
                updates.due_date === undefined &&
                isAddingRecurrence &&
                (!task.due_date || task.due_date === '')
            ) {
                // Calculate the first occurrence based on the recurrence pattern,
                // matching the behavior of PATCH /api/task/:uid
                const dueDateString = calculateInitialDueDate(
                    {
                        recurrence_type: updates.recurrence_type,
                        recurrence_month_day:
                            updates.recurrence_month_day !== undefined
                                ? updates.recurrence_month_day
                                : task.recurrence_month_day,
                        recurrence_weekday:
                            updates.recurrence_weekday !== undefined
                                ? updates.recurrence_weekday
                                : task.recurrence_weekday,
                        recurrence_weekdays:
                            updates.recurrence_weekdays !== undefined
                                ? updates.recurrence_weekdays
                                : task.recurrence_weekdays,
                    },
                    context.user.timezone
                );
                updates.due_date = processDueDateForStorage(
                    dueDateString,
                    context.user.timezone
                );
            }

            if (
                updates.due_date !== undefined ||
                updates.defer_until !== undefined
            ) {
                const finalDueDate =
                    updates.due_date !== undefined
                        ? updates.due_date
                        : task.due_date;
                const finalDeferUntil =
                    updates.defer_until !== undefined
                        ? updates.defer_until
                        : task.defer_until;
                const recurringParentEndDate = await getRecurringParentEndDate(
                    task.recurring_parent_id,
                    context.userId
                );
                validateDeferUntilAndDueDate(
                    finalDeferUntil,
                    finalDueDate,
                    recurringParentEndDate,
                    context.user.timezone
                );
            }

            // Detect recurrence/template changes before applying the update so
            // future recurring instances get regenerated, matching PATCH /api/task/:uid
            await handleRecurrenceUpdate(task, RECURRENCE_FIELDS, params);

            // History records the status asked for, before a recurring task
            // is moved back to not started, same as PATCH /api/task/:uid
            const requestedStatus = updates.status;

            // recurring tasks advance in place, same as PATCH /api/task/:uid
            const recurringOccurrence =
                updates.status === Task.STATUS.DONE
                    ? planOccurrenceAdvance(task, {
                          overrides: updates,
                          timezone: context.user.timezone,
                      })
                    : null;
            if (recurringOccurrence?.hasNext) {
                updates.status = Task.STATUS.NOT_STARTED;
                updates.completed_at = null;
                updates.due_date = recurringOccurrence.nextDueDate;
            }

            // An example from the welcome screen becomes the user's own task
            // the first time anything changes, same as PATCH /api/task/:uid
            if (task.example_of) updates.example_of = null;

            let tagInstances;
            const placementBefore = placementOf(task);
            await sequelize.transaction(async (transaction) => {
                await task.update(updates, { transaction });
                await moveSubtasksWithParent(
                    task,
                    placementBefore,
                    context.userId,
                    { transaction, oldParentId: oldPosition.parent_task_id }
                );

                // Tags belong to the task's owner, whoever saves it.
                tagInstances = await resolveTagsForTransaction(
                    params.tags,
                    task.user_id,
                    transaction
                );
                if (tagInstances !== undefined) {
                    await setTagsAndTouch(task, tagInstances, { transaction });
                }
            });

            // Subtasks follow the parent's status, same as PATCH /api/task/:uid
            if (updates.status !== undefined) {
                await handleParentChildOnStatusChange(
                    task,
                    oldValues.status,
                    updates.status,
                    context.userId
                );
            }

            // Moving the task out of a shared project takes away the access
            // that project's (or its area's or goal's) collaborators had to
            // it and its subtasks, same as PATCH /api/task/:uid
            if (
                updates.project_id !== undefined &&
                oldValues.project_id &&
                updates.project_id !== oldValues.project_id
            ) {
                await revokeProjectSharesForItem(
                    'task',
                    task.id,
                    oldValues.project_id
                );
            }
            // Same for a move to another goal or under another parent task.
            if (
                (updates.goal_id !== undefined &&
                    updates.goal_id !== oldPosition.goal_id) ||
                (updates.parent_task_id !== undefined &&
                    updates.parent_task_id !== oldPosition.parent_task_id)
            ) {
                await revokeTaskSharesForMove(task.id, oldPosition);
            }

            if (recurringOccurrence) {
                await recordOccurrence(
                    task,
                    recurringOccurrence,
                    context.userId
                );
            }

            await logTaskChanges(
                task,
                oldValues,
                {
                    ...updates,
                    status: requestedStatus,
                    // the date strings as sent, as PATCH logs its request body
                    due_date: params.due_date,
                    defer_until: params.defer_until,
                },
                tagInstances,
                context.userId,
                'mcp'
            );
            if (typeof params.today === 'boolean') {
                await dailyPlanService.setTaskOnToday(
                    context.user,
                    task.uid,
                    params.today
                );
            }

            const reloadedTask = await taskRepository.findById(task.id, {
                include: [
                    { model: Project, as: 'Project' },
                    AREA_INCLUDE,
                    { model: Tag, as: 'Tags' },
                ],
            });

            await notifyAssignee(
                reloadedTask,
                previousAssignedTo,
                context.userId
            );

            const serialized = await serializeTask(
                reloadedTask,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message: recurringOccurrence?.hasNext
                                    ? `Occurrence completed, next due ${serialized.due_date}`
                                    : 'Task updated successfully',
                                ...(recurringOccurrence?.hasNext
                                    ? { next_due_date: serialized.due_date }
                                    : {}),
                                task: serialized,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 5. complete_task - Toggle task completion
    tools.push({
        name: 'complete_task',
        description: 'Mark a task as completed or reopen it',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID',
                },
            },
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);

            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }

            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                task.uid
            );
            const canWrite =
                task.user_id === context.userId ||
                access === permissionsService.ACCESS.RW ||
                access === permissionsService.ACCESS.ADMIN;
            if (!canWrite) {
                throw new Error('Access denied');
            }

            const oldValues = captureOldValues(task);
            const newStatus = task.status === 2 ? 0 : 2;
            // Completing a blocked task is allowed; the caller is told.
            const openBlockers =
                newStatus === 2
                    ? await relationsService.getOpenBlockers(
                          task,
                          context.userId
                      )
                    : [];
            // recurring tasks advance in place, same as PATCH /api/task/:uid
            const recurringOccurrence =
                newStatus === 2
                    ? await completeOccurrence(task, {
                          timezone: context.user.timezone,
                          userId: context.userId,
                      })
                    : null;

            // Completing or reopening an example makes it the user's own task,
            // same as PATCH /api/task/:uid
            const clearExample = task.example_of ? { example_of: null } : {};

            if (!recurringOccurrence) {
                await task.update({
                    status: newStatus,
                    completed_at: newStatus === 2 ? new Date() : null,
                    ...clearExample,
                });
            } else if (task.example_of) {
                await task.update(clearExample);
            }

            // Subtasks follow the parent's status and the change goes into
            // the task's history, same as PATCH /api/task/:uid
            await handleParentChildOnStatusChange(
                task,
                oldValues.status,
                task.status,
                context.userId
            );
            await logTaskChanges(
                task,
                oldValues,
                { status: newStatus },
                null,
                context.userId,
                'mcp'
            );

            const reloadedTask = await taskRepository.findById(task.id, {
                include: [
                    { model: Project, as: 'Project' },
                    AREA_INCLUDE,
                    { model: Tag, as: 'Tags' },
                ],
            });

            const serialized = await serializeTask(
                reloadedTask,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message:
                                    newStatus === 2
                                        ? recurringOccurrence?.hasNext
                                            ? `Occurrence completed, next due ${serialized.due_date}`
                                            : 'Task completed'
                                        : 'Task reopened',
                                ...(recurringOccurrence?.hasNext
                                    ? { next_due_date: serialized.due_date }
                                    : {}),
                                ...(openBlockers.length > 0
                                    ? {
                                          warning: `Completed while blocked by ${openBlockers.length} open task(s)`,
                                          open_blockers: openBlockers,
                                      }
                                    : {}),
                                task: serialized,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 6. skip_task_occurrence - Skip one occurrence of a recurring task
    tools.push({
        name: 'skip_task_occurrence',
        description:
            'Skip the current occurrence of a recurring task: move it to its next due date without counting it as completed',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID',
                },
            },
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);

            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }

            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                task.uid
            );
            const canWrite =
                task.user_id === context.userId ||
                access === permissionsService.ACCESS.RW ||
                access === permissionsService.ACCESS.ADMIN;
            if (!canWrite) {
                throw new Error('Access denied');
            }

            const result = await skipRecurringOccurrence(
                task,
                context.userId,
                context.user.timezone
            );
            if (result.error) {
                throw new Error(result.error);
            }

            const reloadedTask = await taskRepository.findById(task.id, {
                include: [
                    { model: Project, as: 'Project' },
                    AREA_INCLUDE,
                    { model: Tag, as: 'Tags' },
                ],
            });

            const serialized = await serializeTask(
                reloadedTask,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message: 'Occurrence skipped',
                                skipped_due_date:
                                    result.originalDueDate.toISOString(),
                                next_due_date: result.nextDueDate.toISOString(),
                                task: serialized,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 7. delete_task - Delete task (owner only)
    tools.push({
        name: 'delete_task',
        description: 'Permanently delete a task',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID',
                },
            },
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);

            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }

            if (task.user_id !== context.userId) {
                throw new Error('Access denied');
            }

            await deleteTask(task);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message: 'Task deleted successfully',
                                task_id: params.id,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 8. add_subtask - Add subtask to parent
    tools.push({
        name: 'add_subtask',
        description: 'Add a subtask to an existing task',
        inputSchema: {
            type: 'object',
            properties: {
                parent_id: {
                    type: ['number', 'string'],
                    description: 'Parent task ID or UID',
                },
                name: {
                    type: 'string',
                    description: 'Subtask name',
                },
                priority: {
                    type: 'string',
                    enum: ['none', 'low', 'medium', 'high'],
                },
                due_date: {
                    type: 'string',
                    description:
                        "Due date (YYYY-MM-DD). Treated as the whole day in the user's timezone, matching the web UI.",
                },
            },
            required: ['parent_id', 'name'],
        },
        handler: async (params) => {
            const parentTask = await findTaskByIdentifier(params.parent_id);

            if (!parentTask) {
                throw new Error(`Parent task not found: ${params.parent_id}`);
            }

            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                parentTask.uid
            );
            const canWrite =
                parentTask.user_id === context.userId ||
                access === permissionsService.ACCESS.RW ||
                access === permissionsService.ACCESS.ADMIN;
            if (!canWrite) {
                throw new Error('Access denied');
            }

            const subtaskData = {
                user_id: context.userId,
                name: params.name,
                parent_task_id: parentTask.id,
                priority: Object.hasOwn(PRIORITY_MAP, params.priority)
                    ? PRIORITY_MAP[params.priority]
                    : 1,
                status: 0,
                due_date: processDueDateForStorage(
                    params.due_date,
                    context.user.timezone
                ),
                order: await nextSubtaskOrder(parentTask.id),
                ...placementOf(parentTask),
            };

            await entitlements.assertCanCreate(context.userId, 'task');
            const subtask = await taskRepository.create(subtaskData);
            await openNewStepsToOwnersAbove(
                parentTask.id,
                [subtask],
                context.userId
            );

            // Adding a subtask edits the parent, so an example parent becomes
            // the user's own task, same as PATCH /api/task/:uid with subtasks
            if (parentTask.example_of) {
                await parentTask.update({ example_of: null });
            }

            const reloadedSubtask = await taskRepository.findByIdAndUser(
                subtask.id,
                context.userId,
                {
                    include: [
                        { model: Project, as: 'Project' },
                        AREA_INCLUDE,
                        { model: Tag, as: 'Tags' },
                    ],
                }
            );

            const serialized = await serializeTask(
                reloadedSubtask,
                context.user.timezone,
                { preserveOriginalName: true }
            );
            await applyViewerProjectAreas([serialized], context.userId);

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                message: 'Subtask created successfully',
                                subtask: serialized,
                            },
                            null,
                            2
                        ),
                    },
                ],
            };
        },
    });

    // 7b. Task relations (blocks, related_to, duplicates)
    const loadWritableTask = async (identifier, label) => {
        const found = await findTaskByIdentifier(identifier);
        if (!found) {
            throw new Error(`${label} not found: ${identifier}`);
        }
        const access = await permissionsService.getAccess(
            context.userId,
            'task',
            found.uid
        );
        const canWrite =
            found.user_id === context.userId ||
            access === permissionsService.ACCESS.RW ||
            access === permissionsService.ACCESS.ADMIN;
        if (!canWrite) {
            throw new Error('Access denied');
        }
        return found;
    };

    const jsonResult = (payload) => ({
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    });

    tools.push({
        name: 'create_task_relation',
        description:
            'Link two tasks. type is from the point of view of the task in id: "blocks" (id blocks target), "blocked_by" (id is blocked by target), "related_to", "duplicates", or "duplicated_by". Circular blocking chains are refused.',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID to add the relation to',
                },
                target_id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID of the other task',
                },
                type: {
                    type: 'string',
                    enum: relationsService.INPUT_TYPES,
                },
            },
            required: ['id', 'target_id', 'type'],
        },
        handler: async (params) => {
            const task = await loadWritableTask(params.id, 'Task');
            const target = await findTaskByIdentifier(params.target_id);
            if (!target) {
                throw new Error(`Task not found: ${params.target_id}`);
            }
            try {
                const relation = await relationsService.createRelation({
                    task,
                    targetUid: target.uid,
                    type: params.type,
                    userId: context.userId,
                });
                return jsonResult({
                    message: 'Relation created',
                    relation,
                });
            } catch (error) {
                if (error instanceof relationsService.RelationError) {
                    throw new Error(error.message);
                }
                throw error;
            }
        },
    });

    tools.push({
        name: 'list_task_relations',
        description:
            'List the tasks linked to a task (blocks, blocked_by, related_to, duplicates, duplicated_by)',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID',
                },
            },
            required: ['id'],
        },
        handler: async (params) => {
            const task = await findTaskByIdentifier(params.id);
            if (!task) {
                throw new Error(`Task not found: ${params.id}`);
            }
            const access = await permissionsService.getAccess(
                context.userId,
                'task',
                task.uid
            );
            if (task.user_id !== context.userId && access === 'none') {
                throw new Error('Access denied');
            }
            const relations = await relationsService.listRelations(
                task,
                context.userId
            );
            return jsonResult({ count: relations.length, relations });
        },
    });

    tools.push({
        name: 'remove_task_relation',
        description:
            'Remove a relation from a task, using the relation uid from list_task_relations',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: ['number', 'string'],
                    description: 'Task ID or UID',
                },
                relation_uid: {
                    type: 'string',
                    description: 'Relation UID',
                },
            },
            required: ['id', 'relation_uid'],
        },
        handler: async (params) => {
            const task = await loadWritableTask(params.id, 'Task');
            try {
                await relationsService.deleteRelation({
                    task,
                    relationUid: params.relation_uid,
                    userId: context.userId,
                });
            } catch (error) {
                if (error instanceof relationsService.RelationError) {
                    throw new Error(error.message);
                }
                throw error;
            }
            return jsonResult({ message: 'Relation removed' });
        },
    });

    // 9. get_task_metrics - Get task statistics
    tools.push({
        name: 'get_task_metrics',
        description: 'Get task statistics and productivity metrics',
        inputSchema: {
            type: 'object',
            properties: {},
        },
        handler: async (params) => {
            const openCount = await taskRepository.count({
                user_id: context.userId,
                status: { [Op.in]: [0, 1] },
            });

            const completedCount = await taskRepository.count({
                user_id: context.userId,
                status: 2,
            });

            const now = new Date();
            const overdueCount = await taskRepository.count({
                user_id: context.userId,
                status: { [Op.in]: [0, 1] },
                due_date: { [Op.lt]: now },
            });

            const inProgressCount = await taskRepository.count({
                user_id: context.userId,
                status: 1,
            });

            // Days and weeks in the user's timezone, not the server's.
            const userTimezone = getSafeTimezone(context.user?.timezone);
            const startOfDay = getTodayBoundsInUTC(userTimezone).start;
            const todayCompletions = await findCompletions(context.userId, {
                start: startOfDay,
                timezone: userTimezone,
            });

            const startOfWeek = getStartOfWeekInUTC(userTimezone);
            const weekCompletions = await findCompletions(context.userId, {
                start: startOfWeek,
                timezone: userTimezone,
            });

            const metrics = {
                open_tasks: openCount,
                completed_tasks: completedCount,
                overdue_tasks: overdueCount,
                in_progress_tasks: inProgressCount,
                completed_today: todayCompletions.length,
                completed_this_week: weekCompletions.length,
            };

            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(metrics, null, 2),
                    },
                ],
            };
        },
    });
}

module.exports = { registerTaskTools };
