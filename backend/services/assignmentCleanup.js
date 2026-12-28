'use strict';

const { Op } = require('sequelize');
const {
    Task,
    Project,
    Area,
    Goal,
    Person,
    User,
    Notification,
    Permission,
    GroupPermission,
    TaskEvent,
} = require('../models');
const permissionsService = require('./permissionsService');
const permissionSources = require('./permissionSources');
const { logError } = require('./logService');

// Assignment gives the assignee access to a task by itself, so a task stays
// open to someone after their access to its project ends unless it loses
// them as assignee. Called after every revoke with the users who may have
// lost access and the projects they may have lost: each pair is re-checked,
// and only users with no way left into the project are taken off its open
// tasks. The project owner gets one notification per project and user.
//
// The same people may have passed the project's tasks on, by sharing a task of
// their own that had them as subtasks. That access ends with theirs.

const TASK_ATTRIBUTES = [
    'id',
    'uid',
    'user_id',
    'parent_task_id',
    'status',
    'assigned_to',
];

const CLOSED_STATUSES = [
    Task.STATUS.DONE,
    Task.STATUS.ARCHIVED,
    Task.STATUS.CANCELLED,
];

// The project uids a share on this resource reaches.
async function projectUidsUnder(resourceType, resourceUid) {
    if (resourceType === 'project') return [resourceUid];
    if (resourceType !== 'area' && resourceType !== 'goal') return [];
    const model = resourceType === 'area' ? Area : Goal;
    const container = await model.findOne({
        where: { uid: resourceUid },
        attributes: ['id'],
        raw: true,
    });
    if (!container) return [];
    const projects = await Project.findAll({
        where: { [`${resourceType}_id`]: container.id },
        attributes: ['uid'],
        raw: true,
    });
    return projects.map((p) => p.uid);
}

// Every task in the project, subtasks included (they don't always carry
// their own project_id).
async function projectTasks(projectId) {
    const tasks = [];
    const seen = new Set();
    let level = await Task.findAll({
        where: { project_id: projectId },
        attributes: TASK_ATTRIBUTES,
        raw: true,
    });
    while (level.length > 0) {
        const fresh = level.filter((t) => !seen.has(t.id));
        if (fresh.length === 0) break;
        fresh.forEach((t) => seen.add(t.id));
        tasks.push(...fresh);
        level = await Task.findAll({
            where: { parent_task_id: { [Op.in]: fresh.map((t) => t.id) } },
            attributes: TASK_ATTRIBUTES,
            raw: true,
        });
    }
    return tasks;
}

// The task uids shared with the user on their own (not through the project),
// which keep the task and its subtasks theirs.
async function directlySharedTaskUids(userId, tasks) {
    if (tasks.length === 0) return new Set();
    const rows = await permissionSources.findAccepted(
        {
            user_id: userId,
            resource_type: 'task',
            resource_uid: tasks.map((t) => t.uid),
            propagation: 'direct',
        },
        ['resource_uid']
    );
    return new Set(rows.map((r) => r.resource_uid));
}

// The task followed by every task above it, nearest first.
async function withParents(task) {
    const chain = [task];
    const seen = new Set([task.id]);
    let parentId = task.parent_task_id;
    while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = await Task.findByPk(parentId, {
            attributes: TASK_ATTRIBUTES,
            raw: true,
        });
        if (!parent) break;
        chain.push(parent);
        parentId = parent.parent_task_id;
    }
    return chain;
}

