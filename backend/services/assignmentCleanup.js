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
    Action,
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
// their own that had them as subtasks. That access ends with theirs, also on
// tasks that had left the project by then. When they only drop to view only,
// edit rights they passed on end in the same way.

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

// The tasks that match, with every subtask under them.
async function tasksWithSubtasks(where) {
    const tasks = [];
    const seen = new Set();
    let level = await Task.findAll({
        where,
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

// Every task in the project, subtasks included (they don't always carry
// their own project_id).
const projectTasks = (projectId) =>
    tasksWithSubtasks({ project_id: projectId });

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

// Whether the user can edit the task without anyone but its owner having passed
// it on to them.
async function writesByOwnRight(userId, task) {
    const { RW } = permissionsService.ACCESS;
    if (
        (await permissionsService.taskAccessWithoutShares(userId, task.uid)) ===
        RW
    ) {
        return true;
    }
    const fromOwner = await permissionSources.countAccepted({
        user_id: userId,
        resource_type: 'task',
        resource_uid: task.uid,
        propagation: 'direct',
        access_level: RW,
        granted_by_user_id: task.user_id,
    });
    return fromOwner > 0;
}

// The last share of the item made with the user.
const latestGrant = (resourceType, resourceUid, userId, transaction) =>
    Action.findOne({
        where: {
            verb: 'share_grant',
            resource_type: resourceType,
            resource_uid: resourceUid,
            target_user_id: userId,
        },
        order: [['id', 'DESC']],
        transaction,
    });

// Accepting an invitation finds the waiting rows by the source on the shared
// item's own row, which a later share of the item at a lower level leaves
// alone. A row handed to a share still waiting takes that source, or accepting
// would miss it. A source from a share further up is not one of the item's.
async function invitationSource(share) {
    if (share.status !== 'pending' || !share.source_action_id) return null;
    const action = await Action.findOne({
        where: {
            id: share.source_action_id,
            resource_type: share.resource_type,
            resource_uid: share.resource_uid,
        },
        attributes: ['id'],
    });
    return action ? action.id : null;
}

// The best share of a task further up, or of the goal above them all, that
// still reaches the row's user, or null: one by the task owner or by someone
// `canOpen` says still holds the task. An accepted share goes first, then one
// that gives write access by someone who has it themselves (`writes`), then the
// task owner's. `counts` can leave shares out.
// Only the owner of a task or goal can share it directly, so that is who shared
// it: the sharer on the row may be an area or goal owner whose share reached the
// same row later. For the same reason the level and source are those of the
// share's own last grant, not the ones on its row, except for the source of a
// waiting invitation (see invitationSource).
async function bestShareAbove(row, task, canOpen, counts = () => true) {
    const chain = await withParents(task);
    const top = chain[chain.length - 1];
    const ownerByUid = new Map(chain.slice(1).map((t) => [t.uid, t.user_id]));
    const taskShares = await Permission.findAll({
        where: {
            user_id: row.user_id,
            resource_type: 'task',
            resource_uid: { [Op.in]: Array.from(ownerByUid.keys()) },
            propagation: 'direct',
        },
    });
    const shares = [
        ...taskShares.map((share) => ({
            share,
            sharerId: ownerByUid.get(share.resource_uid),
        })),
        // Such a goal belongs to the owner of the top task.
        ...(await goalShareAbove(row.user_id, top)).map((share) => ({
            share,
            sharerId: top.user_id,
        })),
    ];
    const { RW } = permissionsService.ACCESS;
    let best = null;
    for (const { share, sharerId } of shares) {
        if (!counts(share)) continue;
        const byOwner = sharerId === task.user_id;
        if (!byOwner && !(await canOpen(sharerId))) continue;
        const grant = await latestGrant(
            share.resource_type,
            share.resource_uid,
            row.user_id
        );
        const level = grant
            ? grant.access_level
            : levelGivenBy(share, sharerId);
        const sourceActionId =
            (await invitationSource(share)) ??
            (grant ? grant.id : share.source_action_id);
        const writes =
            level === RW &&
            (byOwner || (await writesByOwnRight(sharerId, task)));
        const rank =
            (share.status === 'accepted' ? 4 : 0) +
            (writes ? 2 : 0) +
            (byOwner ? 1 : 0);
        if (!best || rank > best.rank) {
            best = { share, sharerId, level, sourceActionId, writes, rank };
        }
    }
    return best;
}

// A share row on a task can have replaced the one a share further up wrote,
// since there is one row per user and task. Gives the row back to such a share,
// and says whether there was one.
async function giveRowBackToShareAbove(row, task, canOpen) {
    const best = await bestShareAbove(row, task, canOpen);
    if (!best) return false;
    await row.update({
        access_level: best.level,
        status: best.share.status,
        granted_by_user_id: best.sharerId,
        source_action_id: best.sourceActionId,
    });
    return true;
}

// Who can pass a moved task on: see bestShareAbove.
const holdsMovedTask = (task) => async (userId) =>
    (await permissionsService.holdsTaskWithoutShares(userId, task.uid)) ||
    (await directlySharedTaskUids(userId, [task])).size > 0;

// The same for a row whose share the task has just been moved away from: the
// values to hand it to another share, or null if none is left. `counts` says
// which shares the task was under before the move and still is. The row never
// gets a higher level than it had.
async function rowAfterMove(row, task, counts) {
    const best = await bestShareAbove(row, task, holdsMovedTask(task), counts);
    if (!best) return null;
    const { RO } = permissionsService.ACCESS;
    return {
        access_level: row.access_level === RO ? RO : best.level,
        status: best.share.status,
        granted_by_user_id: best.sharerId,
        source_action_id: best.sourceActionId,
    };
}

// The values for a direct write row that a share which no longer backs it had
// raised, or null if the owner last gave write access. It goes back to what the
// owner last shared the task itself with, unless a share that still counts
// gives write access.
//
// A move passes `counts`, or, while it is not committed yet, its `transaction`:
// nothing can be read about other shares then. lowerUnbackedWrites passes
// neither, having looked for another share already, and on null only makes the
// task owner the sharer.
async function directRowAfterMove(row, task, { counts, transaction } = {}) {
    const { RW } = permissionsService.ACCESS;
    const grant = await latestGrant('task', task.uid, row.user_id, transaction);
    const level = grant ? grant.access_level : levelGivenBy(row, task.user_id);
    if (level === RW) return null;

    if (counts) {
        const best = await bestShareAbove(
            row,
            task,
            holdsMovedTask(task),
            counts
        );
        if (best?.writes && best.share.status === 'accepted') {
            return {
                granted_by_user_id: best.sharerId,
                source_action_id: best.sourceActionId,
            };
        }
    }
    return {
        access_level: level,
        granted_by_user_id: task.user_id,
        source_action_id: grant ? grant.id : null,
    };
}

// The level the owner of an item gave with a direct share of it. A share further
// up can have raised the row, which then names that sharer (see applyPerms).
const levelGivenBy = (share, ownerId) =>
    share.granted_by_user_id === ownerId
        ? share.access_level
        : permissionsService.ACCESS.RO;

async function findAsync(items, matches) {
    for (const item of items) {
        if (await matches(item)) return item;
    }
    return null;
}

const holderAndSharer = (row) => `${row.user_id}:${row.granted_by_user_id}`;

// Removes the passed-on rows on one task that no longer lead back to someone
// with access of their own. Two people can hold rows granted by each other, so
// a sharer's own row is not enough: it has to be traced to its source too.
// A direct row that such a person raised goes back to what the owner gave,
// unless an accepted share further up still gives write access.
async function dropUnbackedRows(task, rows, projectShares) {
    // Shared by the owner, on its own or along with the project.
    const isBacked = (row) =>
        row.propagation === 'direct' ||
        row.granted_by_user_id === task.user_id ||
        projectShares.has(holderAndSharer(row));
    let open = rows.filter((row) => !isBacked(row));
    const raised = rows.filter(
        (row) =>
            row.propagation === 'direct' &&
            row.granted_by_user_id !== task.user_id &&
            !projectShares.has(holderAndSharer(row))
    );
    if (open.length === 0 && raised.length === 0) return;

    const holders = new Set();
    const addHolder = (row) => {
        if (row.status === 'accepted') holders.add(row.user_id);
    };
    rows.filter(isBacked).forEach(addHolder);

    const ownAccess = new Map();
    const canOpen = async (userId) => {
        if (holders.has(userId)) return true;
        if (!ownAccess.has(userId)) {
            ownAccess.set(
                userId,
                await permissionsService.holdsTaskWithoutShares(
                    userId,
                    task.uid
                )
            );
        }
        return ownAccess.get(userId);
    };

    while (open.length > 0) {
        // Follow every chain as it is before handing any row to another share.
        const backed =
            (await findAsync(open, (row) => canOpen(row.granted_by_user_id))) ||
            (await findAsync(
                open,
                (row) =>
                    row instanceof Permission &&
                    giveRowBackToShareAbove(row, task, canOpen)
            ));
        if (!backed) break;
        addHolder(backed);
        open = open.filter((row) => row !== backed);
    }
    for (const row of open) await row.destroy();
    for (const row of raised) {
        if (await canOpen(row.granted_by_user_id)) continue;
        const best = await bestShareAbove(row, task, canOpen);
        if (best?.writes && best.share.status === 'accepted') {
            await row.update({
                access_level: best.level,
                granted_by_user_id: best.sharerId,
                source_action_id: best.sourceActionId,
            });
            continue;
        }
        await row.update({
            access_level: levelGivenBy(row, task.user_id),
            granted_by_user_id: task.user_id,
        });
    }
}

// Lowers the write rows on one task to view only when nobody who can edit the
// task stands behind them, so nobody passes on more than they hold. As in
// dropUnbackedRows, a sharer's own write row has to be traced to its source, and
// a row can move to another share further up, here only to an accepted one that
// gives write access. Where dropUnbackedRows runs, it runs first.
async function lowerUnbackedWrites(task, rows, projectShares) {
    const { RO, RW } = permissionsService.ACCESS;
    // A direct write row naming someone else than the owner was raised by them.
    const isBacked = (row) =>
        row.granted_by_user_id === task.user_id ||
        projectShares.has(holderAndSharer(row));
    const writes = rows.filter((row) => row.access_level === RW);
    let open = writes.filter((row) => !isBacked(row));
    if (open.length === 0) return;

    const writers = new Set();
    const addWriter = (row) => {
        if (row.status === 'accepted') writers.add(row.user_id);
    };
    writes.filter(isBacked).forEach(addWriter);

    const ownAccess = new Map();
    const canEdit = async (userId) => {
        if (writers.has(userId)) return true;
        if (!ownAccess.has(userId)) {
            ownAccess.set(
                userId,
                await permissionsService.taskAccessWithoutShares(
                    userId,
                    task.uid
                )
            );
        }
        return ownAccess.get(userId) === RW;
    };
    const handToWriter = async (row) => {
        const best = await bestShareAbove(
            row,
            task,
            canEdit,
            (share) => share.status === 'accepted' && share.access_level === RW
        );
        if (best?.level !== RW) return false;
        await row.update({
            // An inherited row stands for the share it now names, so it takes
            // that share's status too. A waiting one would be missed by
            // accepting, which finds rows by source.
            ...(row.propagation !== 'direct' && { status: best.share.status }),
            granted_by_user_id: best.sharerId,
            source_action_id: best.sourceActionId,
        });
        return true;
    };

    while (open.length > 0) {
        const backed =
            (await findAsync(open, (row) => canEdit(row.granted_by_user_id))) ||
            (await findAsync(
                open,
                (row) => row instanceof Permission && handToWriter(row)
            ));
        if (!backed) break;
        addWriter(backed);
        open = open.filter((row) => row !== backed);
    }
    for (const row of open) {
        if (row.propagation !== 'direct') {
            await row.update({ access_level: RO });
            continue;
        }
        // Back to what the owner last gave, which can be write access.
        const given = await directRowAfterMove(row, task);
        await row.update(given || { granted_by_user_id: task.user_id });
    }
}

// Who holds a share of the project, and from whom.
async function sharesOfProject(project) {
    const shares = new Set();
    for (const Model of [Permission, GroupPermission]) {
        const rows = await Model.findAll({
            where: { resource_type: 'project', resource_uid: project.uid },
        });
        rows.forEach((row) => shares.add(holderAndSharer(row)));
    }
    return shares;
}

// Tasks outside the project that the user may have passed on: ones that were in
// it before, by themselves or under a task that was, as their history says, and
// other people's tasks with a row the user granted, among them a direct share
// that the user's share had raised. Both are needed: a later share by someone
// else replaces the sharer on a row, a task can be put under another parent
// after that one left the project, and a move is not always in the history.
async function passedOnTasksThatLeft(userId, project, tasks) {
    const moves = await TaskEvent.findAll({
        where: {
            event_type: 'project_id_changed',
            old_value: JSON.stringify({ project_id: project.id }),
        },
        attributes: ['task_id'],
        raw: true,
    });
    const moved = await tasksWithSubtasks({
        id: { [Op.in]: moves.map((move) => move.task_id) },
    });

    const grantedUids = [];
    for (const Model of [Permission, GroupPermission]) {
        const rows = await Model.findAll({
            where: {
                granted_by_user_id: userId,
                resource_type: 'task',
            },
            attributes: ['resource_uid'],
            raw: true,
        });
        grantedUids.push(...rows.map((row) => row.resource_uid));
    }
    const granted = await Task.findAll({
        where: {
            uid: { [Op.in]: grantedUids },
            user_id: { [Op.ne]: userId },
        },
        attributes: TASK_ATTRIBUTES,
        raw: true,
    });

    const left = new Map([...moved, ...granted].map((t) => [t.id, t]));
    tasks.forEach((t) => left.delete(t.id));
    return Array.from(left.values());
}

// Takes back what was passed on: rows a share by someone else than the owner
// wrote on the tasks, once nobody who can still open the task stands
// behind them. Every such row is checked, not only those the user who lost the
// project granted, since a later share by someone else replaces the sharer.
// Only the owner of a task can share it directly, so direct rows stay, at the
// level the owner or a remaining share further up gives. Rows that stay give
// write access only if someone who can edit the task stands behind them.
async function dropOnwardShares(
    tasks,
    { projectShares = new Set(), writesOnly = false } = {}
) {
    const steps = writesOnly
        ? [lowerUnbackedWrites]
        : [dropUnbackedRows, lowerUnbackedWrites];
    for (const settle of steps) {
        // Read again for the second step: the first one changes rows.
        const rowsByUid = await shareRowsByTask(tasks);
        for (const task of tasks) {
            await settle(task, rowsByUid.get(task.uid), projectShares);
        }
    }
}

// Every share row on the tasks, by task uid.
async function shareRowsByTask(tasks) {
    const rowsByUid = new Map(tasks.map((t) => [t.uid, []]));
    for (const Model of [Permission, GroupPermission]) {
        const onTasks = await Model.findAll({
            where: {
                resource_type: 'task',
                resource_uid: { [Op.in]: tasks.map((t) => t.uid) },
            },
        });
        onTasks.forEach((row) => rowsByUid.get(row.resource_uid).push(row));
    }
    return rowsByUid;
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
    if (access === permissionsService.ACCESS.RW) return;

    const tasks = await projectTasks(project.id);
    // Someone who can still view the project only loses what they passed on to
    // edit: no row is removed, also on tasks that left the project.
    const writesOnly = access !== permissionsService.ACCESS.NONE;
    await dropOnwardShares(tasks, {
        projectShares: await sharesOfProject(project),
        writesOnly,
    });
    // Whoever holds the project such a task is in now opens it through that
    // project, so its shares need no exception here.
    await dropOnwardShares(
        await passedOnTasksThatLeft(user.id, project, tasks),
        { writesOnly }
    );
    // Someone who can still view the project keeps the tasks assigned to them.
    if (access !== permissionsService.ACCESS.NONE) return;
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
    rowAfterMove,
    directRowAfterMove,
    unassignAfterAccessLoss,
    unassignAfterShareRevoke,
};
