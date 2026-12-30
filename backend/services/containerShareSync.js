'use strict';

const { Op } = require('sequelize');
const {
    sequelize,
    Permission,
    GroupPermission,
    GroupShare,
    Action,
    Area,
    Goal,
    Project,
    Task,
    Note,
} = require('../models');
const { applyPerms } = require('./applyPerms');
const {
    projectSubtreeChanges,
    collectTaskSubtree,
} = require('./permissionsCalculators');
const { mirrorContainerGrants } = require('./groupSharing');
const {
    rowAfterMove,
    directRowAfterMove,
    unassignAfterAccessLoss,
} = require('./assignmentCleanup');
const { logError } = require('./logService');

async function findContainers(tx, { area_id, goal_id }) {
    const containers = [];

    if (area_id) {
        const area = await Area.findByPk(area_id, {
            attributes: ['uid'],
            transaction: tx,
        });
        if (area) containers.push({ type: 'area', uid: area.uid });
    }

    if (goal_id) {
        const goal = await Goal.findByPk(goal_id, {
            attributes: ['uid'],
            transaction: tx,
        });
        if (goal) containers.push({ type: 'goal', uid: goal.uid });
    }

    return containers;
}

// Only an area or goal the project's owner can edit passes its sharing on
// to the project. A collaborator may have filed the project under a goal of
// their own; that must not let them choose who else sees the project.
async function ownerEditableContainers(ownerId, containers) {
    const permissionsService = require('./permissionsService');
    const editable = [];
    for (const container of containers) {
        const access = await permissionsService.getAccess(
            ownerId,
            container.type,
            container.uid
        );
        if (access === 'rw') editable.push(container);
    }
    return editable;
}

async function mirrorDirectShares(tx, project, containers) {
    const containerPerms = [];
    for (const container of containers) {
        containerPerms.push(
            ...(await Permission.findAll({
                where: {
                    resource_type: container.type,
                    resource_uid: container.uid,
                },
                transaction: tx,
                raw: true,
            }))
        );
    }

    if (containerPerms.length === 0) return;

    // One grant per target user: highest access wins, an accepted grant
    // beats a pending one.
    const byUser = new Map();
    for (const perm of containerPerms) {
        if (perm.user_id === project.user_id) continue;
        const current = byUser.get(perm.user_id);
        if (!current) {
            byUser.set(perm.user_id, perm);
            continue;
        }
        const better =
            (perm.access_level === 'rw' && current.access_level !== 'rw') ||
            (perm.status === 'accepted' && current.status !== 'accepted');
        if (better) byUser.set(perm.user_id, perm);
    }

    const changes = { upserts: [], deletes: [] };
    for (const perm of byUser.values()) {
        const before = changes.upserts.length;
        await projectSubtreeChanges(
            changes,
            {
                id: project.id,
                uid: project.uid,
                user_id: project.user_id,
            },
            {
                verb: 'share_grant',
                targetUserId: perm.user_id,
                actorUserId: perm.granted_by_user_id || project.user_id,
                accessLevel: perm.access_level,
            },
            'inherited'
        );
        for (let i = before; i < changes.upserts.length; i++) {
            changes.upserts[i].status = perm.status;
            changes.upserts[i].sourceActionId = perm.source_action_id;
        }
    }

    await applyPerms(tx, changes);
}

// When a project is created in (or moved into) a shared area or goal, mirror
// that container's shares onto the project and its task/note subtree, so a
// collaborator does not have to be re-invited for every new project. Rows are
// written with the same status and source_action_id as the container grant, so
// a still-pending invite does not leak the new project early and accepting or
// declining still moves the whole set together. Group grants on the container
// are mirrored the same way into group_permissions.
async function syncProjectSharesFromContainer(projectId) {
    try {
        await sequelize.transaction(async (tx) => {
            const project = await Project.findByPk(projectId, {
                attributes: [
                    'id',
                    'uid',
                    'user_id',
                    'area_id',
                    'goal_id',
                    'visibility',
                ],
                transaction: tx,
            });
            if (!project || project.visibility === 'restricted') return;

            const containers = await ownerEditableContainers(
                project.user_id,
                await findContainers(tx, project)
            );
            if (containers.length === 0) return;

            await mirrorDirectShares(tx, project, containers);
            await mirrorContainerGrants(tx, project, containers);
        });
    } catch (error) {
        // A failed mirror must not fail the project write; the owner can
        // re-share the container to reconcile.
        logError(error, `Failed to sync project shares (project ${projectId})`);
    }
}

