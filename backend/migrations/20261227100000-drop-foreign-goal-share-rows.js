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
//
// Everything changed is first saved in the two tables below, in the same
// transaction, and `down` puts it back where nothing newer replaced it. No
// model uses the tables, so only databases this migration ran on have them.
// Their rows go when the task or user they are about is deleted.

const { safeCreateTable } = require('../utils/migration-utils');

const SUBTASKS_BACKUP = 'migration_backup_detached_subtasks';
const SHARES_BACKUP = 'migration_backup_goal_share_rows';

function runner(sequelize, transaction) {
    return (sql, replacements) =>
        sequelize.query(sql, { replacements, transaction });
}

function selector(sequelize, transaction) {
    return (sql, replacements) =>
        sequelize.query(sql, {
            replacements,
            transaction,
            type: sequelize.QueryTypes.SELECT,
        });
}

async function createBackupTables(queryInterface, Sequelize) {
    const reference = (model) => ({
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model, key: 'id' },
        onDelete: 'CASCADE',
    });
    await safeCreateTable(queryInterface, SUBTASKS_BACKUP, {
        task_id: { ...reference('tasks'), primaryKey: true },
        old_parent_task_id: reference('tasks'),
        project_id: { type: Sequelize.INTEGER, allowNull: false },
    });
    await safeCreateTable(queryInterface, SHARES_BACKUP, {
        table_name: {
            type: Sequelize.STRING,
            allowNull: false,
            primaryKey: true,
        },
        row_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            primaryKey: true,
        },
        user_id: reference('users'),
        goal_uid: { type: Sequelize.STRING, allowNull: false },
        // The whole row before the change, and after it (null: deleted).
        old_row: { type: Sequelize.JSONB, allowNull: false },
        new_row: { type: Sequelize.JSONB, allowNull: true },
        // Where the item was filed, and the newest share action, at the time.
        placement: { type: Sequelize.TEXT, allowNull: false },
        last_action_id: { type: Sequelize.INTEGER, allowNull: false },
    });
}

// Who owns an item and everything it is filed under, as text to compare, or
// null when the item is gone.
async function placementOf(select, type, uid) {
    const table = { project: 'projects', task: 'tasks', note: 'notes' }[type];
    const columns = {
        project: 'id, user_id, area_id, goal_id, visibility',
        task: 'id, user_id, project_id, goal_id, parent_task_id',
        note: 'id, user_id, project_id',
    };
    let [current] = await select(
        `SELECT ${columns[type]} FROM ${table} WHERE uid = :uid`,
        { uid }
    );
    if (!current) return null;
    const chain = [];
    const seen = new Set();
    while (current && !seen.has(current.id)) {
        seen.add(current.id);
        chain.push(current);
        if (!current.parent_task_id) break;
        [current] = await select(
            `SELECT ${columns.task} FROM tasks WHERE id = :id`,
            { id: current.parent_task_id }
        );
    }
    const projectIds = chain.map((row) => row.project_id).filter(Boolean);
    const projects =
        projectIds.length > 0
            ? await select(
                  `SELECT ${columns.project} FROM projects
                    WHERE id IN (:projectIds) ORDER BY id`,
                  { projectIds }
              )
            : [];
    return JSON.stringify({ chain, projects });
}

