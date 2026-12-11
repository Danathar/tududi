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

    const nest = async (project) => {
        const parent = await task({ project_id: project.id });
        const step = await task({
            project_id: project.id,
            parent_task_id: parent.id,
        });
        const nested = await task({
            project_id: project.id,
            parent_task_id: step.id,
            user_id: bob.id,
            assigned_to: bobSelf.uid,
        });
        return { parent, step, nested };
    };

    it('takes nested subtasks along, with the same access check', async () => {
        const { parent, nested } = await nest(shared);
        await share(shared);

        await moves.web(parent, secret);

        await nested.reload();
        expect(nested.project_id).toBe(secret.id);
        expect(nested.user_id).toBe(owner.id);
        expect(nested.assigned_to).toBeNull();
        expect(await bobRows(nested)).toBe(0);
        await bobAgent.get(`/api/task/${nested.uid}`).expect(403);
    });

    it('takes subtasks along when a calendar app moves the task', async () => {
        const { parent, nested } = await nest(shared);
        await share(shared);
        process.env.CALDAV_PROJECTS_AS_CALENDARS = 'true';
        try {
            const email = encodeURIComponent(owner.email);
            await request(app)
                .put(
                    `/caldav/${email}/projects/${secret.uid}/${parent.uid}.ics`
                )
                .auth(owner.email, 'password123')
                .set('Content-Type', 'text/calendar')
                .send(
                    [
                        'BEGIN:VCALENDAR',
                        'VERSION:2.0',
                        'BEGIN:VTODO',
                        `UID:${parent.uid}`,
                        'SUMMARY:Task',
                        'END:VTODO',
                        'END:VCALENDAR',
                    ].join('\r\n')
                )
                .expect(204);
        } finally {
            delete process.env.CALDAV_PROJECTS_AS_CALENDARS;
        }

        await nested.reload();
        expect(nested.project_id).toBe(secret.id);
        expect(nested.user_id).toBe(owner.id);
        expect(await bobRows(nested)).toBe(0);
    });

    describe('undoing an import that moved nested subtasks', () => {
        // Both levels are listed, so the file moves the step twice over.
        const moveByImport = ({ parent, step }, listStep) =>
            importCsv(ownerAgent, [
                csvHeader,
                `${parent.uid},Task,${secret.name},`,
                ...(listStep ? [`${step.uid},Task,,${parent.uid}`] : []),
            ]);
        const undo = (uid) =>
            ownerAgent.post(`/api/imports/${uid}/undo`).expect(200);

        it.each([false, true])(
            'puts them back (step listed: %s)',
            async (listStep) => {
                const tree = await nest(shared);
                await share(shared);

                await undo(await moveByImport(tree, listStep));

                await tree.nested.reload();
                expect(tree.nested.project_id).toBe(shared.id);
                expect(tree.nested.user_id).toBe(bob.id);
                expect(tree.nested.assigned_to).toBe(bobSelf.uid);
            }
        );

        it('does not hand one back to someone removed since', async () => {
            const tree = await nest(shared);
            await share(shared);
            const job = await moveByImport(tree, false);
            await unshare(shared);

            await undo(job);

            await tree.nested.reload();
            expect(tree.nested.project_id).toBe(shared.id);
            expect(tree.nested.user_id).toBe(owner.id);
            expect(tree.nested.assigned_to).toBeNull();
            await bobAgent.get(`/api/task/${tree.nested.uid}`).expect(403);
        });

        it('leaves them under a step edited since', async () => {
            const tree = await nest(shared);
            const job = await moveByImport(tree, false);
            await sequelize.query(
                'UPDATE tasks SET updated_at = :later WHERE id = :id',
                {
                    replacements: {
                        later: new Date(Date.now() + 60000),
                        id: tree.step.id,
                    },
                }
            );

            await undo(job);

            await tree.nested.reload();
            expect(tree.nested.project_id).toBe(secret.id);
        });
    });

    it('undo does not return your task to a project you were removed from', async () => {
        await share(shared);
        const own = await Project.create({ name: 'Bob own', user_id: bob.id });
        const parent = await task({ project_id: shared.id, user_id: bob.id });
        const step = await task({
            project_id: shared.id,
            parent_task_id: parent.id,
            user_id: bob.id,
        });
        const job = await importCsv(bobAgent, [
            csvHeader,
            `${parent.uid},Renamed,${own.name},`,
        ]);
        await unshare(shared);

        await bobAgent.post(`/api/imports/${job}/undo`).expect(200);

        await parent.reload();
        await step.reload();
        expect(parent.name).toBe('Task');
        expect(parent.project_id).toBe(own.id);
        expect(step.project_id).toBe(own.id);
    });

    it('undo restores a task it detaches from a parent it created', async () => {
        const existing = await task({ name: 'Old name' });
        const job = await importCsv(ownerAgent, [
            'UID,Name,Parent',
            ',New parent,',
            `${existing.uid},New name,New parent`,
        ]);
        await existing.reload();
        expect(existing.parent_task_id).not.toBeNull();
        // As if undone an hour later, past the grace period.
        await sequelize.query(
            "UPDATE tasks SET updated_at = now() - interval '1 hour'"
        );
        await sequelize.query(
            "UPDATE import_jobs SET committed_at = now() - interval '1 hour'"
        );

        const res = await ownerAgent
            .post(`/api/imports/${job}/undo`)
            .expect(200);

        await existing.reload();
        expect(res.body.kept_changed).toBe(0);
        expect(existing.name).toBe('Old name');
        expect(existing.parent_task_id).toBeNull();
    });

    it('undo counts an edited new subtask of a moved task once', async () => {
        const parent = await task({ project_id: shared.id });
        const job = await importCsv(ownerAgent, [
            csvHeader,
            `${parent.uid},Task,Secret,`,
            `,New step,,${parent.uid}`,
        ]);
        await sequelize.query(
            "UPDATE tasks SET updated_at = now() + interval '1 minute' WHERE name = 'New step'"
        );

        const res = await ownerAgent
            .post(`/api/imports/${job}/undo`)
            .expect(200);

        expect(res.body.kept_changed).toBe(1);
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

    describe("putting another user's task under your own", () => {
        let victim, mine, bobToken;

        beforeEach(async () => {
            await share(shared);
            victim = await task({ name: 'Victim', project_id: shared.id });
            mine = await task({
                name: 'Mine',
                project_id: shared.id,
                user_id: bob.id,
            });
            bobToken = (
                await createApiToken({
                    userId: bob.id,
                    name: 'MCP',
                    expiresAt: null,
                })
            ).rawToken;
        });

        const expectUntouched = async () => {
            await victim.reload();
            expect(victim.parent_task_id).toBeNull();
            expect(victim.user_id).toBe(owner.id);
        };

        it('is refused by PATCH', async () => {
            await bobAgent
                .patch(`/api/task/${victim.uid}`)
                .send({ parent_task_id: mine.id })
                .expect(400);
            await expectUntouched();
        });

        it('is refused by MCP update_task', async () => {
            const result = await mcp(
                'update_task',
                { id: victim.id, parent_task_id: mine.id },
                bobToken
            );
            expect(result.isError).toBe(true);
            await expectUntouched();
        });

        it.each([
            ['an existing parent', false],
            ['a parent listed in the file', true],
        ])('is skipped by an import with %s', async (_label, listed) => {
            const own = await Project.create({
                name: 'Bob private',
                user_id: bob.id,
            });
            await importCsv(bobAgent, [
                csvHeader,
                ...(listed ? [`${mine.uid},Mine,${own.name},`] : []),
                `${victim.uid},Victim,,${mine.uid}`,
            ]);

            await expectUntouched();
            expect(victim.project_id).toBe(shared.id);
        });
    });

    it("takes a re-parented task's own subtasks to the new area", async () => {
        const area = await Area.create({ name: 'Area', user_id: owner.id });
        const parent = await task({ project_id: secret.id, area_id: area.id });
        const moved = await task({ name: 'Moved', project_id: secret.id });
        const below = await task({
            project_id: secret.id,
            parent_task_id: moved.id,
        });

        const job = await importCsv(ownerAgent, [
            csvHeader,
            `${moved.uid},Moved,Secret,${parent.uid}`,
        ]);

        await below.reload();
        expect(below.area_id).toBe(area.id);

        await ownerAgent.post(`/api/imports/${job}/undo`).expect(200);
        await below.reload();
        expect(below.area_id).toBeNull();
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
