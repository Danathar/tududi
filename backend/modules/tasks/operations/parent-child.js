const { Task } = require('../../../models');
const { Op } = require('sequelize');
const taskRepository = require('../repository');
const { logError } = require('../../../services/logService');

// Cancelled and archived subtasks keep their status, and subtasks already
// done keep their completed_at. Otherwise reopening the parent would later
// reset them to not started and the cancelled state would be lost. A done
// subtask with no completed_at gets one, so every completed subtask is dated.
async function completeAllSubtasks(parentTaskId, userId, excludeIds = []) {
    try {
        const result = await taskRepository.updateChildrenWithConditions(
            parentTaskId,
            userId,
            {
                status: Task.STATUS.DONE,
                completed_at: new Date(),
            },
            {
                [Op.or]: [
                    {
                        status: {
                            [Op.notIn]: [
                                Task.STATUS.DONE,
                                Task.STATUS.ARCHIVED,
                                Task.STATUS.CANCELLED,
                            ],
                        },
                    },
                    { status: Task.STATUS.DONE, completed_at: null },
                ],
            },
            excludeIds
        );
        return result[0] > 0;
    } catch (error) {
        logError('Error completing all subtasks:', error);
        return false;
    }
}

async function cancelAllSubtasks(parentTaskId, userId, excludeIds = []) {
    try {
        const result = await taskRepository.updateChildrenWithConditions(
            parentTaskId,
            userId,
            {
                status: Task.STATUS.CANCELLED,
            },
            {
                status: {
                    [Op.notIn]: [
                        Task.STATUS.DONE,
                        Task.STATUS.ARCHIVED,
                        Task.STATUS.CANCELLED,
                    ],
                },
            },
            excludeIds
        );
        return result[0] > 0;
    } catch (error) {
        logError('Error cancelling all subtasks:', error);
        return false;
    }
}

async function uncancelAllSubtasks(parentTaskId, userId, excludeIds = []) {
    try {
        const result = await taskRepository.updateChildrenWithConditions(
            parentTaskId,
            userId,
            {
                status: Task.STATUS.NOT_STARTED,
            },
            {
                status: {
                    [Op.in]: [Task.STATUS.CANCELLED],
                },
            },
            excludeIds
        );
        return result[0] > 0;
    } catch (error) {
        logError('Error uncancelling all subtasks:', error);
        return false;
    }
}

async function undoneAllSubtasks(parentTaskId, userId, excludeIds = []) {
    try {
        const result = await taskRepository.updateChildrenWithConditions(
            parentTaskId,
            userId,
            {
                status: Task.STATUS.NOT_STARTED,
                completed_at: null,
            },
            {
                status: {
                    [Op.in]: [Task.STATUS.DONE],
                },
            },
            excludeIds
        );
        return result[0] > 0;
    } catch (error) {
        logError('Error undoing all subtasks:', error);
        return false;
    }
}

async function handleParentChildOnStatusChange(
    task,
    oldStatus,
    newStatus,
    userId,
    // Subtasks the caller has already written itself (an import row of
    // their own); the cascade leaves them alone.
    excludeIds = []
) {
    let parentChildLogicExecuted = false;

    const directSubtasksQuery = await taskRepository.findChildren(
        task.id,
        userId,
        { attributes: ['id', 'name', 'status', 'parent_task_id'] }
    );

    if (
        directSubtasksQuery.length > 0 &&
        (!task.Subtasks || task.Subtasks.length === 0)
    ) {
        task.Subtasks = directSubtasksQuery;
    }

    if (task.Subtasks && task.Subtasks.length > 0) {
        if (newStatus === Task.STATUS.DONE) {
            const subtasksUpdated = await completeAllSubtasks(
                task.id,
                userId,
                excludeIds
            );
            if (subtasksUpdated) {
                parentChildLogicExecuted = true;
            }
        } else if (newStatus === Task.STATUS.CANCELLED) {
            const subtasksUpdated = await cancelAllSubtasks(
                task.id,
                userId,
                excludeIds
            );
            if (subtasksUpdated) {
                parentChildLogicExecuted = true;
            }
        } else if (oldStatus === Task.STATUS.DONE || oldStatus === 'done') {
            const subtasksUpdated = await undoneAllSubtasks(
                task.id,
                userId,
                excludeIds
            );
            if (subtasksUpdated) {
                parentChildLogicExecuted = true;
            }
        } else if (
            oldStatus === Task.STATUS.CANCELLED ||
            oldStatus === 'cancelled'
        ) {
            const subtasksUpdated = await uncancelAllSubtasks(
                task.id,
                userId,
                excludeIds
            );
            if (subtasksUpdated) {
                parentChildLogicExecuted = true;
            }
        }
    }

    return parentChildLogicExecuted;
}

module.exports = {
    completeAllSubtasks,
    undoneAllSubtasks,
    cancelAllSubtasks,
    uncancelAllSubtasks,
    handleParentChildOnStatusChange,
};
