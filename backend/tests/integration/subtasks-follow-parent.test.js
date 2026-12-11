const request = require('supertest');
const app = require('../../app');
const { Area, Goal, Project, Task } = require('../../models');
const { placementOf } = require('../../modules/tasks/operations/subtasks');
const { createTestUser } = require('../helpers/testUtils');

// A subtask is a step of its parent, so it lives in the parent's project,
// area and goal, and moves when the parent moves (#785).
describe('Subtasks follow their parent', () => {
    let user, agent, area, goal, project, otherProject;

    const placement = async (uid) =>
        placementOf(await Task.findOne({ where: { uid } }));

    const createParentAndChild = async (parentPlace, childPlace) => {
        const parent = await Task.create({
            name: 'Parent',
            user_id: user.id,
            ...parentPlace,
        });
        const child = await Task.create({
            name: 'Step',
            user_id: user.id,
            parent_task_id: parent.id,
            ...childPlace,
        });
        return { parent, child };
    };

    beforeEach(async () => {
        user = await createTestUser({
            email: `subtask_place_${Date.now()}@example.com`,
        });
        agent = request.agent(app);
        await agent
            .post('/api/login')
            .send({ email: user.email, password: 'password123' });

        area = await Area.create({ name: 'Home', user_id: user.id });
        goal = await Goal.create({
            title: 'Fit',
            user_id: user.id,
            area_id: area.id,
        });
        project = await Project.create({ name: 'Move', user_id: user.id });
        otherProject = await Project.create({
            name: 'Paint',
            user_id: user.id,
        });
    });

    it('reads a missing or unplaced parent as no placement', () => {
        const nowhere = { project_id: null, area_id: null, goal_id: null };

        expect(placementOf(null)).toStrictEqual(nowhere);
        expect(placementOf(undefined)).toStrictEqual(nowhere);
        expect(placementOf({})).toStrictEqual(nowhere);
    });

    it('gives a subtask added from a task row the parent project', async () => {
        const parent = await Task.create({
            name: 'Parent',
            user_id: user.id,
            project_id: project.id,
        });

        const res = await agent.post('/api/task').send({
            name: 'Step',
            parent_task_id: parent.id,
            project_id: otherProject.id,
        });
        expect(res.status).toBe(201);

        expect(await placement(res.body.uid)).toEqual({
            project_id: project.id,
            area_id: null,
            goal_id: null,
        });
    });

    it('keeps the project sent for a task that has no parent', async () => {
        const res = await agent
            .post('/api/task')
            .send({ name: 'Alone', project_id: project.id });
        expect(res.status).toBe(201);

        expect((await placement(res.body.uid)).project_id).toBe(project.id);
    });

    it('gives subtasks the area and goal of a parent outside any project', async () => {
        const parent = await Task.create({
            name: 'Parent',
            user_id: user.id,
            area_id: area.id,
            goal_id: goal.id,
        });
        const expected = {
            project_id: null,
            area_id: area.id,
            goal_id: goal.id,
        };

        const row = await agent
            .post('/api/task')
            .send({ name: 'Row step', parent_task_id: parent.id });
        expect(await placement(row.body.uid)).toEqual(expected);

        await agent.patch(`/api/task/${parent.uid}`).send({
            subtasks: [
                { id: row.body.id, name: 'Row step' },
                { name: 'Detail step', isNew: true },
            ],
        });
        const detail = await Task.findOne({ where: { name: 'Detail step' } });
        expect(placementOf(detail)).toEqual(expected);
    });

    it.each([
        ['project', () => ({ project_id: otherProject.id })],
        ['area', () => ({ area_id: area.id })],
        ['goal', () => ({ goal_id: goal.id })],
    ])(
        'moves the subtasks when only the parent %s changes',
        async (_field, change) => {
            const start = { project_id: project.id };
            const { parent, child } = await createParentAndChild(start, start);
            const bystander = await Task.create({
                name: 'Unrelated',
                user_id: user.id,
            });

            const res = await agent
                .patch(`/api/task/${parent.uid}`)
                .send(change());
            expect(res.status).toBe(200);

            expect(await placement(child.uid)).toEqual({
                project_id: project.id,
                area_id: null,
                goal_id: null,
                ...change(),
            });
            expect(await placement(bystander.uid)).toEqual({
                project_id: null,
                area_id: null,
                goal_id: null,
            });
        }
    );

    it('leaves the subtasks alone when the parent stays put', async () => {
        const { parent, child } = await createParentAndChild(
            { project_id: project.id },
            { project_id: otherProject.id }
        );

        const res = await agent
            .patch(`/api/task/${parent.uid}`)
            .send({ name: 'Renamed' });
        expect(res.status).toBe(200);

        expect((await placement(child.uid)).project_id).toBe(otherProject.id);
    });
});
