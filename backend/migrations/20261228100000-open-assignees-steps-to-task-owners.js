'use strict';

// A step someone added to a task they can open only because it is assigned to
// them now carries a share row for the owner of that task
// (services/stepAccess.js). This writes the row for steps added before.
//
// Such a step looks the same as someone else's task that the owner of the
// parent moved there, and that must not get a row: it would keep a task open to
// a person it is no longer shared with. Moving a task was not written to its
// history, but every move updates it. So only a step not updated since it was
// created counts, with no project on it or above it, now or in the history.
// Steps that were changed since get nothing; sharing or adding them again does.

const NO_PROJECT_HISTORY = (alias) => `
    ${alias}.project_id IS NULL
    AND NOT EXISTS (
        SELECT 1 FROM task_events e
         WHERE e.task_id = ${alias}.id
           AND e.event_type IN ('project_id_changed', 'project_changed'))`;

const NEVER_MOVED = (alias) => `
    ${alias}.updated_at = ${alias}.created_at
    AND ${NO_PROJECT_HISTORY(alias)}`;

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const select = (sql, replacements) =>
                sequelize.query(sql, {
                    replacements,
                    transaction,
                    type: sequelize.QueryTypes.SELECT,
                });

            // From each step up through its owner's own tasks, to the first
            // task of someone else.
            const steps = await select(
                `WITH RECURSIVE up AS (
                     SELECT s.uid AS step_uid, s.user_id,
                            s.parent_task_id AS next_id, ARRAY[s.id] AS path
                       FROM tasks s
                      WHERE s.parent_task_id IS NOT NULL
                        AND ${NEVER_MOVED('s')}
                     UNION ALL
                     SELECT up.step_uid, up.user_id, t.parent_task_id,
                            up.path || t.id
                       FROM up JOIN tasks t ON t.id = up.next_id
                      WHERE t.user_id = up.user_id
                        AND t.parent_task_id IS NOT NULL
                        AND t.id <> ALL(up.path)
                        AND ${NEVER_MOVED('t')}
                 )
                 SELECT up.step_uid, up.user_id AS creator_id,
                        top.uid AS task_uid, top.user_id AS owner_id
                   FROM up JOIN tasks top ON top.id = up.next_id
                  WHERE top.user_id <> up.user_id
                    AND top.parent_task_id IS NULL
                    AND top.area_id IS NULL
                    AND ${NO_PROJECT_HISTORY('top')}
                    AND EXISTS (
                        SELECT 1 FROM people p
                         WHERE p.uid = top.assigned_to
                           AND p.linked_user_id = up.user_id)
                    AND NOT EXISTS (
                        SELECT 1 FROM permissions perm
                         WHERE perm.resource_type = 'task'
                           AND ((perm.resource_uid = top.uid
                                 AND perm.user_id = up.user_id)
                             OR (perm.resource_uid = up.step_uid
                                 AND perm.user_id = top.user_id)))
                    AND NOT EXISTS (
                        SELECT 1 FROM group_permissions gp
                         WHERE gp.resource_type = 'task'
                           AND gp.resource_uid = top.uid
                           AND gp.user_id = up.user_id)
                  ORDER BY top.id, up.user_id`
            );

            const actionIds = new Map();
            for (const step of steps) {
                const key = `${step.task_uid}:${step.creator_id}`;
                if (!actionIds.has(key)) {
                    const [action] = await select(
                        `INSERT INTO actions
                                (actor_user_id, verb, resource_type,
                                 resource_uid, target_user_id, access_level,
                                 metadata, created_at, updated_at)
                         VALUES (:creator_id, 'step_added', 'task',
                                 :task_uid, :owner_id, 'rw',
                                 CAST(:metadata AS JSON), NOW(), NOW())
                         RETURNING id`,
                        {
                            ...step,
                            metadata: JSON.stringify({ backfilled: true }),
                        }
                    );
                    actionIds.set(key, action.id);
                }
                await select(
                    `INSERT INTO permissions
                            (user_id, resource_type, resource_uid,
                             access_level, propagation, granted_by_user_id,
                             source_action_id, status, created_at, updated_at)
                     VALUES (:owner_id, 'task', :step_uid, 'rw', 'inherited',
                             :creator_id, :actionId, 'accepted', NOW(), NOW())
                     RETURNING id`,
                    { ...step, actionId: actionIds.get(key) }
                );
            }
            console.log(`Opened ${steps.length} steps to their task's owner`);
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const backfilled = `SELECT id FROM actions
                             WHERE verb = 'step_added'
                               AND metadata->>'backfilled' = 'true'`;
        await sequelize.transaction(async (transaction) => {
            await sequelize.query(
                `DELETE FROM permissions
                  WHERE source_action_id IN (${backfilled})
                    AND propagation = 'inherited'`,
                { transaction }
            );
            // A row a later share took over keeps its source action.
            await sequelize.query(
                `DELETE FROM actions
                  WHERE id IN (${backfilled})
                    AND NOT EXISTS (
                        SELECT 1 FROM permissions p
                         WHERE p.source_action_id = actions.id)`,
                { transaction }
            );
        });
    },
};
