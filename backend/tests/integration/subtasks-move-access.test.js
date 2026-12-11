const request = require('supertest');
const app = require('../../app');
const {
    Area,
    Goal,
    Permission,
    Project,
    Task,
    sequelize,
} = require('../../models');
const peopleService = require('../../modules/people/service');
const { createApiToken } = require('../../modules/users/apiTokenService');
const {
    createTestUser,
    acceptAllInvitations,
} = require('../helpers/testUtils');

const login = async (user) => {
    const agent = request.agent(app);
    await agent
        .post('/api/login')
        .send({ email: user.email, password: 'password123' });
    return agent;
};

// Moving a task takes its subtasks along. Nobody who cannot write where they
// land may keep a way in through them.
describe('Access to subtasks that move with their parent (#785)', () => {
    let owner, bob, ownerAgent, bobAgent, bobSelf, token;
    let shared, secret;

    const share = async (project) => {
        const res = await ownerAgent.post('/api/shares').send({
            resource_type: 'project',
            resource_uid: project.uid,
            target_user_email: bob.email,
            access_level: 'rw',
        });
        expect([200, 201, 204]).toContain(res.status);
        await acceptAllInvitations(bobAgent);
    };

    const unshare = async (project) => {
        const res = await ownerAgent.delete('/api/shares').send({
            resource_type: 'project',
            resource_uid: project.uid,
            target_user_id: bob.id,
        });
        expect([200, 204]).toContain(res.status);
    };

    const task = (data) =>
        Task.create({ name: 'Task', user_id: owner.id, ...data });

    const bobRows = (t) =>
        Permission.count({
            where: {
                user_id: bob.id,
                resource_type: 'task',
                resource_uid: t.uid,
            },
        });

    const mcp = async (name, args, rawToken = token) => {
        const res = await request(app)
            .post('/api/mcp')
            .set('Authorization', `Bearer ${rawToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .send({
                jsonrpc: '2.0',
                method: 'tools/call',
                params: { name, arguments: args },
                id: 1,
            });
        const line = res.text.split('\n').find((l) => l.startsWith('data: '));
        return JSON.parse(line.slice(6)).result;
    };

    // Lists the parent and its subtasks, as re-importing an export does.
    const importCsv = async (agent, lines) => {
        const job = await agent
            .post('/api/imports')
            .attach('file', Buffer.from(lines.join('\n')), 'tasks.csv')
            .expect(201);
        await agent
            .post(`/api/imports/${job.body.uid}/commit`)
            .send({
                sheet: 0,
                header_row: job.body.sheets[0].header_row,
                mapping: job.body.sheets[0].suggested_mapping,
                target: { mode: 'column' },
                hierarchy: 'auto',
                date_order: 'auto',
            })
            .expect(200);
        return job.body.uid;
    };
    const csvHeader = 'UID,Name,Project,Parent UID';

    const moves = {
        'spreadsheet import': async (parent, project) => {
            const steps = await Task.findAll({
                where: { parent_task_id: parent.id },
            });
            await importCsv(ownerAgent, [
                csvHeader,
                `${parent.uid},Task,${project.name},`,
                ...steps.map((s) => `${s.uid},${s.name},,${parent.uid}`),
            ]);
        },
        web: async (parent, project) => {
            await ownerAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ project_id: project.id })
                .expect(200);
        },
        MCP: async (parent, project) => {
            const result = await mcp('update_task', {
                id: parent.id,
                project_id: project.id,
            });
            if (result.isError) throw new Error(result.content[0].text);
        },
    };

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random()}`;
        owner = await createTestUser({ email: `move_a_${stamp}@example.com` });
        bob = await createTestUser({ email: `move_b_${stamp}@example.com` });
        ownerAgent = await login(owner);
        bobAgent = await login(bob);
        bobSelf = await peopleService.createSelfPerson(bob);
        token = (
            await createApiToken({
                userId: owner.id,
                name: 'MCP',
                expiresAt: null,
            })
        ).rawToken;
        shared = await Project.create({ name: 'Shared', user_id: owner.id });
        secret = await Project.create({ name: 'Secret', user_id: owner.id });
    });

    describe.each(Object.keys(moves))('a %s move', (route) => {
        let parent, step;

        beforeEach(async () => {
            parent = await task({ project_id: shared.id });
            await share(shared);
            await bobAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ subtasks: [{ name: 'Bob step', isNew: true }] })
                .expect(200);
            step = await Task.findOne({ where: { parent_task_id: parent.id } });
            await step.update({ assigned_to: bobSelf.uid });
        });

        it.each([
            ['still shared', async () => {}],
            ['already unshared', () => unshare(shared)],
        ])(
            'into a private project takes a collaborator off (%s)',
            async (_label, before) => {
                expect(step.user_id).toBe(bob.id);
                await before();
                await moves[route](parent, secret);

                await step.reload();
                expect(step.project_id).toBe(secret.id);
                expect(step.user_id).toBe(owner.id);
                expect(step.assigned_to).toBeNull();
                await bobAgent.get(`/api/task/${step.uid}`).expect(403);
            }
        );

        it('leaves owner and assignee who can write there', async () => {
            await share(secret);
            await moves[route](parent, secret);

            await step.reload();
            expect(step.project_id).toBe(secret.id);
            expect(step.user_id).toBe(bob.id);
            expect(step.assigned_to).toBe(bobSelf.uid);
        });

        it('drops the access the old project gave', async () => {
            const own = await task({
                project_id: shared.id,
                parent_task_id: parent.id,
            });
            await unshare(shared);
            await share(shared);
            expect(await bobRows(parent)).toBe(1);
            expect(await bobRows(own)).toBe(1);

            await moves[route](parent, secret);

            expect(await bobRows(parent)).toBe(0);
            expect(await bobRows(own)).toBe(0);
        });

        it('drops the access from a project only a stray subtask was in', async () => {
            const other = await Project.create({
                name: 'Other',
                user_id: owner.id,
            });
            const loose = await task({});
            const stray = await task({
                project_id: other.id,
                parent_task_id: loose.id,
            });
            await share(other);
            expect(await bobRows(stray)).toBe(1);

            await moves[route](loose, secret);

            expect(await bobRows(stray)).toBe(0);
        });
    });

    it('leaves owner and assignee alone when only the goal changes', async () => {
        const goal = await Goal.create({ title: 'Goal', user_id: owner.id });
        const parent = await task({ project_id: secret.id });
        const step = await task({
            project_id: secret.id,
            parent_task_id: parent.id,
            user_id: bob.id,
            assigned_to: bobSelf.uid,
        });

        await ownerAgent
            .patch(`/api/task/${parent.uid}`)
            .send({ goal_id: goal.id })
            .expect(200);

        await step.reload();
        expect(step.goal_id).toBe(goal.id);
        expect(step.user_id).toBe(bob.id);
        expect(step.assigned_to).toBe(bobSelf.uid);
    });

    it.each([
        ['not listed', false],
        ['listed', true],
    ])(
        'undo leaves a subtask (%s) with a parent edited after the import',
        async (_label, listed) => {
            const parent = await task({ project_id: shared.id });
            const step = await task({
                name: 'Step',
                project_id: shared.id,
                parent_task_id: parent.id,
            });
            const job = await importCsv(ownerAgent, [
                csvHeader,
                `${parent.uid},Task,Secret,`,
                ...(listed ? [`${step.uid},Renamed,,${parent.uid}`] : []),
            ]);
            // As if someone edited the parent a minute later.
            await sequelize.query(
                "UPDATE tasks SET updated_at = now() + interval '1 minute' WHERE id = ?",
                { replacements: [parent.id] }
            );

            await ownerAgent.post(`/api/imports/${job}/undo`).expect(200);

            await parent.reload();
            await step.reload();
            expect(parent.project_id).toBe(secret.id);
            expect(step.project_id).toBe(secret.id);
            expect(step.name).toBe('Step');
        }
    );

    it('cleans up a listed subtask the import pulls under its parent', async () => {
        const area = await Area.create({ name: 'Area', user_id: owner.id });
        const parent = await task({ project_id: secret.id, area_id: area.id });
        await share(shared);
        const stray = await task({
            name: 'Stray',
            project_id: shared.id,
            parent_task_id: parent.id,
            user_id: bob.id,
            assigned_to: bobSelf.uid,
        });

        const job = await importCsv(ownerAgent, [
            csvHeader,
            `${stray.uid},Stray,Secret,${parent.uid}`,
        ]);

        await stray.reload();
        expect(stray.project_id).toBe(secret.id);
        expect(stray.area_id).toBe(area.id);
        expect(stray.user_id).toBe(owner.id);
        expect(stray.assigned_to).toBeNull();
        await bobAgent.get(`/api/task/${stray.uid}`).expect(403);

        await ownerAgent.post(`/api/imports/${job}/undo`).expect(200);
        await stray.reload();
        expect(stray.project_id).toBe(shared.id);
        expect(stray.area_id).toBeNull();
        expect(stray.user_id).toBe(bob.id);
        expect(stray.assigned_to).toBe(bobSelf.uid);
    });

    it('leaves a collaborator their subtasks in a project they import', async () => {
        await share(shared);
        const parent = await task({ project_id: shared.id });
        const step = await task({
            name: 'Step',
            project_id: shared.id,
            parent_task_id: parent.id,
            user_id: bob.id,
        });

        await importCsv(bobAgent, [
            csvHeader,
            `${parent.uid},Task,Fresh,`,
            `,New step,,${parent.uid}`,
        ]);

        const fresh = await Project.findOne({ where: { name: 'Fresh' } });
        const added = await Task.findOne({ where: { name: 'New step' } });
        expect(added.project_id).toBe(fresh.id);
        expect(added.user_id).toBe(bob.id);
        await step.reload();
        expect(step.user_id).toBe(bob.id);
    });

    it('keeps a subtask the same request did not list', async () => {
        const parent = await task({ project_id: shared.id });
        const step = await task({
            parent_task_id: parent.id,
            project_id: shared.id,
            user_id: bob.id,
        });

        await ownerAgent
            .patch(`/api/task/${parent.uid}`)
            .send({ project_id: secret.id, subtasks: [] })
            .expect(200);

        await step.reload();
        expect(step.user_id).toBe(owner.id);
    });

    describe('adding a subtask under your own task after losing the share', () => {
        let parent, bobToken;

        beforeEach(async () => {
            await share(shared);
            parent = await task({ project_id: shared.id, user_id: bob.id });
            await unshare(shared);
            bobToken = (
                await createApiToken({
                    userId: bob.id,
                    name: 'MCP',
                    expiresAt: null,
                })
            ).rawToken;
        });

        const count = () =>
            Task.count({ where: { parent_task_id: parent.id } });

        it('is refused by POST /api/task', async () => {
            await bobAgent
                .post('/api/task')
                .send({ name: 'Step', parent_task_id: parent.id })
                .expect(403);
            expect(await count()).toBe(0);
        });

        it('is refused by PATCH, which saves nothing', async () => {
            await bobAgent
                .patch(`/api/task/${parent.uid}`)
                .send({
                    name: 'Renamed',
                    subtasks: [{ name: 'Step', isNew: true }],
                })
                .expect(403);
            expect(await count()).toBe(0);
            await parent.reload();
            expect(parent.name).toBe('Task');
        });

        it('is refused by MCP add_subtask', async () => {
            const result = await mcp(
                'add_subtask',
                { parent_id: parent.id, name: 'Step' },
                bobToken
            );
            expect(result.isError).toBe(true);
            expect(await count()).toBe(0);
        });
    });
});
