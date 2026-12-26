const request = require('supertest');
const moment = require('moment-timezone');
const app = require('../../app');
const { Project, Tag, Task } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');

describe('copying tasks through a project template', () => {
    let user, agent, project;

    async function setUp(timezone) {
        const email = `template-copy-${Date.now()}@example.com`;
        user = await createTestUser({ email, timezone });
        agent = request.agent(app);
        await agent.post('/api/login').send({ email, password: 'password123' });
        project = await Project.create({ name: 'Launch', user_id: user.id });
    }

    async function addTask(fields) {
        const res = await agent
            .post('/api/task')
            .send({ project_id: project.id, ...fields });
        expect(res.status).toBe(201);
        return res.body;
    }

    // Saves the project as a template and starts a new project from it.
    async function copyProject(options = {}) {
        const saved = await agent
            .post(`/api/project/${project.uid}/save-as-template`)
            .send({ name: 'Launch template' });
        expect(saved.status).toBe(201);
        const cloned = await agent
            .post(`/api/template/${saved.body.uid}/clone`)
            .send({ name: 'Second launch', ...options });
        expect(cloned.status).toBe(201);
        const tasks = await Task.findAll({
            where: { project_id: cloned.body.id },
            include: [{ model: Tag }],
        });
        return Object.fromEntries(tasks.map((task) => [task.name, task]));
    }

    const local = (date) =>
        moment.tz(date, user.timezone).format('YYYY-MM-DD HH:mm:ss');

    it.each(['America/New_York', 'UTC', 'Asia/Tokyo'])(
        'starts on the chosen day and keeps the gaps and times in %s',
        async (timezone) => {
            await setUp(timezone);
            await addTask({ name: 'Kickoff', due_date: '2026-11-02' });
            await addTask({
                name: 'Call',
                start_date: '2026-11-03',
                due_date: '2026-11-04',
                due_time: '14:30',
            });

            // The move crosses a clock change in New York.
            const copy = await copyProject({ startDate: '2027-07-01' });

            expect(local(copy.Kickoff.due_date)).toBe('2027-07-01 23:59:59');
            expect(copy.Kickoff.due_has_time).toBe(false);
            expect(local(copy.Call.due_date)).toBe('2027-07-03 14:30:00');
            expect(copy.Call.due_has_time).toBe(true);
            expect(local(copy.Call.start_date)).toBe('2027-07-02 00:00:00');
        }
    );

    it('keeps the original dates and times without a start date', async () => {
        await setUp('America/New_York');
        await addTask({
            name: 'Call',
            due_date: '2026-11-04',
            due_time: '14:30',
        });

        const { Call } = await copyProject();

        expect(local(Call.due_date)).toBe('2026-11-04 14:30:00');
        expect(Call.due_has_time).toBe(true);
    });

    it('keeps estimates, and the order and tags of subtasks', async () => {
        await setUp('UTC');
        const parent = await addTask({
            name: 'Kickoff',
            estimated_minutes: 30,
            tags: [{ name: 'work' }],
            subtasks: [{ name: 'First' }, { name: 'Second' }],
        });
        const second = await Task.findOne({ where: { name: 'Second' } });
        await second.setTags([
            await Tag.create({ name: 'later', user_id: user.id }),
        ]);

        const copy = await copyProject();

        expect(copy.Kickoff.id).not.toBe(parent.id);
        expect(copy.Kickoff.estimated_minutes).toBe(30);
        expect(copy.Kickoff.Tags.map((tag) => tag.name)).toEqual(['work']);
        expect(copy.First.parent_task_id).toBe(copy.Kickoff.id);
        expect(copy.First.order).toBeLessThan(copy.Second.order);
        expect(copy.Second.Tags.map((tag) => tag.name)).toEqual(['later']);
    });
});
