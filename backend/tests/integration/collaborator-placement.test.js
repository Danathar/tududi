const request = require('supertest');
const app = require('../../app');
const { Area, Permission, Project, Task, sequelize } = require('../../models');
const migration = require('../../migrations/20261227100000-drop-foreign-goal-share-rows');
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

const share = (agent, type, uid, email, level = 'rw') =>
    agent.post('/api/shares').send({
        resource_type: type,
        resource_uid: uid,
        target_user_email: email,
        access_level: level,
    });

const revoke = (agent, type, uid, userId) =>
    agent.delete('/api/shares').send({
        resource_type: type,
        resource_uid: uid,
        target_user_id: userId,
    });

describe('Where a collaborator may file the owner’s items', () => {
    let owner, collab, outsider, ownerAgent, collabAgent, outsiderAgent;

    beforeEach(async () => {
        const stamp = Date.now();
        owner = await createTestUser({ email: `pl_owner_${stamp}@test.com` });
        collab = await createTestUser({ email: `pl_collab_${stamp}@test.com` });
        outsider = await createTestUser({
            email: `pl_outsider_${stamp}@test.com`,
        });
        ownerAgent = await login(owner);
        collabAgent = await login(collab);
        outsiderAgent = await login(outsider);
    });

    // The migration's backup tables have no model, so nothing else clears
    // them. Dropped here, no other test meets rows from an earlier one.
    afterEach(async () => {
        const queryInterface = sequelize.getQueryInterface();
        await queryInterface.dropTable('migration_backup_goal_share_rows');
        await queryInterface.dropTable('migration_backup_detached_subtasks');
    });

    describe('parent tasks', () => {
        let task, own;

        beforeEach(async () => {
            task = (await ownerAgent.post('/api/task').send({ name: 'T' }))
                .body;
            own = (await collabAgent.post('/api/task').send({ name: 'Mine' }))
                .body;
            await share(ownerAgent, 'task', task.uid, collab.email);
            await acceptAllInvitations(collabAgent);
        });

        it('refuses moving the owner’s task under a task of the collaborator', async () => {
            const res = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: own.id });
            expect(res.status).toBe(403);
            const stored = await Task.findByPk(task.id);
            expect(stored.parent_task_id).toBeNull();
        });

        it('gives nothing through a parent the task’s owner cannot open', async () => {
            // State an earlier version allowed.
            await Task.update(
                { parent_task_id: own.id },
                { where: { id: task.id }, hooks: false }
            );
            await revoke(ownerAgent, 'task', task.uid, collab.id);

            expect(
                (await collabAgent.get(`/api/task/${task.uid}`)).status
            ).toBe(403);
            expect(
                (
                    await collabAgent
                        .patch(`/api/task/${task.uid}`)
                        .send({ name: 'changed' })
                ).status
            ).toBe(403);
        });

        it('still opens a subtask the collaborator added to the shared task', async () => {
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ subtasks: [{ name: 'Step', isNew: true }] });
            const step = await Task.findOne({
                where: { parent_task_id: task.id },
            });
            expect(step.user_id).toBe(collab.id);

            expect((await ownerAgent.get(`/api/task/${step.uid}`)).status).toBe(
                200
            );
        });
    });

    describe('projects', () => {
        let shared, theirs, task;

        beforeEach(async () => {
            shared = (await ownerAgent.post('/api/project').send({ name: 'S' }))
                .body;
            theirs = (
                await collabAgent.post('/api/project').send({ name: 'Mine' })
            ).body;
            task = (
                await ownerAgent
                    .post('/api/task')
                    .send({ name: 'T', project_id: shared.id })
            ).body;
            await share(ownerAgent, 'project', shared.uid, collab.email);
            await acceptAllInvitations(collabAgent);
        });

        it('refuses moving the owner’s task into a project of the collaborator', async () => {
            const res = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ project_id: theirs.id });
            expect(res.status).toBe(403);
            expect((await Task.findByPk(task.id)).project_id).toBe(shared.id);
        });

        it('lets the collaborator edit the task in place', async () => {
            const res = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ name: 'renamed', project_id: shared.id });
            expect(res.status).toBe(200);
        });
    });

    describe('goals', () => {
        let shared, task, note, goal;

        beforeEach(async () => {
            shared = (await ownerAgent.post('/api/project').send({ name: 'S' }))
                .body;
            task = (
                await ownerAgent
                    .post('/api/task')
                    .send({ name: 'T', project_id: shared.id })
            ).body;
            note = (
                await ownerAgent.post('/api/note').send({
                    title: 'N',
                    content: 'body',
                    project_uid: shared.uid,
                })
            ).body;
            goal = (
                await collabAgent
                    .post('/api/goals')
                    .send({ title: 'Mine', horizon: 'season' })
            ).body.goal;
            await share(ownerAgent, 'project', shared.uid, collab.email);
            await acceptAllInvitations(collabAgent);
        });

        it('refuses filing the owner’s task under the collaborator’s goal', async () => {
            const res = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ goal_id: goal.id });
            expect(res.status).toBe(403);
        });

        it('refuses changing the goal of the owner’s project', async () => {
            const res = await collabAgent
                .patch(`/api/project/${shared.uid}`)
                .send({ goal_id: goal.id });
            expect(res.status).toBe(403);
            expect((await Project.findByPk(shared.id)).goal_id).toBeNull();
        });

        it('keeps links from earlier versions from sharing the owner’s work', async () => {
            await Task.update(
                { goal_id: goal.id },
                { where: { id: task.id }, hooks: false }
            );
            await Project.update(
                { goal_id: goal.id },
                { where: { id: shared.id }, hooks: false }
            );

            await share(collabAgent, 'goal', goal.uid, outsider.email);
            await acceptAllInvitations(outsiderAgent);
            // The owner saves the project form, which sends both containers.
            await ownerAgent
                .patch(`/api/project/${shared.uid}`)
                .send({ description: 'new', area_id: null, goal_id: goal.id });

            expect(
                (await outsiderAgent.get(`/api/task/${task.uid}`)).status
            ).toBe(403);
            expect(
                (await outsiderAgent.get(`/api/project/${shared.uid}`)).status
            ).toBe(403);
            expect(
                (await outsiderAgent.get(`/api/note/${note.uid}`)).status
            ).toBe(403);
        });

        it('clears rows a goal gave out over someone else’s items', async () => {
            const goalShare = await collabAgent.post('/api/shares').send({
                resource_type: 'goal',
                resource_uid: goal.uid,
                target_user_email: outsider.email,
                access_level: 'rw',
            });
            expect(goalShare.status).toBe(204);
            const [action] = await sequelize.query(
                `SELECT id FROM actions WHERE resource_type = 'goal'
                  AND resource_uid = :uid ORDER BY id DESC LIMIT 1`,
                {
                    replacements: { uid: goal.uid },
                    type: sequelize.QueryTypes.SELECT,
                }
            );
            // Rows an earlier version wrote for the owner's items.
            for (const [type, uid] of [
                ['project', shared.uid],
                ['task', task.uid],
                ['note', note.uid],
            ]) {
                await Permission.create({
                    user_id: outsider.id,
                    resource_type: type,
                    resource_uid: uid,
                    access_level: 'rw',
                    propagation: 'inherited',
                    granted_by_user_id: collab.id,
                    source_action_id: action.id,
                    status: 'accepted',
                });
            }
            const ownTask = (
                await collabAgent
                    .post('/api/task')
                    .send({ name: 'Theirs', goal_id: goal.id })
            ).body;
            await Permission.create({
                user_id: outsider.id,
                resource_type: 'task',
                resource_uid: ownTask.uid,
                access_level: 'rw',
                propagation: 'inherited',
                granted_by_user_id: collab.id,
                source_action_id: action.id,
                status: 'accepted',
            });

            await migration.up(sequelize.getQueryInterface());

            const left = await Permission.findAll({
                where: { user_id: outsider.id },
                attributes: ['resource_uid'],
                raw: true,
            });
            expect(left.map((p) => p.resource_uid).sort()).toEqual(
                [goal.uid, ownTask.uid].sort()
            );
        });
    });

    // Fork only: a goal grant shares one row per user and item with every
    // other share, so the clean-up must hand back what the goal took over.
    describe('clean-up of rows a goal grant took over', () => {
        let goal;

        beforeEach(async () => {
            goal = (
                await collabAgent
                    .post('/api/goals')
                    .send({ title: 'Mine', horizon: 'season' })
            ).body.goal;
            await share(collabAgent, 'goal', goal.uid, outsider.email);
            await acceptAllInvitations(outsiderAgent);
        });

        // What an earlier version left when the goal's grant reached the row.
        const takeOver = async (uid) => {
            const [action] = await sequelize.query(
                `SELECT id FROM actions WHERE resource_type = 'goal'
                  AND resource_uid = :uid ORDER BY id DESC LIMIT 1`,
                {
                    replacements: { uid: goal.uid },
                    type: sequelize.QueryTypes.SELECT,
                }
            );
            const [count] = await Permission.update(
                {
                    propagation: 'inherited',
                    access_level: 'rw',
                    granted_by_user_id: collab.id,
                    source_action_id: action.id,
                },
                { where: { user_id: outsider.id, resource_uid: uid } }
            );
            expect(count).toBe(1);
        };

        const rowFor = (uid) =>
            Permission.findOne({
                where: { user_id: outsider.id, resource_uid: uid },
                raw: true,
            });

        it('gives a project its owner shared directly back to that share', async () => {
            const project = (
                await ownerAgent.post('/api/project').send({ name: 'S' })
            ).body;
            await share(
                ownerAgent,
                'project',
                project.uid,
                outsider.email,
                'ro'
            );
            await acceptAllInvitations(outsiderAgent);
            await takeOver(project.uid);

            await migration.up(sequelize.getQueryInterface());

            expect(await rowFor(project.uid)).toMatchObject({
                propagation: 'direct',
                access_level: 'ro',
                granted_by_user_id: owner.id,
                status: 'accepted',
            });
        });

        it('gives a project in a shared area back to the area share', async () => {
            const area = await Area.create({ name: 'A', user_id: owner.id });
            const project = await Project.create({
                name: 'S',
                user_id: owner.id,
                area_id: area.id,
            });
            await share(ownerAgent, 'area', area.uid, outsider.email, 'ro');
            await acceptAllInvitations(outsiderAgent);
            await takeOver(project.uid);

            await migration.up(sequelize.getQueryInterface());

            const areaRow = await rowFor(area.uid);
            expect(await rowFor(project.uid)).toMatchObject({
                propagation: 'inherited',
                access_level: 'ro',
                source_action_id: areaRow.source_action_id,
            });
        });

        it('gives a subtask back to the share of the task above it', async () => {
            const parent = await Task.create({
                name: 'Parent',
                user_id: owner.id,
            });
            const child = await Task.create({
                name: 'Child',
                user_id: owner.id,
                parent_task_id: parent.id,
            });
            await share(ownerAgent, 'task', parent.uid, outsider.email, 'ro');
            await acceptAllInvitations(outsiderAgent);
            await takeOver(child.uid);

            await migration.up(sequelize.getQueryInterface());

            const parentRow = await rowFor(parent.uid);
            expect(await rowFor(child.uid)).toMatchObject({
                propagation: 'inherited',
                access_level: 'ro',
                source_action_id: parentRow.source_action_id,
            });
        });

        it('drops the row when the owner has taken the share back', async () => {
            const project = (
                await ownerAgent.post('/api/project').send({ name: 'S' })
            ).body;
            await share(ownerAgent, 'project', project.uid, outsider.email);
            await acceptAllInvitations(outsiderAgent);
            const row = await rowFor(project.uid);
            await revoke(ownerAgent, 'project', project.uid, outsider.id);
            // The goal's grant wrote it again afterwards.
            delete row.id;
            await Permission.create(row);
            await takeOver(project.uid);

            await migration.up(sequelize.getQueryInterface());

            expect(await rowFor(project.uid)).toBeNull();
        });
    });

    // Fork only: the clean-up saves what it changes, and down restores it.
    describe('undoing the clean-up', () => {
        const queryInterface = () => sequelize.getQueryInterface();
        let goal, action, direct, foreign, home, away, parent, child;

        const rowFor = (uid) =>
            Permission.findOne({
                where: { user_id: outsider.id, resource_uid: uid },
                raw: true,
            });

        beforeEach(async () => {
            goal = (
                await collabAgent
                    .post('/api/goals')
                    .send({ title: 'Mine', horizon: 'season' })
            ).body.goal;
            await share(collabAgent, 'goal', goal.uid, outsider.email);
            const make = (name) => Project.create({ name, user_id: owner.id });
            direct = await make('Shared directly');
            foreign = await make('Only through the goal');
            home = await make('Home');
            away = await make('Away');
            await share(
                ownerAgent,
                'project',
                direct.uid,
                outsider.email,
                'ro'
            );
            await acceptAllInvitations(outsiderAgent);
            [action] = await sequelize.query(
                `SELECT id FROM actions WHERE resource_type = 'goal'
                  AND resource_uid = :uid ORDER BY id DESC LIMIT 1`,
                {
                    replacements: { uid: goal.uid },
                    type: sequelize.QueryTypes.SELECT,
                }
            );
            const fromGoal = {
                access_level: 'rw',
                propagation: 'inherited',
                granted_by_user_id: collab.id,
                source_action_id: action.id,
            };
            await Permission.update(fromGoal, {
                where: { user_id: outsider.id, resource_uid: direct.uid },
            });
            await Permission.create({
                ...fromGoal,
                user_id: outsider.id,
                resource_type: 'project',
                resource_uid: foreign.uid,
                status: 'accepted',
            });
            parent = await Task.create({
                name: 'Parent',
                user_id: owner.id,
                project_id: home.id,
            });
            child = await Task.create({
                name: 'Child',
                user_id: owner.id,
                project_id: away.id,
                parent_task_id: parent.id,
            });
        });

        it('puts back every row and link, also after up ran twice', async () => {
            const directBefore = await rowFor(direct.uid);
            const foreignBefore = await rowFor(foreign.uid);

            await migration.up(queryInterface());
            expect((await rowFor(direct.uid)).propagation).toBe('direct');
            expect(await rowFor(foreign.uid)).toBeNull();
            await child.reload();
            expect(child.parent_task_id).toBeNull();
            await migration.up(queryInterface());

            await migration.down(queryInterface());

            expect(await rowFor(direct.uid)).toEqual(directBefore);
            expect(await rowFor(foreign.uid)).toEqual(foreignBefore);
            await child.reload();
            expect(child.parent_task_id).toBe(parent.id);
            const tables = await queryInterface().showAllTables();
            const left = tables.filter((t) => t.startsWith('migration_'));
            expect(left).toEqual([]);
        });

        it('leaves what changed since alone', async () => {
            await migration.up(queryInterface());
            const other = await Task.create({
                name: 'Other parent',
                user_id: owner.id,
                project_id: away.id,
            });
            await child.update({ parent_task_id: other.id });
            await share(ownerAgent, 'project', direct.uid, outsider.email);
            // Shared and taken back: no row, as the clean-up left it.
            await share(ownerAgent, 'project', foreign.uid, outsider.email);
            await revoke(ownerAgent, 'project', foreign.uid, outsider.id);
            const changed = await rowFor(direct.uid);

            await migration.down(queryInterface());

            await child.reload();
            expect(child.parent_task_id).toBe(other.id);
            expect(await rowFor(direct.uid)).toEqual(changed);
            expect(await rowFor(foreign.uid)).toBeNull();
        });

        it('gives no access back once the goal is no longer shared', async () => {
            await migration.up(queryInterface());
            await revoke(collabAgent, 'goal', goal.uid, outsider.id);

            await migration.down(queryInterface());

            expect((await rowFor(direct.uid)).propagation).toBe('direct');
            expect(await rowFor(foreign.uid)).toBeNull();
        });

        it('does not nest a task under its own subtask', async () => {
            await migration.up(queryInterface());
            await parent.update({ parent_task_id: child.id });

            await migration.down(queryInterface());

            await child.reload();
            expect(child.parent_task_id).toBeNull();
        });

        it('does nothing where up never ran', async () => {
            await migration.down(queryInterface());

            await child.reload();
            expect(child.parent_task_id).toBe(parent.id);
        });
    });

    // Fork only: these write paths file tasks too.
    describe('CalDAV and spreadsheet imports', () => {
        let shared, theirs, task;

        beforeEach(async () => {
            process.env.CALDAV_PROJECTS_AS_CALENDARS = 'true';
            shared = (await ownerAgent.post('/api/project').send({ name: 'S' }))
                .body;
            theirs = (
                await collabAgent.post('/api/project').send({ name: 'Mine' })
            ).body;
            task = await Task.create({
                name: 'T',
                user_id: owner.id,
                project_id: shared.id,
            });
            await share(ownerAgent, 'project', shared.uid, collab.email);
            await acceptAllInvitations(collabAgent);
        });

        afterEach(() => {
            delete process.env.CALDAV_PROJECTS_AS_CALENDARS;
        });

        it('refuses a CalDAV PUT of the owner’s task into the collaborator’s project', async () => {
            const auth =
                'Basic ' +
                Buffer.from(`${collab.email}:password123`).toString('base64');
            const res = await request(app)
                .put(
                    `/caldav/${encodeURIComponent(collab.email)}/projects/${encodeURIComponent(theirs.uid)}/${task.uid}.ics`
                )
                .set('Authorization', auth)
                .set('Content-Type', 'text/calendar')
                .send(
                    [
                        'BEGIN:VCALENDAR',
                        'VERSION:2.0',
                        'PRODID:-//Test//EN',
                        'BEGIN:VTODO',
                        `UID:${task.uid}`,
                        'SUMMARY:T',
                        'STATUS:NEEDS-ACTION',
                        'END:VTODO',
                        'END:VCALENDAR',
                    ].join('\r\n')
                );
            expect(res.status).toBe(403);
            await task.reload();
            expect(task.project_id).toBe(shared.id);
        });

        it.each([
            ['an existing project', () => theirs.uid],
            ['a project the import creates', () => 'Brand new'],
        ])(
            'an import keeps the owner’s task out of %s of the collaborator',
            async (_, target) => {
                const csv = `UID,Name,Project\n${task.uid},Renamed,${target()}`;
                const upload = await collabAgent
                    .post('/api/imports')
                    .attach('file', Buffer.from(csv, 'utf8'), 'move.csv');
                expect(upload.status).toBe(201);
                const [sheet] = upload.body.sheets;
                const commit = await collabAgent
                    .post(`/api/imports/${upload.body.uid}/commit`)
                    .send({
                        sheet: 0,
                        header_row: sheet.header_row,
                        mapping: sheet.suggested_mapping,
                        target: { mode: 'column' },
                        hierarchy: 'auto',
                        date_order: 'auto',
                    });
                expect(commit.status).toBe(200);
                await task.reload();
                expect(task.name).toBe('Renamed');
                expect(task.project_id).toBe(shared.id);
            }
        );
    });

    describe('subtasks moved to another project', () => {
        let shared, privateProject, parent, child;

        beforeEach(async () => {
            shared = (await ownerAgent.post('/api/project').send({ name: 'S' }))
                .body;
            privateProject = (
                await ownerAgent.post('/api/project').send({ name: 'P' })
            ).body;
            parent = (
                await ownerAgent
                    .post('/api/task')
                    .send({ name: 'Parent', project_uid: shared.uid })
            ).body;
            child = (
                await ownerAgent.post('/api/task').send({
                    name: 'Child',
                    project_uid: shared.uid,
                    parent_task_id: parent.id,
                })
            ).body;
            await share(ownerAgent, 'project', shared.uid, collab.email, 'ro');
            await acceptAllInvitations(collabAgent);
        });

        const childUidsSeenBy = async (agent) => {
            const detail = await agent.get(`/api/task/${parent.uid}`);
            const list = await agent.get(`/api/task/${parent.uid}/subtasks`);
            return {
                detail: (detail.body.subtasks || []).map((s) => s.uid),
                list: (list.body || []).map((s) => s.uid),
            };
        };

        it('takes the subtask out from under its parent', async () => {
            const res = await ownerAgent
                .patch(`/api/task/${child.uid}`)
                .send({ project_uid: privateProject.uid });
            expect(res.status).toBe(200);
            const stored = await Task.findByPk(child.id);
            expect(stored.parent_task_id).toBeNull();
            expect(stored.project_id).toBe(privateProject.id);

            expect(await childUidsSeenBy(collabAgent)).toEqual({
                detail: [],
                list: [],
            });
        });

        it('hides a subtask an earlier version left under the parent, then detaches it', async () => {
            // Move it, then put back the parent an earlier version kept.
            await ownerAgent
                .patch(`/api/task/${child.uid}`)
                .send({ project_uid: privateProject.uid });
            await Task.update(
                { parent_task_id: parent.id },
                { where: { id: child.id }, hooks: false }
            );
            expect(
                (await collabAgent.get(`/api/task/${child.uid}`)).status
            ).toBe(403);
            expect(await childUidsSeenBy(collabAgent)).toEqual({
                detail: [],
                list: [],
            });
            expect(await childUidsSeenBy(ownerAgent)).toEqual({
                detail: [child.uid],
                list: [child.uid],
            });

            await migration.up(sequelize.getQueryInterface());

            const stored = await Task.findByPk(child.id);
            expect(stored.parent_task_id).toBeNull();
            expect(stored.project_id).toBe(privateProject.id);
        });
    });
});
