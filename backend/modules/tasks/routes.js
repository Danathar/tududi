const express = require('express');
const router = express.Router();

// Import sub-routers for task-related routes
const attachmentsRouter = require('./attachments');
const eventsRouter = require('./events');
const relationsRouter = require('./relations/routes');
const orderRouter = require('./order/routes');

const { Task, Project, Area, Goal } = require('../../models');
const { numericIdParam } = require('../../middleware/numericIdParam');
const taskRepository = require('./repository');
const {
    resetQueryCounter,
    getQueryStats,
    enableQueryLogging,
} = require('../../middleware/queryLogger');

const {
    calculateNextDueDate,
    calculateVirtualOccurrences,
} = require('./recurringTaskService');
const { logError } = require('../../services/logService');
const { AppError, ValidationError } = require('../../shared/errors');
const { parseIntegerParam } = require('../../utils/list-params');

const { serializeTask, serializeTasks } = require('./core/serializers');
const {
    applyViewerProjectAreas,
} = require('../../services/projectAreaOverrides');
const { updateTaskTags, validateTagsInput } = require('./operations/tags');
const { emitCreated } = require('../webhooks/taskEvents');
const { filterTasksByParams } = require('./queries/query-builders');
const {
    getSafeTimezone,
    getTodayBoundsInUTC,
    getUpcomingRangeInUTC,
} = require('../../utils/timezone-utils');
const permissionsService = require('../../services/permissionsService');
const {
    revokeProjectSharesForItem,
    revokeTaskSharesForMove,
} = require('../../services/containerShareSync');
const { openNewStepsToOwnersAbove } = require('../../services/stepAccess');
const habitService = require('../habits/habitService');

// The board and matrix views ask for up to 10000 tasks in one request.
const MAX_TASK_LIST_LIMIT = 10000;

const {
    isValidTaskUid,
    isStoredReference,
    validateProjectAccess,
    validateParentTaskAccess,
    validateDeferUntilAndDueDate,
    validateAreaAccess,
    validateGoalAccess,
    validateAssignee,
    getRecurringParentEndDate,
} = require('./utils/validation');
const {
    buildTaskAttributes,
    buildUpdateAttributes,
} = require('./core/builders');
const { parseRecurrenceInterval } = require('./core/parsers');
const {
    createSubtasks,
    updateSubtasks,
    validateSubtasksInput,
    placementOf,
    moveSubtasksWithParent,
} = require('./operations/subtasks');
const { requireQuota } = require('../../middleware/entitlements');
const { handleCompletionStatus } = require('./operations/completion');
const { captureOldValues, logTaskChanges } = require('./utils/logging');
const { notifyAssignee } = require('./operations/assignment');
const {
    handleParentChildOnStatusChange,
} = require('./operations/parent-child');
const { deleteTask } = require('./operations/deletion');
const { TASK_INCLUDES_WITH_SUBTASKS } = require('./utils/constants');
const {
    assertOwnerCanFile,
    leaveParentOnProjectMove,
} = require('../../services/placementGuard');

const {
    handleRecurringTasks,
    buildGroupedTasks,
    serializeGroupedTasks,
    addDashboardLists,
    addPerformanceHeaders,
} = require('./operations/list');

const {
    handleRecurrenceUpdate,
    calculateNextIterations,
    planOccurrenceAdvance,
    recordOccurrence,
    skipRecurringOccurrence,
    getRecurringHistory,
} = require('./operations/recurring');

const { getTaskMetrics } = require('./queries/metrics-computation');
const scopeService = require('../../services/scopeService');
const dailyPlanService = require('../daily-plan/service');

const {
    getSubtasks,
    nextSubtaskOrder,
    hideUnreadableSubtasks,
} = require('./operations/subtasks');

const {
    requireTaskReadAccess,
    requireTaskWriteAccess,
} = require('./middleware/access');

if (process.env.NODE_ENV === 'development') {
    enableQueryLogging();
}

