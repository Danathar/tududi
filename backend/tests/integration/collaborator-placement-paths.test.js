const request = require('supertest');
const app = require('../../app');
const { Goal, Permission, Project, Task } = require('../../models');
const { getAccess } = require('../../services/permissionsService');
const { createApiToken } = require('../../modules/users/apiTokenService');
const peopleService = require('../../modules/people/service');
const {
    getEveryoneTimeline,
    getGroupBoard,
} = require('../../modules/everyone/service');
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

// collaborator-placement.test.js covers the web API. The same rules hold on
// the other paths that move a task: MCP, a CalDAV PUT into another project
// calendar, and a spreadsheet import.
describe('Where a collaborator may file the owner’s tasks, by path', () => {
    let owner, collab, ownerAgent, collabAgent, shared, theirs, task;

    const share = async (type, uid) => {
        const res = await ownerAgent.post('/api/shares').send({
            resource_type: type,
            resource_uid: uid,
            target_user_email: collab.email,
            access_level: 'rw',
        });
        expect(res.status).toBeLessThan(300);
        await acceptAllInvitations(collabAgent);
    };

    const callMcp = async (user, name, args) => {
        const { rawToken } = await createApiToken({
            userId: user.id,
            name: 'Placement token',
            expiresAt: null,
        });
        return request(app)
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
    };

    const putIntoCalendar = (user, project, target) =>
        request(app)
            .put(
                `/caldav/${encodeURIComponent(user.email)}/projects/${project.uid}/${target.uid}.ics`
            )
            .set(
                'Authorization',
                `Basic ${Buffer.from(`${user.email}:password123`).toString('base64')}`
            )
            .set('Content-Type', 'text/calendar')
            .send(
                [
                    'BEGIN:VCALENDAR',
                    'VERSION:2.0',
                    'PRODID:-//Test//EN',
                    'BEGIN:VTODO',
                    `UID:${target.uid}`,
                    `SUMMARY:${target.name}`,
                    'STATUS:NEEDS-ACTION',
                    'END:VTODO',
                    'END:VCALENDAR',
                ].join('\r\n')
            );

    const importCsv = async (agent, lines) => {
        const upload = await agent
            .post('/api/imports')
            .attach('file', Buffer.from(lines.join('\n'), 'utf8'), 'move.csv');
        expect(upload.status).toBe(201);
        const job = upload.body;
        const res = await agent.post(`/api/imports/${job.uid}/commit`).send({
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

    beforeEach(async () => {
        process.env.CALDAV_PROJECTS_AS_CALENDARS = 'true';
        const stamp = `${Date.now()}_${Math.random()}`;
        owner = await createTestUser({ email: `pp_owner_${stamp}@test.com` });
        collab = await createTestUser({ email: `pp_collab_${stamp}@test.com` });
        ownerAgent = await login(owner);
        collabAgent = await login(collab);
        shared = await Project.create({ user_id: owner.id, name: 'Shared' });
        theirs = await Project.create({ user_id: collab.id, name: 'Theirs' });
        task = await Task.create({
            user_id: owner.id,
            name: 'Owned',
            status: 0,
            project_id: shared.id,
        });
        await share('project', shared.uid);
    });

    afterEach(() => {
        delete process.env.CALDAV_PROJECTS_AS_CALENDARS;
    });

    const expectNotMoved = async () => {
        await task.reload();
        expect(task.project_id).toBe(shared.id);
    };

    it('refuses the move over MCP', async () => {
        const res = await callMcp(collab, 'update_task', {
            id: task.uid,
            project_uid: theirs.uid,
        });
        expect(res.text).toContain('Only the owner can move this item there.');
        await expectNotMoved();
    });

    it('refuses the move through a CalDAV PUT', async () => {
        const res = await putIntoCalendar(collab, theirs, task);
        expect(res.status).toBe(403);
        await expectNotMoved();
    });

    it('keeps the task in place in an import that names their project', async () => {
        await importCsv(collabAgent, [
            'UID,Name,Project',
            `${task.uid},Renamed,${theirs.uid}`,
        ]);
        await expectNotMoved();
        expect(task.name).toBe('Renamed');
    });

    it('keeps the task in place when the import creates the project', async () => {
        await importCsv(collabAgent, [
            'UID,Name,Project',
            `${task.uid},Renamed,Brand new project`,
        ]);
        await expectNotMoved();
        expect(task.name).toBe('Renamed');
    });

    describe('a step left behind when an import moves its parent', () => {
        let priv, above;

        beforeEach(async () => {
            priv = await Project.create({ user_id: owner.id, name: 'Private' });
            above = await Task.create({
                user_id: owner.id,
                name: 'Above',
                project_id: shared.id,
            });
        });

        // Not through the API, and without touching updated_at, so an undo
        // does not take the task for one edited since the import.
        const nestUnderAbove = () =>
            Task.update(
                { parent_task_id: above.id },
                { where: { id: task.id }, hooks: false, silent: true }
            );

        // The collaborator's step under the task, open to an outsider only
        // through the task above it.
        const addSharedStep = async () => {
            const step = await Task.create({
                user_id: collab.id,
                name: 'Step',
                project_id: shared.id,
                parent_task_id: task.id,
            });
            const outsider = await createTestUser({
                email: `pp_outsider_${Date.now()}_${Math.random()}@test.com`,
            });
            const res = await ownerAgent.post('/api/shares').send({
                resource_type: 'task',
                resource_uid: above.uid,
                target_user_email: outsider.email,
                access_level: 'rw',
            });
            expect(res.status).toBe(204);
            await acceptAllInvitations(await login(outsider));
            expect(await getAccess(outsider.id, 'task', step.uid)).toBe('rw');
            return { step, outsider };
        };

        const expectClosed = async ({ step, outsider }) => {
            await step.reload();
            expect(step.parent_task_id).toBeNull();
            expect(await getAccess(outsider.id, 'task', step.uid)).toBe('none');
        };

        it('loses what the share above the parent gave', async () => {
            await nestUnderAbove();
            const left = await addSharedStep();
            await importCsv(ownerAgent, [
                'UID,Name,Project',
                `${task.uid},Owned,${priv.uid}`,
            ]);
            await expectClosed(left);
        });

        it('loses it as well when undoing the import moves the parent', async () => {
            await task.update({ project_id: priv.id });
            const job = await importCsv(ownerAgent, [
                'UID,Name,Project',
                `${task.uid},Owned,${shared.uid}`,
            ]);
            await nestUnderAbove();
            const left = await addSharedStep();
            await ownerAgent.post(`/api/imports/${job.uid}/undo`).expect(200);
            await task.reload();
            expect(task.project_id).toBe(priv.id);
            await expectClosed(left);
        });
    });

    describe('a subtask moved to another project', () => {
        let priv, child;

        beforeEach(async () => {
            priv = await Project.create({ user_id: owner.id, name: 'Private' });
            child = await Task.create({
                user_id: owner.id,
                name: 'Child',
                status: 0,
                project_id: shared.id,
                parent_task_id: task.id,
            });
        });

        const expectDetached = async () => {
            await child.reload();
            expect(child.project_id).toBe(priv.id);
            expect(child.parent_task_id).toBeNull();
        };

        it('leaves its parent through a CalDAV PUT', async () => {
            const res = await putIntoCalendar(owner, priv, child);
            expect(res.status).toBe(204);
            await expectDetached();
        });

        it('leaves its parent through an import', async () => {
            await importCsv(ownerAgent, [
                'UID,Name,Project',
                `${child.uid},Child,${priv.uid}`,
            ]);
            await expectDetached();
        });

        it('stays under a parent the same import moves with it', async () => {
            await importCsv(ownerAgent, [
                'UID,Name,Project',
                `${task.uid},Owned,${priv.uid}`,
                `${child.uid},Child,${priv.uid}`,
            ]);
            await child.reload();
            expect(child.project_id).toBe(priv.id);
            expect(child.parent_task_id).toBe(task.id);
        });

        it('is left out of the PATCH response and MCP get_task for someone who cannot open it', async () => {
            // State an earlier version left behind.
            await Task.update(
                { project_id: priv.id },
                { where: { id: child.id }, hooks: false }
            );

            const patch = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ name: 'Edited' });
            expect(patch.status).toBe(200);
            expect(patch.body.subtasks).toEqual([]);

            const seen = await callMcp(collab, 'get_task', { id: task.uid });
            expect(seen.text).toContain(task.uid);
            expect(seen.text).not.toContain(child.uid);
            const own = await callMcp(owner, 'get_task', { id: task.uid });
            expect(own.text).toContain(child.uid);
        });

        it('is left out of the Everyone timeline and a group board for someone who cannot open it', async () => {
            const self = await peopleService.createSelfPerson(collab);
            const own = await Task.create({
                user_id: collab.id,
                name: 'Own',
                status: 0,
                project_id: theirs.id,
                assigned_to: self.uid,
                due_date: new Date(),
            });
            const step = await Task.create({
                user_id: collab.id,
                name: 'Step',
                status: 0,
                project_id: theirs.id,
                parent_task_id: own.id,
            });
            // State an earlier version left behind.
            await Task.update(
                { project_id: priv.id, parent_task_id: own.id },
                { where: { id: child.id }, hooks: false }
            );
            const subtaskUids = (tasks) => {
                const shown = tasks.find((t) => t.uid === own.uid);
                return shown.subtasks.map((s) => s.uid);
            };

            const timeline = await getEveryoneTimeline(collab, 'UTC');
            const inLanes = timeline.lanes.flatMap((lane) => lane.tasks);
            expect(subtaskUids(inLanes)).toEqual([step.uid]);

            const board = await getGroupBoard(collab.id, [collab.id], 'UTC');
            const dueToday = board.columns.flatMap((column) => column.today);
            expect(subtaskUids(dueToday)).toEqual([step.uid]);
        });
    });

    it('takes back a row a goal gave out over someone else’s task when the goal share ends', async () => {
        const goal = await Goal.create({ user_id: owner.id, title: 'Goal' });
        const third = await createTestUser({
            email: `pp_third_${Date.now()}@test.com`,
        });
        const foreign = await Task.create({
            user_id: third.id,
            name: 'Foreign',
            status: 0,
            goal_id: goal.id,
        });
        await share('goal', goal.uid);
        const rows = () =>
            Permission.count({
                where: { user_id: collab.id, resource_uid: foreign.uid },
            });
        expect(await rows()).toBe(0);
        // A row an earlier version wrote.
        await Permission.create({
            user_id: collab.id,
            resource_type: 'task',
            resource_uid: foreign.uid,
            access_level: 'rw',
            propagation: 'inherited',
            granted_by_user_id: owner.id,
            status: 'accepted',
        });

        const res = await ownerAgent.delete('/api/shares').send({
            resource_type: 'goal',
            resource_uid: goal.uid,
            target_user_id: collab.id,
        });
        expect(res.status).toBe(204);
        expect(await rows()).toBe(0);
    });

    it('answers for tasks of two users that are each other’s parent', async () => {
        // A loop older data can hold; no path creates one any more.
        const first = await Task.create({
            user_id: owner.id,
            name: 'First',
            status: 0,
        });
        const second = await Task.create({
            user_id: collab.id,
            name: 'Second',
            status: 0,
            parent_task_id: first.id,
        });
        await Task.update(
            { parent_task_id: second.id },
            { where: { id: first.id }, hooks: false }
        );

        expect(await getAccess(collab.id, 'task', first.uid)).toBe('none');
        expect(await getAccess(owner.id, 'task', second.uid)).toBe('none');
    });
});
