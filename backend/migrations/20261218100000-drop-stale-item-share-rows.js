'use strict';

// Sharing a project, area, goal or task writes an 'inherited' permission row
// for every task and note under it at that moment. Tasks and notes moved out
// before the move paths dropped those rows (services/containerShareSync.js)
// kept them, so collaborators kept access, even after the share was revoked.
// This clears the rows already left behind. A row stays when its user still
// holds what the item now sits under: the project of the item (for a task,
// its own or the nearest ancestor's), the goal its top task is filed under,
// or a task above it shared with them directly.

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        const select = (sql, replacements) =>
            sequelize.query(sql, {
                replacements,
                type: sequelize.QueryTypes.SELECT,
            });

        const items = await select(
            `SELECT DISTINCT resource_type, resource_uid FROM permissions
              WHERE propagation = 'inherited' AND resource_type IN ('task', 'note')
             UNION
             SELECT DISTINCT resource_type, resource_uid FROM group_permissions
              WHERE propagation = 'inherited' AND resource_type IN ('task', 'note')`
        );

        const holdersCache = new Map();
        // Users who hold a resource, directly or through a group, whatever the
        // status of their grant. `directOnly` leaves out inherited rows.
        const holders = async (type, uid, directOnly = false) => {
            const key = `${type}:${uid}:${directOnly}`;
            if (!holdersCache.has(key)) {
                const only = directOnly ? "AND propagation = 'direct'" : '';
                const rows = await select(
                    `SELECT user_id FROM permissions
                      WHERE resource_type = :type AND resource_uid = :uid ${only}
                     UNION
                     SELECT user_id FROM group_permissions
                      WHERE resource_type = :type AND resource_uid = :uid ${only}`,
                    { type, uid }
                );
                holdersCache.set(
                    key,
                    rows.map((r) => r.user_id)
                );
            }
            return holdersCache.get(key);
        };

        const projectHolders = async (projectId) => {
            const [project] = await select(
                'SELECT uid FROM projects WHERE id = :id',
                { id: projectId }
            );
            return project ? holders('project', project.uid) : [];
        };

        const goalHolders = async (goalId) => {
            const [goal] = await select(
                'SELECT uid FROM goals WHERE id = :id',
                { id: goalId }
            );
            return goal ? holders('goal', goal.uid) : [];
        };

        // The users who may keep a row on the task, or null when the task is
        // gone.
        const taskKeepers = async (uid) => {
            const taskSql = `SELECT id, uid, project_id, goal_id, parent_task_id
                               FROM tasks WHERE `;
            let [current] = await select(`${taskSql} uid = :uid`, { uid });
            if (!current) return null;
            const keep = [];
            const seen = new Set();
            let projectFound = false;
            while (current) {
                if (current.project_id && !projectFound) {
                    projectFound = true;
                    keep.push(...(await projectHolders(current.project_id)));
                }
                if (!current.parent_task_id) {
                    if (current.goal_id) {
                        keep.push(...(await goalHolders(current.goal_id)));
                    }
                    break;
                }
                if (seen.has(current.parent_task_id)) break;
                seen.add(current.parent_task_id);
                [current] = await select(`${taskSql} id = :id`, {
                    id: current.parent_task_id,
                });
                if (current) {
                    keep.push(...(await holders('task', current.uid, true)));
                }
            }
            return keep;
        };

        const noteKeepers = async (uid) => {
            const [note] = await select(
                'SELECT project_id FROM notes WHERE uid = :uid',
                { uid }
            );
            if (!note) return null;
            return note.project_id ? projectHolders(note.project_id) : [];
        };

        for (const item of items) {
            const keepers =
                item.resource_type === 'task'
                    ? await taskKeepers(item.resource_uid)
                    : await noteKeepers(item.resource_uid);
            // The item itself is gone: leave its rows alone, they grant
            // nothing.
            if (keepers === null) continue;

            const keep = [...new Set(keepers)];
            for (const table of ['permissions', 'group_permissions']) {
                await sequelize.query(
                    `DELETE FROM ${table}
                      WHERE resource_type = :type AND resource_uid = :uid
                        AND propagation = 'inherited'
                        ${keep.length > 0 ? 'AND user_id NOT IN (:keep)' : ''}`,
                    {
                        replacements: {
                            type: item.resource_type,
                            uid: item.resource_uid,
                            keep,
                        },
                    }
                );
            }
        }
    },

    async down() {
        // The rows granted access nobody should have had; nothing to restore.
    },
};
