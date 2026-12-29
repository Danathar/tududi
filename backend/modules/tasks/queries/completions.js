const { Op } = require('sequelize');
const moment = require('moment-timezone');
const { Task, RecurringCompletion } = require('../../../models');
const { getSafeTimezone } = require('../../../utils/timezone-utils');

// What a user finished between two instants, one { task_id, area_id,
// completed_at } per completion. A repeating task that moved on to its next
// date is open again with no completed_at, so a query on tasks alone misses
// it: its completions are rows in recurring_completions. The last one of a
// series also leaves the task done, and is counted once. Skipped occurrences
// and habits are left out.
async function findCompletions(userId, { start, end = null, timezone }) {
    const completed_at = {
        [Op.gte]: start,
        ...(end ? { [Op.lte]: end } : {}),
    };
    const [doneTasks, occurrences] = await Promise.all([
        Task.findAll({
            where: {
                user_id: userId,
                status: Task.STATUS.DONE,
                habit_mode: { [Op.not]: true },
                completed_at,
            },
            attributes: ['id', 'area_id', 'completed_at'],
        }),
        RecurringCompletion.findAll({
            where: { skipped: false, completed_at },
            attributes: ['task_id', 'completed_at'],
            include: [
                {
                    model: Task,
                    as: 'Task',
                    attributes: ['area_id'],
                    where: {
                        user_id: userId,
                        habit_mode: { [Op.not]: true },
                    },
                },
            ],
        }),
    ]);

    const safeTimezone = getSafeTimezone(timezone);
    const taskDay = (taskId, date) =>
        `${taskId}:${moment(date).tz(safeTimezone).format('YYYY-MM-DD')}`;
    const recorded = new Set(
        occurrences.map((o) => taskDay(o.task_id, o.completed_at))
    );

    return [
        ...occurrences.map((o) => ({
            task_id: o.task_id,
            area_id: o.Task.area_id,
            completed_at: o.completed_at,
        })),
        ...doneTasks
            .filter((t) => !recorded.has(taskDay(t.id, t.completed_at)))
            .map((t) => ({
                task_id: t.id,
                area_id: t.area_id,
                completed_at: t.completed_at,
            })),
    ];
}

module.exports = { findCompletions };