// The project's tasks (with their parents) and note uids, for dropping the rows
// a container grant wrote under it.
async function projectSubtree(tx, projectId) {
    const tasks = [];
    let level = await Task.findAll({
        where: { project_id: projectId },
        attributes: ['id', 'uid', 'parent_task_id'],
        transaction: tx,
        raw: true,
    });
    const seen = new Set();
    while (level.length > 0) {
        const fresh = level.filter((t) => !seen.has(t.id));
        fresh.forEach((t) => seen.add(t.id));
        tasks.push(...fresh);
        if (fresh.length === 0) break;
        level = await Task.findAll({
            where: { parent_task_id: { [Op.in]: fresh.map((t) => t.id) } },
            attributes: ['id', 'uid', 'parent_task_id'],
            transaction: tx,
            raw: true,
        });
    }
    const notes = await Note.findAll({
        where: { project_id: projectId },
        attributes: ['uid'],
        transaction: tx,
        raw: true,
    });
    return { tasks, noteUids: notes.map((n) => n.uid) };
}

// The task uids under the project that one user only holds through a
// container, leaving out every task (and its subtasks) shared with them
// directly.
async function inheritedTaskUids(tx, userId, tasks) {
    if (tasks.length === 0) return [];
    const direct = await Permission.findAll({
        where: {
            user_id: userId,
            resource_type: 'task',
            resource_uid: { [Op.in]: tasks.map((t) => t.uid) },
            propagation: 'direct',
        },
        attributes: ['resource_uid'],
        transaction: tx,
        raw: true,
    });
    const directUids = new Set(direct.map((r) => r.resource_uid));
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const underDirect = (task) => {
        for (let t = task; t; t = byId.get(t.parent_task_id)) {
            if (directUids.has(t.uid)) return true;
        }
        return false;
    };
    return tasks.filter((t) => !underDirect(t)).map((t) => t.uid);
}

async function dropDirectShares(tx, project, containers, subtree) {
    for (const container of containers) {
        const grants = await Permission.findAll({
            where: {
                resource_type: container.type,
                resource_uid: container.uid,
            },
            transaction: tx,
            raw: true,
        });
        for (const grant of grants) {
            const projectRow = await Permission.findOne({
                where: {
                    user_id: grant.user_id,
                    resource_type: 'project',
                    resource_uid: project.uid,
                },
                transaction: tx,
                raw: true,
            });
            // Only rows this container wrote: a project shared directly, or
            // reached through another grant, stays.
            if (
                !projectRow ||
                projectRow.propagation !== 'inherited' ||
                (projectRow.source_action_id || null) !==
                    (grant.source_action_id || null)
            ) {
                continue;
            }

            const taskUids = await inheritedTaskUids(
                tx,
                grant.user_id,
                subtree.tasks
            );
            await Permission.destroy({
                where: {
                    user_id: grant.user_id,
                    [Op.or]: [
                        { resource_type: 'project', resource_uid: project.uid },
                        {
                            resource_type: 'task',
                            resource_uid: { [Op.in]: taskUids },
                            propagation: 'inherited',
                        },
                        {
                            resource_type: 'note',
                            resource_uid: { [Op.in]: subtree.noteUids },
                            propagation: 'inherited',
                        },
                    ],
                },
                transaction: tx,
            });
        }
    }
}

