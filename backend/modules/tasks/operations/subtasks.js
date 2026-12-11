const { Task, Tag, Project, Area, Goal, Person } = require('../../../models');
const taskRepository = require('../repository');
const permissionsService = require('../../../services/permissionsService');
const permissionSources = require('../../../services/permissionSources');
const {
    revokeProjectSharesForItem,
} = require('../../../services/containerShareSync');
const { logError } = require('../../../services/logService');
const { serializeTask } = require('../core/serializers');
const { parsePriority, parseStatus } = require('../core/parsers');
const { ValidationError } = require('../../../shared/errors');

async function getSubtasks(parentTaskId, userId, timezone) {
    const parent = await taskRepository.findById(parentTaskId);
    if (!parent) {
        return { error: 'Not found', subtasks: [] };
    }

    const pAccess = await permissionsService.getAccess(
        userId,
        'task',
        parent.uid
    );
    if (pAccess === 'none') {
        return { error: 'Forbidden', subtasks: null };
    }

    const subtasks = await taskRepository.findAll(
        { parent_task_id: parentTaskId },
        {
            include: [
                {
                    model: Tag,
                    attributes: ['id', 'name', 'uid', 'color'],
                    through: { attributes: [] },
                },
                {
                    model: Project,
                    attributes: ['id', 'name', 'uid', 'color'],
                    required: false,
                },
            ],
            order: [
                ['order', 'ASC NULLS FIRST'],
                ['created_at', 'ASC'],
            ], // Order by order field, fallback to created_at
        }
    );

    const serializedSubtasks = await Promise.all(
        subtasks.map((subtask) => serializeTask(subtask, timezone))
    );

    return { error: null, subtasks: serializedSubtasks };
}

// Checks the shape of a subtasks payload without touching the database, so a
// bad payload is refused before the parent task is written (#245). A value
// that is not an array is ignored, as createSubtasks and updateSubtasks do.
function validateSubtasksInput(subtasks) {
    if (!subtasks || !Array.isArray(subtasks)) return;

    for (const subtask of subtasks) {
        if (!subtask || typeof subtask !== 'object' || Array.isArray(subtask)) {
            throw new ValidationError('Each subtask must be an object.');
        }
        if (
            subtask.name !== undefined &&
            subtask.name !== null &&
            typeof subtask.name !== 'string'
        ) {
            throw new ValidationError('Subtask name must be a string.');
        }
    }
}

// A subtask is a step of its parent, so it lives in the parent's project,
// area and goal. That keeps it reachable through the same sharing checks
// and project filters as its parent (#785).
function placementOf(parent) {
    return {
        project_id: parent?.project_id ?? null,
        area_id: parent?.area_id ?? null,
        goal_id: parent?.goal_id ?? null,
    };
}

function samePlacement(a, b) {
    return (
        a.project_id === b.project_id &&
        a.area_id === b.area_id &&
        a.goal_id === b.goal_id
    );
}

async function canWriteContainer(userId, model, resourceType, id, transaction) {
    if (!id) return false;
    const row = await model.findByPk(id, {
        attributes: ['uid'],
        raw: true,
        transaction,
    });
    if (!row) return false;
    const access = await permissionsService.getAccess(
        userId,
        resourceType,
        row.uid,
        { transaction }
    );
    return access === 'rw' || access === 'admin';
}

// Whether the user may still write where `task` now lives: its project, or
// without one its area or goal, or the task itself because it was shared with
// them directly or assigned to them. Inherited task rows are not counted:
// right after a move they can still describe the place the task just left.
async function canWriteAfterMove(userId, task, transaction) {
    const canWrite = (model, type, id) =>
        canWriteContainer(userId, model, type, id, transaction);
    const inContainer = task.project_id
        ? await canWrite(Project, 'project', task.project_id)
        : (await canWrite(Area, 'area', task.area_id)) ||
          (await canWrite(Goal, 'goal', task.goal_id));
    if (inContainer) return true;

    const direct = await permissionSources.findAccepted(
        {
            user_id: userId,
            resource_type: 'task',
            resource_uid: task.uid,
            propagation: 'direct',
            access_level: 'rw',
        },
        ['resource_uid']
    );
    if (direct.length > 0) return true;

    if (!task.assigned_to) return false;
    const myPersonUids = await permissionsService.getMyPersonUids(userId);
    return myPersonUids.includes(task.assigned_to);
}

