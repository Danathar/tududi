const { Project, Task, Area, Goal, Person } = require('../../../models');
const permissionsService = require('../../../services/permissionsService');
const { getWorkspaceUserIds } = require('../../../services/workspaceMembers');
const peopleRepository = require('../../people/repository');
const { ForbiddenError, ValidationError } = require('../../../shared/errors');

function isUid(value) {
    const str = value.toString().trim();
    return isNaN(Number(str)) || !Number.isInteger(Number(str));
}

const MAX_TASK_UID_LENGTH = 255;

// Tasks created by CalDAV clients (tasks.org, DAVx5, iOS Reminders) keep the
// remote VTODO UID, which is not a Tududi nanoid. Route params must therefore
// accept any non-empty identifier and let the database lookup decide.
function isValidTaskUid(value) {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_TASK_UID_LENGTH
    );
}

async function validateProjectAccess(
    projectIdOrUid,
    userId,
    { transaction } = {}
) {
    if (!projectIdOrUid || !projectIdOrUid.toString().trim()) {
        return null;
    }

    const value = projectIdOrUid.toString().trim();
    const where = isUid(value) ? { uid: value } : { id: value };
    const project = await Project.findOne({ where, transaction });
    if (!project) {
        throw new ValidationError('Invalid project.');
    }

    const projectAccess = await permissionsService.getAccess(
        userId,
        'project',
        project.uid,
        { transaction }
    );
    const isOwner = project.user_id === userId;
    const canWrite =
        isOwner || projectAccess === 'rw' || projectAccess === 'admin';

    if (!canWrite) {
        throw new ForbiddenError('Forbidden');
    }

    return project.id;
}

// `taskId` is the task being re-parented, when it already exists. A task may
// not become its own parent, nor a subtask of one of its own subtasks: every
// list filters on parent_task_id IS NULL, so a cycle hides all of its tasks.
async function validateParentTaskAccess(parentTaskId, userId, taskId = null) {
    if (!parentTaskId || !parentTaskId.toString().trim()) {
        return null;
    }

    const parentTask = await Task.findOne({
        where: { id: parentTaskId, user_id: userId },
    });
    // One answer whether the id is unused or another user's task: telling
    // the two apart, or naming the owner, lets any user map task ids to
    // accounts (#321).
    if (!parentTask) {
        throw new ValidationError('Invalid parent task.');
    }

    const parentAccess = await permissionsService.getAccess(
        userId,
        'task',
        parentTask.uid
    );
    const isOwner = parentTask.user_id === userId;
    const canWrite =
        isOwner || parentAccess === 'rw' || parentAccess === 'admin';

    if (!canWrite) {
        throw new ValidationError(
            'Invalid parent task. Insufficient permissions.'
        );
    }

    if (taskId !== null && taskId !== undefined) {
        await assertNoParentCycle(parentTask, taskId);
        await assertSameOwnerAsParent(parentTask, taskId);
    }

    return parentTaskId;
}

// Moving a parent can hand its subtasks to the parent's owner, so an editor
// who put someone else's task under their own could take it from its owner.
// A task already under this parent stays as it is.
async function assertSameOwnerAsParent(parentTask, taskId) {
    const task = await Task.findByPk(taskId, {
        attributes: ['user_id', 'parent_task_id'],
    });
    if (
        task &&
        task.user_id !== parentTask.user_id &&
        task.parent_task_id !== parentTask.id
    ) {
        throw new ValidationError(
            "Invalid parent task. Another user's task cannot become your subtask."
        );
    }
}

async function assertNoParentCycle(parentTask, taskId) {
    const cycleError = () =>
        new ValidationError(
            'Invalid parent task. A task cannot be its own parent or a subtask of its own subtask.'
        );
    const target = String(taskId);
    const seen = new Set();
    let current = parentTask;

    while (current) {
        const currentId = String(current.id);
        if (currentId === target) {
            throw cycleError();
        }
        if (seen.has(currentId) || !current.parent_task_id) {
            return;
        }
        seen.add(currentId);
        current = await Task.findByPk(current.parent_task_id, {
            attributes: ['id', 'parent_task_id'],
        });
    }
}

/**
 * Validates that defer_until date is not after the due_date for regular tasks,
 * or after the recurrence_end_date for recurring task instances.
 *
 * @param {string|Date|null} deferUntil - The defer until date
 * @param {string|Date|null} dueDate - The task due date
 * @param {string|Date|null|undefined} recurringParentEndDate - The parent task's recurrence end date
 *        undefined = not a recurring instance (apply strict validation)
 *        null = recurring instance with no end date (allow any defer_until)
 *        date = recurring instance with end date (validate against end date)
 * @throws {ValidationError} If defer_until is after the applicable end date
 *
 * Validation rules:
 * - If no defer_until or due_date: validation passes
 * - If recurringParentEndDate is undefined (not provided): regular task, defer_until must be <= due_date
 * - If recurringParentEndDate is null: infinite recurrence, any defer_until is allowed
 * - If recurringParentEndDate is a date: defer_until must be <= end date
 */
