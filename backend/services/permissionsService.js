const { Op } = require('sequelize');
const {
    sequelize,
    Project,
    Task,
    Note,
    Area,
    Goal,
    Person,
} = require('../models');
const { isAdmin } = require('./rolesService');
const { notInTemplate } = require('./templateTasks');
const permissionSources = require('./permissionSources');

const ACCESS = { NONE: 'none', RO: 'ro', RW: 'rw', ADMIN: 'admin' };

async function getSharedUidsForUser(resourceType, userId) {
    const rows = await permissionSources.findAccepted(
        { user_id: userId, resource_type: resourceType },
        ['resource_uid']
    );
    const set = new Set(rows.map((r) => r.resource_uid));
    return Array.from(set);
}

const RESOURCE_MODELS = {
    project: Project,
    task: Task,
    note: Note,
    area: Area,
    goal: Goal,
};

// The uids of every Person record that points at this user's account (normally
// just their self-person). A task assigned to any of these is "assigned to me".
async function getMyPersonUids(userId) {
    const rows = await Person.findAll({
        where: { linked_user_id: userId },
        attributes: ['uid'],
        raw: true,
    });
    return rows.map((r) => r.uid);
}

// Ids of the areas the user owns, and of the areas shared with them that they
// accepted. The owner of an area reaches every project in it (restricted ones
// too); both reach the tasks filed straight into the area without a project.
async function getOwnedAreaIds(userId) {
    const rows = await Area.findAll({
        where: { user_id: userId },
        attributes: ['id'],
        raw: true,
    });
    return rows.map((r) => r.id);
}

async function getAccessibleAreaIds(userId) {
    const [ownedIds, sharedUids] = await Promise.all([
        getOwnedAreaIds(userId),
        getSharedUidsForUser('area', userId),
    ]);
    if (sharedUids.length === 0) return ownedIds;
    const shared = await Area.findAll({
        where: { uid: { [Op.in]: sharedUids } },
        attributes: ['id'],
        raw: true,
    });
    return Array.from(new Set([...ownedIds, ...shared.map((a) => a.id)]));
}

// Access to a task filed straight into an area, without a project: the area
// owner has full access, anyone the area is shared with gets their level.
async function looseAreaAccess(userId, areaId) {
    if (!areaId) return ACCESS.NONE;
    const area = await Area.findOne({
        where: { id: areaId },
        attributes: ['uid', 'user_id'],
        raw: true,
    });
    if (!area) return ACCESS.NONE;
    if (area.user_id === userId) return ACCESS.RW;
    const level = await permissionSources.findAcceptedAccessLevel(
        userId,
        'area',
        area.uid
    );
    return level || ACCESS.NONE;
}

// The tasks that are the user's own work: ones assigned to them, and ones they
// own that are not assigned to someone else's account. Personal views (Today,
// Upcoming, the plan and its suggestions, the brief) AND this with the
// visible-tasks where, so everything else in a shared project or area stays on
// its own page instead of filling everyone's day. A task the user assigned to
// another member counts for that member only; one assigned to a contact
// without an account (a child, a plumber) is only a label and stays the
// owner's work.
async function myWorkWhere(userId) {
    const myPersonUids = await getMyPersonUids(userId);
    const otherAccountPersonUids = sequelize.literal(
        `(SELECT uid FROM people WHERE linked_user_id IS NOT NULL AND linked_user_id <> ${Number(userId)})`
    );
    const conditions = [
        {
            user_id: userId,
            [Op.or]: [
                { assigned_to: null },
                { assigned_to: { [Op.notIn]: otherAccountPersonUids } },
            ],
        },
    ];
    if (myPersonUids.length > 0) {
        conditions.push({ assigned_to: { [Op.in]: myPersonUids } });
    }
    return { [Op.or]: conditions };
}

// Whether the resource row still exists, regardless of who may read it.
// Used to tell "gone" apart from "not yours" when access is denied.
async function resourceExists(resourceType, resourceUid) {
    const model = RESOURCE_MODELS[resourceType];
    if (!model || !resourceUid) return false;

    const row = await model.findOne({
        where: { uid: resourceUid },
        attributes: ['id'],
        raw: true,
    });
    return !!row;
}

