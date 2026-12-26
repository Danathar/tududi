const request = require('supertest');
const moment = require('moment-timezone');
const app = require('../../app');
const {
    CalDAVCalendar,
    Notification,
    Project,
    Task,
    User,
} = require('../../models');
const { createTestUser } = require('../helpers/testUtils');
const PushPhase = require('../../modules/caldav/sync/push-phase');
const MergePhase = require('../../modules/caldav/sync/merge-phase');
const SyncStateRepository = require('../../modules/caldav/repositories/sync-state-repository');
const { visibleProjects } = require('../../modules/caldav/access');
const { registerMiscTools } = require('../../modules/mcp/tools/miscTools');
const { checkDueTasks } = require('../../modules/tasks/dueTaskService');
const {
    checkDeferredTasks,
} = require('../../modules/tasks/deferredTaskService');
const {
    checkTaskReminders,
} = require('../../modules/tasks/taskReminderService');
const {
    generateSummaryForUser,
} = require('../../modules/tasks/taskSummaryService');
const { buildSummary } = require('../../modules/webhooks/summary');
const {
    fetchSomedayFallbackTasks,
} = require('../../modules/tasks/queries/metrics-queries');

// A template's tasks are plans, not work: saving one must not change anything
// the user sees in their own lists, counts, exports or notices.
describe('tasks inside a project template', () => {
    let user, agent, project;
    const day = (offset) =>
        moment.utc().add(offset, 'days').format('YYYY-MM-DD');

    beforeEach(async () => {
        const email = `template-tasks-${Date.now()}@example.com`;
        user = await createTestUser({ email, timezone: 'UTC' });
        agent = request.agent(app);
        await agent.post('/api/login').send({ email, password: 'password123' });
        project = await Project.create({ name: 'Launch', user_id: user.id });
        for (const [name, offset] of [
            ['Launch overdue', -3],
            ['Launch today', 0],
            ['Launch soon', 2],
        ]) {
            await agent.post('/api/task').send({
                name,
                project_id: project.id,
                due_date: day(offset),
                subtasks: [{ name: `${name} step` }],
            });
        }
    });

    async function saveTemplate() {
        const res = await agent
            .post(`/api/project/${project.uid}/save-as-template`)
            .send({ name: 'Launch template' });
        expect(res.status).toBe(201);
        return Project.findOne({ where: { uid: res.body.uid } });
    }

    const get = (path) => async () => {
        const res = await agent.get(path);
        expect(res.status).toBe(200);
        return JSON.stringify(res.body).match(/"name":"Launch[^"]*"/g) || [];
    };

    async function mcpSearch() {
        const tools = [];
        registerMiscTools(null, { userId: user.id }, tools);
        const search = tools.find((tool) => tool.name === 'search');
        return JSON.stringify(await search.handler({ query: 'Launch' }));
    }

    const places = {
        'all tasks': get('/api/tasks?type=all'),
        upcoming: get('/api/tasks?type=upcoming'),
        metrics: async () => {
            const { body } = await agent.get('/api/tasks/metrics');
            return [body.total_open_tasks, body.tasks_due_today_count];
        },
        search: get('/api/search?q=Launch&filters=Task'),
        'daily plan candidates': get('/api/daily-plan/candidates'),
        'everyone timeline': get(`/api/everyone/timeline?from=${day(-7)}`),
        'webhook summary': async () =>
            (await buildSummary(await User.findByPk(user.id))).text,
        'telegram summary': () => generateSummaryForUser(user.id),
        'MCP search': mcpSearch,
        'CalDAV projects': async () =>
            (await visibleProjects(user.id)).map((p) => p.name),
        'CalDAV push': async () =>
            (await new PushPhase()._findLocalChanges(0, user.id)).length,
    };

    it.each(Object.keys(places))('do not appear in %s', async (place) => {
        const before = await places[place]();
        // Guards against a place that shows nothing either way.
        expect(JSON.stringify(before)).toMatch(/Launch|[1-9]/);
        await saveTemplate();
        expect(await places[place]()).toEqual(before);
    });

    it('do not appear in someday suggestions', async () => {
        await agent.post('/api/task').send({
            name: 'Launch someday',
            project_id: project.id,
            tags: [{ name: 'someday' }],
        });
        const suggested = async () => {
            const { body } = await agent.get('/api/tasks/metrics');
            return body.suggested_tasks.map((task) => task.id).sort();
        };
        const before = await suggested();
        const original = await Task.findOne({
            where: { name: 'Launch someday' },
        });
        expect(before).toContain(original.id);

        await saveTemplate();

        expect(await suggested()).toEqual(before);
    });

    it('leave someday suggestions limited to the given scope', async () => {
        const inside = await Task.create({
            name: 'Inside scope',
            user_id: user.id,
            project_id: project.id,
        });
        const outside = await Task.create({
            name: 'Outside scope',
            user_id: user.id,
        });

        const found = await fetchSomedayFallbackTasks(
            user.id,
            [],
            [inside.id, outside.id],
            null,
            { project_id: project.id }
        );

        expect(found.map((task) => task.id)).toEqual([inside.id]);
    });

    it('do not send due, deferred or reminder notices', async () => {
        const template = await saveTemplate();
        await Task.destroy({ where: { project_id: project.id } });
        const now = new Date();
        await Task.update(
            { reminder_at: now, defer_until: now },
            { where: { project_id: template.id } }
        );

        await checkDueTasks();
        await checkDeferredTasks();
        await checkTaskReminders();

        expect(await Notification.count({ where: { user_id: user.id } })).toBe(
            0
        );
    });

    it('are kept when an old remote copy of one is deleted', async () => {
        const template = await saveTemplate();
        const task = await Task.findOne({
            where: { project_id: template.id, name: 'Launch today' },
        });
        const calendar = await CalDAVCalendar.create({
            user_id: user.id,
            name: 'Remote',
        });
        const href = `/calendars/remote/${task.uid}.ics`;
        await SyncStateRepository.createOrUpdate(task.id, calendar.id, {
            etag: 'etag-1',
            remote_href: href,
            sync_status: 'synced',
            last_modified: new Date(),
            last_synced_at: new Date(Date.now() + 1000),
        });

        const results = await new MergePhase().execute(calendar, [
            { action: 'delete', href },
        ]);

        expect(results.errors).toEqual([]);
        expect(results.deleted).toEqual([]);
        expect(await Task.findByPk(task.id)).not.toBeNull();
        expect(
            await SyncStateRepository.findByTaskAndCalendar(
                task.id,
                calendar.id
            )
        ).toBeNull();
    });

    it('are still shown when the template itself is opened', async () => {
        const template = await saveTemplate();
        const res = await agent.get(`/api/template/${template.uid}`);
        expect(res.body.Tasks.map((task) => task.name).sort()).toEqual([
            'Launch overdue',
            'Launch soon',
            'Launch today',
        ]);
    });

    it('become normal tasks in a project started from the template', async () => {
        const template = await saveTemplate();
        const res = await agent
            .post(`/api/template/${template.uid}/clone`)
            .send({ name: 'Second' });
        expect(res.status).toBe(201);
        // Three open tasks in each project; subtasks are not counted.
        const { body } = await agent.get('/api/tasks/metrics');
        expect(body.total_open_tasks).toBe(6);
    });
});