async function dropGroupShares(tx, project, containers, subtree) {
    for (const container of containers) {
        const shares = await GroupShare.findAll({
            where: {
                resource_type: container.type,
                resource_uid: container.uid,
            },
            attributes: ['id'],
            transaction: tx,
            raw: true,
        });
        if (shares.length === 0) continue;
        await GroupPermission.destroy({
            where: {
                group_share_id: { [Op.in]: shares.map((g) => g.id) },
                [Op.or]: [
                    { resource_type: 'project', resource_uid: project.uid },
                    {
                        resource_type: 'task',
                        resource_uid: {
                            [Op.in]: subtree.tasks.map((t) => t.uid),
                        },
                    },
                    {
                        resource_type: 'note',
                        resource_uid: { [Op.in]: subtree.noteUids },
                    },
                ],
            },
            transaction: tx,
        });
    }
}

// The users who hold the project through one of these containers, directly
// or through a group.
async function containerHolderIds(tx, project, containers) {
    const ids = new Set();
    for (const container of containers) {
        const direct = await Permission.findAll({
            where: {
                resource_type: container.type,
                resource_uid: container.uid,
            },
            attributes: ['user_id'],
            transaction: tx,
            raw: true,
        });
        direct.forEach((r) => ids.add(r.user_id));

        const shares = await GroupShare.findAll({
            where: {
                resource_type: container.type,
                resource_uid: container.uid,
            },
            attributes: ['id'],
            transaction: tx,
            raw: true,
        });
        if (shares.length === 0) continue;
        const grouped = await GroupPermission.findAll({
            where: {
                group_share_id: { [Op.in]: shares.map((g) => g.id) },
                resource_type: 'project',
                resource_uid: project.uid,
            },
            attributes: ['user_id'],
            transaction: tx,
            raw: true,
        });
        grouped.forEach((r) => ids.add(r.user_id));
    }
    return Array.from(ids);
}

// Takes back what an area or goal grant wrote onto a project, when the project
// leaves that area or goal or is restricted. `from` names the containers
// ({ area_id, goal_id }); without it, the project's current ones. Shares made
// on the project itself are kept. Throws, so a restrict that could not take
// access back is not reported as done.
async function dropProjectSharesFromContainer(projectId, from = null) {
    const pairs = await sequelize.transaction(async (tx) => {
        const project = await Project.findByPk(projectId, {
            attributes: ['id', 'uid', 'area_id', 'goal_id'],
            transaction: tx,
        });
        if (!project) return [];

        const containers = await findContainers(tx, from || project);
        if (containers.length === 0) return [];

        const holders = await containerHolderIds(tx, project, containers);
        const subtree = await projectSubtree(tx, project.id);
        await dropDirectShares(tx, project, containers, subtree);
        await dropGroupShares(tx, project, containers, subtree);
        return holders.map((userId) => ({ userId, projectUid: project.uid }));
    });
    // Whoever is now out of the project comes off its open tasks.
    await unassignAfterAccessLoss(pairs);
}

// Deletes the inherited rows on `items` that were cascaded from a share on one
// of `sources` (the containers the items just left). Direct grants, and rows
// cascaded from a share the items still sit under (a parent task's share, for
// example), are left alone. A direct row's source is its Action; a group row's
// source is its GroupShare. `keptIds` are direct-share rows that were handed to
// another share and stay. Group rows are one per share and need no such step.
async function pruneInheritedRows(tx, sources, items, keptIds = []) {
    if (sources.length === 0) return;

    const uidsByType = {};
    for (const item of items) {
        (uidsByType[item.type] ||= []).push(item.uid);
    }
    const itemConditions = Object.entries(uidsByType).map(([type, uids]) => ({
        resource_type: type,
        resource_uid: { [Op.in]: uids },
    }));
    if (itemConditions.length === 0) return;

    const sourceWhere = {
        [Op.or]: sources.map((s) => ({
            resource_type: s.type,
            resource_uid: s.uid,
        })),
    };

    const actions = await Action.findAll({
        where: sourceWhere,
        attributes: ['id'],
        raw: true,
        transaction: tx,
    });
    if (actions.length > 0) {
        const where = {
            propagation: 'inherited',
            source_action_id: { [Op.in]: actions.map((a) => a.id) },
            [Op.or]: itemConditions,
        };
        if (keptIds.length > 0) where.id = { [Op.notIn]: keptIds };
        await Permission.destroy({ where, transaction: tx });
    }

    const shares = await GroupShare.findAll({
        where: sourceWhere,
        attributes: ['id'],
        raw: true,
        transaction: tx,
    });
    if (shares.length > 0) {
        await GroupPermission.destroy({
            where: {
                propagation: 'inherited',
                group_share_id: { [Op.in]: shares.map((s) => s.id) },
                [Op.or]: itemConditions,
            },
            transaction: tx,
        });
    }
}