// `visited` holds the user and task pairs one call has already looked at, so
// parent tasks that form a loop end the walk instead of repeating it.
// `ignoreAssignment` asks what the user would hold on a task if it were not
// assigned to them, `ignoreShares` what they would hold without the shares on
// the resource itself, and `ignoreOwnedParents` what they would hold if owning
// a task above it opened nothing.
async function getAccess(
    userId,
    resourceType,
    resourceUid,
    visited = new Set(),
    {
        ignoreAssignment = false,
        ignoreShares = false,
        ignoreOwnedParents = false,
    } = {}
) {
    // A loose task's access through its area, kept so a direct share can
    // still raise it below.
    let looseAccess = ACCESS.NONE;

    // Admins get no blanket access to other users' resources: they are scoped
    // like regular users and use the dedicated admin endpoints instead (same
    // rule as ownershipOrPermissionWhere below).

    // ownership via model
    if (resourceType === 'project') {
        const proj = await Project.findOne({
            where: { uid: resourceUid },
            attributes: ['user_id', 'area_id'],
            raw: true,
        });
        if (!proj) return ACCESS.NONE;
        if (proj.user_id === userId) return ACCESS.RW;
        if (proj.area_id) {
            const area = await Area.findOne({
                where: { id: proj.area_id },
                attributes: ['user_id'],
                raw: true,
            });
            if (area && area.user_id === userId) return ACCESS.RW;
        }
    } else if (resourceType === 'task') {
        const visit = `${userId}:${resourceUid}`;
        if (visited.has(visit)) return ACCESS.NONE;
        visited.add(visit);
        const t = await Task.findOne({
            where: { uid: resourceUid },
            attributes: [
                'user_id',
                'project_id',
                'area_id',
                'parent_task_id',
                'assigned_to',
            ],
            raw: true,
        });
        if (!t) return ACCESS.NONE;
        if (t.user_id === userId) return ACCESS.RW;

        // A task assigned to the caller is theirs to act on, wherever it lives.
        if (t.assigned_to && !ignoreAssignment) {
            const myPersonUids = await getMyPersonUids(userId);
            if (myPersonUids.includes(t.assigned_to)) return ACCESS.RW;
        }

        // Subtasks don't always carry their own project_id, so walk up the
        // parent chain to find the project (or an owning ancestor) they
        // belong to (#1425).
        let projectId = t.project_id;
        let current = t;
        let ownsParent = false;
        const seen = new Set();
        while (!projectId && current.parent_task_id) {
            if (seen.has(current.parent_task_id)) break;
            seen.add(current.parent_task_id);
            current = await Task.findOne({
                where: { id: current.parent_task_id },
                attributes: [
                    'uid',
                    'user_id',
                    'project_id',
                    'area_id',
                    'parent_task_id',
                ],
                raw: true,
            });
            if (!current) break;
            // Owning a parent task opens someone else's subtask only while
            // that subtask's owner can still open the parent, as when they
            // added the subtask to a task shared with them. A task someone
            // moved under a task of their own gives them nothing. Being
            // assigned the parent does not count; a step its assignee adds
            // opens through the row stepAccess.js writes instead.
            if (
                !ownsParent &&
                !ignoreOwnedParents &&
                current.user_id === userId &&
                (await getAccess(t.user_id, 'task', current.uid, visited, {
                    ignoreAssignment: true,
                })) !== ACCESS.NONE
            ) {
                ownsParent = true;
            }
            projectId = current.project_id;
        }

        // A project or area that only comes from a task further up was never
        // checked against this task's owner: whoever owns the tasks above can
        // move them anywhere. So it counts only if that owner can open it
        // too. In the same way, owning a parent task opens the subtask only
        // while the caller can still open the project or area it is in.
        if (projectId) {
            const project = await Project.findOne({
                where: { id: projectId },
                attributes: ['uid'],
                raw: true,
            });
            if (project) {
                const projectAccess = await getAccess(
                    userId,
                    'project',
                    project.uid
                );
                if (projectAccess !== ACCESS.NONE) {
                    if (ownsParent) return ACCESS.RW;
                    if (t.project_id) return projectAccess;
                    const ownerAccess = await getAccess(
                        t.user_id,
                        'project',
                        project.uid
                    );
                    if (ownerAccess !== ACCESS.NONE) return projectAccess;
                }
            }
        } else if (current) {
            // No project anywhere up the chain: a task filed straight into an
            // area is shared with that area.
            const areaId = current.area_id;
            const areaAccess = await looseAreaAccess(userId, areaId);
            if (ownsParent && (!areaId || areaAccess !== ACCESS.NONE)) {
                return ACCESS.RW;
            }
            if (
                t.area_id === areaId ||
                (await looseAreaAccess(t.user_id, areaId)) !== ACCESS.NONE
            ) {
                looseAccess = areaAccess;
            }
            if (looseAccess === ACCESS.RW) return ACCESS.RW;
        }
    } else if (resourceType === 'note') {
        const n = await Note.findOne({
            where: { uid: resourceUid },
            attributes: ['user_id', 'project_id'],
            raw: true,
        });
        if (!n) return ACCESS.NONE;
        if (n.user_id === userId) return ACCESS.RW;

        // Check if user has access through the parent project
        if (n.project_id) {
            const project = await Project.findOne({
                where: { id: n.project_id },
                attributes: ['uid'],
                raw: true,
            });
            if (project) {
                const projectAccess = await getAccess(
                    userId,
                    'project',
                    project.uid
                );
                if (projectAccess !== ACCESS.NONE) {
                    return projectAccess; // Inherit access from project
                }
            }
        }
    } else if (resourceType === 'area') {
        const area = await Area.findOne({
            where: { uid: resourceUid },
            attributes: ['user_id'],
            raw: true,
        });
        if (!area) return ACCESS.NONE;
        if (area.user_id === userId) return ACCESS.RW;
    } else if (resourceType === 'goal') {
        const goal = await Goal.findOne({
            where: { uid: resourceUid },
            attributes: ['user_id'],
            raw: true,
        });
        if (!goal) return ACCESS.NONE;
        if (goal.user_id === userId) return ACCESS.RW;
    }

    if (ignoreShares) return looseAccess;

    // shared
    const level = await permissionSources.findAcceptedAccessLevel(
        userId,
        resourceType,
        resourceUid
    );
    if (level === ACCESS.RW) return ACCESS.RW;
    return level || looseAccess;
}