// The project owner's open tasks that are assigned to the user and were in the
// project before, by themselves or under a task that was, as their history
// says. One the user can open in another way stays theirs.
async function assignedTasksThatLeft(user, personUids, project, tasks) {
    const inProject = new Set(tasks.map((t) => t.id));
    const candidates = await Task.findAll({
        where: {
            user_id: project.user_id,
            assigned_to: { [Op.in]: personUids },
        },
        attributes: TASK_ATTRIBUTES,
        raw: true,
    });
    const left = [];
    for (const task of candidates) {
        if (inProject.has(task.id) || CLOSED_STATUSES.includes(task.status)) {
            continue;
        }
        const chain = await withParents(task);
        const moves = await TaskEvent.findAll({
            where: {
                task_id: { [Op.in]: chain.map((t) => t.id) },
                event_type: 'project_id_changed',
            },
        });
        const wasInProject = moves.some(
            (move) => Number(move.old_value?.project_id) === project.id
        );
        if (!wasInProject) continue;
        if ((await directlySharedTaskUids(user.id, chain)).size > 0) continue;
        if (
            await permissionsService.holdsTaskWithoutAssignment(
                user.id,
                task.uid
            )
        ) {
            continue;
        }
        left.push(task);
    }
    return left;
}

// The user's direct share of the goal the top task of a chain is filed under.
// As in the goal cascade, a goal share covers only its owner's top tasks. It
// writes rows only when it is made, so it counts only if the user has a row on
// the top task: one filed under the goal later was never given to them.
async function goalShareAbove(userId, topTask) {
    const onTop = await Permission.count({
        where: {
            user_id: userId,
            resource_type: 'task',
            resource_uid: topTask.uid,
        },
    });
    if (onTop === 0) return [];
    const top = await Task.findByPk(topTask.id, {
        attributes: ['goal_id', 'user_id'],
        raw: true,
    });
    if (!top?.goal_id) return [];
    const goal = await Goal.findByPk(top.goal_id, {
        attributes: ['uid', 'user_id'],
        raw: true,
    });
    if (!goal || goal.user_id !== top.user_id) return [];
    return Permission.findAll({
        where: {
            user_id: userId,
            resource_type: 'goal',
            resource_uid: goal.uid,
            propagation: 'direct',
        },
    });
}

// A share row on a task can have replaced the one a share of a task further up,
// or of the goal above them all, wrote, since there is one row per user and
// task. Gives the row back to such a share, the task owner's first, else one by
// someone who can still open the task, and says whether there was one.
async function giveRowBackToShareAbove(row, task) {
    const chain = await withParents(task);
    const above = chain.slice(1).map((t) => t.uid);
    const taskShares = await Permission.findAll({
        where: {
            user_id: row.user_id,
            resource_type: 'task',
            resource_uid: { [Op.in]: above },
            propagation: 'direct',
        },
    });
    const shares = [
        ...taskShares,
        ...(await goalShareAbove(row.user_id, chain[chain.length - 1])),
    ];
    let share = shares.find((s) => s.granted_by_user_id === task.user_id);
    for (const candidate of share ? [] : shares) {
        if (
            await permissionsService.holdsTaskWithoutAssignment(
                candidate.granted_by_user_id,
                task.uid
            )
        ) {
            share = candidate;
            break;
        }
    }
    if (!share) return false;
    await row.update({
        access_level: share.access_level,
        status: share.status,
        granted_by_user_id: share.granted_by_user_id,
        source_action_id: share.source_action_id,
    });
    return true;
}

// Takes back what the user passed on: rows a share of theirs wrote on someone
// else's task that they cannot open themselves any more. Whoever loses such a
// row may have passed the task on as well, so they are looked at next. Only
// the owner of a task can share it directly, so those rows are left alone.
async function dropOnwardShares(userId, tasks) {
    const byUid = new Map(tasks.map((t) => [t.uid, t]));
    const queue = [userId];
    const seen = new Set(queue);
    while (queue.length > 0) {
        const sharerId = queue.shift();
        const taskUids = tasks
            .filter((t) => t.user_id !== sharerId)
            .map((t) => t.uid);
        for (const Model of [Permission, GroupPermission]) {
            const rows = await Model.findAll({
                where: {
                    granted_by_user_id: sharerId,
                    resource_type: 'task',
                    resource_uid: { [Op.in]: taskUids },
                    propagation: 'inherited',
                },
            });
            for (const row of rows) {
                if (
                    await permissionsService.holdsTaskWithoutAssignment(
                        sharerId,
                        row.resource_uid
                    )
                ) {
                    continue;
                }
                const task = byUid.get(row.resource_uid);
                if (
                    Model === Permission &&
                    (await giveRowBackToShareAbove(row, task))
                ) {
                    continue;
                }
                await row.destroy();
                if (!seen.has(row.user_id)) {
                    seen.add(row.user_id);
                    queue.push(row.user_id);
                }
            }
        }
    }
}