// A project's share sources: the project itself and the area or goal it
// sits in.
async function projectShareSources(tx, project) {
    return [
        { type: 'project', uid: project.uid },
        ...(await findContainers(tx, project)),
    ];
}

// A task or note left a project. Drops the access that came from sharing that
// project, or the area or goal it sits in. Access through the new project
// needs no rows: it is derived from the item's project_id.
async function revokeProjectSharesForItem(itemType, itemId, oldProjectId) {
    if (!oldProjectId) return;
    await sequelize.transaction(async (tx) => {
        const oldProject = await Project.findByPk(oldProjectId, {
            attributes: ['uid', 'area_id', 'goal_id'],
            transaction: tx,
        });
        if (!oldProject) return;
        const sources = await projectShareSources(tx, oldProject);

        let items;
        if (itemType === 'task') {
            const task = await Task.findByPk(itemId, {
                attributes: ['id', 'uid'],
                transaction: tx,
            });
            if (!task) return;
            const taskUids = await collectTaskSubtree(task.id, task.uid);
            items = taskUids.map((uid) => ({ type: 'task', uid }));
        } else {
            const note = await Note.findByPk(itemId, {
                attributes: ['uid'],
                transaction: tx,
            });
            if (!note) return;
            items = [{ type: 'note', uid: note.uid }];
        }

        await pruneInheritedRows(tx, sources, items);
    });
}

// A project being deleted leaves its notes behind (they are orphaned, not
// deleted). Drops the access the project's shares, or its area's or goal's,
// gave to them. Runs in the delete's transaction, before the project row goes.
async function revokeProjectSharesForNotes(tx, project, noteUids) {
    if (noteUids.length === 0) return;
    const sources = await projectShareSources(tx, project);
    await pruneInheritedRows(
        tx,
        sources,
        noteUids.map((uid) => ({ type: 'note', uid }))
    );
}

// The shares a task at `position` ({ project_id, goal_id, parent_task_id })
// sits under: every task above it, the project it or the nearest ancestor is
// in (with that project's area and goal), and the goal its top task is filed
// under. Matches what a project, task or goal share cascades onto.
async function taskShareSources(tx, position) {
    const sources = [];
    const seen = new Set();
    let projectFound = false;
    let current = position;
    while (current) {
        if (current.project_id && !projectFound) {
            projectFound = true;
            const project = await Project.findByPk(current.project_id, {
                attributes: ['uid', 'area_id', 'goal_id'],
                transaction: tx,
            });
            if (project) {
                sources.push(...(await projectShareSources(tx, project)));
            }
        }
        if (!current.parent_task_id) {
            if (current.goal_id) {
                sources.push(
                    ...(await findContainers(tx, { goal_id: current.goal_id }))
                );
            }
            break;
        }
        if (seen.has(current.parent_task_id)) break;
        seen.add(current.parent_task_id);
        current = await Task.findByPk(current.parent_task_id, {
            attributes: ['uid', 'project_id', 'goal_id', 'parent_task_id'],
            transaction: tx,
            raw: true,
        });
        if (current) sources.push({ type: 'task', uid: current.uid });
    }
    return sources;
}

