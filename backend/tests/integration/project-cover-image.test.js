const request = require('supertest');
const app = require('../../app');
const { Project } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');

// Who may read an uploaded cover follows the projects that use it, so a
// project may only point at a fresh upload or a cover its caller can see.
describe('project cover image assignment', () => {
    let ownerAgent, otherAgent;
    const cover = '/api/uploads/projects/project-1-0123456789abcdef.png';

    const login = async (email) => {
        const agent = request.agent(app);
        await agent.post('/api/login').send({ email, password: 'password123' });
        return agent;
    };

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random()}`;
        const owner = await createTestUser({
            email: `cover_${stamp}@example.com`,
        });
        const other = await createTestUser({
            email: `cover_other_${stamp}@example.com`,
        });
        ownerAgent = await login(owner.email);
        otherAgent = await login(other.email);
    });

    it('lets the uploader attach a fresh cover and reuse it on their own projects', async () => {
        const first = await ownerAgent
            .post('/api/project')
            .send({ name: 'First', image_url: cover });
        expect(first.status).toBe(201);

        const second = await ownerAgent
            .post('/api/project')
            .send({ name: 'Second' });
        const res = await ownerAgent
            .patch(`/api/project/${second.body.uid}`)
            .send({ image_url: cover });
        expect(res.status).toBe(200);
        expect(await Project.count({ where: { image_url: cover } })).toBe(2);
    });

    it("refuses another user's cover on a project of your own", async () => {
        const theirs = await ownerAgent
            .post('/api/project')
            .send({ name: 'Private', image_url: cover });
        expect(theirs.status).toBe(201);

        const mine = await otherAgent
            .post('/api/project')
            .send({ name: 'Mine' });
        const patch = await otherAgent
            .patch(`/api/project/${mine.body.uid}`)
            .send({ image_url: cover });
        expect(patch.status).toBe(400);

        const create = await otherAgent
            .post('/api/project')
            .send({ name: 'Another', image_url: cover });
        expect(create.status).toBe(400);

        expect(await Project.count({ where: { image_url: cover } })).toBe(1);
        expect((await otherAgent.get(cover)).status).toBe(403);
    });

    it('keeps external covers and refuses odd upload paths', async () => {
        const external = await otherAgent.post('/api/project').send({
            name: 'External',
            image_url: 'https://images.example.com/a.jpg',
        });
        expect(external.status).toBe(201);

        const odd = await otherAgent.post('/api/project').send({
            name: 'Odd',
            image_url: '/api/uploads/projects/../tasks/x.png',
        });
        expect(odd.status).toBe(400);
    });
});
