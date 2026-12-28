const { Op } = require('sequelize');
const { Project, Task, Note, Area, Goal } = require('../models');
const permissionsService = require('./permissionsService');

function emptyChanges() {
    return { upserts: [], deletes: [] };
}

function pushUpsert(changes, u) {
    changes.upserts.push(u);
}
function pushDelete(changes, d) {
    changes.deletes.push(d);
}

async function collectProjectDescendants(projectId) {
    // tasks (all levels) and notes
    const rootTasks = await Task.findAll({
        where: { project_id: projectId },
        attributes: ['id', 'uid', 'parent_task_id'],
        raw: true,
    });
    const notes = await Note.findAll({
        where: { project_id: projectId },
        attributes: ['uid'],
        raw: true,
    });

    const taskUids = new Set();
    const queue = [...rootTasks];
    for (const t of rootTasks) taskUids.add(t.uid);
    while (queue.length) {
        const node = queue.shift();
        const children = await Task.findAll({
            where: { parent_task_id: node.id },
            attributes: ['id', 'uid'],
            raw: true,
        });
        for (const c of children) {
            if (!taskUids.has(c.uid)) {
                taskUids.add(c.uid);
                queue.push({ id: c.id });
            }
        }
    }
    return {
        taskUids: Array.from(taskUids),
        noteUids: notes.map((n) => n.uid),
    };
}

async function collectTaskSubtree(taskId, seedUid) {
    const taskUids = new Set(seedUid ? [seedUid] : []);
    const queue = [{ id: taskId }];
    while (queue.length) {
        const node = queue.shift();
        const children = await Task.findAll({
            where: { parent_task_id: node.id },
            attributes: ['id', 'uid'],
            raw: true,
        });
        for (const c of children) {
            if (!taskUids.has(c.uid)) {
                taskUids.add(c.uid);
                queue.push({ id: c.id });
            }
        }
    }
    return Array.from(taskUids);
}

// The tasks a change reaches, each with the level a grant writes on it.
// Someone else's task under a shared one is passed on only while whoever shares
// can open it: its owner may have taken their access back and left the task
// where it was. It is also passed on at no more than the level they hold on it,
// so a read-only member cannot give out write access. A task in the shared
// project itself (`projectId`) always goes with it. A revoke covers every task.
async function tasksToChange(action, taskUids, projectId = null) {
    const changes = taskUids.map((uid) => ({
        uid,
        accessLevel: action.accessLevel,
    }));
    if (action.verb !== 'share_grant' || taskUids.length === 0) {
        return changes;
    }
    const tasks = await Task.findAll({
        where: { uid: { [Op.in]: taskUids } },
        attributes: ['uid', 'user_id', 'project_id'],
        raw: true,
    });
    const heldByUid = new Map();
    for (const task of tasks) {
        if (task.user_id === action.actorUserId) continue;
        if (projectId && task.project_id === projectId) continue;
        heldByUid.set(
            task.uid,
            await permissionsService.accessWithoutAssignment(
                action.actorUserId,
                task.uid
            )
        );
    }
    const { NONE } = permissionsService.ACCESS;
    return changes
        .filter(({ uid }) => heldByUid.get(uid) !== NONE)
        .map(({ uid, accessLevel }) => ({
            uid,
            accessLevel: permissionsService.levelPassedOn(
                heldByUid.get(uid),
                accessLevel
            ),
        }));
}

// Emit the permission changes for one project and everything under it (tasks at
// all depths, notes). `projectPropagation` is 'direct' for a plain project share
// and 'inherited' when the project is being cascaded from an area or goal grant.
async function projectSubtreeChanges(
    changes,
    project,
    action,
    projectPropagation
) {
    const descendants = await collectProjectDescendants(project.id);
    const { noteUids } = descendants;
    const tasks = await tasksToChange(action, descendants.taskUids, project.id);

    if (action.verb === 'share_grant') {
        pushUpsert(changes, {
            userId: action.targetUserId,
            resourceType: 'project',
            resourceUid: project.uid,
            accessLevel: action.accessLevel,
            propagation: projectPropagation,
            grantedByUserId: action.actorUserId,
        });
        for (const { uid, accessLevel } of tasks)
            pushUpsert(changes, {
                userId: action.targetUserId,
                resourceType: 'task',
                resourceUid: uid,
                accessLevel,
                propagation: 'inherited',
                grantedByUserId: action.actorUserId,
            });
        for (const nuid of noteUids)
            pushUpsert(changes, {
                userId: action.targetUserId,
                resourceType: 'note',
                resourceUid: nuid,
                accessLevel: action.accessLevel,
                propagation: 'inherited',
                grantedByUserId: action.actorUserId,
            });
    } else if (action.verb === 'share_revoke') {
        pushDelete(changes, {
            userId: action.targetUserId,
            resourceType: 'project',
            resourceUid: project.uid,
        });
        for (const { uid } of tasks)
            pushDelete(changes, {
                userId: action.targetUserId,
                resourceType: 'task',
                resourceUid: uid,
            });
        for (const nuid of noteUids)
            pushDelete(changes, {
                userId: action.targetUserId,
                resourceType: 'note',
                resourceUid: nuid,
            });
    }
}

function taskUidChange(changes, action, task, propagation) {
    const { uid: taskUid, accessLevel } = task;
    if (action.verb === 'share_grant') {
        pushUpsert(changes, {
            userId: action.targetUserId,
            resourceType: 'task',
            resourceUid: taskUid,
            accessLevel,
            propagation,
            grantedByUserId: action.actorUserId,
        });
    } else if (action.verb === 'share_revoke') {
        pushDelete(changes, {
            userId: action.targetUserId,
            resourceType: 'task',
            resourceUid: taskUid,
        });
    }
}