// The direct-share rows on `uids` that a share on one of `sources` last wrote.
async function taskRowsFrom(sources, uids, transaction) {
    const actions = await Action.findAll({
        where: {
            [Op.or]: sources.map((s) => ({
                resource_type: s.type,
                resource_uid: s.uid,
            })),
        },
        attributes: ['id'],
        raw: true,
        transaction,
    });
    if (actions.length === 0) return [];
    return Permission.findAll({
        where: {
            resource_type: 'task',
            resource_uid: { [Op.in]: uids },
            source_action_id: { [Op.in]: actions.map((a) => a.id) },
        },
        transaction,
    });
}

// A task moved to another goal or under another parent task. Drops the
// access that came from a share it (with its subtasks) no longer sits under:
// the old goal, the old parent tasks, and the project, area or goal it only
// reached through the old parent. Shares it still sits under are kept, also
// where a higher share it left had taken over their row. A direct share that
// such a share had raised goes back down.
// `before` is the task's { project_id, goal_id, parent_task_id } before the
// move. Project moves are handled by revokeProjectSharesForItem. Pass the
// transaction when the move is not committed yet.
async function revokeTaskSharesForMove(taskId, before, { transaction } = {}) {
    // Everything is read before a transaction is opened here: a read outside
    // it needs a second connection, and enough moves at once would each hold
    // one while waiting for another.
    const task = await Task.findByPk(taskId, {
        attributes: ['id', 'uid', 'project_id', 'goal_id', 'parent_task_id'],
        transaction,
        raw: true,
    });
    if (!task) return;
    const key = (s) => `${s.type}:${s.uid}`;
    const kept = new Set((await taskShareSources(transaction, task)).map(key));
    const sources = await taskShareSources(transaction, {
        project_id: before.project_id || null,
        goal_id: before.goal_id || null,
        parent_task_id: before.parent_task_id || null,
    });
    const left = sources.filter((s) => !kept.has(key(s)));
    if (left.length === 0) return;

    const taskUids = await collectTaskSubtree(task.id, task.uid, {
        transaction,
    });
    const items = taskUids.map((uid) => ({ type: 'task', uid }));

    // The shares that reached a task before the move and still do: those
    // the moved task stayed under, and those on the moved tasks themselves.
    const stayed = new Set(
        [...sources.filter((s) => kept.has(key(s))), ...items].map(key)
    );
    // Who can still open the task is read outside the caller's transaction, so
    // it is only known once the move is committed.
    const counts = transaction
        ? null
        : (share) => stayed.has(`${share.resource_type}:${share.resource_uid}`);
    const rows = await taskRowsFrom(left, taskUids, transaction);
    const tasks = await Task.findAll({
        where: { uid: { [Op.in]: rows.map((r) => r.resource_uid) } },
        attributes: ['id', 'uid', 'user_id', 'parent_task_id'],
        transaction,
        raw: true,
    });
    const taskByUid = new Map(tasks.map((t) => [t.uid, t]));

    const changes = [];
    for (const row of rows) {
        const onTask = taskByUid.get(row.resource_uid);
        let values = null;
        if (row.propagation === 'inherited') {
            if (counts) values = await rowAfterMove(row, onTask, counts);
        } else if (row.access_level === 'rw') {
            values = await directRowAfterMove(row, onTask, {
                counts,
                transaction,
            });
        }
        if (values) changes.push({ row, values });
    }

    await sequelize.transaction({ transaction }, async (tx) => {
        for (const { row, values } of changes) {
            // Not if it was shared again since it was read.
            await Permission.update(values, {
                where: {
                    id: row.id,
                    source_action_id: row.source_action_id,
                },
                transaction: tx,
            });
        }
        await pruneInheritedRows(
            tx,
            left,
            items,
            changes.map(({ row }) => row.id)
        );
    });
}

module.exports = {
    syncProjectSharesFromContainer,
    dropProjectSharesFromContainer,
    revokeProjectSharesForItem,
    revokeProjectSharesForNotes,
    revokeTaskSharesForMove,
};
