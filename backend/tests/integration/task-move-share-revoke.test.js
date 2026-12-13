process.env.TUDUDI_SESSION_SECRET =
    process.env.TUDUDI_SESSION_SECRET || 'task-move-share-revoke-secret';

const request = require('supertest');
const app = require('../../app');
const { Project, Task, Permission } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');

const ENC = encodeURIComponent;

const login = async (user) => {
    const agent = request.agent(app);
    await agent
        .post('/api/login')
        .send({ email: user.email, password: 'password123' });
    return agent;
};

const vtodo = (uid, summary) =>
    [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//EN',
        'BEGIN:VTODO',
        `UID:${uid}`,
        `SUMMARY:${summary}`,
        'STATUS:NEEDS-ACTION',
        'END:VTODO',
        'END:VCALENDAR',
    ].join('\r\n');

// Moving a task out of a shared project takes away the access the project
// share gave, whichever way the task is moved. PATCH /api/task/:uid and the
// MCP update_task tool already do this; CalDAV and spreadsheet imports must
// too.
describe('moving a task out of a shared project', () => {
    let owner, mate, ownerAgent, mateAgent, shared, priv;

    beforeEach(async () => {
        const stamp = `${Date.now()}_${Math.random()}`;
        owner = await createTestUser({
            email: `move_owner_${stamp}@example.com`,
        });
        mate = await createTestUser({
            email: `move_mate_${stamp}@example.com`,
        });
        ownerAgent = await login(owner);
        mateAgent = await login(mate);
        shared = await Project.create({ user_id: owner.id, name: 'Shared' });
        priv = await Project.create({ user_id: owner.id, name: 'Private' });
    });

    const shareWithMate = async (project) => {
        const res = await ownerAgent.post('/api/shares').send({
            resource_type: 'project',
            resource_uid: project.uid,
            target_user_email: mate.email,
            access_level: 'rw',
        });
        expect(res.status).toBeLessThan(300);
        const invitations = await mateAgent.get('/api/shares/invitations');
        for (const invitation of invitations.body.invitations || []) {
            await mateAgent.post(
                `/api/shares/invitations/${invitation.id}/accept`
            );
        }
    };

    const createTaskWithSubtask = async (project) => {
        const task = await Task.create({
            user_id: owner.id,
            name: 'Moving task',
            status: 0,
            project_id: project.id,
        });
        const subtask = await Task.create({
            user_id: owner.id,
            name: 'Moving subtask',
            status: 0,
            project_id: project.id,
            parent_task_id: task.id,
        });
        return { task, subtask };
    };

    const expectMateLostAccess = async (tasks) => {
        const rows = await Permission.findAll({
            where: {
                user_id: mate.id,
                resource_type: 'task',
                resource_uid: tasks.map((t) => t.uid),
            },
        });
        expect(rows).toHaveLength(0);
        for (const t of tasks) {
            expect((await mateAgent.get(`/api/task/${t.uid}`)).status).not.toBe(
                200
            );
        }
    };

    describe('through a CalDAV PUT into another project calendar', () => {
        beforeEach(() => {
            process.env.CALDAV_PROJECTS_AS_CALENDARS = 'true';
        });

        afterEach(() => {
            delete process.env.CALDAV_PROJECTS_AS_CALENDARS;
        });

        it('takes back the access the project share gave', async () => {
            const { task, subtask } = await createTaskWithSubtask(shared);
            await shareWithMate(shared);
            expect((await mateAgent.get(`/api/task/${task.uid}`)).status).toBe(
                200
            );

            const auth =
                'Basic ' +
                Buffer.from(`${owner.email}:password123`).toString('base64');
            const put = await request(app)
                .put(
                    `/caldav/${ENC(owner.email)}/projects/${ENC(priv.uid)}/${task.uid}.ics`
                )
                .set('Authorization', auth)
                .set('Content-Type', 'text/calendar')
                .send(vtodo(task.uid, 'Moving task'));
            expect(put.status).toBe(204);
            await task.reload();
            expect(task.project_id).toBe(priv.id);
            await subtask.reload();
            expect(subtask.project_id).toBe(priv.id);

            await expectMateLostAccess([task, subtask]);
        });

        // Only a move takes the access back: a PUT that leaves the task in
        // its shared project (an edit from the client) keeps the share,
        // including the share's rows for the task and its subtask.
        it('keeps the access when the PUT leaves the task in its project', async () => {
            const { task, subtask } = await createTaskWithSubtask(shared);
            await shareWithMate(shared);
            expect((await mateAgent.get(`/api/task/${task.uid}`)).status).toBe(
                200
            );
            const mateRows = () =>
                Permission.count({
                    where: {
                        user_id: mate.id,
                        resource_type: 'task',
                        resource_uid: [task.uid, subtask.uid],
                    },
                });
            expect(await mateRows()).toBe(2);

            const auth =
                'Basic ' +
                Buffer.from(`${owner.email}:password123`).toString('base64');
            const put = await request(app)
                .put(
                    `/caldav/${ENC(owner.email)}/projects/${ENC(shared.uid)}/${task.uid}.ics`
                )
                .set('Authorization', auth)
                .set('Content-Type', 'text/calendar')
                .send(vtodo(task.uid, 'Renamed task'));
            expect(put.status).toBe(204);
            await task.reload();
            expect(task.name).toBe('Renamed task');
            expect(task.project_id).toBe(shared.id);

            expect(await mateRows()).toBe(2);
            for (const t of [task, subtask]) {
                expect((await mateAgent.get(`/api/task/${t.uid}`)).status).toBe(
                    200
                );
            }
        });
    });

    describe('through a spreadsheet import', () => {
        const importCsv = async (lines) => {
            const upload = await ownerAgent
                .post('/api/imports')
                .attach(
                    'file',
                    Buffer.from(lines.join('\n'), 'utf8'),
                    'move.csv'
                );
            expect(upload.status).toBe(201);
            const job = upload.body;
            const res = await ownerAgent
                .post(`/api/imports/${job.uid}/commit`)
                .send({
                    sheet: 0,
                    header_row: job.sheets[0].header_row,
                    mapping: job.sheets[0].suggested_mapping,
                    target: { mode: 'column' },
                    hierarchy: 'auto',
                    date_order: 'auto',
                });
            expect(res.status).toBe(200);
            return job;
        };

        it('takes back the access when the import moves the task', async () => {
            const { task, subtask } = await createTaskWithSubtask(shared);
            await shareWithMate(shared);
            expect((await mateAgent.get(`/api/task/${task.uid}`)).status).toBe(
                200
            );

            await importCsv([
                'UID,Name,Project',
                `${task.uid},Moving task,${priv.uid}`,
            ]);
            await task.reload();
            expect(task.project_id).toBe(priv.id);
            await subtask.reload();
            expect(subtask.project_id).toBe(priv.id);

            await expectMateLostAccess([task, subtask]);
        });

        it('takes back the access when undoing the import moves the task', async () => {
            const { task, subtask } = await createTaskWithSubtask(priv);
            const job = await importCsv([
                'UID,Name,Project',
                `${task.uid},Moving task,${shared.uid}`,
            ]);
            await task.reload();
            expect(task.project_id).toBe(shared.id);
            await subtask.reload();
            expect(subtask.project_id).toBe(shared.id);
            // Shared while the task sits in it, so the share covers the task.
            await shareWithMate(shared);
            expect((await mateAgent.get(`/api/task/${task.uid}`)).status).toBe(
                200
            );

            await ownerAgent.post(`/api/imports/${job.uid}/undo`).expect(200);
            await task.reload();
            expect(task.project_id).toBe(priv.id);
            await subtask.reload();
            expect(subtask.project_id).toBe(priv.id);

            await expectMateLostAccess([task, subtask]);
        });
    });
});
