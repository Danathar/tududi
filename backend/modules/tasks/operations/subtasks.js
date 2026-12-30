const { Op } = require('sequelize');
const { Task, Tag, Project, Area } = require('../../../models');
const taskRepository = require('../repository');
const permissionsService = require('../../../services/permissionsService');
const { ownerCanFile } = require('../../../services/placementGuard');
const { openNewStepsToOwnersAbove } = require('../../../services/stepAccess');
const {
    revokeTaskSharesForMove,
} = require('../../../services/containerShareSync');
const { logError } = require('../../../services/logService');
const { deleteTask } = require('./deletion');
const { serializeTask } = require('../core/serializers');
const { parsePriority, parseStatus } = require('../core/parsers');
const { ValidationError } = require('../../../shared/errors');

// Reading a parent does not open every subtask under it: one may have been
// moved somewhere the caller cannot see.
async function readableSubtasks(userId, subtasks) {
    const access = await Promise.all(
        subtasks.map((subtask) =>
            subtask.user_id === userId
                ? permissionsService.ACCESS.RW
                : permissionsService.getAccess(userId, 'task', subtask.uid)
        )
    );
    return subtasks.filter(
        (_, i) => access[i] !== permissionsService.ACCESS.NONE
    );
}

// The same rule for the lists that load subtasks along with their tasks. Call
// it before serializeTasks, on the model instances the query returned.
async function hideUnreadableSubtasks(userId, tasks) {
    await Promise.all(
        tasks.map(async (task) => {
            if (!task.Subtasks?.length) return;
            const readable = await readableSubtasks(userId, task.Subtasks);
            // toJSON reads dataValues; a virtual occurrence is a plain object.
            if (task.dataValues) task.dataValues.Subtasks = readable;
            task.Subtasks = readable;
        })
    );
}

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
                // Without area_uid, a save that sends the subtask back
                // clears its area.
                {
                    model: Area,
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

    const readable = await readableSubtasks(userId, subtasks);
    const serializedSubtasks = await Promise.all(
        readable.map((subtask) => serializeTask(subtask, timezone))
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
// and project filters as its parent (#1425, upstream #2152).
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

// The part of a placement someone else's subtask may take: each field its owner
// can reach, the others stay as they are.
async function placementOwnerCanReach(subtask, callerId, placement, options) {
    const allowed = {};
    for (const [field, id] of Object.entries(placement)) {
        if (await ownerCanFile(subtask, callerId, { [field]: id }, options)) {
            allowed[field] = id;
        }
    }
    return allowed;
}

// Call after a task was saved, with its placement from before the save and,
// where the save could change it, the parent it was under:
// when the task moved, its subtasks move with it. Someone else's subtask that
// its owner could not reach there leaves the parent instead and stays in its
// project, or moving a parent would carry it out of its owner's hands. When the
// project stayed the same (only the goal or area changed) it stays under its
// parent and takes just what its owner can reach. Someone else's subtask that
// was already in a project other than the parent's keeps its own project, area
// and goal, since the parent's would pull it back out of where its owner put
// it. It leaves the parent only when the parent changes to a project its owner
// cannot reach.
async function moveSubtasksWithParent(
    task,
    placementBefore,
    callerId,
    { transaction, oldParentId = null } = {}
) {
    const placement = placementOf(task);
    if (samePlacement(placement, placementBefore)) return;
    const subtasks = await taskRepository.findAll(
        { parent_task_id: task.id },
        { transaction }
    );
    const projectChanged = placement.project_id != placementBefore.project_id;
    const handled = [];
    for (const subtask of subtasks) {
        const reachable = await ownerCanFile(subtask, callerId, placement, {
            transaction,
        });
        const movedAway =
            subtask.user_id !== callerId &&
            subtask.project_id &&
            subtask.project_id !== placementBefore.project_id;
        // When the parent moves where its owner cannot reach, it still leaves
        // the parent below, in the project it is in.
        if (movedAway && (!projectChanged || reachable)) {
            handled.push(subtask.id);
            continue;
        }
        if (reachable) continue;
        handled.push(subtask.id);
        if (!projectChanged) {
            const allowed = await placementOwnerCanReach(
                subtask,
                callerId,
                placement,
                { transaction }
            );
            await taskRepository.bulkUpdate(allowed, {
                where: { id: subtask.id },
                transaction,
            });
            continue;
        }
        // A subtask without a project of its own was in the parent's. It keeps
        // that one only if its owner can edit it: the parent may already have
        // been in a private project of the caller.
        const oldProjectId = subtask.project_id ?? placementBefore.project_id;
        const keepsProject = await ownerCanFile(
            subtask,
            callerId,
            { project_id: oldProjectId },
            { transaction }
        );
        const project_id = keepsProject ? oldProjectId : null;
        await taskRepository.bulkUpdate(
            { parent_task_id: null, project_id },
            { where: { id: subtask.id }, transaction }
        );
        // The parent's collaborators lose what they had through the parent.
        await revokeTaskSharesForMove(
            subtask.id,
            { project_id: oldProjectId, parent_task_id: task.id },
            { transaction }
        );
        // And through what was above the parent before this save: the
        // parent is read as it is saved now.
        if (oldParentId) {
            await revokeTaskSharesForMove(
                subtask.id,
                { parent_task_id: oldParentId },
                { transaction }
            );
        }
        // And through the parent's old goal. A call of its own: under a
        // parent, the goal is read from the parent as it is saved now.
        await revokeTaskSharesForMove(
            subtask.id,
            { goal_id: placementBefore.goal_id },
            { transaction }
        );
    }
    await taskRepository.bulkUpdate(placement, {
        where: { parent_task_id: task.id, id: { [Op.notIn]: handled } },
        transaction,
    });
}

// A new subtask goes after the ones already under the parent.
async function nextSubtaskOrder(parentTaskId) {
    const existingSubtasks = await taskRepository.findAll(
        { parent_task_id: parentTaskId },
        {
            attributes: ['order'],
            order: [['order', 'DESC NULLS LAST']],
            limit: 1,
        }
    );
    return (existingSubtasks[0]?.order ?? 0) + 1;
}

async function createSubtasks(parentTaskId, subtasks, userId) {
    if (!subtasks || !Array.isArray(subtasks)) return;

    const firstOrder = await nextSubtaskOrder(parentTaskId);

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
            order: firstOrder + index, // Assign sequential order values
        }));

    const created = await taskRepository.createMany(subtasksData);
    await openNewStepsToOwnersAbove(parentTaskId, created, userId);
}

async function updateSubtasks(taskId, subtasks, userId) {
    if (!subtasks || !Array.isArray(subtasks)) return;

    const existingSubtasks = await taskRepository.findChildren(taskId, userId);

    const subtasksToKeep = subtasks.filter((s) => s.id && !s.isNew);
    const subtasksToDelete = existingSubtasks.filter(
        (existing) => !subtasksToKeep.find((keep) => keep.id === existing.id)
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

        for (const subtask of subtasksToDelete) {
            await deleteTask(subtask);
        }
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
    placementOf,
    moveSubtasksWithParent,
    validateSubtasksInput,
    getSubtasks,
    readableSubtasks,
    hideUnreadableSubtasks,
    nextSubtaskOrder,
    createSubtasks,
    updateSubtasks,
};
