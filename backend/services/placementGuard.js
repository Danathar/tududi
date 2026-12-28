'use strict';

const { ForbiddenError } = require('../shared/errors');

// Someone who can edit a task or note they do not own may file it only where
// its owner can also reach. Otherwise a collaborator could move the item into
// a project, area, goal or parent task of their own, and that container would
// keep giving them access after the owner takes the share back.

const FIELDS = {
    project_id: 'project',
    area_id: 'area',
    goal_id: 'goal',
    parent_task_id: 'task',
};

function models() {
    return require('../models');
}

const MODEL_NAMES = {
    project: 'Project',
    area: 'Area',
    goal: 'Goal',
    task: 'Task',
};

async function ownerCanReach(ownerId, type, id, transaction) {
    const Model = models()[MODEL_NAMES[type]];
    const row = await Model.findByPk(id, {
        attributes:
            type === 'task'
                ? ['uid', 'user_id', 'project_id']
                : ['uid', 'user_id'],
        raw: true,
        transaction,
    });
    if (!row || row.user_id === ownerId) return true;
    // A task is open to whoever can open its project. Asked here as well,
    // since getAccess does not see a parent task the transaction created.
    if (
        row.project_id &&
        (await ownerCanReach(ownerId, 'project', row.project_id, transaction))
    ) {
        return true;
    }
    const permissionsService = require('./permissionsService');
    // Being assigned a task does not count: whoever controls the task sets
    // that, and can change it.
    const access = await permissionsService.getAccess(
        ownerId,
        type,
        row.uid,
        new Set(),
        { ignoreAssignment: true }
    );
    return access === 'rw' || access === 'admin';
}

// `changes` holds resolved ids (project_id, area_id, goal_id,
// parent_task_id); a field left out, cleared, or kept as it is passes. Pass the
// transaction when it may have created the container.
async function ownerCanFile(item, callerId, changes, { transaction } = {}) {
    if (!item || item.user_id === callerId) return true;
    for (const [field, type] of Object.entries(FIELDS)) {
        const next = changes[field];
        if (next === undefined || next === null || next == item[field]) {
            continue;
        }
        if (!(await ownerCanReach(item.user_id, type, next, transaction))) {
            return false;
        }
    }
    return true;
}

async function assertOwnerCanFile(item, callerId, changes, options) {
    if (!(await ownerCanFile(item, callerId, changes, options))) {
        throw new ForbiddenError('Only the owner can move this item there.');
    }
}

// A subtask lives in its parent's project. Moving one to another project
// takes it out from under the parent, or the parent's collaborators would
// still see it in the parent's subtask list. Sets changes.parent_task_id.
async function leaveParentOnProjectMove(task, changes, { transaction } = {}) {
    if (
        changes.project_id === undefined ||
        changes.project_id == task.project_id ||
        changes.parent_task_id !== undefined ||
        !task.parent_task_id
    ) {
        return;
    }
    const parent = await models().Task.findByPk(task.parent_task_id, {
        attributes: ['project_id'],
        transaction,
        raw: true,
    });
    if (!parent || parent.project_id != changes.project_id) {
        changes.parent_task_id = null;
    }
}

module.exports = {
    ownerCanFile,
    assertOwnerCanFile,
    leaveParentOnProjectMove,
};