function validateDeferUntilAndDueDate(
    deferUntil,
    dueDate,
    recurringParentEndDate = undefined
) {
    // Both must be present to validate
    if (!deferUntil || !dueDate) {
        return;
    }

    const deferDate = new Date(deferUntil);
    const dueDateObj = new Date(dueDate);

    // Check if dates are valid
    if (isNaN(deferDate.getTime()) || isNaN(dueDateObj.getTime())) {
        return;
    }

    // Check if this is a recurring instance (parameter was explicitly passed)
    if (recurringParentEndDate !== undefined) {
        // If parent has null end date, it's infinite recurrence - allow any defer_until
        if (recurringParentEndDate === null) {
            return;
        }

        // Parent has an end date - validate against it
        const endDate = new Date(recurringParentEndDate);
        if (!isNaN(endDate.getTime())) {
            if (deferDate > endDate) {
                throw new ValidationError(
                    'Defer until date cannot be after the recurring task end date.'
                );
            }
            // Validation passes - defer can be after due_date but within recurrence bounds
            return;
        }

        // Invalid end date but has parent - treat as infinite recurrence
        return;
    }

    // Not a recurring instance - apply strict validation.
    // Due dates are date-only (no time picker), so treat them as end-of-day
    // so that any defer_until time on the same calendar day is allowed.
    const dueDateEndOfDay = new Date(dueDateObj);
    dueDateEndOfDay.setUTCHours(23, 59, 59, 999);
    if (deferDate > dueDateEndOfDay) {
        throw new ValidationError(
            'Defer until date cannot be after the due date.'
        );
    }
}

// Owners and anyone the area or goal is shared with read-write can file tasks
// under it. Anything else, including a missing row, gets the same error so
// ids cannot be probed.
async function canWriteTo(userId, resourceType, uid, { transaction } = {}) {
    const access = await permissionsService.getAccess(
        userId,
        resourceType,
        uid,
        { transaction }
    );
    return access === 'rw' || access === 'admin';
}

async function validateAreaAccess(areaIdOrUid, userId, { transaction } = {}) {
    if (!areaIdOrUid || !areaIdOrUid.toString().trim()) {
        return null;
    }

    const value = areaIdOrUid.toString().trim();
    const where = isUid(value) ? { uid: value } : { id: value };
    const area = await Area.findOne({ where, transaction });
    if (
        !area ||
        !(await canWriteTo(userId, 'area', area.uid, { transaction }))
    ) {
        throw new ValidationError('Invalid area.');
    }

    return area.id;
}

async function validateGoalAccess(goalIdOrUid, userId, { transaction } = {}) {
    if (!goalIdOrUid || !goalIdOrUid.toString().trim()) {
        return null;
    }

    const value = goalIdOrUid.toString().trim();
    const where = isUid(value) ? { uid: value } : { id: value };
    const goal = await Goal.findOne({ where, transaction });
    if (
        !goal ||
        !(await canWriteTo(userId, 'goal', goal.uid, { transaction }))
    ) {
        throw new ValidationError('Invalid goal.');
    }

    return goal.id;
}

// A new subtask is filed where its parent is. Owning the parent does not keep
// that place open: someone removed from a share must not keep adding to it.
// A parent owned by someone else was reached through a grant the caller checks.
async function assertCanPlaceUnder(parent, userId, options = {}) {
    if (!parent || parent.user_id !== userId) return;
    if (parent.project_id) {
        await validateProjectAccess(parent.project_id, userId, options);
        return;
    }
    await validateAreaAccess(parent.area_id, userId, options);
    await validateGoalAccess(parent.goal_id, userId, options);
}

// Assigning a task hands the assignee's account write access to it and sends
// them a notification, so the person must be one the caller could pick in the
// assignee list: one of their own cards, or the self-person of someone they
// work with (share partners, group members, and members of the task's
// project). Keeping the assignee a task already has is always allowed.
async function validateAssignee(
    assignedTo,
    userId,
    { projectId = null, currentAssignedTo = null } = {}
) {
    if (!assignedTo) return null;
    if (assignedTo === currentAssignedTo) return assignedTo;

    const person = await Person.findOne({
        where: { uid: String(assignedTo) },
        attributes: ['user_id', 'linked_user_id'],
        raw: true,
    });
    if (!person) throw new ValidationError('Invalid assignee.');
    if (person.user_id === userId) return assignedTo;

    const isSelfPerson = person.linked_user_id === person.user_id;
    if (isSelfPerson) {
        const allowed = new Set(await getWorkspaceUserIds(userId));
        if (projectId) {
            const project = await Project.findByPk(projectId, {
                attributes: ['uid', 'user_id'],
            });
            if (project) {
                allowed.add(project.user_id);
                (
                    await peopleRepository.findProjectCollaboratorUserIds(
                        project.uid
                    )
                ).forEach((id) => allowed.add(id));
            }
        }
        if (allowed.has(person.user_id)) return assignedTo;
    }

    throw new ValidationError('Invalid assignee.');
}

/**
 * Fetches the recurrence end date for a recurring parent task.
 * Used for validating defer_until dates on recurring task instances.
 *
 * @param {number|null|undefined} recurringParentId - The ID of the recurring parent task
 * @param {number} userId - The user ID for access control
 * @returns {Promise<Date|null|undefined>} The parent's recurrence_end_date, null (infinite), or undefined (no parent)
 *          - undefined: no recurring parent (not a recurring instance)
 *          - null: recurring parent with no end date (infinite recurrence)
 *          - Date: recurring parent with specific end date
 */
async function getRecurringParentEndDate(recurringParentId, userId) {
    // No parent ID provided - not a recurring instance
    if (!recurringParentId) return undefined;

    const parent = await Task.findOne({
        where: { id: recurringParentId, user_id: userId },
    });

    // Parent not found or no access - treat as non-recurring (undefined)
    if (!parent) return undefined;

    // Return the end date (null for infinite, Date for specific end)
    return parent.recurrence_end_date;
}

module.exports = {
    isValidTaskUid,
    validateProjectAccess,
    validateParentTaskAccess,
    validateDeferUntilAndDueDate,
    validateAreaAccess,
    validateGoalAccess,
    validateAssignee,
    assertCanPlaceUnder,
    getRecurringParentEndDate,
};