function expandRecurringTasks(
    tasks,
    maxDays = 7,
    statusFilter = null,
    userTimezone = 'UTC',
    habitDays = new Map()
) {
    const expandedTasks = [];
    const moment = require('moment-timezone');
    const now = moment.tz(userTimezone).startOf('day').toDate();

    tasks.forEach((task) => {
        const isRecurring =
            task.recurrence_type &&
            task.recurrence_type !== 'none' &&
            !task.recurring_parent_id;

        // Habits follow their own schedule and progress, not the recurrence.
        if (task.habit_mode && !task.recurring_parent_id) {
            (habitDays.get(task.id) || []).forEach((day, index) => {
                expandedTasks.push({
                    ...(task.toJSON ? task.toJSON() : task),
                    due_date: day,
                    is_virtual_occurrence: true,
                    occurrence_index: index,
                    virtual_id: `${task.id}_occurrence_${index}`,
                });
            });
            return;
        }

        if (!isRecurring) {
            expandedTasks.push(task);
            return;
        }

        if (
            (statusFilter === 'completed' || statusFilter === 'done') &&
            (task.status === 2 || task.status === 'done')
        ) {
            expandedTasks.push(task);
            return;
        }

        let startFrom = task.due_date ? new Date(task.due_date) : now;

        if (task.status === 2 || task.status === 'done') {
            const baseDate =
                task.completion_based && task.completed_at
                    ? new Date(task.completed_at)
                    : new Date(task.due_date || now);
            const nextDate = calculateNextDueDate(task, baseDate, userTimezone);
            startFrom = nextDate || now;
        } else if (startFrom < now) {
            let nextDate = startFrom;
            let iterations = 0;
            const MAX_ITERATIONS = 100;

            while (nextDate && nextDate < now && iterations < MAX_ITERATIONS) {
                nextDate = calculateNextDueDate(task, nextDate, userTimezone);
                iterations++;
            }

            startFrom = nextDate || now;
        }

        const occurrences = calculateVirtualOccurrences(
            task,
            maxDays,
            startFrom,
            userTimezone
        );

        occurrences.forEach((occurrence, index) => {
            const virtualTask = {
                ...(task.toJSON ? task.toJSON() : task),
                due_date: occurrence.due_date,
                is_virtual_occurrence: true,
                occurrence_index: index,
                virtual_id: `${task.id}_occurrence_${index}`,
            };
            expandedTasks.push(virtualTask);
        });
    });

    return expandedTasks;
}

