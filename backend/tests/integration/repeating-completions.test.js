const request = require('supertest');
const moment = require('moment-timezone');
const app = require('../../app');
const { Area, RecurringCompletion, Task } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');
const { registerTaskTools } = require('../../modules/mcp/tools/taskTools');
const {
    generateSummaryForUser,
} = require('../../modules/tasks/taskSummaryService');

// Completing a repeating task moves it to its next date and clears its
// completed_at, so only its recorded completion shows that it was done.
describe('repeating tasks in completion counts', () => {
    let user, agent, area;

    beforeEach(async () => {
        user = await createTestUser({
            email: `repeating-completions-${Date.now()}@example.com`,
            timezone: 'UTC',
        });
        agent = request.agent(app);
        await agent
            .post('/api/login')
            .send({ email: user.email, password: 'password123' });
        area = await Area.create({ name: 'Home', user_id: user.id });
    });

    const createTask = (overrides = {}) =>
        Task.create({
            name: 'Water plants',
            user_id: user.id,
            area_id: area.id,
            status: Task.STATUS.NOT_STARTED,
            ...overrides,
        });

    const createDaily = (overrides = {}) =>
        createTask({
            recurrence_type: 'daily',
            recurrence_interval: 1,
            due_date: new Date(),
            ...overrides,
        });

    const complete = async (task) => {
        const res = await agent
            .patch(`/api/task/${task.uid}`)
            .send({ status: Task.STATUS.DONE });
        expect(res.status).toBe(200);
        await task.reload();
    };

    // The same number as each place that counts completions reports it.
    const counts = async () => {
        const { body } = await agent.get('/api/reports/gtd');
        const tools = [];
        registerTaskTools(null, { userId: user.id, user }, tools);
        const metrics = JSON.parse(
            (
                await tools
                    .find((tool) => tool.name === 'get_task_metrics')
                    .handler({})
            ).content[0].text
        );
        return {
            week: body.completion_trends.weeks.at(-1).count,
            area: body.area_balance.find((a) => a.id === area.id)?.completed,
            today: metrics.completed_today,
            thisWeek: metrics.completed_this_week,
        };
    };

    const all = (n) => ({ week: n, area: n, today: n, thisWeek: n });

    it('count an occurrence when the task moved to its next date', async () => {
        const task = await createDaily();
        await complete(task);

        expect(task.status).toBe(Task.STATUS.NOT_STARTED);
        expect(task.completed_at).toBeNull();
        expect(await counts()).toEqual(all(1));
    });

    it('count the last occurrence of a series once, next to a one-off task', async () => {
        const task = await createDaily({ recurrence_end_date: new Date() });
        await complete(task);
        expect(task.status).toBe(Task.STATUS.DONE);
        await complete(await createTask());

        expect(await counts()).toEqual(all(2));
    });

    it('leave out skipped occurrences, habits and other people', async () => {
        const other = await createTestUser({
            email: `repeating-other-${Date.now()}@example.com`,
        });
        const now = new Date();
        for (const [overrides, skipped] of [
            [{}, true],
            [{ habit_mode: true }, false],
            [{ user_id: other.id }, false],
        ]) {
            const task = await createDaily(overrides);
            await RecurringCompletion.create({
                task_id: task.id,
                completed_at: now,
                original_due_date: now,
                skipped,
            });
        }

        expect(await counts()).toEqual(all(0));
    });

    it('put an earlier occurrence in the week it was completed', async () => {
        const task = await createDaily();
        const at = moment.utc().subtract(2, 'weeks').toDate();
        await RecurringCompletion.create({
            task_id: task.id,
            completed_at: at,
            original_due_date: at,
            skipped: false,
        });

        const { body } = await agent.get('/api/reports/gtd');
        expect(body.completion_trends.weeks.map((w) => w.count)).toEqual([
            0, 0, 0, 0, 0, 1, 0, 0,
        ]);
    });

    it('list the task in the daily summary message', async () => {
        const completedSection = async () =>
            (await generateSummaryForUser(user.id)).split(
                'Completed Today:'
            )[1] || '';
        expect(await completedSection()).not.toContain('Water plants');

        await complete(await createDaily());

        expect(await completedSection()).toContain('Water plants');
    });
});
