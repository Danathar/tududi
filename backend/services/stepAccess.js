'use strict';

const { sequelize, Action, Task } = require('../models');
const { applyPerms } = require('./applyPerms');
const permissionsService = require('./permissionsService');

// Owning a task does not open someone else's subtask under it when that person
// can open the task only because it is assigned to them: whoever owns a task
// sets who it is assigned to, so that would let them keep a task they moved
// there (see getAccess). A step the assignee adds is different: they put it
// there themselves. So the step gets a share row for the owner of the task,
// written only here, when the step is created. Moving a task writes none.
//
// An assignee who also has a share on the task gets the same row written: while
// the share lasts the step is open to the owner anyway, but taking the share
// back would close it although the task is still assigned to them.
//
// The row's source is an action on that owner's task, so it is dropped like a
// share of it once the step no longer sits under it (containerShareSync).

const STEP_ADDED = 'step_added';

const ATTRIBUTES = [
    'id',
    'uid',
    'user_id',
    'project_id',
    'parent_task_id',
    'assigned_to',
];

// The tasks from `taskId` up, nearest first, ending before one in a project:
// steps in a project are open through that project, and close with it.
async function looseTasksFrom(taskId) {
    const chain = [];
    const seen = new Set();
    let nextId = taskId;
    while (nextId && !seen.has(nextId)) {
        seen.add(nextId);
        const task = await Task.findByPk(nextId, {
            attributes: ATTRIBUTES,
            raw: true,
        });
        if (!task || task.project_id) break;
        chain.push(task);
        nextId = task.parent_task_id;
    }
    return chain;
}

// Call after `steps` were created under `parentId` by `creatorId`.
async function openNewStepsToOwnersAbove(parentId, steps, creatorId) {
    const loose = steps.filter((step) => !step.project_id);
    if (!parentId || loose.length === 0) return;

    const chain = await looseTasksFrom(parentId);
    if (chain.length === 0) return;
    const creatorPersonUids =
        await permissionsService.getMyPersonUids(creatorId);
    const handled = new Set([creatorId]);
    for (const above of chain) {
        if (handled.has(above.user_id)) continue;
        if (!creatorPersonUids.includes(above.assigned_to)) continue;
        // Further up, only an owner who can open the task the step was added
        // to: that task may have been moved under theirs. Owning a task above
        // it does not count here. That opens a moved task only while its owner
        // has a share on the task above, and this row would outlast the share.
        const onParent = await permissionsService.getAccess(
            above.user_id,
            'task',
            chain[0].uid,
            new Set(),
            { ignoreOwnedParents: true }
        );
        if (onParent !== permissionsService.ACCESS.RW) continue;
        handled.add(above.user_id);

        await sequelize.transaction(async (tx) => {
            const action = await Action.create(
                {
                    actor_user_id: creatorId,
                    verb: STEP_ADDED,
                    resource_type: 'task',
                    resource_uid: above.uid,
                    target_user_id: above.user_id,
                    access_level: 'rw',
                    metadata: null,
                },
                { transaction: tx }
            );
            await applyPerms(tx, {
                upserts: loose.map((step) => ({
                    userId: above.user_id,
                    resourceType: 'task',
                    resourceUid: step.uid,
                    accessLevel: 'rw',
                    propagation: 'inherited',
                    grantedByUserId: creatorId,
                    sourceActionId: action.id,
                })),
            });
        });
    }
}

module.exports = { openNewStepsToOwnersAbove };