async function calculateProjectPerms(ctx, action) {
    const changes = emptyChanges();
    const project = await Project.findOne({
        where: { uid: action.resourceUid },
        attributes: ['id', 'uid', 'user_id'],
        transaction: ctx.tx,
    });
    if (!project) return changes;

    await projectSubtreeChanges(changes, project, action, 'direct');
    return changes;
}

async function calculateTaskPerms(ctx, action) {
    // Handle single task subtree (task + subtasks)
    const changes = emptyChanges();
    const task = await Task.findOne({
        where: { uid: action.resourceUid },
        attributes: ['id'],
        transaction: ctx.tx,
    });
    if (!task) return changes;

    const tasks = await tasksToChange(
        action,
        await collectTaskSubtree(task.id, action.resourceUid)
    );
    for (const change of tasks) {
        taskUidChange(
            changes,
            action,
            change,
            change.uid === action.resourceUid ? 'direct' : 'inherited'
        );
    }

    return changes;
}

async function calculateNotePerms(ctx, action) {
    const changes = emptyChanges();
    if (action.verb === 'share_grant') {
        pushUpsert(changes, {
            userId: action.targetUserId,
            resourceType: 'note',
            resourceUid: action.resourceUid,
            accessLevel: action.accessLevel,
            propagation: 'direct',
            grantedByUserId: action.actorUserId,
        });
    } else if (action.verb === 'share_revoke') {
        pushDelete(changes, {
            userId: action.targetUserId,
            resourceType: 'note',
            resourceUid: action.resourceUid,
        });
    }
    return changes;
}

function containerRowChange(changes, action, resourceType, resourceUid) {
    if (action.verb === 'share_grant') {
        pushUpsert(changes, {
            userId: action.targetUserId,
            resourceType,
            resourceUid,
            accessLevel: action.accessLevel,
            propagation: 'direct',
            grantedByUserId: action.actorUserId,
        });
    } else if (action.verb === 'share_revoke') {
        pushDelete(changes, {
            userId: action.targetUserId,
            resourceType,
            resourceUid,
        });
    }
}

// Sharing an area cascades to every project the area owner keeps in it (except
// restricted ones), and each project's own task/note subtree. The area row itself is 'direct' so the share
// list, revoke and accept/decline set-move can find it; the projects and their
// children are 'inherited'. Projects added to the area later are covered by
// containerShareSync.syncProjectSharesFromContainer, not here.
async function calculateAreaPerms(ctx, action) {
    const changes = emptyChanges();
    const area = await Area.findOne({
        where: { uid: action.resourceUid },
        attributes: ['id', 'uid', 'user_id'],
        transaction: ctx.tx,
    });
    if (!area) return changes;

    containerRowChange(changes, action, 'area', area.uid);

    const projects = await Project.findAll({
        where: {
            area_id: area.id,
            user_id: area.user_id,
            visibility: 'area',
        },
        attributes: ['id', 'uid', 'user_id'],
        transaction: ctx.tx,
        raw: true,
    });
    for (const project of projects) {
        await projectSubtreeChanges(changes, project, action, 'inherited');
    }

    return changes;
}

// Sharing a goal cascades to its linked projects (and their subtrees, restricted
// projects left out) and to
// tasks assigned directly to the goal (plus their subtasks). Same 'direct' goal
// row + 'inherited' children shape as area sharing.
async function calculateGoalPerms(ctx, action) {
    const changes = emptyChanges();
    const goal = await Goal.findOne({
        where: { uid: action.resourceUid },
        attributes: ['id', 'uid', 'user_id'],
        transaction: ctx.tx,
    });
    if (!goal) return changes;

    containerRowChange(changes, action, 'goal', goal.uid);

    const projects = await Project.findAll({
        where: {
            goal_id: goal.id,
            user_id: goal.user_id,
            visibility: 'area',
        },
        attributes: ['id', 'uid', 'user_id'],
        transaction: ctx.tx,
        raw: true,
    });
    for (const project of projects) {
        await projectSubtreeChanges(changes, project, action, 'inherited');
    }

    // The goal owner's own tasks filed straight under the goal. Walk each
    // subtask tree. Someone else's task under it is not the goal owner's to
    // share. A revoke still covers every task, so rows an earlier version
    // wrote for other people's tasks go with the share.
    const goalTasks = await Task.findAll({
        where: {
            goal_id: goal.id,
            parent_task_id: null,
            ...(action.verb === 'share_revoke'
                ? {}
                : { user_id: goal.user_id }),
        },
        attributes: ['id', 'uid'],
        transaction: ctx.tx,
        raw: true,
    });
    for (const gt of goalTasks) {
        const tasks = await tasksToChange(
            action,
            await collectTaskSubtree(gt.id, gt.uid)
        );
        for (const change of tasks) {
            taskUidChange(changes, action, change, 'inherited');
        }
    }

    return changes;
}

async function calculateTagPerms() {
    // No-op for now (tags excluded from project cascade)
    return emptyChanges();
}

module.exports = {
    calculateProjectPerms,
    calculateTaskPerms,
    calculateNotePerms,
    calculateAreaPerms,
    calculateGoalPerms,
    calculateTagPerms,
    collectProjectDescendants,
    collectTaskSubtree,
    projectSubtreeChanges,
};