async function restoreShares(select, run) {
    const saved = await select(
        `SELECT table_name, row_id, user_id, goal_uid, placement,
                last_action_id, new_row IS NULL AS deleted,
                old_row->>'resource_type' AS resource_type,
                old_row->>'resource_uid' AS resource_uid
           FROM ${SHARES_BACKUP}
          ORDER BY row_id DESC`
    );
    let restored = 0;
    for (const row of saved) {
        const isGroup = row.table_name === 'group_permissions';
        const table = isGroup ? 'group_permissions' : 'permissions';
        const key = { table: row.table_name, id: row.row_id };

        // The item was moved, handed over or deleted since.
        const placement = await placementOf(
            select,
            row.resource_type,
            row.resource_uid
        );
        if (placement !== row.placement) continue;

        // The goal is no longer shared with the user, or someone shared the
        // item with them or took it back since. Restoring would undo that.
        const sameGroupShare = isGroup
            ? `AND g.group_share_id =
                   CAST(b.old_row->>'group_share_id' AS INTEGER)`
            : '';
        const [current] = await select(
            `SELECT 1 AS ok FROM ${SHARES_BACKUP} b
              WHERE b.table_name = :table AND b.row_id = :id
                AND EXISTS (
                    SELECT 1 FROM ${table} g
                     WHERE g.resource_type = 'goal'
                       AND g.resource_uid = b.goal_uid
                       AND g.user_id = b.user_id ${sameGroupShare})
                AND EXISTS (
                    SELECT 1 FROM users u
                     WHERE u.id =
                           CAST(b.old_row->>'granted_by_user_id' AS INTEGER))
                AND NOT EXISTS (
                    SELECT 1 FROM actions a
                     WHERE a.id > b.last_action_id
                       AND a.target_user_id = b.user_id
                       AND a.resource_type = b.old_row->>'resource_type'
                       AND a.resource_uid = b.old_row->>'resource_uid')`,
            key
        );
        if (!current) continue;

        const changed = row.deleted
            ? await select(
                  `INSERT INTO ${table}
                   SELECT r.* FROM ${SHARES_BACKUP} b,
                          jsonb_populate_record(
                              CAST(NULL AS ${table}), b.old_row) r
                    WHERE b.table_name = :table AND b.row_id = :id
                      AND NOT EXISTS (
                          SELECT 1 FROM ${table} g
                           WHERE g.user_id = r.user_id
                             AND g.resource_type = r.resource_type
                             AND g.resource_uid = r.resource_uid
                             ${sameGroupShare})
                   ON CONFLICT DO NOTHING
                   RETURNING id`,
                  key
              )
            : await select(
                  `UPDATE permissions p
                      SET access_level = r.access_level,
                          propagation = r.propagation,
                          granted_by_user_id = r.granted_by_user_id,
                          source_action_id = r.source_action_id,
                          status = r.status
                     FROM ${SHARES_BACKUP} b,
                          jsonb_populate_record(
                              CAST(NULL AS permissions), b.old_row) r
                    WHERE b.table_name = :table AND b.row_id = :id
                      AND p.id = b.row_id AND to_jsonb(p) = b.new_row
                   RETURNING p.id`,
                  key
              );
        restored += changed.length;
    }
    await run(`DELETE FROM ${SHARES_BACKUP}`);
    console.log(`Restored ${restored} of ${saved.length} saved share rows`);
}

async function restoreSubtasks(select, run) {
    const saved = await select(
        `SELECT task_id, old_parent_task_id FROM ${SUBTASKS_BACKUP}
          ORDER BY task_id`
    );
    let restored = 0;
    for (const row of saved) {
        // The old parent may have been put under this very task since; a
        // loop would hide both.
        const [loop] = await select(
            `WITH RECURSIVE above AS (
                 SELECT id, parent_task_id FROM tasks WHERE id = :parent
                 UNION
                 SELECT t.id, t.parent_task_id
                   FROM tasks t JOIN above ON t.id = above.parent_task_id
             )
             SELECT id FROM above WHERE id = :task`,
            { parent: row.old_parent_task_id, task: row.task_id }
        );
        if (loop) continue;
        // Only a task still without a parent, in the project it was in.
        const changed = await select(
            `UPDATE tasks t SET parent_task_id = b.old_parent_task_id
               FROM ${SUBTASKS_BACKUP} b
              WHERE b.task_id = :task AND t.id = b.task_id
                AND t.parent_task_id IS NULL AND t.project_id = b.project_id
             RETURNING t.id`,
            { task: row.task_id }
        );
        restored += changed.length;
    }
    await run(`DELETE FROM ${SUBTASKS_BACKUP}`);
    console.log(`Restored ${restored} of ${saved.length} detached subtasks`);
}