async function notifyProjectOwner(project, user, taskUids) {
    const count = taskUids.length;
    const userLabel = user?.name || user?.email || 'A member';
    const tasksLabel = count === 1 ? '1 task' : `${count} tasks`;
    await Notification.createNotification({
        userId: project.user_id,
        type: 'system',
        title: `${tasksLabel} in "${project.name}" were unassigned`,
        message: `${userLabel} no longer has access to "${project.name}", so their open tasks there were unassigned.`,
        data: {
            reason: 'assignee_lost_access',
            projectUid: project.uid,
            projectName: project.name,
            count,
            taskUids,
            unassignedUserId: user?.id || null,
            unassignedUserName: user?.name || null,
        },
    });
}

async function cleanupUserProject(user, personUids, project) {
    const access = await permissionsService.getAccess(
        user.id,
        'project',
        project.uid
    );
    if (access !== 'none') return;

    const tasks = await projectTasks(project.id);
    await dropOnwardShares(user.id, tasks);
    if (personUids.length === 0) return;

    const assigned = tasks.filter(
        (t) =>
            personUids.includes(t.assigned_to) &&
            !CLOSED_STATUSES.includes(t.status)
    );
    const left = await assignedTasksThatLeft(user, personUids, project, tasks);
    if (assigned.length === 0 && left.length === 0) return;

    const direct = await directlySharedTaskUids(user.id, tasks);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const sharedOnItsOwn = (task) => {
        for (let t = task; t; t = byId.get(t.parent_task_id)) {
            if (direct.has(t.uid)) return true;
        }
        return false;
    };

    const unassigned = [];
    const lost = assigned.filter((task) => !sharedOnItsOwn(task));
    for (const task of [...lost, ...left]) {
        // One update per task so task hooks (webhooks) still fire.
        const row = await Task.findByPk(task.id);
        if (!row || !personUids.includes(row.assigned_to)) continue;
        await row.update({ assigned_to: null });
        unassigned.push(row.uid);
    }

    if (unassigned.length > 0 && project.user_id !== user.id) {
        await notifyProjectOwner(project, user, unassigned);
    }
}

// pairs: [{ userId, projectUid }]. Never throws: the revoke has already
// happened and must not be reported as failed because of this.
async function unassignAfterAccessLoss(pairs) {
    try {
        const byUser = new Map();
        for (const { userId, projectUid } of pairs || []) {
            if (!userId || !projectUid) continue;
            if (!byUser.has(userId)) byUser.set(userId, new Set());
            byUser.get(userId).add(projectUid);
        }

        for (const [userId, projectUids] of byUser) {
            const persons = await Person.findAll({
                where: { linked_user_id: userId },
                attributes: ['uid'],
                raw: true,
            });
            const personUids = persons.map((p) => p.uid);

            const user = await User.findByPk(userId, {
                attributes: ['id', 'name', 'email'],
                raw: true,
            });
            if (!user) continue;

            const projects = await Project.findAll({
                where: { uid: { [Op.in]: Array.from(projectUids) } },
                attributes: ['id', 'uid', 'name', 'user_id'],
                raw: true,
            });
            for (const project of projects) {
                await cleanupUserProject(user, personUids, project);
            }
        }
    } catch (error) {
        logError(error, 'Failed to unassign tasks after access ended');
    }
}

// The same, for one user losing a share on a project, area or goal.
async function unassignAfterShareRevoke(userId, resourceType, resourceUid) {
    try {
        const projectUids = await projectUidsUnder(resourceType, resourceUid);
        await unassignAfterAccessLoss(
            projectUids.map((projectUid) => ({ userId, projectUid }))
        );
    } catch (error) {
        logError(error, 'Failed to unassign tasks after a share was revoked');
    }
}

module.exports = {
    unassignAfterAccessLoss,
    unassignAfterShareRevoke,
};
