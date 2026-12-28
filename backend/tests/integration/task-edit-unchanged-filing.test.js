const request = require('supertest');
const app = require('../../app');
const { Area, Goal, Permission, Project, Task } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');

describe('Saving a task without moving it (#945)', () => {
    let owner, member, memberAgent, filed, other, parent, otherParent, task;

    // A project, area and goal of the owner's that nobody else can edit.
    const containers = async (name) => ({
        project: await Project.create({ name, user_id: owner.id }),
        area: await Area.create({ name, user_id: owner.id }),
        goal: await Goal.create({ title: name, user_id: owner.id }),
    });

    beforeEach(async () => {
        const stamp = Date.now();
        owner = await createTestUser({ email: `owner_${stamp}@example.com` });
        member = await createTestUser({ email: `member_${stamp}@example.com` });
        memberAgent = request.agent(app);
        await memberAgent
            .post('/api/login')
            .send({ email: member.email, password: 'password123' });

        filed = await containers('Filed');
        other = await containers('Other');
        parent = await Task.create({ name: 'Parent', user_id: owner.id });
        otherParent = await Task.create({ name: 'Other', user_id: owner.id });
        task = await Task.create({
            name: 'Child',
            user_id: owner.id,
            project_id: filed.project.id,
            area_id: filed.area.id,
            goal_id: filed.goal.id,
            parent_task_id: parent.id,
        });

        await Permission.create({
            user_id: member.id,
            resource_type: 'task',
            resource_uid: task.uid,
            access_level: 'rw',
            propagation: 'direct',
            granted_by_user_id: owner.id,
        });
    });

    const patch = (body) =>
        memberAgent.patch(`/api/task/${task.uid}`).send(body);

    const expectUnmoved = async () => {
        await task.reload();
        expect(task.project_id).toBe(filed.project.id);
        expect(task.area_id).toBe(filed.area.id);
        expect(task.goal_id).toBe(filed.goal.id);
        expect(task.parent_task_id).toBe(parent.id);
    };

    it('changes the status when the stored ids are sent back', async () => {
        const res = await patch({
            status: 1,
            project_id: filed.project.id,
            area_id: filed.area.id,
            goal_id: filed.goal.id,
            parent_task_id: parent.id,
        });

        expect(res.status).toBe(200);
        await expectUnmoved();
        expect(task.status).toBe(1);
    });

    it('changes the status when the stored uids are sent back', async () => {
        const res = await patch({
            status: 1,
            project_uid: filed.project.uid,
            area_uid: filed.area.uid,
            goal_id: filed.goal.uid,
        });

        expect(res.status).toBe(200);
        await expectUnmoved();
        expect(task.status).toBe(1);
    });

    it.each([
        ['project id', () => ({ project_id: other.project.id }), 403],
        ['project uid', () => ({ project_uid: other.project.uid }), 403],
        ['area id', () => ({ area_id: other.area.id }), 400],
        ['area uid', () => ({ area_uid: other.area.uid }), 400],
        ['goal id', () => ({ goal_id: other.goal.id }), 400],
        ['goal uid', () => ({ goal_id: other.goal.uid }), 400],
        ['parent task', () => ({ parent_task_id: otherParent.id }), 400],
    ])('refuses a different %s', async (_label, change, expected) => {
        const res = await patch({ status: 1, ...change() });

        expect(res.status).toBe(expected);
        await expectUnmoved();
        expect(task.status).toBe(0);
    });

    const grant = (user, type, resource) =>
        Permission.create({
            user_id: user.id,
            resource_type: type,
            resource_uid: resource.uid,
            access_level: 'rw',
            propagation: 'direct',
            granted_by_user_id: owner.id,
        });

    it('keeps the area when a listed subtask is sent back', async () => {
        await grant(member, 'task', parent);
        const list = await memberAgent.get(`/api/task/${parent.uid}/subtasks`);
        expect(list.status).toBe(200);

        const res = await patch({ ...list.body[0], status: 1 });

        expect(res.status).toBe(200);
        await expectUnmoved();
        expect(task.status).toBe(1);
    });

    it('keeps the area when a searched task is sent back', async () => {
        const search = await memberAgent
            .get('/api/search')
            .query({ q: task.name, filters: 'Task' });
        expect(search.status).toBe(200);
        const found = search.body.results.find((r) => r.uid === task.uid);
        expect(found.area_uid).toBe(filed.area.uid);

        const res = await patch({ ...found, status: 1 });

        expect(res.status).toBe(200);
        await expectUnmoved();
        expect(task.status).toBe(1);
    });

    it('takes a moved subtask out from under its stored parent', async () => {
        const viewer = await createTestUser({
            email: `viewer_${Date.now()}@example.com`,
        });
        const ownerAgent = request.agent(app);
        await ownerAgent
            .post('/api/login')
            .send({ email: owner.email, password: 'password123' });
        const viewerAgent = request.agent(app);
        await viewerAgent
            .post('/api/login')
            .send({ email: viewer.email, password: 'password123' });
        await ownerAgent.post('/api/shares').send({
            resource_type: 'task',
            resource_uid: parent.uid,
            target_user_email: viewer.email,
            access_level: 'rw',
        });
        const invitations = await viewerAgent.get('/api/shares/invitations');
        for (const invitation of invitations.body.invitations) {
            await viewerAgent.post(
                `/api/shares/invitations/${invitation.id}/accept`
            );
        }
        const inherited = {
            user_id: viewer.id,
            resource_type: 'task',
            resource_uid: task.uid,
        };
        expect(await Permission.count({ where: inherited })).toBe(1);
        await grant(member, 'project', other.project);

        const res = await patch({
            project_id: other.project.id,
            parent_task_id: parent.id,
        });

        expect(res.status).toBe(200);
        await task.reload();
        expect(task.project_id).toBe(other.project.id);
        expect(task.parent_task_id).toBeNull();
        expect(await Permission.count({ where: inherited })).toBe(0);
    });

    it('checks access when a task filed nowhere gets an area', async () => {
        await task.update({ area_id: null });

        const res = await patch({ area_id: other.area.id });

        expect(res.status).toBe(400);
        await task.reload();
        expect(task.area_id).toBeNull();
    });

    it('refuses an area uid that names nothing', async () => {
        const res = await patch({ area_uid: 'nosuchareauid' });

        expect(res.status).toBe(400);
        await expectUnmoved();
    });

    it.each(['project_id', 'area_id', 'goal_id', 'parent_task_id'])(
        'still clears %s',
        async (field) => {
            const res = await patch({ [field]: null });

            expect(res.status).toBe(200);
            await task.reload();
            expect(task[field]).toBeNull();
        }
    );
});
