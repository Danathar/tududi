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

        const rename = (agent, target) =>
            agent.patch(`/api/task/${target.uid}`).send({ name: 'Renamed' });

        const rowOnTask = () =>
            Permission.findOne({
                where: { user_id: outsider.id, resource_uid: task.uid },
            });

        it.each([
            ['directly', async () => withUser(outsider)],
            [
                'through a group',
                async () => ({
                    target_group_uid: (await makeGroup(outsider)).uid,
                }),
            ],
        ])(
            'is read only when a read-only collaborator shares the parent %s (#922)',
            async (_how, target) => {
                await unshareProject();
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(collab),
                    'ro'
                );
                expect((await rename(collabAgent, task)).status).toBe(403);

                await share(collabAgent, 'task', parent.uid, await target());

                expect(await statusOf(outsiderAgent, task)).toBe(200);
                expect((await rename(outsiderAgent, task)).status).toBe(403);
                // What the collaborator owns is passed on as they chose.
                expect((await rename(outsiderAgent, step)).status).toBe(200);
            }
        );

        it('goes back to no more than a read-only member holds (#922)', async () => {
            await share(
                ownerAgent,
                'project',
                shared.uid,
                withUser(fourth),
                'ro'
            );
            const above = await Task.create({
                name: 'Above',
                user_id: fourth.id,
                project_id: shared.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(fourthAgent, 'task', above.uid, withUser(outsider));
            expect((await rowOnTask()).access_level).toBe('ro');
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            expect((await rowOnTask()).access_level).toBe('rw');

            await unshareProject();

            const row = await rowOnTask();
            expect(row.granted_by_user_id).toBe(fourth.id);
            expect(row.access_level).toBe('ro');
            expect((await rename(outsiderAgent, task)).status).toBe(403);
        });

        // The read-only member shares last, so the row stays read-write but
        // names them as its sharer.
        const shareBothWithReadOnlyLast = async (target, first) => {
            await share(
                ownerAgent,
                'project',
                shared.uid,
                withUser(fourth),
                'ro'
            );
            const above = await Task.create({
                name: 'Above',
                user_id: fourth.id,
                project_id: shared.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            if (first) await first(above);
            await share(collabAgent, 'task', parent.uid, target);
            await share(fourthAgent, 'task', above.uid, target);
        };

        it('is lowered to read only when only a read-only sharer is left (#922)', async () => {
            await shareBothWithReadOnlyLast(withUser(outsider));
            expect((await rename(outsiderAgent, task)).status).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
        });

        it('is lowered for a group once its sharer is down to read only (#922)', async () => {
            await unshareProject();
            await share(
                ownerAgent,
                'project',
                shared.uid,
                withUser(collab),
                'ro'
            );
            const writers = {
                target_group_uid: (await makeGroup(collab)).uid,
            };
            await share(ownerAgent, 'project', shared.uid, writers);
            await share(collabAgent, 'task', parent.uid, {
                target_group_uid: (await makeGroup(outsider)).uid,
            });
            await revoke(ownerAgent, 'project', shared.uid, writers);
            expect((await rename(outsiderAgent, task)).status).toBe(200);

            // Unsharing anyone checks the shares on the project's tasks.
            await share(ownerAgent, 'project', shared.uid, withUser(fourth));
            await revoke(ownerAgent, 'project', shared.uid, {
                target_user_id: fourth.id,
            });

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
        });

        it('keeps write access the owner gave on a task above when lowering (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            await shareBothWithReadOnlyLast(
                withUser(outsider),
                async (above) => {
                    await Task.update(
                        { parent_task_id: top.id },
                        { where: { id: above.id }, hooks: false }
                    );
                    await share(
                        ownerAgent,
                        'task',
                        top.uid,
                        withUser(outsider)
                    );
                }
            );

            await unshareProject();

            expect((await rename(outsiderAgent, task)).status).toBe(200);
            expect((await rowOnTask()).granted_by_user_id).toBe(owner.id);
        });

        it('keeps a handed-over row at the share’s own level (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            const fifth = await createTestUser({
                email: `au_fifth_${Date.now()}@test.com`,
            });
            const fifthAgent = await login(fifth);
            let aboveUid;
            await shareBothWithReadOnlyLast(
                withUser(outsider),
                async (above) => {
                    aboveUid = above.uid;
                    await nest(above, top);
                    await share(
                        ownerAgent,
                        'task',
                        top.uid,
                        withUser(outsider),
                        'ro'
                    );
                    await share(ownerAgent, 'task', top.uid, withUser(fifth));
                }
            );
            // A second row, handed to a read-write share in the same pass.
            await share(collabAgent, 'task', parent.uid, withUser(fifth));
            await share(fourthAgent, 'task', aboveUid, withUser(fifth));
            await acceptAllInvitations(fifthAgent);

            await unshareProject();

            expect(await renameBy(fifthAgent)).toBe(200);
            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect(await renameBy(outsiderAgent)).toBe(403);
            const row = await rowOnTask();
            expect(row.granted_by_user_id).toBe(owner.id);
            expect(row.access_level).toBe('ro');
        });

        it('keeps the write access a member still gives when lowering (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            await shareBothWithReadOnlyLast(
                withUser(outsider),
                async (above) => {
                    await Task.update(
                        { parent_task_id: top.id },
                        { where: { id: above.id }, hooks: false }
                    );
                    await share(
                        ownerAgent,
                        'task',
                        top.uid,
                        withUser(outsider),
                        'ro'
                    );
                }
            );
            const unrelated = await createTestUser({
                email: `au_unrelated_${Date.now()}@test.com`,
            });
            await share(ownerAgent, 'project', shared.uid, withUser(unrelated));

            await revoke(ownerAgent, 'project', shared.uid, {
                target_user_id: unrelated.id,
            });

            expect((await rename(outsiderAgent, task)).status).toBe(200);
            const row = await rowOnTask();
            expect(row.granted_by_user_id).toBe(collab.id);
            expect(row.access_level).toBe('rw');
        });

        it('is lowered when the sharer named last chose read only (#922)', async () => {
            await share(ownerAgent, 'project', shared.uid, withUser(fourth));
            const above = await Task.create({
                name: 'Above',
                user_id: fourth.id,
                project_id: shared.id,
            });
            await nest(parent, above);
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(
                fourthAgent,
                'task',
                above.uid,
                withUser(outsider),
                'ro'
            );
            expect((await rename(outsiderAgent, task)).status).toBe(200);

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
        });

        it.each([
            ['recipient', () => outsider.id],
            ['sharer', (sharer) => sharer.id],
        ])(
            'keeps what a sharer gives when the %s’s row is read first (#922)',
            async (_whose, readFirst) => {
                await share(
                    ownerAgent,
                    'project',
                    shared.uid,
                    withUser(fourth),
                    'ro'
                );
                const fifth = await createTestUser({
                    email: `au_fifth_${Date.now()}@test.com`,
                });
                const fifthAgent = await login(fifth);
                const top = await Task.create({
                    name: 'Top',
                    user_id: owner.id,
                    project_id: shared.id,
                });
                const above = await Task.create({
                    name: 'Above',
                    user_id: fourth.id,
                    project_id: shared.id,
                    parent_task_id: top.id,
                });
                const fifths = await Task.create({
                    name: 'Fifths',
                    user_id: fifth.id,
                    project_id: shared.id,
                    parent_task_id: above.id,
                });
                await nest(parent, fifths);
                await share(
                    ownerAgent,
                    'task',
                    top.uid,
                    withUser(outsider),
                    'ro'
                );
                // The sharer also reads the task through the owner's group share,
                // so either row can be checked first.
                await share(
                    ownerAgent,
                    'task',
                    top.uid,
                    { target_group_uid: (await makeGroup(fifth)).uid },
                    'ro'
                );
                await share(ownerAgent, 'task', top.uid, withUser(fifth));
                await acceptAllInvitations(fifthAgent);
                await share(collabAgent, 'task', parent.uid, withUser(fifth));
                // The sharer passes it on with a project of theirs, which no
                // hand-over to a share of a task can find again.
                const theirs = await Project.create({
                    name: 'Theirs',
                    user_id: fifth.id,
                });
                await Task.update(
                    { project_id: theirs.id },
                    { where: { id: fifths.id }, hooks: false }
                );
                await share(
                    fifthAgent,
                    'project',
                    theirs.uid,
                    withUser(outsider)
                );
                await share(fourthAgent, 'task', above.uid, withUser(fifth));
                const before = await rowOnTask();

                // The rows come back in no set order, so put one of them first.
                const findAll = Permission.findAll.bind(Permission);
                const first = readFirst(fifth);
                const spy = jest
                    .spyOn(Permission, 'findAll')
                    .mockImplementation(async (options) => {
                        const found = await findAll(options);
                        // findOne comes through here too, with a single row.
                        if (!Array.isArray(found)) return found;
                        return found.sort(
                            (a, b) =>
                                (b.user_id === first) - (a.user_id === first)
                        );
                    });
                try {
                    await unshareProject();
                } finally {
                    spy.mockRestore();
                }

                expect(await renameBy(fifthAgent)).toBe(200);
                expect(await renameBy(outsiderAgent)).toBe(200);
                // The clean-up ran: the sharer's own row went to the owner.
                const own = await Permission.findOne({
                    where: { user_id: fifth.id, resource_uid: task.uid },
                });
                expect(own.granted_by_user_id).toBe(owner.id);
                const row = await rowOnTask();
                expect(row.granted_by_user_id).toBe(fifth.id);
                expect(row.source_action_id).toBe(before.source_action_id);
            }
        );

        it('stays accepted when the only other share is unanswered (#922)', async () => {
            await unshareProject();
            await share(
                ownerAgent,
                'project',
                shared.uid,
                withUser(collab),
                'ro'
            );
            const writers = {
                target_group_uid: (await makeGroup(collab)).uid,
            };
            await share(ownerAgent, 'project', shared.uid, writers);
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            await Task.update(
                { parent_task_id: top.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(ownerAgent, 'task', top.uid, withUser(outsider), 'ro');
            // The collaborator passes the task on with a project of theirs,
            // so no share of a task by them can take the row over.
            const theirs = await Project.create({
                name: 'Theirs',
                user_id: collab.id,
            });
            await Task.update(
                { project_id: theirs.id },
                { where: { id: parent.id }, hooks: false }
            );
            await share(collabAgent, 'project', theirs.uid, withUser(outsider));

            await revoke(ownerAgent, 'project', shared.uid, writers);
            // Unsharing anyone checks the shares on the project's tasks.
            await share(ownerAgent, 'project', shared.uid, withUser(fourth));
            // The owner's share is the one left unanswered.
            await Permission.update(
                { status: 'pending' },
                { where: { user_id: outsider.id, resource_uid: top.uid } }
            );
            await revoke(ownerAgent, 'project', shared.uid, {
                target_user_id: fourth.id,
            });

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
            expect((await rowOnTask()).status).toBe('accepted');
        });

        it('is lowered when the sharer’s own write row is removed too (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            const above = await Task.create({
                name: 'Above',
                user_id: fourth.id,
                project_id: shared.id,
                parent_task_id: top.id,
            });
            await Task.update(
                { parent_task_id: above.id },
                { where: { id: parent.id }, hooks: false }
            );
            // The sharer reads through the owner and writes only through the
            // collaborator.
            await share(ownerAgent, 'task', top.uid, withUser(fourth), 'ro');
            await share(collabAgent, 'task', parent.uid, {
                target_group_uid: (await makeGroup(fourth)).uid,
            });
            await share(fourthAgent, 'task', above.uid, withUser(outsider));
            expect((await rename(outsiderAgent, task)).status).toBe(200);

            await unshareProject();

            expect((await rename(fourthAgent, task)).status).toBe(403);
            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
        });

        it('does not go to a pending share over an accepted one (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            await shareBothWithReadOnlyLast(
                withUser(outsider),
                async (above) => {
                    await Task.update(
                        { parent_task_id: top.id },
                        { where: { id: above.id }, hooks: false }
                    );
                    await share(
                        ownerAgent,
                        'task',
                        top.uid,
                        withUser(outsider),
                        'ro'
                    );
                }
            );
            // The collaborator's share gives more but was never accepted.
            await Permission.update(
                { status: 'pending' },
                { where: { user_id: outsider.id, resource_uid: parent.uid } }
            );

            await unshareProject();

            expect(await statusOf(outsiderAgent, task)).toBe(200);
            expect((await rename(outsiderAgent, task)).status).toBe(403);
            expect((await rowOnTask()).granted_by_user_id).toBe(owner.id);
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

        it('does not let two read-only people keep each other writing (#922)', async () => {
            const top = await Task.create({
                name: 'Top',
                user_id: owner.id,
                project_id: shared.id,
            });
            const fourths = await Task.create({
                name: 'Fourths',
                user_id: fourth.id,
                project_id: shared.id,
                parent_task_id: top.id,
            });
            const outsiders = await Task.create({
                name: 'Outsiders',
                user_id: outsider.id,
                project_id: shared.id,
                parent_task_id: fourths.id,
            });
            await nest(parent, outsiders);
            await share(
                ownerAgent,
                'task',
                top.uid,
                {
                    target_group_uid: (await makeGroup(outsider, fourth)).uid,
                },
                'ro'
            );
            await share(collabAgent, 'task', parent.uid, withUser(outsider));
            await share(outsiderAgent, 'task', outsiders.uid, withUser(fourth));
            await share(fourthAgent, 'task', fourths.uid, withUser(outsider));
            for (const agent of [outsiderAgent, fourthAgent]) {
                expect(await renameBy(agent)).toBe(200);
            }

            await unshareProject();

            for (const agent of [outsiderAgent, fourthAgent]) {
                expect(await statusOf(agent, task)).toBe(200);
                expect(await renameBy(agent)).toBe(403);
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
        // The area share replaced the sharer on both rows.
        expect(await sharerOf(above)).toBe(fourth.id);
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
});