// Owning a task, or being assigned to it, gives write access by itself. A
// subtask that moves somewhere its owner or assignee cannot write would take
// that access along, so it goes to the parent's owner or loses the assignee.
async function accessChangesAfterMove(subtask, task, transaction) {
    const changes = {};
    if (
        subtask.user_id !== task.user_id &&
        !(await canWriteAfterMove(subtask.user_id, task, transaction))
    ) {
        changes.user_id = task.user_id;
    }
    if (subtask.assigned_to) {
        const person = await Person.findOne({
            where: { uid: subtask.assigned_to },
            attributes: ['linked_user_id'],
            raw: true,
        });
        const assigneeId = person?.linked_user_id;
        if (
            assigneeId &&
            assigneeId !== task.user_id &&
            !(await canWriteAfterMove(assigneeId, task, transaction))
        ) {
            changes.assigned_to = null;
        }
    }
    return changes;
}

// What a move can change on a subtask, and so what it held before.
const MOVE_FIELDS = [
    'user_id',
    'assigned_to',
    'project_id',
    'area_id',
    'goal_id',
];

// Files one subtask where `task`, its parent, is. Returns what it held
// before, for revokeSharesAfterMove and for undo. With `staysInProject`
// nobody's access is in question, so owner and assignee are left alone.
async function moveSubtaskUnder(
    subtask,
    task,
    { transaction, staysInProject = false } = {}
) {
    const changes = staysInProject
        ? {}
        : await accessChangesAfterMove(subtask, task, transaction);
    await taskRepository.bulkUpdate(
        { ...placementOf(task), ...changes },
        { where: { id: subtask.id }, transaction }
    );
    const before = {};
    for (const field of MOVE_FIELDS) before[field] = subtask[field];
    return {
        id: subtask.id,
        before,
        newOwner: changes.user_id !== undefined,
    };
}

// Every step under a task, however deep, parents before their own steps.
async function findDescendants(taskId, transaction) {
    const seen = new Set([taskId]);
    const found = [];
    let parentIds = [taskId];
    while (parentIds.length > 0) {
        const children = await taskRepository.findAll(
            { parent_task_id: parentIds },
            { attributes: ['id', ...MOVE_FIELDS], transaction, raw: true }
        );
        const fresh = children.filter((child) => !seen.has(child.id));
        fresh.forEach((child) => seen.add(child.id));
        found.push(...fresh);
        parentIds = fresh.map((child) => child.id);
    }
    return found;
}

// Call after a task was saved, with its placement from before the save:
// when the task moved, its subtasks and theirs move with it. Returns what
// each moved subtask held before. `projectsBefore` maps the id of a subtask the caller
// already wrote in the same change to the project it was in until then.
async function moveSubtasksWithParent(task, placementBefore, options = {}) {
    if (samePlacement(placementOf(task), placementBefore)) return [];

    const { transaction, projectsBefore } = options;
    // A goal or area change inside a project changes nobody's access.
    const projectKept =
        task.project_id !== null &&
        task.project_id === placementBefore.project_id;
    const subtasks = await findDescendants(task.id, transaction);

    const moved = [];
    for (const subtask of subtasks) {
        const projectBefore = projectsBefore?.has(subtask.id)
            ? projectsBefore.get(subtask.id)
            : subtask.project_id;
        const staysInProject = projectKept && projectBefore === task.project_id;
        moved.push(
            await moveSubtaskUnder(subtask, task, {
                transaction,
                staysInProject,
            })
        );
    }
    return moved;
}

// Call once a move is committed. Drops the access that came from sharing the
// project the task left, and any other project one of its subtasks left.
async function revokeSharesAfterMove(task, oldProjectId, movedSubtasks = []) {
    const left = [{ id: task.id, projectId: oldProjectId }].concat(
        movedSubtasks.map((m) => ({
            id: m.id,
            projectId: m.before.project_id,
        }))
    );
    for (const { id, projectId } of left) {
        if (projectId && projectId !== task.project_id) {
            await revokeProjectSharesForItem('task', id, projectId);
        }
    }
}

