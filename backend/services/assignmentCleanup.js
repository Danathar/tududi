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
// their own that had them as subtasks. That access ends with theirs, also on
// tasks that had left the project by then.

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

// A share row on a task can have replaced the one a share of a task further up,
// or of the goal above them all, wrote, since there is one row per user and
// task. Gives the row back to such a share and says whether there was one. It
// has to be the task owner's or one by someone `canOpen` says still holds the
// task. Only the owner of a task or goal can share it directly, so that is who
// shared it: the sharer on the row may be an area or goal owner whose share
// reached the same row later. A share gives no more than the level its sharer
// holds on the task. An accepted share goes before a pending one, then the one
// giving the most, then the task owner's. `acceptedOnly` leaves pending shares
// out.
async function giveRowBackToShareAbove(
    row,
    task,
    canOpen,
    { acceptedOnly = false } = {}
) {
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
    const usable = [];
    for (const { share, sharerId } of shares) {
        if (acceptedOnly && share.status !== 'accepted') continue;
        const byOwner = sharerId === task.user_id;
        if (!byOwner && !(await canOpen(sharerId))) continue;
        const held = await permissionsService.accessWithoutAssignment(
            sharerId,
            task.uid
        );
        const level = permissionsService.levelPassedOn(
            held,
            share.access_level
        );
        usable.push({ share, sharerId, byOwner, level });
    }
    if (usable.length === 0) return false;
    const isAccepted = (s) => s.share.status === 'accepted';
    const isRw = (s) => s.level === permissionsService.ACCESS.RW;
    usable.sort(
        (a, b) =>
            isAccepted(b) - isAccepted(a) ||
            isRw(b) - isRw(a) ||
            b.byOwner - a.byOwner
    );
    const [{ share, sharerId, level }] = usable;
    await row.update({
        access_level: level,
        status: share.status,
        granted_by_user_id: sharerId,
        source_action_id: share.source_action_id,
    });
    return true;
}

async function findAsync(items, matches) {
    for (const item of items) {
        if (await matches(item)) return item;
    }
    return null;
}

const holderAndSharer = (row) => `${row.user_id}:${row.granted_by_user_id}`;

const isSameRow = (a, b) => a.constructor === b.constructor && a.id === b.id;

// Whether the user writes to the task without leaning on any of the `unproven`
// rows.
async function writesWithout(unproven, userId, task) {
    const { RW } = permissionsService.ACCESS;
    const held = await permissionsService.accessWithoutAssignment(
        userId,
        task.uid
    );
    if (held !== RW) return false;
    const own = await permissionsService.accessWithoutShares(userId, task.uid);
    if (own === RW) return true;
    for (const Model of [Permission, GroupPermission]) {
        const rows = await Model.findAll({
            where: {
                user_id: userId,
                resource_type: 'task',
                resource_uid: task.uid,
                access_level: RW,
                status: 'accepted',
            },
        });
        if (rows.some((row) => !unproven.some((u) => isSameRow(u, row)))) {
            return true;
        }
    }
    return false;
}

// Whether the sharer named on a person's row now only shares the task with them
// read only. The row keeps the highest level anyone shared, so its write access
// can be left from an earlier sharer. False when no share by the named sharer is
// found, or when someone else's project share still gives write access, which
// giveRowBackToShareAbove would not find.
async function isSharedReadOnly(row, task) {
    if (!(row instanceof Permission)) return false;
    const { RW } = permissionsService.ACCESS;
    const sharerId = row.granted_by_user_id;
    const chain = await withParents(task);
    const top = chain[chain.length - 1];
    const ownUids = chain
        .slice(1)
        .filter((t) => t.user_id === sharerId)
        .map((t) => t.uid);
    const shares = await Permission.findAll({
        where: {
            user_id: row.user_id,
            resource_type: 'task',
            resource_uid: { [Op.in]: ownUids },
            propagation: 'direct',
        },
    });
    if (top.user_id === sharerId) {
        shares.push(...(await goalShareAbove(row.user_id, top)));
    }

    const filed = await Task.findAll({
        where: { id: { [Op.in]: chain.map((t) => t.id) } },
        attributes: ['project_id'],
        raw: true,
    });
    const projects = await Project.findAll({
        where: {
            id: { [Op.in]: filed.map((t) => t.project_id).filter(Boolean) },
        },
        attributes: ['uid'],
        raw: true,
    });
    const projectShares = await Permission.findAll({
        where: {
            user_id: row.user_id,
            resource_type: 'project',
            resource_uid: { [Op.in]: projects.map((p) => p.uid) },
        },
    });
    for (const share of projectShares) {
        if (share.granted_by_user_id === sharerId) {
            shares.push(share);
        } else if (
            share.access_level === RW &&
            (await permissionsService.accessWithoutAssignment(
                share.granted_by_user_id,
                task.uid
            )) === RW
        ) {
            return false;
        }
    }
    return shares.length > 0 && shares.every((s) => s.access_level !== RW);
}