router.get('/tasks', async (req, res) => {
    const startTime = Date.now();
    resetQueryCounter();

    try {
        const {
            type,
            groupBy,
            maxDays,
            order_by,
            include_lists,
            limit: limitParam,
            offset: offsetParam,
        } = req.query;
        const { id: userId, timezone, language } = req.currentUser;

        await handleRecurringTasks(userId, type);

        // One resolved scope (area_uid / project_uid / tags) serves the
        // list, the upcoming projects and the Today lists alike.
        const scope = await scopeService.resolveScope(req.query, userId);

        const hasPagination =
            limitParam !== undefined || offsetParam !== undefined;
        const limit = parseIntegerParam(limitParam, 'limit', {
            min: 1,
            max: MAX_TASK_LIST_LIMIT,
            fallback: 20,
        });
        const offset = parseIntegerParam(offsetParam, 'offset', {
            min: 0,
            max: Number.MAX_SAFE_INTEGER,
            fallback: 0,
        });
        // Today and upcoming-by-day expand or filter the list in memory, so
        // they page after that; everything else pages in the database.
        const sqlPagination =
            hasPagination &&
            type !== 'today' &&
            !(type === 'upcoming' && groupBy === 'day');

        let tasks;
        let totalCount;
        if (sqlPagination) {
            const paged = await filterTasksByParams(
                req.query,
                userId,
                timezone,
                null,
                { limit, offset },
                scope
            );
            tasks = paged.rows;
            totalCount = paged.count;
        } else {
            tasks = await filterTasksByParams(
                req.query,
                userId,
                timezone,
                null,
                null,
                scope
            );
        }

        // Fetch projects with upcoming due dates for the upcoming view
        let upcomingProjects = [];
        if (type === 'upcoming') {
            const safeTimezone = getSafeTimezone(timezone);
            const upcomingRange = getUpcomingRangeInUTC(safeTimezone, 7);
            const { Op } = require('sequelize');

            // Get projects owned by user or shared with user
            const ownedOrShared =
                await permissionsService.ownershipOrPermissionWhere(
                    'project',
                    userId
                );

            upcomingProjects = await Project.findAll({
                where: scopeService.withScope(
                    {
                        ...ownedOrShared,
                        due_date_at: {
                            [Op.between]: [
                                upcomingRange.start,
                                upcomingRange.end,
                            ],
                        },
                        status: {
                            [Op.notIn]: ['done', 'cancelled'],
                        },
                    },
                    await scopeService.projectScopeWhere(scope)
                ),
                order: [['due_date_at', 'ASC NULLS FIRST']],
            });
        }

        if (type === 'upcoming' && groupBy === 'day') {
            const days = maxDays ? parseInt(maxDays, 10) : 7;
            const safeTimezone = getSafeTimezone(timezone);
            const habitDays = await habitService.dueDays(
                tasks,
                await habitService.getUserContext(userId),
                days
            );
            tasks = expandRecurringTasks(
                tasks,
                days,
                req.query.status,
                safeTimezone,
                habitDays
            );
        }

        if (type === 'today') {
            const safeTimezone = getSafeTimezone(timezone);
            const todayBounds = getTodayBoundsInUTC(safeTimezone);

            const instancesForToday = tasks.filter(
                (t) =>
                    t.recurring_parent_id &&
                    t.due_date &&
                    new Date(t.due_date) >= todayBounds.start &&
                    new Date(t.due_date) <= todayBounds.end
            );

            const parentIdsWithTodayInstances = new Set(
                instancesForToday.map((t) => t.recurring_parent_id)
            );

            tasks = tasks.filter(
                (t) =>
                    !t.recurrence_type ||
                    t.recurrence_type === 'none' ||
                    t.recurring_parent_id !== null ||
                    !parentIdsWithTodayInstances.has(t.id)
            );
        }

        if (totalCount === undefined) totalCount = tasks.length;
        let paginatedTasks = tasks;

        if (hasPagination && !sqlPagination) {
            paginatedTasks = tasks.slice(offset, offset + limit);
        }

        // Grouped tasks are these same objects, so this covers both.
        await hideUnreadableSubtasks(userId, paginatedTasks);

        const groupedTasks = await buildGroupedTasks(
            paginatedTasks,
            type,
            groupBy,
            maxDays,
            order_by,
            timezone,
            language || 'en'
        );

        const serializationOptions =
            type === 'today' || type === 'calendar'
                ? { preserveOriginalName: true }
                : {};

        const response = {
            tasks: await serializeTasks(
                paginatedTasks,
                timezone,
                serializationOptions
            ),
        };

        const serializedGrouped = await serializeGroupedTasks(
            groupedTasks,
            timezone
        );
        if (serializedGrouped) {
            response.groupedTasks = serializedGrouped;
        }

        // Add upcoming projects to response
        if (type === 'upcoming' && upcomingProjects.length > 0) {
            response.projects = upcomingProjects.map((project) => ({
                id: project.id,
                uid: project.uid,
                name: project.name,
                status: project.status,
                priority: project.priority,
                due_date_at: project.due_date_at,
                created_at: project.created_at,
                updated_at: project.updated_at,
            }));
        }

        await addDashboardLists(
            response,
            userId,
            timezone,
            type,
            include_lists,
            serializationOptions,
            await scopeService.taskScopeWhere(scope)
        );

        // A shared project shows in the area the viewer placed it in.
        await applyViewerProjectAreas(
            [
                ...response.tasks,
                ...Object.values(response.groupedTasks || {}).flat(),
                ...Object.values(response.dashboard_lists || {}).flat(),
            ],
            userId
        );

        if (hasPagination) {
            response.pagination = {
                total: totalCount,
                limit: limit,
                offset: offset,
                hasMore: offset + paginatedTasks.length < totalCount,
            };
        }

        addPerformanceHeaders(res, startTime, getQueryStats());
        res.json(response);
    } catch (error) {
        logError('Error fetching tasks:', error);
        if (error instanceof ValidationError) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.get('/tasks/metrics', async (req, res) => {
    try {
        const response = await getTaskMetrics(
            req.currentUser.id,
            req.currentUser.timezone,
            req.query.type
        );

        res.json(response);
    } catch (error) {
        logError('Error fetching task metrics:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Task validators throw an AppError subclass (ValidationError,
// ForbiddenError, ...) for a client mistake, answered here with its status.
// Anything else is a server fault: rethrow it so the handler's outer catch
// hands it to errorHandler, which logs it and answers 500 without the
// internal message.
function respondToClientError(res, error) {
    if (!(error instanceof AppError)) throw error;
    return res.status(error.statusCode).json({ error: error.message });
}

// The task form shows `details` in its error toast, so client mistakes keep
// the { error, details } body. Model validation failures (a value outside a
// column's allowed range) are client mistakes too.
function respondToTaskWriteError(res, next, error, summary) {
    if (error instanceof AppError) {
        return res
            .status(error.statusCode)
            .json({ error: summary, details: [error.message] });
    }
    if (error.name === 'SequelizeValidationError') {
        return res.status(400).json({
            error: summary,
            details: error.errors.map((e) => e.message),
        });
    }
    return next(error);
}

router.post(
    '/task',
    requireQuota(
        'task',
        (req) =>
            1 +
            (Array.isArray(req.body?.subtasks) ? req.body.subtasks.length : 0)
    ),
    async (req, res, next) => {
        try {
            const {
                name,
                project_id,
                project_uid,
                area_id,
                area_uid,
                goal_id,
                parent_task_id,
                tags,
                Tags,
                subtasks,
            } = req.body;
            const tagsData = tags || Tags;

            if (typeof name !== 'string' || name.trim() === '') {
                return res
                    .status(400)
                    .json({ error: 'Task name is required.' });
            }

            // Tags and subtasks are written after the task row, so check
            // them first: a 400 must leave nothing saved (#245).
            try {
                validateTagsInput(tagsData);
                validateSubtasksInput(subtasks);
            } catch (error) {
                return respondToClientError(res, error);
            }

            const timezone = getSafeTimezone(req.currentUser.timezone);
            const taskAttributes = buildTaskAttributes(
                req.body,
                req.currentUser.id,
                timezone
            );

            try {
                // Fetch parent end date if this is a recurring instance
                const recurringParentEndDate = await getRecurringParentEndDate(
                    req.body.recurring_parent_id,
                    req.currentUser.id
                );

                validateDeferUntilAndDueDate(
                    taskAttributes.defer_until,
                    taskAttributes.due_date,
                    recurringParentEndDate,
                    timezone
                );
            } catch (error) {
                return respondToClientError(res, error);
            }

            try {
                const validProjectId = await validateProjectAccess(
                    project_uid || project_id,
                    req.currentUser.id
                );
                if (validProjectId) taskAttributes.project_id = validProjectId;
            } catch (error) {
                return respondToClientError(res, error);
            }

            try {
                const validAreaId = await validateAreaAccess(
                    area_uid || area_id,
                    req.currentUser.id
                );
                if (validAreaId) taskAttributes.area_id = validAreaId;
            } catch (error) {
                return respondToClientError(res, error);
            }

            try {
                const validParentId = await validateParentTaskAccess(
                    parent_task_id,
                    req.currentUser.id,
                    null,
                    { allowShared: true }
                );
                if (validParentId)
                    taskAttributes.parent_task_id = validParentId;
            } catch (error) {
                return respondToClientError(res, error);
            }

            try {
                const validGoalId = await validateGoalAccess(
                    goal_id,
                    req.currentUser.id
                );
                if (validGoalId) taskAttributes.goal_id = validGoalId;
            } catch (error) {
                return respondToClientError(res, error);
            }

            // A subtask lives where its parent lives (upstream #2152).
            let parent = null;
            if (taskAttributes.parent_task_id) {
                parent = await taskRepository.findById(
                    taskAttributes.parent_task_id,
                    {
                        attributes: [
                            'id',
                            'project_id',
                            'area_id',
                            'goal_id',
                            'priority',
                            'example_of',
                        ],
                    }
                );
                Object.assign(taskAttributes, placementOf(parent));
                // Same as subtasks added with PATCH /api/task/:uid.
                taskAttributes.order = await nextSubtaskOrder(parent.id);
                if (req.body.priority === undefined) {
                    taskAttributes.priority = parent.priority;
                }
            }

            try {
                await validateAssignee(
                    taskAttributes.assigned_to,
                    req.currentUser.id,
                    { projectId: taskAttributes.project_id }
                );
            } catch (error) {
                return respondToClientError(res, error);
            }

            // task.created waits for the tags, so that it lists them and
            // saving them sends no task.updated of its own.
            const task = await taskRepository.create(taskAttributes, {
                skipWebhooks: true,
            });
            try {
                await updateTaskTags(task, tagsData, req.currentUser.id, {
                    skipWebhooks: true,
                });
            } finally {
                // The task is saved even if its tags are not.
                await emitCreated(task);
            }
            // Adding a subtask edits the parent, so an example parent becomes
            // the user's own task.
            if (parent?.example_of) await parent.update({ example_of: null });
            await openNewStepsToOwnersAbove(
                task.parent_task_id,
                [task],
                req.currentUser.id
            );
            await createSubtasks(task.id, subtasks, req.currentUser.id);
            if (req.body.today === true) {
                await dailyPlanService.setTaskOnToday(
                    req.currentUser,
                    task.uid,
                    true
                );
            }

            const taskWithAssociations = await taskRepository.findById(
                task.id,
                {
                    include: TASK_INCLUDES_WITH_SUBTASKS,
                }
            );

            if (!taskWithAssociations) {
                logError('Failed to reload created task:', task.id);
                const fallbackTask = {
                    ...task.toJSON(),
                    tags: [],
                    Project: null,
                    subtasks: [],
                    today_move_count: 0,
                    due_date: task.due_date
                        ? task.due_date instanceof Date
                            ? task.due_date.toISOString().split('T')[0]
                            : new Date(task.due_date)
                                  .toISOString()
                                  .split('T')[0]
                        : null,
                    completed_at: task.completed_at
                        ? task.completed_at instanceof Date
                            ? task.completed_at.toISOString()
                            : new Date(task.completed_at).toISOString()
                        : null,
                };
                return res.status(201).json(fallbackTask);
            }

            await notifyAssignee(
                taskWithAssociations,
                null,
                req.currentUser.id
            );

            const serializedTask = await serializeTask(
                taskWithAssociations,
                req.currentUser.timezone,
                { skipDisplayNameTransform: true }
            );
            await applyViewerProjectAreas([serializedTask], req.currentUser.id);

            res.set({
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                Pragma: 'no-cache',
                Expires: '0',
            });

            res.status(201).json(serializedTask);
        } catch (error) {
            return respondToTaskWriteError(
                res,
                next,
                error,
                'There was a problem creating the task.'
            );
        }
    }
);

router.param('uid', numericIdParam('task', Task));

router.get('/task/:uid', requireTaskReadAccess, async (req, res) => {
    try {
        const task = await taskRepository.findByUid(req.params.uid, {
            include: TASK_INCLUDES_WITH_SUBTASKS,
        });

        if (!task) {
            return res.status(404).json({ error: 'Task not found.' });
        }

        await hideUnreadableSubtasks(req.currentUser.id, [task]);

        const serializedTask = await serializeTask(
            task,
            req.currentUser.timezone,
            { skipDisplayNameTransform: true }
        );
        await applyViewerProjectAreas([serializedTask], req.currentUser.id);

        res.json(serializedTask);
    } catch (error) {
        logError('Error fetching task:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.patch('/task/:uid', requireTaskWriteAccess, async (req, res, next) => {
    try {
        const {
            status,
            project_id,
            project_uid,
            area_id,
            area_uid,
            goal_id,
            parent_task_id,
            tags,
            Tags,
            subtasks,
            recurrence_type,
            recurrence_interval,
            recurrence_end_date,
            recurrence_weekday,
            recurrence_weekdays,
            recurrence_month_day,
            recurrence_week_of_month,
            completion_based,
            update_parent_recurrence,
        } = req.body;

        const tagsData = tags || Tags;

        const task = await taskRepository.findByUid(req.params.uid, {
            include: TASK_INCLUDES_WITH_SUBTASKS,
        });

        if (!task) {
            return res.status(404).json({ error: 'Task not found.' });
        }

        // Tags and subtasks are written after the task row, so check them
        // before any write: a 400 must leave the task unchanged (#245).
        try {
            validateTagsInput(tagsData);
            validateSubtasksInput(subtasks);
        } catch (error) {
            return respondToClientError(res, error);
        }

        const oldValues = captureOldValues(task);
        const oldStatus = task.status;
        const oldProjectId = task.project_id;
        const oldPosition = {
            project_id: task.project_id,
            goal_id: task.goal_id,
            parent_task_id: task.parent_task_id,
        };

        if (recurrence_interval !== undefined) {
            try {
                parseRecurrenceInterval(recurrence_interval);
            } catch (error) {
                return respondToClientError(res, error);
            }
        }

        if (update_parent_recurrence && task.recurring_parent_id) {
            const parentTask = await taskRepository.findByIdAndUser(
                task.recurring_parent_id,
                req.currentUser.id
            );

            if (parentTask) {
                await parentTask.update({
                    recurrence_type:
                        recurrence_type !== undefined
                            ? recurrence_type
                            : parentTask.recurrence_type,
                    recurrence_interval:
                        recurrence_interval !== undefined
                            ? parseRecurrenceInterval(recurrence_interval)
                            : parentTask.recurrence_interval,
                    recurrence_end_date:
                        recurrence_end_date !== undefined
                            ? recurrence_end_date
                            : parentTask.recurrence_end_date,
                    recurrence_weekday:
                        recurrence_weekday !== undefined
                            ? recurrence_weekday
                            : parentTask.recurrence_weekday,
                    recurrence_weekdays:
                        recurrence_weekdays !== undefined
                            ? recurrence_weekdays
                            : parentTask.recurrence_weekdays,
                    recurrence_month_day:
                        recurrence_month_day !== undefined
                            ? recurrence_month_day
                            : parentTask.recurrence_month_day,
                    recurrence_week_of_month:
                        recurrence_week_of_month !== undefined
                            ? recurrence_week_of_month
                            : parentTask.recurrence_week_of_month,
                    completion_based:
                        completion_based !== undefined
                            ? completion_based
                            : parentTask.completion_based,
                });
            }
        }

        const timezone = getSafeTimezone(req.currentUser.timezone);
        const taskAttributes = buildUpdateAttributes(req.body, task, timezone);

        try {
            const finalDeferUntil =
                taskAttributes.defer_until !== undefined
                    ? taskAttributes.defer_until
                    : task.defer_until;
            const finalDueDate =
                taskAttributes.due_date !== undefined
                    ? taskAttributes.due_date
                    : task.due_date;

            // Fetch parent end date if this is a recurring instance
            const recurringParentEndDate = await getRecurringParentEndDate(
                task.recurring_parent_id,
                req.currentUser.id
            );

            validateDeferUntilAndDueDate(
                finalDeferUntil,
                finalDueDate,
                recurringParentEndDate,
                timezone
            );
        } catch (error) {
            return respondToClientError(res, error);
        }

        await handleCompletionStatus(taskAttributes, status, task);

        // A value the task already has is kept without an access check.
        const projectIdentifier =
            project_uid !== undefined ? project_uid : project_id;
        if (projectIdentifier !== undefined) {
            try {
                const unchanged = await isStoredReference(
                    projectIdentifier,
                    task.project_id,
                    Project
                );
                taskAttributes.project_id = unchanged
                    ? task.project_id
                    : await validateProjectAccess(
                          projectIdentifier,
                          req.currentUser.id
                      );
            } catch (error) {
                return respondToClientError(res, error);
            }
        }

        const areaIdentifier = area_uid !== undefined ? area_uid : area_id;
        if (areaIdentifier !== undefined) {
            try {
                const unchanged = await isStoredReference(
                    areaIdentifier,
                    task.area_id,
                    Area
                );
                taskAttributes.area_id = unchanged
                    ? task.area_id
                    : await validateAreaAccess(
                          areaIdentifier,
                          req.currentUser.id
                      );
            } catch (error) {
                return respondToClientError(res, error);
            }
        }

        if (parent_task_id !== undefined) {
            const unchanged = await isStoredReference(
                parent_task_id,
                task.parent_task_id
            );
            if (parent_task_id && parent_task_id.toString().trim()) {
                try {
                    const validParentId = await validateParentTaskAccess(
                        parent_task_id,
                        req.currentUser.id,
                        task.id
                    );
                    taskAttributes.parent_task_id = unchanged
                        ? task.parent_task_id
                        : validParentId;
                } catch (error) {
                    // A stored parent the caller could not have chosen is
                    // kept by leaving it unset, so that a project move still
                    // takes the task out from under it.
                    if (!unchanged) return respondToClientError(res, error);
                }
            } else if (!unchanged) {
                taskAttributes.parent_task_id = null;
            }
        }

        if (goal_id !== undefined) {
            try {
                const unchanged = await isStoredReference(
                    goal_id,
                    task.goal_id,
                    Goal
                );
                taskAttributes.goal_id = unchanged
                    ? task.goal_id
                    : await validateGoalAccess(goal_id, req.currentUser.id);
            } catch (error) {
                return respondToClientError(res, error);
            }
        }

        try {
            await assertOwnerCanFile(task, req.currentUser.id, taskAttributes);
        } catch (error) {
            return respondToClientError(res, error);
        }

        await leaveParentOnProjectMove(task, taskAttributes);

        if (taskAttributes.assigned_to) {
            try {
                await validateAssignee(
                    taskAttributes.assigned_to,
                    req.currentUser.id,
                    {
                        projectId:
                            taskAttributes.project_id !== undefined
                                ? taskAttributes.project_id
                                : task.project_id,
                        currentAssignedTo: task.assigned_to,
                    }
                );
            } catch (error) {
                return respondToClientError(res, error);
            }
        }

        const recurrenceFields = [
            'recurrence_type',
            'recurrence_interval',
            'recurrence_end_date',
            'recurrence_weekday',
            'recurrence_weekdays',
            'recurrence_month_day',
            'recurrence_week_of_month',
            'completion_based',
        ];

        const recurrenceChanged = await handleRecurrenceUpdate(
            task,
            recurrenceFields,
            req.body
        );

        let recurringOccurrence = null;

        if (
            status !== undefined &&
            (taskAttributes.status === Task.STATUS.DONE ||
                taskAttributes.status === 'done')
        ) {
            recurringOccurrence = planOccurrenceAdvance(task, {
                overrides: taskAttributes,
                timezone,
            });

            if (recurringOccurrence?.hasNext) {
                taskAttributes.status = Task.STATUS.NOT_STARTED;
                taskAttributes.completed_at = null;
                taskAttributes.due_date = recurringOccurrence.nextDueDate;
            }
        }

        console.log('[routes.js] Before task.update - taskAttributes:', {
            status: taskAttributes.status,
            completed_at: taskAttributes.completed_at,
        });

        // An example from the welcome screen becomes the user's own task
        // the first time they change anything about it.
        if (task.example_of) taskAttributes.example_of = null;

        const placementBefore = placementOf(task);
        await task.update(taskAttributes);
        await moveSubtasksWithParent(
            task,
            placementBefore,
            req.currentUser.id,
            {
                oldParentId: oldPosition.parent_task_id,
            }
        );

        console.log('[routes.js] After task.update - task values:', {
            id: task.id,
            status: task.status,
            completed_at: task.completed_at,
        });

        // Defensive check: ensure completed_at is null if status is not DONE.
        // An archived task keeps the date it was completed.
        if (
            taskAttributes.status !== undefined &&
            taskAttributes.status !== Task.STATUS.DONE &&
            taskAttributes.status !== 'done' &&
            taskAttributes.status !== Task.STATUS.ARCHIVED &&
            taskAttributes.status !== 'archived' &&
            task.completed_at !== null
        ) {
            console.log(
                '[routes.js] DEFENSIVE CHECK TRIGGERED - Force clearing completed_at'
            );
            // Force clear completed_at if it wasn't cleared properly
            await task.update({ completed_at: null });
            console.log(
                '[routes.js] After defensive update - completed_at:',
                task.completed_at
            );
        }

        if (status !== undefined) {
            await handleParentChildOnStatusChange(
                task,
                oldStatus,
                taskAttributes.status,
                req.currentUser.id
            );
        }

        if (recurringOccurrence) {
            await recordOccurrence(
                task,
                recurringOccurrence,
                req.currentUser.id
            );
        }

        // Tags belong to the task's owner, whoever saves it.
        await updateTaskTags(task, tagsData, task.user_id);
        await updateSubtasks(task.id, subtasks, req.currentUser.id);

        // Moving the task out of a shared project takes away the access that
        // project's (or its area's or goal's) collaborators had to it.
        if (
            taskAttributes.project_id !== undefined &&
            oldProjectId &&
            taskAttributes.project_id !== oldProjectId
        ) {
            await revokeProjectSharesForItem('task', task.id, oldProjectId);
        }
        // Moving it to another goal or under another parent task takes away
        // the access the old goal's or parent's shares gave.
        if (
            (taskAttributes.goal_id !== undefined &&
                taskAttributes.goal_id !== oldPosition.goal_id) ||
            (taskAttributes.parent_task_id !== undefined &&
                taskAttributes.parent_task_id !== oldPosition.parent_task_id)
        ) {
            await revokeTaskSharesForMove(task.id, oldPosition);
        }

        if (typeof req.body.today === 'boolean') {
            await dailyPlanService.setTaskOnToday(
                req.currentUser,
                task.uid,
                req.body.today
            );
        }
        await logTaskChanges(
            task,
            oldValues,
            // The project as resolved: the request may name it by uid.
            { ...req.body, project_id: taskAttributes.project_id },
            tagsData,
            req.currentUser.id,
            'web',
            req.currentUser.timezone
        );

        const taskWithAssociations = await taskRepository.findById(task.id, {
            include: TASK_INCLUDES_WITH_SUBTASKS,
        });

        await notifyAssignee(
            taskWithAssociations,
            oldValues.assigned_to,
            req.currentUser.id
        );

        await hideUnreadableSubtasks(req.currentUser.id, [
            taskWithAssociations,
        ]);

        const serializedTask = await serializeTask(
            taskWithAssociations,
            req.currentUser.timezone,
            { skipDisplayNameTransform: true }
        );
        await applyViewerProjectAreas([serializedTask], req.currentUser.id);

        res.json(serializedTask);
    } catch (error) {
        return respondToTaskWriteError(
            res,
            next,
            error,
            'There was a problem updating the task.'
        );
    }
});

router.delete('/task/:uid', requireTaskWriteAccess, async (req, res, next) => {
    try {
        const task = await taskRepository.findByUid(req.params.uid);

        if (!task) {
            return res.status(404).json({ error: 'Task not found.' });
        }

        await deleteTask(task);

        res.json({ message: 'Task successfully deleted' });
    } catch (error) {
        return respondToTaskWriteError(
            res,
            next,
            error,
            'There was a problem deleting the task.'
        );
    }
});

router.get('/task/:uid/subtasks', async (req, res) => {
    try {
        if (!isValidTaskUid(req.params.uid)) {
            return res.status(400).json({ error: 'Invalid UID' });
        }

        const task = await taskRepository.findByUid(req.params.uid);
        if (!task) {
            return res.json([]);
        }

        const result = await getSubtasks(
            task.id,
            req.currentUser.id,
            req.currentUser.timezone
        );

        if (result.error === 'Forbidden') {
            return res.status(403).json({ error: 'Forbidden' });
        }

        if (result.error === 'Not found') {
            return res.json([]);
        }

        res.json(result.subtasks);
    } catch (error) {
        logError('Error fetching subtasks:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.get('/task/:uid/next-iterations', async (req, res) => {
    try {
        if (!isValidTaskUid(req.params.uid)) {
            return res.status(400).json({ error: 'Invalid UID' });
        }

        const task = await taskRepository.findByUid(req.params.uid);

        if (!task) {
            return res.status(404).json({ error: 'Task not found' });
        }

        // Verify user owns this task
        if (task.user_id !== req.currentUser.id) {
            return res.status(403).json({ error: 'Access denied' });
        }

        if (!task.recurrence_type || task.recurrence_type === 'none') {
            return res.json({ iterations: [] });
        }

        const iterations = await calculateNextIterations(
            task,
            req.query.startFromDate,
            req.currentUser.timezone
        );

        res.json({ iterations });
    } catch (error) {
        logError('Error getting next iterations:', error);
        res.status(500).json({ error: 'Failed to get next iterations' });
    }
});

const HISTORY_DEFAULT_LIMIT = 10;
const HISTORY_MAX_LIMIT = 100;

router.get(
    '/task/:uid/recurring-history',
    requireTaskReadAccess,
    async (req, res) => {
        try {
            const task = await taskRepository.findByUid(req.params.uid);

            if (!task) {
                return res.status(404).json({ error: 'Task not found.' });
            }

            const limit = Number.parseInt(req.query.limit, 10);
            const offset = Number.parseInt(req.query.offset, 10);

            res.json(
                await getRecurringHistory(task, req.currentUser.timezone, {
                    limit:
                        limit > 0
                            ? Math.min(limit, HISTORY_MAX_LIMIT)
                            : HISTORY_DEFAULT_LIMIT,
                    offset: offset > 0 ? offset : 0,
                })
            );
        } catch (error) {
            logError('Error fetching recurring history:', error);
            res.status(500).json({
                error: 'Failed to fetch recurring history',
            });
        }
    }
);

router.post(
    '/task/:uid/skip-occurrence',
    requireTaskWriteAccess,
    async (req, res) => {
        try {
            const task = await taskRepository.findByUid(req.params.uid);

            if (!task) {
                return res.status(404).json({ error: 'Task not found.' });
            }

            const result = await skipRecurringOccurrence(
                task,
                req.currentUser.id,
                req.currentUser.timezone
            );

            if (result.error) {
                return res.status(400).json({ error: result.error });
            }

            const taskWithAssociations = await taskRepository.findById(
                task.id,
                { include: TASK_INCLUDES_WITH_SUBTASKS }
            );
            await hideUnreadableSubtasks(req.currentUser.id, [
                taskWithAssociations,
            ]);

            const serializedTask = await serializeTask(
                taskWithAssociations,
                req.currentUser.timezone,
                { skipDisplayNameTransform: true }
            );
            await applyViewerProjectAreas([serializedTask], req.currentUser.id);

            res.json(serializedTask);
        } catch (error) {
            logError('Error skipping recurring occurrence:', error);
            res.status(500).json({ error: 'Failed to skip occurrence' });
        }
    }
);

// Mount sub-routers for task-related routes
router.use(attachmentsRouter);
router.use(eventsRouter);
router.use(relationsRouter);
router.use(orderRouter);

module.exports = router;
