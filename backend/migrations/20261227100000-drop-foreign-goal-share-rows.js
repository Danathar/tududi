'use strict';

// Two clean-ups for rows earlier versions let through.
//
// A subtask moved to another project kept its parent, so the parent's
// collaborators still saw it in the parent's subtask list. From now on the
// move takes it out from under the parent; this does the same for the ones
// already moved. They stay in the project they were moved to.
//
// Sharing a goal wrote share rows for every task filed under it, other
// people's included, and a project filed under someone else's goal copied
// that goal's shares. From now on a goal shares only what its owner holds;
// this drops the rows a goal gave out over items whose owner (for a task or
// note in a project, the project's owner) neither owns that goal nor can
// edit it.
//
// A user has one permissions row per item, and a goal grant that reached an
// item already shared with them took that row over. Such a row is not dropped:
// it goes back to the share the user still holds without the goal.

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const select = (sql, replacements) =>
            sequelize.query(sql, {
                replacements,
                type: sequelize.QueryTypes.SELECT,
            });

        await sequelize.query(
            `UPDATE tasks AS child SET parent_task_id = NULL
               FROM tasks AS parent
              WHERE child.parent_task_id = parent.id
                AND child.project_id IS NOT NULL
                AND child.project_id IS DISTINCT FROM parent.project_id`
        );

        const rows = [
            ...(await select(
                `SELECT 'permissions' AS tbl, p.id, p.resource_type,
                        p.resource_uid, p.user_id, p.status,
                        a.resource_uid AS goal_uid
                   FROM permissions p
                   JOIN actions a ON a.id = p.source_action_id
                  WHERE p.propagation = 'inherited'
                    AND p.resource_type IN ('task', 'note', 'project')
                    AND a.resource_type = 'goal'`
            )),
            ...(await select(
                `SELECT 'group_permissions' AS tbl, gp.id, gp.resource_type,
                        gp.resource_uid, gs.resource_uid AS goal_uid
                   FROM group_permissions gp
                   JOIN group_shares gs ON gs.id = gp.group_share_id
                  WHERE gp.propagation = 'inherited'
                    AND gp.resource_type IN ('task', 'note', 'project')
                    AND gs.resource_type = 'goal'`
            )),
        ];
        if (rows.length === 0) return;

        const projectOwner = async (projectId) => {
            const [project] = await select(
                'SELECT user_id FROM projects WHERE id = :id',
                { id: projectId }
            );
            return project ? project.user_id : null;
        };

        // The user whose say decides where the item is shared: a project's
        // owner, for anything inside a project, else the item's own owner
        // (for a subtask, its top task's).
        const anchorOwner = async (type, uid) => {
            if (type === 'project') {
                const [project] = await select(
                    'SELECT user_id FROM projects WHERE uid = :uid',
                    { uid }
                );
                return project ? project.user_id : null;
            }
            if (type === 'note') {
                const [note] = await select(
                    'SELECT user_id, project_id FROM notes WHERE uid = :uid',
                    { uid }
                );
                if (!note) return null;
                return note.project_id
                    ? projectOwner(note.project_id)
                    : note.user_id;
            }
            let [current] = await select(
                `SELECT id, user_id, project_id, parent_task_id FROM tasks
                  WHERE uid = :uid`,
                { uid }
            );
            const seen = new Set();
            while (current && !current.project_id && current.parent_task_id) {
                if (seen.has(current.id)) break;
                seen.add(current.id);
                const [parent] = await select(
                    `SELECT id, user_id, project_id, parent_task_id FROM tasks
                      WHERE id = :id`,
                    { id: current.parent_task_id }
                );
                if (!parent) break;
                current = parent;
            }
            if (!current) return null;
            return current.project_id
                ? projectOwner(current.project_id)
                : current.user_id;
        };

        const goalCache = new Map();
        const goalEditors = async (goalUid) => {
            if (!goalCache.has(goalUid)) {
                const [goal] = await select(
                    'SELECT user_id FROM goals WHERE uid = :uid',
                    { uid: goalUid }
                );
                const editors = new Set(goal ? [goal.user_id] : []);
                const granted = await select(
                    `SELECT user_id FROM permissions
                      WHERE resource_type = 'goal' AND resource_uid = :uid
                        AND access_level IN ('rw', 'admin')
                     UNION
                     SELECT user_id FROM group_permissions
                      WHERE resource_type = 'goal' AND resource_uid = :uid
                        AND access_level IN ('rw', 'admin')`,
                    { uid: goalUid }
                );
                granted.forEach((r) => editors.add(r.user_id));
                goalCache.set(goalUid, goal ? editors : null);
            }
            return goalCache.get(goalUid);
        };

        // The share a user holds on the item without the goal, or null: one
        // its owner made on the item itself, the area the project is in, or
        // the nearest task above it shared with them directly.
        const shareWithoutGoal = async (row) => {
            const tables = {
                project: 'projects',
                task: 'tasks',
                note: 'notes',
            };
            const [own] = await select(
                `SELECT a.id, a.verb, a.access_level, a.actor_user_id,
                        i.user_id AS owner_id
                   FROM actions a
                   JOIN ${tables[row.resource_type]} i ON i.uid = a.resource_uid
                  WHERE a.resource_type = :type AND a.resource_uid = :uid
                    AND a.target_user_id = :userId
                    AND a.verb IN ('share_grant', 'share_revoke')
                  ORDER BY a.id DESC LIMIT 1`,
                {
                    type: row.resource_type,
                    uid: row.resource_uid,
                    userId: row.user_id,
                }
            );
            if (
                own &&
                own.verb === 'share_grant' &&
                own.actor_user_id === own.owner_id &&
                own.access_level
            ) {
                return {
                    access_level: own.access_level,
                    propagation: 'direct',
                    granted_by_user_id: own.actor_user_id,
                    source_action_id: own.id,
                    status: row.status,
                };
            }

            if (row.resource_type === 'project') {
                const [area] = await select(
                    `SELECT perm.access_level, perm.granted_by_user_id,
                            perm.source_action_id, perm.status
                       FROM projects p
                       JOIN areas ar ON ar.id = p.area_id
                       JOIN permissions perm ON perm.resource_type = 'area'
                        AND perm.resource_uid = ar.uid
                      WHERE p.uid = :uid AND p.visibility = 'area'
                        AND perm.user_id = :userId`,
                    { uid: row.resource_uid, userId: row.user_id }
                );
                return area ? { ...area, propagation: 'inherited' } : null;
            }

            if (row.resource_type === 'task') {
                const [above] = await select(
                    `WITH RECURSIVE above AS (
                         SELECT parent_task_id, 0 AS depth FROM tasks
                          WHERE uid = :uid
                         UNION ALL
                         SELECT t.parent_task_id, above.depth + 1
                           FROM tasks t JOIN above ON t.id = above.parent_task_id
                          WHERE above.depth < 100
                     )
                     SELECT perm.access_level, perm.granted_by_user_id,
                            perm.source_action_id, perm.status
                       FROM above
                       JOIN tasks t ON t.id = above.parent_task_id
                       JOIN permissions perm ON perm.resource_type = 'task'
                        AND perm.resource_uid = t.uid
                        AND perm.propagation = 'direct'
                      WHERE perm.user_id = :userId
                      ORDER BY above.depth LIMIT 1`,
                    { uid: row.resource_uid, userId: row.user_id }
                );
                return above ? { ...above, propagation: 'inherited' } : null;
            }
            return null;
        };

        for (const row of rows) {
            const editors = await goalEditors(row.goal_uid);
            // The goal no longer exists: nothing to compare against.
            if (!editors) continue;
            const anchor = await anchorOwner(
                row.resource_type,
                row.resource_uid
            );
            if (anchor === null || editors.has(anchor)) continue;
            // Group rows are kept per group share, so no other share is mixed
            // into them.
            const kept =
                row.tbl === 'permissions' ? await shareWithoutGoal(row) : null;
            if (kept) {
                await sequelize.query(
                    `UPDATE permissions
                        SET access_level = :access_level,
                            propagation = :propagation,
                            granted_by_user_id = :granted_by_user_id,
                            source_action_id = :source_action_id,
                            status = :status
                      WHERE id = :id`,
                    { replacements: { ...kept, id: row.id } }
                );
                continue;
            }
            await sequelize.query(`DELETE FROM ${row.tbl} WHERE id = :id`, {
                replacements: { id: row.id },
            });
        }
    },

    async down() {
        // The rows granted access nobody should have had; nothing to restore.
        // Detached subtasks keep their project and can be put back by hand.
    },
};