// The write rows among `rows`, all on one task, that do not lead back to anyone
// who writes to it without them. Two people can name each other as sharer, so
// writers are traced outwards from those who need none of these rows. A row in
// `readOnly` is never traced: its named sharer does not give write access.
async function unprovenWriteRows(task, rows, readOnly) {
    let unproven = rows.filter(
        (row) => row.access_level === permissionsService.ACCESS.RW
    );
    let proven;
    do {
        proven = await findAsync(
            unproven,
            async (row) =>
                !readOnly.has(row) &&
                (await writesWithout(unproven, row.granted_by_user_id, task))
        );
        unproven = unproven.filter((row) => row !== proven);
    } while (proven);
    return unproven;
}

// A row keeps the highest level anyone shared but names only the latest sharer,
// so the one left behind it may hold or give less than the row does. Such rows
// are lowered to read only first, so that none of them counts for another. A
// share further up then takes a row over, at the level it gives; without one the
// row stays read only. A row already accepted is not traded for an unanswered
// share, which would close the task to its holder. A row goes back to read write
// and to the sharer it named before if that one turns out to hold write access
// once another row is handed over, unless that would accept an unanswered share.
// It is never raised to what a sharer it was handed to holds, since it is bound
// by the level of that share too.
async function capRowsOfTask(task, canOpen, rows) {
    const { RO, RW } = permissionsService.ACCESS;
    const readOnly = new Set();
    for (const row of rows) {
        if (row.access_level === RW && (await isSharedReadOnly(row, task))) {
            readOnly.add(row);
        }
    }
    let lowered = await unprovenWriteRows(task, rows, readOnly);
    const before = new Map();
    for (const row of lowered) {
        before.set(row, {
            granted_by_user_id: row.granted_by_user_id,
            // Group rows have no source action.
            ...(row instanceof Permission && {
                source_action_id: row.source_action_id,
            }),
            status: row.status,
        });
        await row.update({ access_level: RO });
    }

    let raised = lowered.length > 0;
    while (raised) {
        raised = false;
        for (const row of lowered) {
            const original = before.get(row);
            const restorable =
                !readOnly.has(row) &&
                row.status === original.status &&
                (await permissionsService.accessWithoutAssignment(
                    original.granted_by_user_id,
                    task.uid
                )) === RW;
            if (restorable) {
                await row.update({ ...original, access_level: RW });
            } else if (row instanceof Permission) {
                await giveRowBackToShareAbove(row, task, canOpen, {
                    acceptedOnly: row.status === 'accepted',
                });
            }
            if (row.access_level === RW) raised = true;
        }
        lowered = lowered.filter((row) => row.access_level !== RW);
    }
}

// Only rows on the same task can lean on each other, so each task is capped on
// its own.
async function capKeptRows(kept) {
    const byTask = new Map();
    for (const { row, task, canOpen } of kept) {
        if (!byTask.has(task.id)) {
            byTask.set(task.id, { task, canOpen, rows: [] });
        }
        byTask.get(task.id).rows.push(row);
    }
    for (const { task, canOpen, rows } of byTask.values()) {
        await capRowsOfTask(task, canOpen, rows);
    }
}

// Removes the passed-on rows on one task that no longer lead back to someone
// with access of their own. Two people can hold rows granted by each other, so
// a sharer's own row is not enough: it has to be traced to its source too.
// Returns the rows it kept by tracing them, still to be capped.
async function dropUnbackedRows(task, rows, projectShares) {
    // Shared by the owner, on its own or along with the project.
    const isBacked = (row) =>
        row.propagation === 'direct' ||
        row.granted_by_user_id === task.user_id ||
        projectShares.has(holderAndSharer(row));
    let open = rows.filter((row) => !isBacked(row));
    if (open.length === 0) return [];
    const kept = [];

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
        let backed = await findAsync(open, (row) =>
            canOpen(row.granted_by_user_id)
        );
        if (!backed) {
            backed = await findAsync(
                open,
                (row) =>
                    row instanceof Permission &&
                    giveRowBackToShareAbove(row, task, canOpen)
            );
        }
        if (!backed) break;
        addHolder(backed);
        kept.push({ row: backed, task, canOpen });
        open = open.filter((row) => row !== backed);
    }
    for (const row of open) await row.destroy();
    return kept;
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
// other people's tasks with a row the user granted. Both are needed: a later
// share by someone else replaces the sharer on a row, and a task can be put
// under another parent after that one left the project.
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
                propagation: 'inherited',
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
// Only the owner of a task can share it directly, so direct rows are left
// alone.
async function dropOnwardShares(tasks, projectShares = new Set()) {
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
    const kept = [];
    for (const task of tasks) {
        const rows = rowsByUid.get(task.uid);
        kept.push(...(await dropUnbackedRows(task, rows, projectShares)));
    }
    return kept;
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
    const kept = await dropOnwardShares(tasks, await sharesOfProject(project));
    // Whoever holds the project such a task is in now opens it through that
    // project, so its shares need no exception here.
    const keptElsewhere = await dropOnwardShares(
        await passedOnTasksThatLeft(user.id, project, tasks)
    );
    // Only now is every row that no longer counts gone.
    await capKeptRows([...kept, ...keptElsewhere]);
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
