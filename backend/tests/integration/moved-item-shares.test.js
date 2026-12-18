const request = require('supertest');
const app = require('../../app');
const {
    Project,
    Goal,
    Task,
    Note,
    Permission,
    sequelize,
} = require('../../models');
const migration = require('../../migrations/20261218100000-drop-stale-item-share-rows');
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

// Sharing a project, goal or task writes rows for every task and note under
// it. Moves that the earlier fixes did not cover (a deleted project's notes,
// a goal change, a new parent task) must drop them too, and a migration
// clears the rows older moves left behind.
describe('tasks and notes moved out of a share', () => {
    let owner, mate, ownerAgent, mateAgent;

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random()}`;
        owner = await createTestUser({
            email: `moved_owner_${stamp}@example.com`,
        });
        mate = await createTestUser({
            email: `moved_mate_${stamp}@example.com`,
        });
        ownerAgent = await login(owner);
        mateAgent = await login(mate);
    });

    const share = async (resourceType, resourceUid) => {
        const res = await ownerAgent.post('/api/shares').send({
            resource_type: resourceType,
            resource_uid: resourceUid,
            target_user_email: mate.email,
            access_level: 'rw',
        });
        expect(res.status).toBeLessThan(300);
        await acceptAllInvitations(mateAgent);
    };

    const mateRows = async (uids) => {
        return Permission.count({
            where: { user_id: mate.id, resource_uid: uids },
        });
    };

    const mateStatus = async (path) => {
        return (await mateAgent.get(path)).status;
    };

    const makeTask = async (attrs) => {
        return Task.create({
            user_id: owner.id,
            name: 'Task',
            status: 0,
            ...attrs,
        });
    };

    it('drops access to the notes a deleted shared project leaves behind', async () => {
        const project = await Project.create({
            user_id: owner.id,
            name: 'Shared',
        });
        const note = await Note.create({
            user_id: owner.id,
            title: 'Kept note',
            content: 'private body',
            project_id: project.id,
        });
        await share('project', project.uid);
        expect(await mateStatus(`/api/note/${note.uid}`)).toBe(200);

        const res = await ownerAgent.delete(`/api/project/${project.uid}`);
        expect(res.status).toBeLessThan(300);

        expect(await Note.count({ where: { id: note.id } })).toBe(1);
        expect(await mateRows([note.uid])).toBe(0);
        expect(await mateStatus(`/api/note/${note.uid}`)).not.toBe(200);
    });

    it('drops access when a task leaves a shared goal', async () => {
        const goal = await Goal.create({ user_id: owner.id, title: 'Goal' });
        const task = await makeTask({ goal_id: goal.id });
        const subtask = await makeTask({ parent_task_id: task.id });
        await share('goal', goal.uid);
        expect(await mateStatus(`/api/task/${task.uid}`)).toBe(200);

        const res = await ownerAgent
            .patch(`/api/task/${task.uid}`)
            .send({ goal_id: null });
        expect(res.status).toBe(200);

        expect(await mateRows([task.uid, subtask.uid])).toBe(0);
        for (const t of [task, subtask]) {
            expect(await mateStatus(`/api/task/${t.uid}`)).not.toBe(200);
        }
    });

    it('drops access when a subtask moves out from under a shared task', async () => {
        const sharedParent = await makeTask({ name: 'Shared parent' });
        const otherParent = await makeTask({ name: 'Private parent' });
        const subtask = await makeTask({ parent_task_id: sharedParent.id });
        await share('task', sharedParent.uid);
        expect(await mateStatus(`/api/task/${subtask.uid}`)).toBe(200);

        const res = await ownerAgent
            .patch(`/api/task/${subtask.uid}`)
            .send({ parent_task_id: otherParent.id });
        expect(res.status).toBe(200);

        expect(await mateRows([subtask.uid])).toBe(0);
        expect(await mateStatus(`/api/task/${subtask.uid}`)).not.toBe(200);
        // The shared parent itself stays shared.
        expect(await mateStatus(`/api/task/${sharedParent.uid}`)).toBe(200);
    });

    it('keeps access when a subtask moves to another parent in the same shared project', async () => {
        const project = await Project.create({
            user_id: owner.id,
            name: 'Shared',
        });
        const first = await makeTask({ project_id: project.id });
        const second = await makeTask({ project_id: project.id });
        const subtask = await makeTask({
            project_id: project.id,
            parent_task_id: first.id,
        });
        await share('project', project.uid);
        const before = await mateRows([subtask.uid]);
        expect(before).toBe(1);

        const res = await ownerAgent
            .patch(`/api/task/${subtask.uid}`)
            .send({ parent_task_id: second.id });
        expect(res.status).toBe(200);

        expect(await mateRows([subtask.uid])).toBe(before);
        expect(await mateStatus(`/api/task/${subtask.uid}`)).toBe(200);
    });

    it('migration clears rows earlier moves left behind and keeps rows still backed', async () => {
        const shared = await Project.create({
            user_id: owner.id,
            name: 'Shared',
        });
        const priv = await Project.create({
            user_id: owner.id,
            name: 'Private',
        });
        const moved = await makeTask({ project_id: shared.id });
        const movedSub = await makeTask({
            project_id: shared.id,
            parent_task_id: moved.id,
        });
        const stays = await makeTask({ project_id: shared.id });
        const note = await Note.create({
            user_id: owner.id,
            title: 'Note',
            project_id: shared.id,
        });
        const sharedTask = await makeTask({ name: 'Shared directly' });
        const sharedTaskSub = await makeTask({
            parent_task_id: sharedTask.id,
        });
        await share('project', shared.uid);
        await share('task', sharedTask.uid);

        // Moves made before the fix: straight on the rows, nothing pruned.
        await Task.update(
            { project_id: priv.id },
            { where: { id: [moved.id, movedSub.id] } }
        );
        await Note.update({ project_id: null }, { where: { id: note.id } });
        expect(await mateRows([moved.uid, movedSub.uid, note.uid])).toBe(3);

        await migration.up(sequelize.getQueryInterface());

        const left = await Permission.findAll({
            where: { user_id: mate.id },
            attributes: ['resource_uid'],
            raw: true,
        });
        const uids = left.map((p) => p.resource_uid).sort();
        expect(uids).toEqual(
            [shared.uid, stays.uid, sharedTask.uid, sharedTaskSub.uid].sort()
        );
    });
});
