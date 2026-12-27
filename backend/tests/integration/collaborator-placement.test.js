const request = require('supertest');
const app = require('../../app');
const {
    Area,
    Goal,
    Permission,
    Project,
    Task,
    sequelize,
} = require('../../models');
const { createApiToken } = require('../../modules/users/apiTokenService');
const {
    syncProjectSharesFromContainer,
} = require('../../services/containerShareSync');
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

const callMcpTool = async (user, name, args) => {
    const { rawToken } = await createApiToken({
        userId: user.id,
        name: 'Placement token',
        expiresAt: null,
    });
    const res = await request(app)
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
    expect(res.status).toBe(200);
    return res;
};

// Needs CALDAV_PROJECTS_AS_CALENDARS.
const putIntoProject = (user, project, task) =>
    request(app)
        .put(
            `/caldav/${encodeURIComponent(user.email)}/projects/${encodeURIComponent(project.uid)}/${task.uid}.ics`
        )
        .set(
            'Authorization',
            'Basic ' +
                Buffer.from(`${user.email}:password123`).toString('base64')
        )
        .set('Content-Type', 'text/calendar')
        .send(
            [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'PRODID:-//Test//EN',
                'BEGIN:VTODO',
                `UID:${task.uid}`,
                `SUMMARY:${task.name}`,
                'STATUS:NEEDS-ACTION',
                'END:VTODO',
                'END:VCALENDAR',
            ].join('\r\n')
        );

