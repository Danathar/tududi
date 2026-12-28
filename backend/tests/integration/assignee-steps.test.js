const request = require('supertest');
const app = require('../../app');
const {
    Action,
    Permission,
    Project,
    Task,
    sequelize,
} = require('../../models');
const peopleService = require('../../modules/people/service');
const { createApiToken } = require('../../modules/users/apiTokenService');
const migration = require('../../migrations/20261228100000-open-assignees-steps-to-task-owners');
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

const callMcp = async (user, name, args) => {
    const { rawToken } = await createApiToken({
        userId: user.id,
        name: 'Steps token',
        expiresAt: null,
    });
    const res = await request(app)
        .post('/api/mcp')
        .set('Authorization', `Bearer ${rawToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { name, arguments: args },
            id: 1,
        });
    expect(res.status).toBe(200);
};

// The assigner gives the assignee a task that is in no project. The steps the
// assignee adds stay open to the assigner, but a task of someone else that was
// only moved under theirs does not.
describe('Steps an assignee adds to a task outside any project', () => {
    let assigner, assignee, assignerAgent, assigneeAgent;
    let assigneePerson, shared, task;

    const statusOf = async (agent, item) =>
        (await agent.get(`/api/task/${item.uid}`)).status;

    const stepNamed = async (name) => {
        const step = await Task.findOne({
            where: { name },
            order: [['id', 'DESC']],
        });
        expect(step).not.toBeNull();
        return step;
    };

    const addStep = async (agent, parent, name) => {
        await agent
            .patch(`/api/task/${parent.uid}`)
            .send({ subtasks: [{ name, isNew: true }] })
            .expect(200);
        return stepNamed(name);
    };

    const unshareProject = () =>
        assigneeAgent
            .delete('/api/shares')
            .send({
                resource_type: 'project',
                resource_uid: shared.uid,
                target_user_id: assigner.id,
            })
            .expect(204);

    const rowsOn = (step) =>
        Permission.count({
            where: { resource_type: 'task', resource_uid: step.uid },
        });

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
        assigner = await createTestUser({ email: `as_a_${stamp}@test.com` });
        assignee = await createTestUser({ email: `as_b_${stamp}@test.com` });
        assignerAgent = await login(assigner);
        assigneeAgent = await login(assignee);
        assigneePerson = await peopleService.createSelfPerson(assignee);
        // The assignee's project, shared with the assigner. People who share
        // something can assign tasks to each other.
        shared = await Project.create({ name: 'Home', user_id: assignee.id });
        await assigneeAgent
            .post('/api/shares')
            .send({
                resource_type: 'project',
                resource_uid: shared.uid,
                target_user_email: assigner.email,
                access_level: 'rw',
            })
            .expect(204);
        await acceptAllInvitations(assignerAgent);
        task = await Task.create({ name: 'Given', user_id: assigner.id });
        await assignerAgent
            .patch(`/api/task/${task.uid}`)
            .send({ assigned_to: assigneePerson.uid })
            .expect(200);
    });

    const expectOpen = async (step) => {
        expect(step.user_id).toBe(assignee.id);
        expect(await statusOf(assignerAgent, step)).toBe(200);
        await assignerAgent
            .patch(`/api/task/${step.uid}`)
            .send({ note: 'Seen' })
            .expect(200);
    };

    it('can be read, edited and listed by the task’s owner', async () => {
        const step = await addStep(assigneeAgent, task, 'Step');

        await expectOpen(step);
        const list = await assignerAgent.get(`/api/task/${task.uid}/subtasks`);
        expect(list.body.map((s) => s.uid)).toEqual([step.uid]);
        const page = await assignerAgent.get(`/api/task/${task.uid}`);
        expect(page.body.subtasks.map((s) => s.uid)).toEqual([step.uid]);
    });

    it('are open when added over MCP', async () => {
        await callMcp(assignee, 'add_subtask', {
            parent_id: task.uid,
            name: 'MCP step',
        });
        await expectOpen(await stepNamed('MCP step'));
    });

    it('are open when added below another step', async () => {
        const step = await addStep(assigneeAgent, task, 'Step');
        await assigneeAgent
            .post('/api/task')
            .send({
                name: 'Web below',
                parent_task_id: step.id,
                subtasks: [{ name: 'Web deeper' }],
            })
            .expect(201);
        await callMcp(assignee, 'create_task', {
            name: 'MCP below',
            parent_task_id: step.id,
        });

        await expectOpen(await stepNamed('Web below'));
        await expectOpen(await stepNamed('Web deeper'));
        await expectOpen(await stepNamed('MCP below'));
    });

    describe('when the task is also shared with the assignee', () => {
        beforeEach(async () => {
            await assignerAgent
                .post('/api/shares')
                .send({
                    resource_type: 'task',
                    resource_uid: task.uid,
                    target_user_email: assignee.email,
                    access_level: 'rw',
                })
                .expect(204);
            await acceptAllInvitations(assigneeAgent);
        });

        const unshareTask = async () => {
            await assignerAgent
                .delete('/api/shares')
                .send({
                    resource_type: 'task',
                    resource_uid: task.uid,
                    target_user_id: assignee.id,
                })
                .expect(204);
            // Still assigned, so still open to the assignee.
            expect(await statusOf(assigneeAgent, task)).toBe(200);
        };

        it('stay open after the share is taken back', async () => {
            const step = await addStep(assigneeAgent, task, 'Step');
            const below = await addStep(assigneeAgent, step, 'Below');
            expect(await statusOf(assignerAgent, step)).toBe(200);
            await unshareTask();

            await expectOpen(step);
            await expectOpen(below);
            const page = await assignerAgent.get(`/api/task/${task.uid}`);
            expect(page.body.subtasks.map((s) => s.uid)).toEqual([step.uid]);
        });

        it('close with the share below a task that was moved there', async () => {
            const moved = await Task.create({
                name: 'Moved',
                user_id: assignee.id,
            });
            // Only the owner of a parent can put a task under it, so the
            // assignee lends the task for the move and then takes it back.
            const lent = {
                resource_type: 'task',
                resource_uid: moved.uid,
            };
            await assigneeAgent
                .post('/api/shares')
                .send({
                    ...lent,
                    target_user_email: assigner.email,
                    access_level: 'rw',
                })
                .expect(204);
            await acceptAllInvitations(assignerAgent);
            await assignerAgent
                .patch(`/api/task/${moved.uid}`)
                .send({ parent_task_id: task.id })
                .expect(200);
            await assigneeAgent
                .delete('/api/shares')
                .send({ ...lent, target_user_id: assigner.id })
                .expect(204);
            expect(await rowsOn(moved)).toBe(0);
            const step = await addStep(assigneeAgent, moved, 'Step');
            expect(await statusOf(assignerAgent, moved)).toBe(200);
            expect(await statusOf(assignerAgent, step)).toBe(200);
            await unshareTask();

            expect(await rowsOn(step)).toBe(0);
            expect(await statusOf(assignerAgent, moved)).toBe(403);
            expect(await statusOf(assignerAgent, step)).toBe(403);
        });

        it('stay open when the migration wrote their row', async () => {
            const step = await addStep(assigneeAgent, task, 'Old step');
            // As an earlier version left it: no row for the task's owner.
            await Permission.destroy({ where: { resource_uid: step.uid } });
            await Action.destroy({
                where: { resource_uid: task.uid, verb: 'step_added' },
            });

            await migration.up(sequelize.getQueryInterface());
            expect(await rowsOn(step)).toBe(1);
            await unshareTask();

            await expectOpen(step);
        });
    });

    it('close when the assignee takes them out from under the task', async () => {
        const step = await addStep(assigneeAgent, task, 'Step');
        await assigneeAgent
            .patch(`/api/task/${step.uid}`)
            .send({ parent_task_id: null })
            .expect(200);

        expect(await statusOf(assignerAgent, step)).toBe(403);
        expect(await rowsOn(step)).toBe(0);
    });

    it('close when undoing an import deletes the task', async () => {
        const upload = await assignerAgent
            .post('/api/imports')
            .attach(
                'file',
                Buffer.from('Name,Priority\nImported,high', 'utf8'),
                'new.csv'
            );
        expect(upload.status).toBe(201);
        const [sheet] = upload.body.sheets;
        await assignerAgent
            .post(`/api/imports/${upload.body.uid}/commit`)
            .send({
                sheet: 0,
                header_row: sheet.header_row,
                mapping: sheet.suggested_mapping,
                target: { mode: 'column' },
                hierarchy: 'auto',
                date_order: 'auto',
            })
            .expect(200);
        const imported = await stepNamed('Imported');
        await imported.update({ assigned_to: assigneePerson.uid });
        const step = await addStep(assigneeAgent, imported, 'Step');
        expect(await statusOf(assignerAgent, step)).toBe(200);

        await assignerAgent
            .post(`/api/imports/${upload.body.uid}/undo`)
            .expect(200);

        expect(await Task.findByPk(imported.id)).toBeNull();
        await step.reload();
        expect(step.parent_task_id).toBeNull();
        expect(await statusOf(assignerAgent, step)).toBe(403);
    });

    // Here the assigner is the one who should lose access: the project is the
    // assignee's, and they stop sharing it.
    describe('when the task was in the assignee’s project', () => {
        let parent;

        beforeEach(async () => {
            parent = await Task.create({
                name: 'Parent',
                user_id: assigner.id,
                project_id: shared.id,
            });
        });

        const takeParentOut = () =>
            assignerAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ project_id: null, assigned_to: assigneePerson.uid })
                .expect(200);

        it('a step they added there closes with the project', async () => {
            const step = await addStep(assigneeAgent, parent, 'Step');
            expect(await statusOf(assignerAgent, step)).toBe(200);
            await takeParentOut();
            await unshareProject();

            expect(await rowsOn(step)).toBe(0);
            expect(await statusOf(assignerAgent, step)).toBe(403);
        });

        it('a step below their task that was moved there stays closed', async () => {
            const moved = await Task.create({
                name: 'Moved',
                user_id: assignee.id,
                project_id: shared.id,
            });
            await assignerAgent
                .patch(`/api/task/${moved.uid}`)
                .send({ parent_task_id: parent.id })
                .expect(200);
            await takeParentOut();
            await unshareProject();

            const step = await addStep(assigneeAgent, moved, 'Later step');

            expect(await rowsOn(step)).toBe(0);
            expect(await statusOf(assignerAgent, moved)).toBe(403);
            expect(await statusOf(assignerAgent, step)).toBe(403);
        });
    });

    describe('the migration for steps added before', () => {
        const queryInterface = () => sequelize.getQueryInterface();

        // As an earlier version left it: no row for the task's owner.
        const addOldStep = async (parent, name) => {
            const step = await addStep(assigneeAgent, parent, name);
            await Permission.destroy({ where: { resource_uid: step.uid } });
            await Action.destroy({ where: { resource_uid: parent.uid } });
            expect(await statusOf(assignerAgent, step)).toBe(403);
            return step;
        };

        const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

        it('opens untouched steps, and down closes them again', async () => {
            const step = await addOldStep(task, 'Old step');

            await migration.up(queryInterface());
            expect(await statusOf(assignerAgent, step)).toBe(200);
            await migration.up(queryInterface());
            expect(await rowsOn(step)).toBe(1);

            await migration.down(queryInterface());
            expect(await rowsOn(step)).toBe(0);
            expect(await statusOf(assignerAgent, step)).toBe(403);
        });

        it('leaves out tasks that may have been moved there', async () => {
            const moved = await Task.create({
                name: 'Moved',
                user_id: assignee.id,
            });
            await pause();
            await moved.update({ parent_task_id: task.id });
            const below = await Task.create({
                name: 'Below',
                user_id: assignee.id,
                parent_task_id: moved.id,
            });

            await migration.up(queryInterface());

            expect(await rowsOn(moved)).toBe(0);
            expect(await rowsOn(below)).toBe(0);
            expect(await statusOf(assignerAgent, moved)).toBe(403);
            expect(await statusOf(assignerAgent, below)).toBe(403);
        });

        it('leaves out steps of a task that was in a project before', async () => {
            const parent = await Task.create({
                name: 'Parent',
                user_id: assigner.id,
                project_id: shared.id,
            });
            await assignerAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ project_id: null, assigned_to: assigneePerson.uid })
                .expect(200);
            const step = await Task.create({
                name: 'Step',
                user_id: assignee.id,
                parent_task_id: parent.id,
            });

            await migration.up(queryInterface());

            expect(await rowsOn(step)).toBe(0);
        });
    });
});