async function cleanUp(sequelize, transaction) {
    const select = selector(sequelize, transaction);
    const run = runner(sequelize, transaction);

    // Run again, a subtask detached before and nested again since is
    // saved with its newer parent.
    await run(
        `WITH found AS (
             SELECT child.id, child.parent_task_id, child.project_id
               FROM tasks child
               JOIN tasks parent ON child.parent_task_id = parent.id
              WHERE child.project_id IS NOT NULL
                AND child.project_id IS DISTINCT FROM parent.project_id
                FOR UPDATE OF child
         ), saved AS (
             INSERT INTO ${SUBTASKS_BACKUP}
                    (task_id, old_parent_task_id, project_id)
             SELECT id, parent_task_id, project_id FROM found
             ON CONFLICT (task_id) DO UPDATE
                SET old_parent_task_id = EXCLUDED.old_parent_task_id,
                    project_id = EXCLUDED.project_id
         )
         UPDATE tasks SET parent_task_id = NULL
           FROM found WHERE tasks.id = found.id`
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
        const anchor = await anchorOwner(row.resource_type, row.resource_uid);
        if (anchor === null || editors.has(anchor)) continue;
        const saved = { table: row.tbl, id: row.id };
        await run(
            `INSERT INTO ${SHARES_BACKUP}
                    (table_name, row_id, user_id, goal_uid, old_row,
                     new_row, placement, last_action_id)
             SELECT :table, p.id, p.user_id, :goalUid, to_jsonb(p),
                    CAST(NULL AS JSONB), :placement,
                    (SELECT COALESCE(MAX(id), 0) FROM actions)
               FROM ${row.tbl} p WHERE p.id = :id
             ON CONFLICT (table_name, row_id) DO UPDATE
                SET goal_uid = EXCLUDED.goal_uid,
                    old_row = EXCLUDED.old_row,
                    new_row = NULL,
                    placement = EXCLUDED.placement,
                    last_action_id = EXCLUDED.last_action_id`,
            {
                ...saved,
                goalUid: row.goal_uid,
                placement: await placementOf(
                    select,
                    row.resource_type,
                    row.resource_uid
                ),
            }
        );
        // Group rows are kept per group share, so no other share is mixed
        // into them.
        const kept =
            row.tbl === 'permissions' ? await shareWithoutGoal(row) : null;
        if (kept) {
            await run(
                `UPDATE permissions
                    SET access_level = :access_level,
                        propagation = :propagation,
                        granted_by_user_id = :granted_by_user_id,
                        source_action_id = :source_action_id,
                        status = :status
                  WHERE id = :id`,
                { ...kept, id: row.id }
            );
            await run(
                `UPDATE ${SHARES_BACKUP} b SET new_row = to_jsonb(p)
                   FROM permissions p
                  WHERE b.table_name = :table AND b.row_id = :id
                    AND p.id = b.row_id`,
                saved
            );
            continue;
        }
        await run(`DELETE FROM ${row.tbl} WHERE id = :id`, { id: row.id });
    }
}

module.exports = {
    async up(queryInterface, Sequelize = require('sequelize')) {
        const { sequelize } = queryInterface;
        await createBackupTables(queryInterface, Sequelize);
        await sequelize.transaction((transaction) =>
            cleanUp(sequelize, transaction)
        );
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        const tables = await queryInterface.showAllTables();
        // A fresh install never ran `up`.
        const has = (name) => tables.includes(name);
        await sequelize.transaction(async (transaction) => {
            const select = selector(sequelize, transaction);
            const run = runner(sequelize, transaction);
            // Shares first: they were saved after the subtasks were detached.
            if (has(SHARES_BACKUP)) await restoreShares(select, run);
            if (has(SUBTASKS_BACKUP)) await restoreSubtasks(select, run);
        });
        await queryInterface.dropTable(SHARES_BACKUP);
        await queryInterface.dropTable(SUBTASKS_BACKUP);
    },
};