const importCsv = async (agent, csv) => {
    const upload = await agent
        .post('/api/imports')
        .attach('file', Buffer.from(csv, 'utf8'), 'move.csv');
    expect(upload.status).toBe(201);
    const [sheet] = upload.body.sheets;
    const commit = await agent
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
};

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

        it('lets the collaborator move it to another project of the owner', async () => {
            const other = (
                await ownerAgent.post('/api/project').send({ name: 'S2' })
            ).body;
            await share(ownerAgent, 'project', other.uid, collab.email);
            await acceptAllInvitations(collabAgent);

            const res = await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ project_id: other.id });
            expect(res.status).toBe(200);
            expect((await Task.findByPk(task.id)).project_id).toBe(other.id);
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
            const res = await putIntoProject(collab, theirs, task);
            expect(res.status).toBe(403);
            await task.reload();
            expect(task.project_id).toBe(shared.id);
        });

        it('a CalDAV PUT that takes a subtask from its parent drops what the parent’s share gave', async () => {
            const parent = await Task.create({
                name: 'Parent',
                user_id: owner.id,
            });
            const child = await Task.create({
                name: 'Child',
                user_id: owner.id,
                parent_task_id: parent.id,
            });
            await share(ownerAgent, 'task', parent.uid, collab.email);
            await acceptAllInvitations(collabAgent);
            const target = await Project.create({
                name: 'Private',
                user_id: owner.id,
            });
            const childRows = () =>
                Permission.count({
                    where: { user_id: collab.id, resource_uid: child.uid },
                });
            expect(await childRows()).toBe(1);

            const res = await putIntoProject(owner, target, child);
            expect(res.status).toBe(204);

            await child.reload();
            expect(child.project_id).toBe(target.id);
            expect(child.parent_task_id).toBeNull();
            expect(await childRows()).toBe(0);
        });

        it('an import may file the owner’s task under a parent it creates in the shared project', async () => {
            await importCsv(
                collabAgent,
                `UID,Name,Project,Parent\n,New parent,${shared.uid},\n${task.uid},T,${shared.uid},New parent`
            );
            const parent = await Task.findOne({
                where: { name: 'New parent', user_id: collab.id },
            });
            expect(parent.project_id).toBe(shared.id);
            await task.reload();
            expect(task.parent_task_id).toBe(parent.id);
        });

        it.each([
            ['an existing project', () => theirs.uid],
            ['a project the import creates', () => 'Brand new'],
        ])(
            'an import keeps the owner’s task out of %s of the collaborator',
            async (_, target) => {
                await importCsv(
                    collabAgent,
                    `UID,Name,Project\n${task.uid},Renamed,${target()}`
                );
                await task.reload();
                expect(task.name).toBe('Renamed');
                expect(task.project_id).toBe(shared.id);
            }
        );
    });

    // Fork only: moving a parent of your own must not carry off what someone
    // else filed under it.
    describe('the owner’s subtask under a parent of the collaborator', () => {
        let shared, theirs, parent, task, step;

        beforeEach(async () => {
            process.env.CALDAV_PROJECTS_AS_CALENDARS = 'true';
            shared = await Project.create({ name: 'S', user_id: owner.id });
            theirs = await Project.create({ name: 'Mine', user_id: collab.id });
            await share(ownerAgent, 'project', shared.uid, collab.email);
            await acceptAllInvitations(collabAgent);
            parent = await Task.create({
                name: 'P',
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
                name: 'T',
                user_id: owner.id,
                project_id: shared.id,
            });
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: parent.id })
                .expect(200);
        });

        afterEach(() => {
            delete process.env.CALDAV_PROJECTS_AS_CALENDARS;
        });

        const moves = [
            [
                'PATCH',
                async (target) => {
                    const res = await collabAgent
                        .patch(`/api/task/${parent.uid}`)
                        .send({ project_id: target.id });
                    expect(res.status).toBe(200);
                },
            ],
            [
                'MCP',
                async (target) => {
                    const res = await callMcpTool(collab, 'update_task', {
                        id: parent.uid,
                        project_uid: target.uid,
                    });
                    expect(res.text).not.toContain('"isError":true');
                },
            ],
            [
                'CalDAV',
                async (target) => {
                    const res = await putIntoProject(collab, target, parent);
                    expect(res.status).toBe(204);
                },
            ],
            [
                'an import',
                (target) =>
                    importCsv(
                        collabAgent,
                        `UID,Name,Project\n${parent.uid},P,${target.uid}`
                    ),
            ],
        ];

        it.each(moves)(
            'stays with its owner when %s moves the parent to a private project',
            async (_, move) => {
                await share(collabAgent, 'task', parent.uid, outsider.email);
                await acceptAllInvitations(outsiderAgent);
                expect(
                    (await outsiderAgent.get(`/api/task/${task.uid}`)).status
                ).toBe(200);

                await move(theirs);

                await parent.reload();
                await task.reload();
                await step.reload();
                expect(parent.project_id).toBe(theirs.id);
                expect(task.project_id).toBe(shared.id);
                expect(task.parent_task_id).toBeNull();
                expect(step.project_id).toBe(theirs.id);
                expect(step.parent_task_id).toBe(parent.id);
                // The parent's own share no longer covers it.
                expect(
                    (await outsiderAgent.get(`/api/task/${task.uid}`)).status
                ).toBe(403);

                await revoke(ownerAgent, 'project', shared.uid, collab.id);
                expect(
                    (await collabAgent.get(`/api/task/${task.uid}`)).status
                ).toBe(403);
            }
        );

        it.each(['goal', 'area'])(
            'stays under the parent when only the %s changes to one its owner cannot edit',
            async (type) => {
                const Model = type === 'goal' ? Goal : Area;
                const own = await Model.create({
                    [type === 'goal' ? 'title' : 'name']: 'Mine',
                    user_id: collab.id,
                });
                const field = `${type}_id`;

                await patchAsCollab(parent, { [field]: own.id });

                await task.reload();
                await step.reload();
                expect(task.parent_task_id).toBe(parent.id);
                expect(task.project_id).toBe(shared.id);
                expect(task[field]).toBeNull();
                expect(step[field]).toBe(own.id);
            }
        );

        const moveToPrivateProject = async () => {
            const hidden = await Project.create({
                name: 'Hidden',
                user_id: owner.id,
            });
            await Task.update(
                { project_id: hidden.id },
                { where: { id: task.id }, hooks: false }
            );
            return hidden;
        };

        const expectStillIn = async (project) => {
            await task.reload();
            expect(task.project_id).toBe(project.id);
            expect(task.parent_task_id).toBe(parent.id);
            expect(
                (await collabAgent.get(`/api/task/${task.uid}`)).status
            ).toBe(403);
        };

        it('stays in its owner’s private project when the parent’s goal changes', async () => {
            const hidden = await moveToPrivateProject();
            const own = await Goal.create({
                title: 'Mine',
                user_id: collab.id,
            });

            await patchAsCollab(parent, { goal_id: own.id });

            await expectStillIn(hidden);
        });

        it('stays in its owner’s private project when the parent’s area is cleared', async () => {
            const hidden = await moveToPrivateProject();
            const area = await Area.create({ name: 'A', user_id: owner.id });
            await Task.update(
                { area_id: area.id },
                { where: { id: parent.id }, hooks: false }
            );

            await patchAsCollab(parent, { area_id: null });

            await parent.reload();
            expect(parent.area_id).toBeNull();
            await expectStillIn(hidden);
        });

        it('stays in its owner’s private project when the parent moves where they can edit', async () => {
            const hidden = await moveToPrivateProject();
            const other = await Project.create({
                name: 'S2',
                user_id: owner.id,
            });
            await share(ownerAgent, 'project', other.uid, collab.email);
            await acceptAllInvitations(collabAgent);

            await moves[0][1](other);

            await parent.reload();
            expect(parent.project_id).toBe(other.id);
            await expectStillIn(hidden);
        });

        it('leaves the parent but stays in its own private project when the parent moves out of reach', async () => {
            const hidden = await moveToPrivateProject();

            await moves[0][1](theirs);

            await parent.reload();
            await task.reload();
            expect(parent.project_id).toBe(theirs.id);
            expect(task.project_id).toBe(hidden.id);
            expect(task.parent_task_id).toBeNull();
            expect(
                (await collabAgent.get(`/api/task/${task.uid}`)).status
            ).toBe(403);
        });

        it('moves along to a project its owner can edit', async () => {
            const other = await Project.create({
                name: 'S2',
                user_id: owner.id,
            });
            await share(ownerAgent, 'project', other.uid, collab.email);
            await acceptAllInvitations(collabAgent);

            await moves[0][1](other);

            await task.reload();
            expect(task.project_id).toBe(other.id);
            expect(task.parent_task_id).toBe(parent.id);
        });

        it('keeps the parent’s old project when it had none of its own', async () => {
            await Task.update(
                { project_id: null },
                { where: { id: task.id }, hooks: false }
            );

            await moves[0][1](theirs);

            await task.reload();
            expect(task.project_id).toBe(shared.id);
            expect(task.parent_task_id).toBeNull();
        });

        const patchAsCollab = async (item, body) => {
            const res = await collabAgent
                .patch(`/api/task/${item.uid}`)
                .send(body);
            expect(res.status).toBe(200);
        };

        const expectOnlyOwnerCanOpen = async () => {
            const url = `/api/task/${task.uid}`;
            expect((await collabAgent.get(url)).status).toBe(403);
            expect(
                (await collabAgent.patch(url).send({ name: 'Taken' })).status
            ).toBe(403);
            expect((await ownerAgent.get(url)).status).toBe(200);
        };

        // Clearing the parent's project clears the subtask's too, so from
        // here on the subtask's project is whatever the tasks above it have.
        const nestParentUnder = async (top) => {
            await patchAsCollab(parent, { project_id: null });
            await patchAsCollab(parent, { parent_task_id: top.id });
            await task.reload();
            expect(task.project_id).toBeNull();
            expect(task.parent_task_id).toBe(parent.id);
        };

        it('is not opened by nesting the parent under a task in a private project', async () => {
            const top = await Task.create({
                name: 'Q',
                user_id: collab.id,
                project_id: theirs.id,
            });
            await nestParentUnder(top);
            await parent.reload();
            expect(parent.project_id).toBeNull();

            await revoke(ownerAgent, 'project', shared.uid, collab.id);

            await expectOnlyOwnerCanOpen();
        });

        it('is not opened by moving the task above the parent to a private project', async () => {
            const top = await Task.create({ name: 'Q', user_id: collab.id });
            await nestParentUnder(top);
            await patchAsCollab(top, { project_id: theirs.id });
            await parent.reload();
            expect(parent.project_id).toBe(theirs.id);

            await revoke(ownerAgent, 'project', shared.uid, collab.id);

            await expectOnlyOwnerCanOpen();
        });

        it('closes with the shared project when a task above the parent is in it', async () => {
            const top = await Task.create({
                name: 'Q',
                user_id: collab.id,
                project_id: shared.id,
            });
            await nestParentUnder(top);
            expect(
                (await collabAgent.get(`/api/task/${task.uid}`)).status
            ).toBe(200);

            await revoke(ownerAgent, 'project', shared.uid, collab.id);

            await expectOnlyOwnerCanOpen();
        });

        it('is not left in a private project the parent was already in', async () => {
            await Task.update(
                { project_id: null },
                { where: { id: task.id }, hooks: false }
            );
            await Task.update(
                { project_id: theirs.id },
                { where: { id: parent.id }, hooks: false }
            );
            const next = await Project.create({
                name: 'Next',
                user_id: collab.id,
            });

            await moves[0][1](next);

            await task.reload();
            expect(task.project_id).toBeNull();
            expect(task.parent_task_id).toBeNull();
            await revoke(ownerAgent, 'project', shared.uid, collab.id);
            await expectOnlyOwnerCanOpen();
        });

        it('is left out of what PATCH, skip and MCP return when it sits where the collaborator cannot see', async () => {
            const hidden = await Project.create({
                name: 'Hidden',
                user_id: owner.id,
            });
            await Task.update(
                { project_id: hidden.id },
                { where: { id: task.id }, hooks: false }
            );

            const res = await collabAgent
                .patch(`/api/task/${parent.uid}`)
                .send({ name: 'Renamed' });
            expect(res.status).toBe(200);
            expect(res.body.subtasks.map((s) => s.uid)).toEqual([step.uid]);

            await Task.update(
                { recurrence_type: 'daily', due_date: new Date() },
                { where: { id: parent.id }, hooks: false }
            );
            const skipped = await collabAgent
                .post(`/api/task/${parent.uid}/skip-occurrence`)
                .expect(200);
            expect(skipped.body.subtasks.map((s) => s.uid)).toEqual([step.uid]);

            const read = await callMcpTool(collab, 'get_task', {
                id: parent.uid,
            });
            expect(read.text).toContain(step.uid);
            expect(read.text).not.toContain(task.uid);
        });

        it('MCP refuses to put a parent under its own subtask', async () => {
            const res = await callMcpTool(collab, 'update_task', {
                id: parent.uid,
                parent_task_id: step.id,
            });
            expect(res.text).toContain('"isError":true');
            await parent.reload();
            expect(parent.parent_task_id).toBeNull();
        });
    });

    // Fork only: the same for tasks filed straight into an area.
    describe('the owner’s subtask in a shared area', () => {
        let area, parent, task;

        beforeEach(async () => {
            area = await Area.create({ name: 'A', user_id: owner.id });
            await share(ownerAgent, 'area', area.uid, collab.email);
            await acceptAllInvitations(collabAgent);
            parent = await Task.create({
                name: 'P',
                user_id: collab.id,
                area_id: area.id,
            });
            task = await Task.create({
                name: 'T',
                user_id: owner.id,
                area_id: area.id,
            });
            await collabAgent
                .patch(`/api/task/${task.uid}`)
                .send({ parent_task_id: parent.id })
                .expect(200);
        });

        const statusFor = async (agent, item) =>
            (await agent.get(`/api/task/${item.uid}`)).status;

        it('closes to the parent’s owner once the area is no longer shared', async () => {
            expect(await statusFor(collabAgent, task)).toBe(200);

            await revoke(ownerAgent, 'area', area.uid, collab.id);

            expect(await statusFor(collabAgent, task)).toBe(403);
            expect(await statusFor(ownerAgent, task)).toBe(200);
        });

        it('is not opened by nesting the parent under a task in a private area', async () => {
            const theirs = await Area.create({
                name: 'Mine',
                user_id: collab.id,
            });
            const top = await Task.create({
                name: 'Q',
                user_id: collab.id,
                area_id: theirs.id,
            });
            const url = `/api/task/${parent.uid}`;
            await collabAgent.patch(url).send({ area_id: null }).expect(200);
            await collabAgent
                .patch(url)
                .send({ parent_task_id: top.id })
                .expect(200);
            await task.reload();
            expect(task.area_id).toBeNull();
            expect(task.parent_task_id).toBe(parent.id);

            await revoke(ownerAgent, 'area', area.uid, collab.id);

            expect(await statusFor(collabAgent, task)).toBe(403);
            expect(await statusFor(ownerAgent, task)).toBe(200);
        });

        it('stays open to the area’s members when someone outside the area added it', async () => {
            const own = await Task.create({
                name: 'Shared on its own',
                user_id: owner.id,
                area_id: area.id,
            });
            await share(ownerAgent, 'task', own.uid, outsider.email);
            await acceptAllInvitations(outsiderAgent);
            const added = await Task.create({
                name: 'Step',
                user_id: outsider.id,
                area_id: area.id,
                parent_task_id: own.id,
            });

            expect(await statusFor(collabAgent, added)).toBe(200);
            expect(await statusFor(ownerAgent, added)).toBe(200);
        });
    });

    describe('a project in a shared area', () => {
        it.each([
            ['of its owner', false],
            ['its owner can edit', true],
        ])('takes over the sharing of an area %s', async (_, foreign) => {
            const [areaOwner, areaAgent] = foreign
                ? [collab, collabAgent]
                : [owner, ownerAgent];
            const area = await Area.create({
                name: 'A',
                user_id: areaOwner.id,
            });
            if (foreign) {
                await share(areaAgent, 'area', area.uid, owner.email);
                await acceptAllInvitations(ownerAgent);
            }
            await share(areaAgent, 'area', area.uid, outsider.email, 'ro');
            await acceptAllInvitations(outsiderAgent);
            const project = await Project.create({
                name: 'S',
                user_id: owner.id,
                area_id: area.id,
            });

            await syncProjectSharesFromContainer(project.id);

            expect(
                await Permission.count({
                    where: {
                        user_id: outsider.id,
                        resource_type: 'project',
                        resource_uid: project.uid,
                    },
                })
            ).toBe(1);
        });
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

        it('leaves a hidden subtask out of the lists, project page and search', async () => {
            // Move it with the parent kept, as project_uid plus
            // parent_task_id does.
            await ownerAgent.patch(`/api/task/${child.uid}`).send({
                project_uid: privateProject.uid,
                parent_task_id: parent.id,
            });
            const moved = await Task.findByPk(child.id);
            expect(moved.parent_task_id).toBe(parent.id);
            expect(moved.project_id).toBe(privateProject.id);

            const seenBy = async (agent) => {
                const page = await agent.get(`/api/project/${shared.uid}`);
                const search = await agent.get(
                    '/api/search?q=Parent&filters=Task'
                );
                const tasks = await agent.get('/api/tasks');
                const board = await agent.get('/api/everyone');
                const boardParent = board.body.columns
                    .flatMap((column) => [
                        ...column.overdue,
                        ...column.today,
                        ...column.tomorrow,
                        ...column.upcoming,
                        ...column.no_date,
                    ])
                    .find((t) => t.uid === parent.uid);
                return {
                    tasks: tasks.body.tasks
                        .find((t) => t.uid === parent.uid)
                        .subtasks.map((s) => s.uid),
                    board: boardParent.subtasks.map((s) => s.uid),
                    page: page.body.Tasks.find(
                        (t) => t.uid === parent.uid
                    ).subtasks.map((s) => s.uid),
                    search: search.body.results
                        .find((t) => t.uid === parent.uid)
                        .subtasks.map((s) => s.uid),
                };
            };

            expect(await seenBy(collabAgent)).toEqual({
                tasks: [],
                board: [],
                page: [],
                search: [],
            });
            expect(await seenBy(ownerAgent)).toEqual({
                tasks: [child.uid],
                board: [child.uid],
                page: [child.uid],
                search: [child.uid],
            });
        });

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
