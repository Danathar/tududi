const fs = require('fs/promises');
const path = require('path');
const request = require('supertest');
const app = require('../../app');
const { Task, TaskAttachment } = require('../../models');
const { getConfig } = require('../../config/config');
const {
    createTestUser,
    acceptAllInvitations,
} = require('../helpers/testUtils');

// Adding one step must not depend on the caller knowing the other steps: the
// web app adds it with POST /api/task and a parent_task_id.
describe('Adding one subtask with POST /api/task', () => {
    let agent;
    let user;
    let parent;

    beforeEach(async () => {
        user = await createTestUser({
            email: `add-one-${Date.now()}@example.com`,
        });
        agent = request.agent(app);
        await agent
            .post('/api/login')
            .send({ email: user.email, password: 'password123' });
        parent = await Task.create({
            name: 'Parent',
            user_id: user.id,
            priority: Task.PRIORITY.HIGH,
        });
        await agent
            .patch(`/api/task/${parent.uid}`)
            .send({
                subtasks: [
                    { name: 'First', isNew: true },
                    { name: 'Second', isNew: true },
                ],
            })
            .expect(200);
    });

    const names = async () =>
        (
            await agent.get(`/api/task/${parent.uid}/subtasks`).expect(200)
        ).body.map((subtask) => subtask.name);

    it('puts it after the steps already there', async () => {
        await agent
            .post('/api/task')
            .send({ name: 'Third', parent_task_id: parent.id })
            .expect(201);
        expect(await names()).toEqual(['First', 'Second', 'Third']);
    });

    it('takes the priority of the parent unless one is given', async () => {
        const inherited = await agent
            .post('/api/task')
            .send({ name: 'Third', parent_task_id: parent.id })
            .expect(201);
        const own = await agent
            .post('/api/task')
            .send({
                name: 'Fourth',
                parent_task_id: parent.id,
                priority: 'low',
            })
            .expect(201);
        expect((await Task.findByPk(inherited.body.id)).priority).toBe(
            Task.PRIORITY.HIGH
        );
        expect((await Task.findByPk(own.body.id)).priority).toBe(
            Task.PRIORITY.LOW
        );
    });

    it("makes an example parent the user's own task", async () => {
        await parent.update({ example_of: 'welcome' });
        await agent
            .post('/api/task')
            .send({ name: 'Third', parent_task_id: parent.id })
            .expect(201);
        await parent.reload();
        expect(parent.example_of).toBeNull();
    });

    it('removes the files of a subtask left out of a PATCH', async () => {
        const [first, second] = await Task.findAll({
            where: { parent_task_id: parent.id },
            order: [['order', 'ASC']],
        });
        const filePath = `tasks/left-out-${Date.now()}.txt`;
        const onDisk = path.join(getConfig().uploadPath, filePath);
        await fs.mkdir(path.dirname(onDisk), { recursive: true });
        await fs.writeFile(onDisk, 'x');
        await TaskAttachment.create({
            task_id: second.id,
            user_id: user.id,
            original_filename: 'x.txt',
            stored_filename: path.basename(filePath),
            file_size: 1,
            mime_type: 'text/plain',
            file_path: filePath,
        });

        await agent
            .patch(`/api/task/${parent.uid}`)
            .send({ subtasks: [{ id: first.id, name: first.name }] })
            .expect(200);

        expect(await names()).toEqual(['First']);
        await expect(fs.access(onDisk)).rejects.toThrow('ENOENT');
    });

    const shareParent = async (accessLevel) => {
        const other = await createTestUser({
            email: `add-one-${accessLevel}-${Date.now()}@example.com`,
        });
        await agent
            .post('/api/shares')
            .send({
                resource_type: 'task',
                resource_uid: parent.uid,
                target_user_email: other.email,
                access_level: accessLevel,
            })
            .expect(204);
        const otherAgent = request.agent(app);
        await otherAgent
            .post('/api/login')
            .send({ email: other.email, password: 'password123' });
        await acceptAllInvitations(otherAgent);
        return otherAgent;
    };

    const addThird = (who) =>
        who
            .post('/api/task')
            .send({ name: 'Third', parent_task_id: parent.id });

    it('lets someone who can edit a shared parent add one', async () => {
        const otherAgent = await shareParent('rw');
        await addThird(otherAgent).expect(201);
        expect(await names()).toEqual(['First', 'Second', 'Third']);
    });

    it('refuses someone who can only read the parent', async () => {
        const otherAgent = await shareParent('ro');
        const res = await addThird(otherAgent).expect(400);
        expect(res.body).toEqual({ error: 'Invalid parent task.' });
        expect(await names()).toEqual(['First', 'Second']);
    });

    it('does not let a shared parent take in an existing task', async () => {
        const otherAgent = await shareParent('rw');
        const own = await otherAgent
            .post('/api/task')
            .send({ name: 'Own' })
            .expect(201);
        const res = await otherAgent
            .patch(`/api/task/${own.body.uid}`)
            .send({ parent_task_id: parent.id })
            .expect(400);
        expect(res.body).toEqual({ error: 'Invalid parent task.' });
        expect(await names()).toEqual(['First', 'Second']);
    });
});