async function createSubtasks(parentTaskId, subtasks, userId) {
    if (!subtasks || !Array.isArray(subtasks)) return;

    // Get the highest order value for existing subtasks
    const existingSubtasks = await taskRepository.findAll(
        { parent_task_id: parentTaskId },
        {
            attributes: ['order'],
            order: [['order', 'DESC NULLS LAST']],
            limit: 1,
        }
    );
    const maxOrder = existingSubtasks[0]?.order ?? 0;

    const parent = await taskRepository.findById(parentTaskId, {
        attributes: ['id', 'project_id', 'area_id', 'goal_id', 'priority'],
    });

    const subtasksData = subtasks
        .filter((subtask) => subtask.name && subtask.name.trim())
        .map((subtask, index) => ({
            name: subtask.name.trim(),
            parent_task_id: parentTaskId,
            ...placementOf(parent),
            user_id: userId,
            priority:
                subtask.priority !== undefined
                    ? parsePriority(subtask.priority)
                    : (parent?.priority ?? null),
            status: parseStatus(subtask.status),
            completed_at:
                subtask.status === 'done' || subtask.status === Task.STATUS.DONE
                    ? subtask.completed_at
                        ? new Date(subtask.completed_at)
                        : new Date()
                    : null,
            recurrence_type: 'none',
            completion_based: false,
            order: maxOrder + index + 1, // Assign sequential order values
        }));

    await taskRepository.createMany(subtasksData);
}

// `keepIds` are subtasks the caller's list could not have meant to drop.
async function updateSubtasks(taskId, subtasks, userId, { keepIds = [] } = {}) {
    if (!subtasks || !Array.isArray(subtasks)) return;

    const existingSubtasks = await taskRepository.findChildren(taskId, userId);

    const subtasksToKeep = subtasks.filter((s) => s.id && !s.isNew);
    const subtasksToDelete = existingSubtasks.filter(
        (existing) =>
            !keepIds.includes(existing.id) &&
            !subtasksToKeep.find((keep) => keep.id === existing.id)
    );

    if (subtasksToDelete.length > 0) {
        if (
            subtasksToDelete.length === existingSubtasks.length &&
            subtasks.length === 0
        ) {
            logError(
                'WARNING: Attempting to delete all subtasks with empty array:',
                {
                    taskId,
                    userId,
                    existingCount: existingSubtasks.length,
                    providedCount: subtasks.length,
                    subtasksToDelete: subtasksToDelete.map((s) => ({
                        id: s.id,
                        name: s.name,
                        parent_task_id: s.parent_task_id,
                    })),
                }
            );
        }

        await taskRepository.destroyMany({
            where: {
                id: subtasksToDelete.map((s) => s.id),
                user_id: userId,
            },
        });
    }

    // Update order for all subtasks to reflect their position in the array
    const allSubtasksToUpdate = subtasks.filter((s) => s.id);

    const subtasksToUpdate = subtasks.filter(
        (s) =>
            s.id &&
            ((s.isEdited && s.name && s.name.trim()) || s._statusChanged)
    );

    if (subtasksToUpdate.length > 0 || allSubtasksToUpdate.length > 0) {
        const updatePromises = allSubtasksToUpdate.map((subtask, index) => {
            const updateData = {
                order: index + 1, // Update order based on position in array
            };

            if (subtasksToUpdate.includes(subtask)) {
                if (subtask.isEdited && subtask.name && subtask.name.trim()) {
                    updateData.name = subtask.name.trim();
                }

                if (subtask._statusChanged || subtask.status !== undefined) {
                    updateData.status = parseStatus(subtask.status);

                    if (
                        updateData.status === Task.STATUS.DONE &&
                        !subtask.completed_at
                    ) {
                        updateData.completed_at = new Date();
                    } else if (updateData.status !== Task.STATUS.DONE) {
                        updateData.completed_at = null;
                    }
                }

                if (subtask.priority !== undefined) {
                    updateData.priority = parsePriority(subtask.priority);
                }
            }

            return taskRepository.bulkUpdate(updateData, {
                where: { id: subtask.id, user_id: userId },
            });
        });

        await Promise.all(updatePromises);
    }

    const newSubtasks = subtasks.filter(
        (s) => s.isNew && s.name && s.name.trim()
    );

    if (newSubtasks.length > 0) {
        await createSubtasks(taskId, newSubtasks, userId);
    }
}

module.exports = {
    MOVE_FIELDS,
    validateSubtasksInput,
    placementOf,
    samePlacement,
    canWriteContainer,
    accessChangesAfterMove,
    moveSubtaskUnder,
    moveSubtasksWithParent,
    revokeSharesAfterMove,
    getSubtasks,
    createSubtasks,
    updateSubtasks,
};
