const request = require('supertest');
const app = require('../../app');
const { sequelize, TaskEvent } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');

const HOUR = 60 * 60 * 1000;
const hoursAgo = (hours) => new Date(Date.now() - hours * HOUR);

describe('Task completion time', () => {
    let agent;

    const signIn = async (email) => {
        await createTestUser({ email });
        const signedIn = request.agent(app);
        await signedIn
            .post('/api/login')
            .send({ email, password: 'password123' })
            .expect(200);
        return signedIn;
    };

    // Creates a task through the API and moves its creation into the past.
    const createTask = async (createdAt, owner = agent) => {
        const { body } = await owner
            .post('/api/task')
            .send({ name: 'Timed task' })
            .expect(201);
        await sequelize.query(
            'UPDATE tasks SET created_at = :createdAt WHERE uid = :uid',
            { replacements: { createdAt, uid: body.uid } }
        );
        return body;
    };

    const setStatus = (task, status) =>
        agent.patch(`/api/task/${task.uid}`).send({ status }).expect(200);

    beforeEach(async () => {
        agent = await signIn('completion-time@example.com');
    });

    it('times a directly completed task from its creation', async () => {
        const createdAt = hoursAgo(48);
        const task = await createTask(createdAt);
        await setStatus(task, 2);

        const response = await agent
            .get(`/api/task/${task.uid}/completion-time`)
            .expect(200);

        expect(response.body.started_at).toBe(createdAt.toISOString());
        expect(response.body.duration_hours).toBeGreaterThanOrEqual(48);
        expect(response.body.duration_hours).toBeLessThan(49);

        const analytics = await agent
            .get('/api/tasks/completion-analytics')
            .expect(200);

        expect(analytics.body.summary.total_tasks).toBe(1);
        expect(
            analytics.body.summary.average_completion_hours
        ).toBeGreaterThanOrEqual(48);
    });

    it('times a task that went through in progress from that step', async () => {
        const task = await createTask(hoursAgo(48));
        await setStatus(task, 1);
        await setStatus(task, 2);

        const started = await TaskEvent.findOne({
            where: { task_id: task.id, event_type: 'status_changed' },
        });
        const response = await agent
            .get(`/api/task/${task.uid}/completion-time`)
            .expect(200);

        expect(response.body.started_at).toBe(started.created_at.toISOString());
        expect(response.body.duration_hours).toBeLessThan(1);
    });

    it('has no completion time for an open task', async () => {
        const task = await createTask(hoursAgo(48));

        await agent.get(`/api/task/${task.uid}/completion-time`).expect(404);
    });

    it('counts the tasks the user created in the date range', async () => {
        await createTask(hoursAgo(1));
        await createTask(hoursAgo(240));
        const other = await signIn('completion-time-other@example.com');
        await createTask(hoursAgo(1), other);

        const inRange = await agent
            .get('/api/user/productivity-metrics')
            .query({
                startDate: hoursAgo(24).toISOString(),
                endDate: new Date().toISOString(),
            })
            .expect(200);
        const allTime = await agent
            .get('/api/user/productivity-metrics')
            .expect(200);

        expect(inRange.body.tasks_created).toBe(1);
        expect(allTime.body.tasks_created).toBe(2);
    });
});
