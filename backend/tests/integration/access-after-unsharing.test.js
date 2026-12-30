const request = require('supertest');
const app = require('../../app');
const {
    Area,
    Goal,
    Notification,
    Permission,
    Project,
    Task,
    UserGroup,
    UserGroupMember,
} = require('../../models');
const peopleService = require('../../modules/people/service');
const { createApiToken } = require('../../modules/users/apiTokenService');
const { resolveDatabaseSettings } = require('../../config/database-settings');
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

// The owner shares a project with a collaborator and later takes the share
// back. Nobody may keep the owner's tasks through what happened in between.
describe('Access to the owner’s tasks after unsharing a project (#916)', () => {
    let owner, collab, outsider, fourth;
    let ownerAgent, collabAgent, outsiderAgent, fourthAgent;
    let shared;

    const share = async (agent, type, uid, target, level = 'rw') => {
        const res = await agent.post('/api/shares').send({
            resource_type: type,
            resource_uid: uid,
            access_level: level,
            ...target,
        });
        expect(res.status).toBe(204);
        for (const recipient of [collabAgent, outsiderAgent, fourthAgent]) {
            await acceptAllInvitations(recipient);
        }
    };

    const withUser = (user) => ({ target_user_email: user.email });

    const unshareProject = async () => {
        const res = await ownerAgent.delete('/api/shares').send({
            resource_type: 'project',
            resource_uid: shared.uid,
            target_user_id: collab.id,
        });
        expect(res.status).toBe(204);
    };

    const statusOf = async (agent, task) =>
        (await agent.get(`/api/task/${task.uid}`)).status;

    const makeGroup = async (...users) => {
        const group = await UserGroup.create({
            name: `Crew ${Date.now()}_${Math.random()}`,
        });
        for (const user of users) {
            await UserGroupMember.create({
                group_id: group.id,
                user_id: user.id,
            });
        }
        return group;
    };

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const users = [];
        for (const name of ['owner', 'collab', 'outsider', 'fourth']) {
            const email = `au_${name}_${stamp}@test.com`;
            users.push(await createTestUser({ email }));
        }
        [owner, collab, outsider, fourth] = users;
        const agents = await Promise.all(users.map(login));
        [ownerAgent, collabAgent, outsiderAgent, fourthAgent] = agents;
        shared = await Project.create({ name: 'Shared', user_id: owner.id });
        await share(ownerAgent, 'project', shared.uid, withUser(collab));
    });

    describe('through a parent task the collaborator assigns to the owner', () => {
        let ownerPerson, parent, task;

        beforeEach(async () => {
            ownerPerson = await peopleService.createSelfPerson(owner);
            task = await Task.create({
                name: 'Owned',
                user_id: owner.id,
                project_id: shared.id,
            });
        });

        it('cannot move the task under their private task', async () => {
            parent = await Task.create({
                name: 'Private',
                user_id: collab.id,
            });
            await collabAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ assigned_to: ownerPerson.uid })
                .expect(200);

            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: parent.id, project_id: null })
                .expect(403);

            await unshareProject();
            expect(await statusOf(collabAgent, task)).toBe(403);
        });

        it('does not keep the task once the parent leaves the project', async () => {
            parent = await Task.create({
                name: 'Parent',
                user_id: collab.id,
                project_id: shared.id,
            });
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: parent.id })
                .expect(200);
            await collabAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ project_id: null, assigned_to: ownerPerson.uid })
                .expect(200);

            await unshareProject();

            expect(await statusOf(collabAgent, task)).toBe(403);
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ name: 'Taken' })
                .expect(403);
        });
    });

    describe('for someone the collaborator shared a parent task with', () => {
        let parent, step, task;

        beforeEach(async () => {
            parent = await Task.create({
                name: 'Parent',
                user_id: collab.id,
                project_id: shared.id,
            });
            step = await Task.create({
                name: 'Step',
                user_id: collab.id,
                project_id: shared.id,
                parent_task_id: parent.id,
            });
            task = await Task.create({
                name: 'Owned',
                user_id: owner.id,
                project_id: shared.id,
            });
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: parent.id })
                .expect(200);
        });

        it('ends with the collaborator’s own access', async () => {
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(collabAgent, task)).toBe(403);
            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(
                await Permission.count({
                    where: { user_id: outsider.id, resource_uid: task.uid },
                })
            ).toBe(0);
            // What the collaborator owns stays shared.
            expect(await statusOf(outsiderAgent, parent)).toBe(200);
            expect(await statusOf(outsiderAgent, step)).toBe(200);
        });

        it('ends when they got it through a group', async () => {
            const group = await makeGroup(outsider);
            await share(collabAgent, 'task', parent.uid, {
                target_group_uid: group.uid,
            });
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(await statusOf(outsiderAgent, step)).toBe(200);
        });

        it('ends for whoever they passed it on to as well', async () => {
            const above = await Task.create({
                name: 'Above',
                user_id: outsider.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(outsiderAgent, 'task', above.uid, withUser(fourth));
            expect(await statusOf(fourthAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(await statusOf(fourthAgent, task)).toBe(403);
        });

        it('does not come back when the collaborator shares the parent later', async () => {
            await unshareProject();

            await share(collabAgent, 'task', parent.uid, withUser(outsider));

            expect(await statusOf(outsiderAgent, step)).toBe(200);
            expect(await statusOf(outsiderAgent, task)).toBe(403);
        });

        it('stays while the collaborator still has the project through a group', async () => {
            const group = await makeGroup(collab);
            await share(ownerAgent, 'project', shared.uid, {
                target_group_uid: group.uid,
            });
            await share(collabAgent, 'task', parent.uid, withUser(outsider));

            await unshareProject();

            expect(await statusOf(collabAgent, task)).toBe(200);
            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await renameBy(outsiderAgent)).toBe(200);
        });

        describe('when the collaborator drops to view only (#980)', () => {
            // A view-only group share is what remains after unsharing.
            beforeEach(async () => {
                const group = await makeGroup(collab);
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    { target_group_uid: group.uid },
                    'ro'
                );
            });

            const rowOf = (user) =>
                Permission.findOne({
                    where: { user_id: user.id, resource_uid: task.uid },
                });

            it.each([
                ['a person', () => withUser(outsider)],
                [
                    'a group',
                    async () => ({
                        target_group_uid: (await makeGroup(outsider)).uid,
                    }),
                ],
            ])('ends edit rights passed on to %s', async (_who, target) => {
                await share(collabAgent, 'task', parent.uid, await target());
                expect(await renameBy(outsiderAgent)).toBe(200);

                await unshareProject();

                expect(await statusOf(collabAgent, task)).toBe(200);
                expect(await renameBy(collabAgent)).toBe(403);
                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await renameBy(outsiderAgent)).toBe(403);
                // What the collaborator owns stays shared as it was.
                await outsiderAgent
                    .patch(`/api/task/${parent.uid}`)
                    .send({ name: 'Renamed' })
                    .expect(200);
            });

            it('ends edit rights two people passed on to each other', async () => {
                const middle = await Task.create({
                    name: 'Middle',
                    user_id: fourth.id,
                });
                const top = await Task.create({
                    name: 'Top',
                    user_id: outsider.id,
                });
                await nest(parent, middle);
                await nest(middle, top);
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(collabAgent, 'task', parent.uid, withUser(fourth));
                await share(outsiderAgent, 'task', top.uid, withUser(fourth));
                await share(
                    fourthAgent,
                    'task',
                    middle.uid,
                    withUser(outsider)
                );

                await unshareProject();

                for (const agent of [outsiderAgent, fourthAgent]) {
                    expect(await statusOf(agent, task)).toBe(200);
                    expect(await renameBy(agent)).toBe(403);
                }
            });

            it('goes back to the view-only share the owner made of the task', async () => {
                await share(
                    ownerAgent,
                    'task',
                    task.uid,
                    withUser(outsider),
                    'ro'
                );
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                expect(await renameBy(outsiderAgent)).toBe(200);

                await unshareProject();

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await renameBy(outsiderAgent)).toBe(403);
                const row = await rowOf(outsider);
                expect(row.propagation).toBe('direct');
                expect(row.access_level).toBe('ro');
                expect(row.granted_by_user_id).toBe(owner.id);
            });

            // Earlier versions put the latest sharer's name on a row, also on
            // one the owner had shared with edit rights.
            it('names the owner again on their edit share that carries the collaborator’s name', async () => {
                await share(ownerAgent, 'task', task.uid, withUser(outsider));
                await Permission.update(
                    { granted_by_user_id: collab.id },
                    { where: { user_id: outsider.id, resource_uid: task.uid } }
                );

                await unshareProject();

                expect(await renameBy(outsiderAgent)).toBe(200);
                const row = await rowOf(outsider);
                expect(row.access_level).toBe('rw');
                expect(row.granted_by_user_id).toBe(owner.id);
            });

            it('stays when another member who can edit still gives edit rights', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const above = await Task.create({
                    name: 'Above',
                    user_id: fourth.id,
                    project_id: shared.id,
                });
                await nest(parent, above);
                await share(fourthAgent, 'task', above.uid, withUser(outsider));
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                expect((await rowOf(outsider)).granted_by_user_id).toBe(
                    collab.id
                );

                await unshareProject();

                expect(await renameBy(outsiderAgent)).toBe(200);
                expect((await rowOf(outsider)).granted_by_user_id).toBe(
                    fourth.id
                );
            });

            it('keeps view access to a task that left the project', async () => {
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await collabAgent
                    .patch(`/api/task/${parent.uid}`)
                    .send({ project_id: null })
                    .expect(200);
                expect(await renameBy(outsiderAgent)).toBe(200);

                await unshareProject();

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await renameBy(outsiderAgent)).toBe(403);
            });

            it('opens the task when the share taking over is accepted and the sharer’s is not', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const above = await Task.create({
                    name: 'Above',
                    user_id: fourth.id,
                    project_id: shared.id,
                });
                await share(fourthAgent, 'task', above.uid, withUser(outsider));
                await collabAgent
                    .post('/api/shares')
                    .send({
                        resource_type: 'task',
                        resource_uid: parent.uid,
                        access_level: 'rw',
                        ...withUser(outsider),
                    })
                    .expect(204);
                await nest(parent, above);
                expect((await rowOf(outsider)).status).toBe('pending');

                await unshareProject();

                expect((await rowOf(outsider)).granted_by_user_id).toBe(
                    fourth.id
                );
                await acceptAllInvitations(outsiderAgent);
                expect(await statusOf(outsiderAgent, task)).toBe(200);
            });

            it('keeps the tasks assigned to the collaborator', async () => {
                const person = await peopleService.createSelfPerson(collab);
                await task.update({ assigned_to: person.uid });

                await unshareProject();

                expect((await task.reload()).assigned_to).toBe(person.uid);
            });
        });

        it('ends edit rights passed on by someone left with view only (#980)', async () => {
            await share(
                ownerAgent,
                'project',
                shared.uid,
                withUser(outsider),
                'ro'
            );
            const above = await Task.create({
                name: 'Above',
                user_id: outsider.id,
            });
            await nest(parent, above);
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(outsiderAgent, 'task', above.uid, withUser(fourth));
            expect(await renameBy(fourthAgent)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await renameBy(outsiderAgent)).toBe(403);
            expect(await statusOf(fourthAgent, task)).toBe(200);
            expect(await renameBy(fourthAgent)).toBe(403);
        });

        it('goes back to what another member shared on a task above', async () => {
            await share(ownerAgent, 'project', shared.uid, withUser(fourth));
            const above = await Task.create({
                name: 'Above',
                user_id: fourth.id,
                project_id: shared.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(
                fourthAgent,
                'task',
                above.uid,
                withUser(outsider),
                'ro'
            );
            await share(collabAgent, 'task', parent.uid, withUser(outsider));

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            const row = await Permission.findOne({
                where: { user_id: outsider.id, resource_uid: task.uid },
            });
            expect(row.granted_by_user_id).toBe(fourth.id);
            expect(row.access_level).toBe('ro');
        });

        it('goes back to what the owner shared with them on a task above', async () => {
            const above = await Task.create({
                name: 'Above',
                user_id: owner.id,
                project_id: shared.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(
                ownerAgent,
                'task',
                above.uid,
                withUser(outsider),
                'ro'
            );
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            const rename = () =>
                outsiderAgent
                    .patch(`/api/task/${task.uid}`)
                    .send({ name: 'Renamed' });
            expect((await rename()).status).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename()).status).toBe(403);
        });

        describe('when others shared less after the collaborator (#943)', () => {
            const rename = async (agent, item) =>
                (
                    await agent
                        .patch(`/api/task/${item.uid}`)
                        .send({ name: 'Renamed' })
                ).status;

            const put = (child, above) =>
                Task.update(
                    { parent_task_id: above.id },
                    { where: { id: child.id }, hooks: false }
                );

            const taskOf = (user, name) =>
                Task.create({ name, user_id: user.id, project_id: shared.id });

            const rowOf = (item) =>
                Permission.findOne({
                    where: { user_id: outsider.id, resource_uid: item.uid },
                });

            it.each([
                ['another member', () => [fourth, fourthAgent]],
                ['the owner', () => [owner, ownerAgent]],
            ])('goes down to the view-only share of %s', async (_who, get) => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const [sharer, sharerAgent] = get();
                const above = await taskOf(sharer, 'Above');
                await put(parent, above);
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(
                    sharerAgent,
                    'task',
                    above.uid,
                    withUser(outsider),
                    'ro'
                );
                // The higher level still applies while its sharer is there.
                expect(await rename(outsiderAgent, task)).toBe(200);

                await unshareProject();

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await rename(outsiderAgent, task)).toBe(403);
                expect((await rowOf(task)).granted_by_user_id).toBe(sharer.id);
                // What the collaborator owns stays shared as it was.
                expect(await rename(outsiderAgent, parent)).toBe(200);
            });

            it('goes down on a view-only task the collaborator’s share reached', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const middle = await taskOf(fourth, 'Middle');
                await put(middle, parent);
                await put(task, middle);
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(
                    fourthAgent,
                    'task',
                    middle.uid,
                    withUser(outsider),
                    'ro'
                );
                expect(await rename(outsiderAgent, middle)).toBe(200);
                expect(await rename(outsiderAgent, task)).toBe(200);

                await unshareProject();

                for (const item of [middle, task]) {
                    expect(await statusOf(outsiderAgent, item)).toBe(200);
                    expect(await rename(outsiderAgent, item)).toBe(403);
                    const row = await rowOf(item);
                    expect(row.granted_by_user_id).toBe(fourth.id);
                }
            });

            it('stays when another member still gives write access', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const top = await taskOf(owner, 'Top');
                const above = await taskOf(fourth, 'Above');
                await put(above, top);
                await put(parent, above);
                await share(fourthAgent, 'task', above.uid, withUser(outsider));
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(
                    ownerAgent,
                    'task',
                    top.uid,
                    withUser(outsider),
                    'ro'
                );

                await unshareProject();

                expect(await rename(outsiderAgent, task)).toBe(200);
                expect((await rowOf(task)).granted_by_user_id).toBe(fourth.id);
            });

            it.each([
                ['another member still gives write access', 'rw', 'rw', 200],
                ['the other member shared it as view only', 'rw', 'ro', 403],
                ['the other member can only read it', 'ro', 'rw', 403],
            ])(
                'on a task the owner shared as view only, when %s',
                async (_when, projectLevel, level, expected) => {
                    await share(
                        ownerAgent,
                        'project',
                        shared.uid,
                        withUser(fourth),
                        projectLevel
                    );
                    const above = await taskOf(fourth, 'Above');
                    await put(parent, above);
                    await share(
                        ownerAgent,
                        'task',
                        task.uid,
                        withUser(outsider),
                        'ro'
                    );
                    await share(
                        collabAgent,
                        'task',
                        parent.uid,
                        withUser(outsider)
                    );
                    await share(
                        fourthAgent,
                        'task',
                        above.uid,
                        withUser(outsider),
                        level
                    );
                    expect(await rename(outsiderAgent, task)).toBe(200);

                    await unshareProject();

                    expect(await statusOf(outsiderAgent, task)).toBe(200);
                    expect(await rename(outsiderAgent, task)).toBe(expected);
                    const row = await rowOf(task);
                    expect(row.propagation).toBe('direct');
                    expect(row.granted_by_user_id).toBe(
                        expected === 200 ? fourth.id : owner.id
                    );
                }
            );

            it('keeps the view-only share when the task leaves the one that gave edit rights', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const above = await taskOf(fourth, 'Above');
                await put(parent, above);
                const step = await taskOf(owner, 'Step');
                await put(step, task);
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(
                    fourthAgent,
                    'task',
                    above.uid,
                    withUser(outsider),
                    'ro'
                );
                const moveTo = (id) =>
                    fourthAgent
                        .patch(`/api/task/${task.uid}`)
                        .send({ parent_task_id: id })
                        .expect(200);

                await moveTo(above.id);

                for (const item of [task, step]) {
                    expect(await statusOf(outsiderAgent, item)).toBe(200);
                    expect(await rename(outsiderAgent, item)).toBe(403);
                    const row = await rowOf(item);
                    expect(row.granted_by_user_id).toBe(fourth.id);
                }

                // Leaving that share too ends the access.
                await moveTo((await taskOf(fourth, 'Elsewhere')).id);
                for (const item of [task, step]) {
                    expect(await statusOf(outsiderAgent, item)).toBe(403);
                }
            });

            it.each([
                ['the move', () => collab],
                ['the unshare', () => fourth],
            ])(
                'ends edit rights two members gave when %s comes first',
                async (first, stillGiving) => {
                    await share(
                        ownerAgent,
                        'project',
                        shared.uid,
                        withUser(fourth)
                    );
                    const above = await taskOf(fourth, 'Above');
                    await put(parent, above);
                    await share(
                        ownerAgent,
                        'task',
                        task.uid,
                        withUser(outsider),
                        'ro'
                    );
                    await share(
                        fourthAgent,
                        'task',
                        above.uid,
                        withUser(outsider)
                    );
                    await share(
                        collabAgent,
                        'task',
                        parent.uid,
                        withUser(outsider)
                    );
                    const moveOut = () =>
                        collabAgent
                            .patch(`/api/task/${parent.uid}`)
                            .send({ parent_task_id: null })
                            .expect(200);

                    const steps = [moveOut, unshareProject];
                    if (first === 'the unshare') steps.reverse();
                    await steps[0]();
                    // The other member's share still gives edit rights.
                    expect(await rename(outsiderAgent, task)).toBe(200);
                    expect((await rowOf(task)).granted_by_user_id).toBe(
                        stillGiving().id
                    );
                    await steps[1]();

                    expect(await statusOf(outsiderAgent, task)).toBe(200);
                    expect(await rename(outsiderAgent, task)).toBe(403);
                    expect((await rowOf(task)).access_level).toBe('ro');
                }
            );

            it('ends edit rights when the task leaves the share that took them over', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth)
                );
                const middle = await taskOf(fourth, 'Middle');
                await put(middle, parent);
                await put(task, middle);
                await share(
                    ownerAgent,
                    'task',
                    task.uid,
                    withUser(outsider),
                    'ro'
                );
                await share(
                    fourthAgent,
                    'task',
                    middle.uid,
                    withUser(outsider)
                );
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await revoke(ownerAgent, 'project', shared.uid, {
                    target_user_id: fourth.id,
                });
                expect((await rowOf(task)).granted_by_user_id).toBe(collab.id);
                expect(await rename(outsiderAgent, task)).toBe(200);

                // Out of the collaborator's share, still under the other one.
                await collabAgent
                    .patch(`/api/task/${middle.uid}`)
                    .send({ parent_task_id: null })
                    .expect(200);

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await rename(outsiderAgent, task)).toBe(403);
                expect((await rowOf(task)).access_level).toBe('ro');
            });

            const move = (item, above) =>
                ownerAgent
                    .patch(`/api/task/${item.uid}`)
                    .send({ parent_task_id: above ? above.id : null });

            const shareWithOutsider = (item, level) =>
                share(ownerAgent, 'task', item.uid, withUser(outsider), level);

            // `top` shared as view only, with `mid` under it shared for
            // editing, both by the owner.
            const nested = async (count = 1) => {
                const top = await taskOf(owner, 'Top');
                const mid = await taskOf(owner, 'Mid');
                await put(mid, top);
                const items = [];
                for (let i = 0; i < count; i++) {
                    const item = await taskOf(owner, `Item ${i}`);
                    await put(item, mid);
                    items.push(item);
                }
                await shareWithOutsider(mid, 'rw');
                await shareWithOutsider(top, 'ro');
                return { top, mid, items };
            };

            it('ends edit rights on moving between two shares of the owner', async () => {
                const { top, items } = await nested();
                const [item] = items;
                expect(await rename(outsiderAgent, item)).toBe(200);

                await move(item, top).expect(200);

                expect(await statusOf(outsiderAgent, item)).toBe(200);
                expect(await rename(outsiderAgent, item)).toBe(403);
                expect((await rowOf(item)).access_level).toBe('ro');
            });

            it.each([
                ['the task owner', () => [owner, ownerAgent]],
                ['another member', () => [fourth, fourthAgent]],
            ])(
                'ends access moved out of every share when a parent of %s had raised one',
                async (_who, get) => {
                    await share(
                        ownerAgent,
                        'project',
                        shared.uid,
                        withUser(fourth)
                    );
                    const [sharer, sharerAgent] = get();
                    const top = await taskOf(sharer, 'Top');
                    const mid = await taskOf(owner, 'Mid');
                    await put(mid, top);
                    const item = await taskOf(owner, 'Item');
                    await put(item, mid);
                    await shareWithOutsider(mid, 'ro');
                    await share(
                        sharerAgent,
                        'task',
                        top.uid,
                        withUser(outsider)
                    );
                    expect(await rename(outsiderAgent, item)).toBe(200);

                    await move(mid, null).expect(200);

                    expect(await statusOf(outsiderAgent, item)).toBe(200);
                    expect(await rename(outsiderAgent, item)).toBe(403);

                    await move(item, null).expect(200);

                    expect(await statusOf(outsiderAgent, item)).toBe(403);
                }
            );

            it('handles more moves at once than there are database connections', async () => {
                const { poolMax } = resolveDatabaseSettings(process.env);
                const { top, items } = await nested(poolMax + 2);

                const results = await Promise.all(
                    items.map((item) => move(item, top))
                );

                expect(results.map((res) => res.status)).toEqual(
                    items.map(() => 200)
                );
                for (const item of items) {
                    expect((await rowOf(item)).access_level).toBe('ro');
                }
            });

            it.each([
                ['the task owner', () => [owner, ownerAgent]],
                ['another member', () => [fourth, fourthAgent]],
            ])(
                'lowers a view-only share raised by a parent of %s when the task leaves it',
                async (_who, get) => {
                    await share(
                        ownerAgent,
                        'project',
                        shared.uid,
                        withUser(fourth)
                    );
                    const [sharer, sharerAgent] = get();
                    const above = await taskOf(sharer, 'Above');
                    const item = await taskOf(owner, 'Item');
                    await put(item, above);
                    await shareWithOutsider(item, 'ro');
                    await share(
                        sharerAgent,
                        'task',
                        above.uid,
                        withUser(outsider)
                    );
                    expect(await rename(outsiderAgent, item)).toBe(200);

                    await move(item, null).expect(200);

                    expect(await statusOf(outsiderAgent, item)).toBe(200);
                    expect(await rename(outsiderAgent, item)).toBe(403);
                    const row = await rowOf(item);
                    expect(row.propagation).toBe('direct');
                    expect(row.granted_by_user_id).toBe(owner.id);
                }
            );

            it('keeps the edit rights the owner gave on the task itself when it moves', async () => {
                const above = await taskOf(owner, 'Above');
                const item = await taskOf(owner, 'Item');
                await put(item, above);
                await shareWithOutsider(item, 'rw');
                await shareWithOutsider(above, 'rw');

                await move(item, null).expect(200);

                expect(await rename(outsiderAgent, item)).toBe(200);
            });

            it('goes down to the owner’s share when the other sharer only reads', async () => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth),
                    'ro'
                );
                const top = await taskOf(owner, 'Top');
                const above = await taskOf(fourth, 'Above');
                await put(above, top);
                await put(parent, above);
                await share(fourthAgent, 'task', above.uid, withUser(outsider));
                await share(
                    collabAgent,
                    'task',
                    parent.uid,
                    withUser(outsider)
                );
                await share(
                    ownerAgent,
                    'task',
                    top.uid,
                    withUser(outsider),
                    'ro'
                );

                await unshareProject();

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect(await rename(outsiderAgent, task)).toBe(403);
            });
        });

        const revoke = async (agent, type, uid, target) => {
            const res = await agent
                .delete('/api/shares')
                .send({ resource_type: type, resource_uid: uid, ...target });
            expect(res.status).toBe(204);
        };

        const renameBy = async (agent) =>
            (
                await agent
                    .patch(`/api/task/${task.uid}`)
                    .send({ name: 'Renamed' })
            ).status;

        const nest = (child, above) =>
            Task.update(
                { parent_task_id: above.id },
                { where: { id: child.id }, hooks: false }
            );

        // The collaborator holds the project through a group only, so ending
        // that leaves the rows shared with them personally.
        const holdThroughGroup = async () => {
            const group = await makeGroup(collab);
            await share(ownerAgent, 'project', shared.uid, {
                target_group_uid: group.uid,
            });
            await unshareProject();
            expect(await statusOf(collabAgent, task)).toBe(200);
            return () =>
                revoke(ownerAgent, 'project', shared.uid, {
                    target_group_uid: group.uid,
                });
        };

        it('ends for the collaborator when someone passed the task back to them', async () => {
            const endGroupShare = await holdThroughGroup();
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            const above = await Task.create({
                name: 'Above',
                user_id: outsider.id,
            });
            await share(outsiderAgent, 'task', above.uid, withUser(collab));
            await outsiderAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ parent_task_id: above.id })
                .expect(200);
            await revoke(outsiderAgent, 'task', above.uid, {
                target_user_id: collab.id,
            });
            await share(outsiderAgent, 'task', above.uid, withUser(collab));
            const passedBack = await Permission.findOne({
                where: { user_id: collab.id, resource_uid: task.uid },
            });
            expect(passedBack.granted_by_user_id).toBe(outsider.id);

            await endGroupShare();

            expect(await statusOf(collabAgent, task)).toBe(403);
            expect(await renameBy(collabAgent)).toBe(403);
            expect(await statusOf(outsiderAgent, task)).toBe(403);
        });

        it('ends for two people who passed the task on to each other', async () => {
            const middle = await Task.create({
                name: 'Middle',
                user_id: fourth.id,
            });
            const top = await Task.create({
                name: 'Top',
                user_id: outsider.id,
            });
            await nest(parent, middle);
            await nest(middle, top);
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(collabAgent, 'task', parent.uid, withUser(fourth));
            await share(outsiderAgent, 'task', top.uid, withUser(fourth));
            await share(fourthAgent, 'task', middle.uid, withUser(outsider));
            const sharerFor = async (user) =>
                (
                    await Permission.findOne({
                        where: { user_id: user.id, resource_uid: task.uid },
                    })
                ).granted_by_user_id;
            expect(await sharerFor(fourth)).toBe(outsider.id);
            expect(await sharerFor(outsider)).toBe(fourth.id);

            await unshareProject();

            for (const agent of [outsiderAgent, fourthAgent]) {
                expect(await statusOf(agent, task)).toBe(403);
                expect(await renameBy(agent)).toBe(403);
                // The collaborator's own task stays shared.
                expect(await statusOf(agent, parent)).toBe(200);
            }
        });

        const moveParentTo = (projectId) =>
            collabAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ project_id: projectId })
                .expect(200);

        it('ends when the collaborator took the parent out of the project first', async () => {
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await moveParentTo(null);
            await task.reload();
            expect(task.project_id).toBeNull();
            expect(task.parent_task_id).toBe(parent.id);
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(collabAgent, task)).toBe(403);
            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(await renameBy(outsiderAgent)).toBe(403);
            // What the collaborator owns stays shared.
            expect(await statusOf(outsiderAgent, parent)).toBe(200);
        });

        it('ends for a group when the parent left the project first', async () => {
            const group = await makeGroup(outsider);
            await share(collabAgent, 'task', parent.uid, {
                target_group_uid: group.uid,
            });
            await moveParentTo(null);
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
        });

        it('ends when the task left the project under a step of the parent', async () => {
            await step.update({ project_id: null });
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: step.id, project_id: null })
                .expect(200);
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await moveParentTo(null);
            await task.reload();
            expect(task.project_id).toBeNull();
            expect(task.parent_task_id).toBe(step.id);
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(await statusOf(outsiderAgent, step)).toBe(200);
        });

        it('ends when the move out of the project is not in the task history', async () => {
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await Task.update(
                { project_id: null },
                { where: { id: [parent.id, task.id] }, hooks: false }
            );
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
        });

        it('lowers a raised view-only share when the move is not in the task history (#979)', async () => {
            await share(ownerAgent, 'task', task.uid, withUser(outsider), 'ro');
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await Task.update(
                { project_id: null },
                { where: { id: [parent.id, task.id] }, hooks: false }
            );
            expect(await renameBy(outsiderAgent)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await renameBy(outsiderAgent)).toBe(403);
            const row = await Permission.findOne({
                where: { user_id: outsider.id, resource_uid: task.uid },
            });
            expect(row.propagation).toBe('direct');
            expect(row.access_level).toBe('ro');
            expect(row.granted_by_user_id).toBe(owner.id);
        });

        it('ends for two people who passed on a task that left the project', async () => {
            const middle = await Task.create({
                name: 'Middle',
                user_id: fourth.id,
            });
            const top = await Task.create({
                name: 'Top',
                user_id: outsider.id,
            });
            await nest(parent, middle);
            await nest(middle, top);
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(collabAgent, 'task', parent.uid, withUser(fourth));
            await share(outsiderAgent, 'task', top.uid, withUser(fourth));
            await share(fourthAgent, 'task', middle.uid, withUser(outsider));
            await moveParentTo(null);
            // No row names the collaborator as the sharer any more.
            expect(
                await Permission.count({
                    where: {
                        resource_uid: task.uid,
                        granted_by_user_id: collab.id,
                    },
                })
            ).toBe(0);
            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await statusOf(fourthAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
            expect(await statusOf(fourthAgent, task)).toBe(403);
        });

        it('stays when the parent moved to another project the collaborator has', async () => {
            const second = await Project.create({
                name: 'Second',
                user_id: owner.id,
            });
            await share(ownerAgent, 'project', second.uid, withUser(collab));
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await moveParentTo(second.id);
            expect((await task.reload()).project_id).toBe(second.id);

            await unshareProject();

            expect(await statusOf(collabAgent, task)).toBe(200);
            expect(await statusOf(outsiderAgent, task)).toBe(200);
        });

        it('stays while the chain leads back to someone who has the project', async () => {
            await share(ownerAgent, 'project', shared.uid, withUser(fourth));
            const endGroupShare = await holdThroughGroup();
            const middle = await Task.create({
                name: 'Middle',
                user_id: fourth.id,
                project_id: shared.id,
            });
            const top = await Task.create({
                name: 'Top',
                user_id: outsider.id,
            });
            await nest(parent, middle);
            await nest(middle, top);
            await share(fourthAgent, 'task', middle.uid, withUser(outsider));
            await share(outsiderAgent, 'task', top.uid, withUser(collab));

            await endGroupShare();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await statusOf(collabAgent, task)).toBe(200);
        });

        it('ends when the goal above belongs to someone else than the top task', async () => {
            const goal = (
                await ownerAgent.post('/api/goals').send({ title: 'Outcome' })
            ).body.goal;
            const goalRow = await Goal.findOne({ where: { uid: goal.uid } });
            await Task.update(
                { goal_id: goalRow.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(ownerAgent, 'goal', goal.uid, withUser(outsider));
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(403);
        });

        it('ends when the parent was shared with its whole project', async () => {
            const theirs = await Project.create({
                name: 'Theirs',
                user_id: collab.id,
            });
            await Task.update(
                { project_id: theirs.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(collabAgent, 'project', theirs.uid, withUser(outsider));
            expect(await statusOf(outsiderAgent, task)).toBe(200);

            await unshareProject();
            expect(await statusOf(outsiderAgent, task)).toBe(403);

            await share(collabAgent, 'project', theirs.uid, withUser(fourth));
            expect(await statusOf(fourthAgent, parent)).toBe(200);
            expect(await statusOf(fourthAgent, task)).toBe(403);
        });
    });

    describe('for the assignee of a task that left the project first', () => {
        let self, hidden, task;

        const assigned = (data = {}) =>
            Task.create({
                name: 'Assigned',
                user_id: owner.id,
                project_id: shared.id,
                assigned_to: self.uid,
                ...data,
            });

        const assigneeOf = async (row) =>
            (await Task.findByPk(row.id)).assigned_to;

        const moveTo = (row, projectId) =>
            ownerAgent
                .patch(`/api/task/${row.uid}`)
                .send({ project_id: projectId })
                .expect(200);

        beforeEach(async () => {
            self = await peopleService.createSelfPerson(collab);
            hidden = await Project.create({
                name: 'Hidden',
                user_id: owner.id,
            });
            task = await assigned();
        });

        const expectUnassigned = async () => {
            expect(await statusOf(collabAgent, task)).toBe(200);

            await unshareProject();

            expect(await assigneeOf(task)).toBeNull();
            expect(await statusOf(collabAgent, task)).toBe(403);
        };

        it('ends when the task moved to a private project', async () => {
            await moveTo(task, hidden.id);
            await expectUnassigned();

            const notices = await Notification.findAll({
                where: { user_id: owner.id, type: 'system' },
            });
            expect(notices).toHaveLength(1);
            expect(notices[0].data).toMatchObject({
                reason: 'assignee_lost_access',
                projectUid: shared.uid,
                taskUids: [task.uid],
            });
        });

        it('ends in the project itself, but not on a task shared on its own', async () => {
            const group = await makeGroup(collab);
            await share(ownerAgent, 'project', shared.uid, {
                target_group_uid: group.uid,
            });
            await unshareProject();
            const own = await assigned();
            await share(ownerAgent, 'task', own.uid, withUser(collab));
            expect(await assigneeOf(task)).toBe(self.uid);

            await ownerAgent
                .delete('/api/shares')
                .send({
                    resource_type: 'project',
                    resource_uid: shared.uid,
                    target_group_uid: group.uid,
                })
                .expect(204);

            expect(await assigneeOf(task)).toBeNull();
            expect(await assigneeOf(own)).toBe(self.uid);
        });

        it('ends when the assignee took the task out of every project', async () => {
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ project_uid: null })
                .expect(200);
            expect((await Task.findByPk(task.id)).project_id).toBeNull();
            await expectUnassigned();
        });

        it('ends when the task moved over MCP', async () => {
            const { rawToken } = await createApiToken({
                userId: owner.id,
                name: 'Move token',
                expiresAt: null,
            });
            await request(app)
                .post('/api/mcp')
                .set('Authorization', `Bearer ${rawToken}`)
                .set('Content-Type', 'application/json')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    method: 'tools/call',
                    params: {
                        name: 'update_task',
                        arguments: { id: task.uid, project_uid: hidden.uid },
                    },
                    id: 1,
                })
                .expect(200);
            expect((await Task.findByPk(task.id)).project_id).toBe(hidden.id);
            await expectUnassigned();
        });

        it('ends for a subtask that moved along with its parent', async () => {
            const parent = await assigned({ assigned_to: null });
            const step = await assigned({ parent_task_id: parent.id });
            await moveTo(parent, hidden.id);
            expect((await Task.findByPk(step.id)).project_id).toBe(hidden.id);

            await unshareProject();

            expect(await assigneeOf(step)).toBeNull();
        });

        it('stays on tasks that were never in the project, and on done ones', async () => {
            const loose = await assigned({ project_id: null });
            const elsewhere = await assigned({ project_id: null });
            await moveTo(elsewhere, hidden.id);
            const done = await assigned({ status: Task.STATUS.DONE });
            await moveTo(done, hidden.id);

            await unshareProject();

            expect(await assigneeOf(loose)).toBe(self.uid);
            expect(await assigneeOf(elsewhere)).toBe(self.uid);
            expect(await assigneeOf(done)).toBe(self.uid);
        });

        it('stays when the task moved to another project shared with them', async () => {
            const second = await Project.create({
                name: 'Second',
                user_id: owner.id,
            });
            await share(ownerAgent, 'project', second.uid, withUser(collab));
            await moveTo(task, second.id);

            await unshareProject();

            expect(await assigneeOf(task)).toBe(self.uid);
        });

        it('stays when the task above it is shared with them', async () => {
            await moveTo(task, hidden.id);
            await share(ownerAgent, 'task', task.uid, withUser(collab));
            const step = await assigned({
                project_id: hidden.id,
                parent_task_id: task.id,
            });

            await unshareProject();

            expect(await assigneeOf(task)).toBe(self.uid);
            expect(await assigneeOf(step)).toBe(self.uid);
        });
    });

    it('a subtask left behind loses what the parent’s old goal gave', async () => {
        const goal = (
            await ownerAgent.post('/api/goals').send({ title: 'Outcome' })
        ).body.goal;
        const goalRow = await Goal.findOne({ where: { uid: goal.uid } });
        const parent = await Task.create({
            name: 'Parent',
            user_id: owner.id,
            project_id: shared.id,
            goal_id: goalRow.id,
        });
        const child = await Task.create({
            name: 'Child',
            user_id: collab.id,
            project_id: shared.id,
            parent_task_id: parent.id,
        });
        await share(ownerAgent, 'goal', goal.uid, withUser(outsider));
        expect(await statusOf(outsiderAgent, child)).toBe(200);
        const target = await Project.create({
            name: 'Private',
            user_id: owner.id,
        });

        await ownerAgent
            .patch(`/api/task/${parent.uid}`)
            .send({ project_id: target.id, goal_id: null })
            .expect(200);

        await child.reload();
        expect(child.parent_task_id).toBeNull();
        expect(await statusOf(outsiderAgent, child)).toBe(403);
    });

    it('a detached subtask loses what a share above the parent’s old parent gave', async () => {
        const grandparent = await Task.create({
            name: 'Grandparent',
            user_id: owner.id,
            project_id: shared.id,
        });
        const parent = await Task.create({
            name: 'Parent',
            user_id: owner.id,
            project_id: shared.id,
            parent_task_id: grandparent.id,
        });
        const child = await Task.create({
            name: 'Child',
            user_id: collab.id,
            project_id: shared.id,
            parent_task_id: parent.id,
        });
        await share(ownerAgent, 'task', grandparent.uid, withUser(outsider));
        expect(await statusOf(outsiderAgent, child)).toBe(200);
        const target = await Project.create({
            name: 'Private',
            user_id: owner.id,
        });

        await ownerAgent
            .patch(`/api/task/${parent.uid}`)
            .send({ project_id: target.id, parent_task_id: null })
            .expect(200);

        await child.reload();
        expect(child.parent_task_id).toBeNull();
        expect(await statusOf(outsiderAgent, child)).toBe(403);
    });

    it('unsharing a collaborator keeps what a share of the owner’s goal gives', async () => {
        const goal = (
            await ownerAgent.post('/api/goals').send({ title: 'Outcome' })
        ).body.goal;
        const goalRow = await Goal.findOne({ where: { uid: goal.uid } });
        const top = await Task.create({
            name: 'Top',
            user_id: owner.id,
            project_id: shared.id,
            goal_id: goalRow.id,
        });
        const parent = await Task.create({
            name: 'Parent',
            user_id: collab.id,
            project_id: shared.id,
            parent_task_id: top.id,
        });
        const task = await Task.create({
            name: 'Owned',
            user_id: owner.id,
            project_id: shared.id,
            parent_task_id: parent.id,
        });
        await share(ownerAgent, 'goal', goal.uid, withUser(outsider));
        await share(collabAgent, 'task', parent.uid, withUser(outsider));

        await unshareProject();

        expect(await statusOf(outsiderAgent, task)).toBe(200);
        const row = await Permission.findOne({
            where: { user_id: outsider.id, resource_uid: task.uid },
        });
        expect(row.granted_by_user_id).toBe(owner.id);

        // And it still ends with the goal share.
        await ownerAgent
            .delete('/api/shares')
            .send({
                resource_type: 'goal',
                resource_uid: goal.uid,
                target_user_id: outsider.id,
            })
            .expect(204);
        expect(await statusOf(outsiderAgent, task)).toBe(403);
    });

    it('unsharing a collaborator gives nothing from a goal share that never covered the tasks', async () => {
        const goal = (
            await ownerAgent.post('/api/goals').send({ title: 'Outcome' })
        ).body.goal;
        const goalRow = await Goal.findOne({ where: { uid: goal.uid } });
        await share(ownerAgent, 'goal', goal.uid, withUser(outsider));
        // Filed under the goal only after it was shared.
        const top = await Task.create({
            name: 'Top',
            user_id: owner.id,
            project_id: shared.id,
            goal_id: goalRow.id,
        });
        const parent = await Task.create({
            name: 'Parent',
            user_id: collab.id,
            project_id: shared.id,
            parent_task_id: top.id,
        });
        const task = await Task.create({
            name: 'Owned',
            user_id: owner.id,
            project_id: shared.id,
            parent_task_id: parent.id,
        });
        expect(await statusOf(outsiderAgent, task)).toBe(403);
        await share(collabAgent, 'task', parent.uid, withUser(outsider));
        expect(await statusOf(outsiderAgent, task)).toBe(200);

        await unshareProject();

        expect(await statusOf(outsiderAgent, top)).toBe(403);
        expect(await statusOf(outsiderAgent, task)).toBe(403);
    });

    it('moving the project through someone else’s shared area keeps what the owner shared', async () => {
        const above = await Task.create({
            name: 'Above',
            user_id: owner.id,
            project_id: shared.id,
        });
        const task = await Task.create({
            name: 'Owned',
            user_id: owner.id,
            project_id: shared.id,
            parent_task_id: above.id,
        });
        await share(ownerAgent, 'task', above.uid, withUser(outsider));
        expect(await statusOf(outsiderAgent, above)).toBe(200);
        expect(await statusOf(outsiderAgent, task)).toBe(200);

        const area = await Area.create({ name: 'Area', user_id: fourth.id });
        await share(fourthAgent, 'area', area.uid, withUser(owner));
        await acceptAllInvitations(ownerAgent);
        await share(fourthAgent, 'area', area.uid, withUser(outsider));
        const moveTo = (areaId) =>
            ownerAgent
                .patch(`/api/project/${shared.uid}`)
                .send({ area_id: areaId })
                .expect(200);
        const sharerOf = async (item) =>
            (
                await Permission.findOne({
                    where: { user_id: outsider.id, resource_uid: item.uid },
                })
            ).granted_by_user_id;

        await moveTo(area.id);
        // The area share replaced the sharer on the row under the shared task.
        expect(await sharerOf(above)).toBe(owner.id);
        expect(await sharerOf(task)).toBe(fourth.id);
        await moveTo(null);

        expect(await statusOf(outsiderAgent, above)).toBe(200);
        expect(await statusOf(outsiderAgent, task)).toBe(200);
        expect(await sharerOf(task)).toBe(owner.id);

        // And it still ends when the owner stops sharing.
        await ownerAgent
            .delete('/api/shares')
            .send({
                resource_type: 'task',
                resource_uid: above.uid,
                target_user_id: outsider.id,
            })
            .expect(204);
        expect(await statusOf(outsiderAgent, above)).toBe(403);
        expect(await statusOf(outsiderAgent, task)).toBe(403);
    });

    it('opens a task moved while invitations were unanswered once they are accepted (#979)', async () => {
        const mid = await Task.create({ name: 'Mid', user_id: owner.id });
        const below = await Task.create({
            name: 'Below',
            user_id: owner.id,
            parent_task_id: mid.id,
        });
        const task = await Task.create({
            name: 'Owned',
            user_id: owner.id,
            parent_task_id: below.id,
        });
        const invite = (item, level) =>
            ownerAgent
                .post('/api/shares')
                .send({
                    resource_type: 'task',
                    resource_uid: item.uid,
                    access_level: level,
                    ...withUser(outsider),
                })
                .expect(204);
        await invite(mid, 'rw');
        await invite(mid, 'ro');
        await invite(below, 'rw');
        await ownerAgent
            .patch(`/api/task/${task.uid}`)
            .send({ parent_task_id: mid.id })
            .expect(200);
        expect(await statusOf(outsiderAgent, task)).toBe(403);

        await acceptAllInvitations(outsiderAgent);

        expect(await statusOf(outsiderAgent, task)).toBe(200);
        // The level is that of the owner's last share of the item above.
        const res = await outsiderAgent
            .patch(`/api/task/${task.uid}`)
            .send({ name: 'Renamed' });
        expect(res.status).toBe(403);
    });
});