// The user's level on the task by more than being its assignee.
async function accessWithoutAssignment(userId, taskUid) {
    return getAccess(userId, 'task', taskUid, new Set(), {
        ignoreAssignment: true,
    });
}

// The level a sharer who holds `held` passes on when `chosen` is asked for: a
// read-only member cannot give out write access.
function levelPassedOn(held, chosen) {
    return held === ACCESS.RO ? ACCESS.RO : chosen;
}

// Whether the user can open the task by more than being its assignee.
async function holdsTaskWithoutAssignment(userId, taskUid) {
    const access = await accessWithoutAssignment(userId, taskUid);
    return access !== ACCESS.NONE;
}

// The user's level on the task by owning it or through its project, area or a
// parent task of theirs, so not because someone passed it on to them.
async function accessWithoutShares(userId, taskUid) {
    return getAccess(userId, 'task', taskUid, new Set(), {
        ignoreAssignment: true,
        ignoreShares: true,
    });
}

// Whether the user can open the task that way.
async function holdsTaskWithoutShares(userId, taskUid) {
    const access = await accessWithoutShares(userId, taskUid);
    return access !== ACCESS.NONE;
}

async function ownershipOrPermissionWhere(resourceType, userId, cache = null) {
    // Check cache first (request-scoped)
    const cacheKey = `permission_${resourceType}_${userId}`;
    if (cache && cache.has(cacheKey)) {
        return cache.get(cacheKey);
    }

    // Build WHERE clause for resource queries based on ownership and sharing permissions
    // Note: isAdmin expects a UID, but we might receive a numeric ID
    // Get the user's UID if we received a numeric ID
    let userUid = userId;
    if (typeof userId === 'number' || !isNaN(parseInt(userId))) {
        const { User } = require('../models');
        const user = await User.findByPk(userId, {
            attributes: ['uid', 'email'],
        });
        if (user) {
            userUid = user.uid;
        }
    }

    const isUserAdmin = await isAdmin(userUid);

    // Admin users should NOT see all resources automatically
    // They should only see their own resources and shared resources, like regular users
    // If admin-level system-wide visibility is needed, it should be via dedicated admin endpoints

    const sharedUids = await getSharedUidsForUser(resourceType, userId);

    // For tasks and notes, also include items from shared projects
    if (resourceType === 'task' || resourceType === 'note') {
        const sharedProjectUids = await getSharedUidsForUser('project', userId);

        // Get the project IDs for the user's own projects, shared projects,
        // and every project kept in an area the user owns. Items other people
        // add to a project belong in its owner's lists too: getAccess already
        // gives the owner full access to them.
        const ownedAreaIds = await getOwnedAreaIds(userId);
        const projectWhere = [{ user_id: userId }];
        if (sharedProjectUids.length > 0) {
            projectWhere.push({ uid: { [Op.in]: sharedProjectUids } });
        }
        if (ownedAreaIds.length > 0) {
            projectWhere.push({ area_id: { [Op.in]: ownedAreaIds } });
        }
        const projects = await Project.findAll({
            where: { [Op.or]: projectWhere },
            attributes: ['id'],
            raw: true,
        });
        const accessibleProjectIds = projects.map((p) => p.id);

        const conditions = [
            { user_id: userId }, // Items owned by user
        ];

        if (sharedUids.length > 0) {
            conditions.push({ uid: { [Op.in]: sharedUids } }); // Items directly shared with user
        }

        if (accessibleProjectIds.length > 0) {
            conditions.push({ project_id: { [Op.in]: accessibleProjectIds } }); // Items in owned or shared projects
        }

        // Tasks assigned to the caller show up even when they own nothing else
        // in the task's project.
        if (resourceType === 'task') {
            const myPersonUids = await getMyPersonUids(userId);
            if (myPersonUids.length > 0) {
                conditions.push({ assigned_to: { [Op.in]: myPersonUids } });
            }

            // Tasks filed straight into an area the user owns or shares
            const areaIds = await getAccessibleAreaIds(userId);
            if (areaIds.length > 0) {
                conditions.push({
                    project_id: null,
                    area_id: { [Op.in]: areaIds },
                });
            }

            // Kept inside the one Op.or: callers add their own Op.and to
            // the returned object, which would replace one set here.
            const result = {
                [Op.or]: [
                    { [Op.and]: [{ [Op.or]: conditions }, notInTemplate()] },
                ],
            };
            if (cache) cache.set(cacheKey, result);
            return result;
        }

        const result = { [Op.or]: conditions };
        if (cache) cache.set(cacheKey, result);
        return result;
    }

    // For other resource types (projects, etc.), use the original logic
    const conditions = [
        { user_id: userId },
        sharedUids.length ? { uid: { [Op.in]: sharedUids } } : { uid: null },
    ];

    // The owner of an area sees every project kept in it
    if (resourceType === 'project') {
        const ownedAreaIds = await getOwnedAreaIds(userId);
        if (ownedAreaIds.length > 0) {
            conditions.push({ area_id: { [Op.in]: ownedAreaIds } });
        }
    }

    const result = { [Op.or]: conditions };
    if (cache) cache.set(cacheKey, result);
    return result;
}

module.exports = {
    ACCESS,
    getAccess,
    accessWithoutAssignment,
    levelPassedOn,
    holdsTaskWithoutAssignment,
    accessWithoutShares,
    holdsTaskWithoutShares,
    getOwnedAreaIds,
    getAccessibleAreaIds,
    myWorkWhere,
    resourceExists,
    ownershipOrPermissionWhere,
    getSharedUidsForUser,
    getMyPersonUids,
};
