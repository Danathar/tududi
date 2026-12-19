'use strict';

// A CalDAV PUT of a VTODO and a spreadsheet import update row each re-implement,
// by hand, what PATCH /api/task/:uid does after it saves a task: clearing the
// example mark, the subtask cascade and task history. Each step was copied over
// separately (#810, #811, #816), and every upstream sync can add one more step
// to PATCH that these paths never learn.
//
// Like mcp-patch-parity.test.js, this suite makes the same edit to two
// identical tasks, one through PATCH and one through the other path, and
// requires the stored results to match. A step added to PATCH but not to
// CalDAV or the import shows up here as a named difference instead of as a bug
// report later.
//
// An import that moves a task under another parent, and the undo that moves
// it back, also take away the access a share of the old parent gave (#838),
// so the rows that give a collaborator access are compared too.

const request = require('supertest');
const app = require('../../../app');
const {
    Task,
    TaskEvent,
    ImportJob,
    Project,
    Permission,
    sequelize,
} = require('../../../models');
const {
    createTestUser,
    acceptAllInvitations,
} = require('../../helpers/testUtils');
const { createApiToken } = require('../../../modules/users/apiTokenService');
const peopleService = require('../../../modules/people/service');
const {
    STATUS_TUDUDI_TO_ICAL,
    tududiToIcalPriority,
} = require('../../../modules/caldav/icalendar/field-mappings');

// Columns a VTODO and an import row can both carry. Two dates match when they
// are less than a minute apart (or both empty), so the two requests running a
// few milliseconds apart do not count as a difference in completed_at.
const COMPARED_COLUMNS = [
    'name',
    'note',
    'status',
    'priority',
    'due_date',
    'completed_at',
    'example_of',
];

const DATE_TOLERANCE_MS = 60_000;

function comparable(value) {
    return value ?? null;
}

function sameValue(a, b) {
    if (a instanceof Date && b instanceof Date) {
        return Math.abs(a - b) < DATE_TOLERANCE_MS;
    }
    return JSON.stringify(a) === JSON.stringify(b);
}

function shown(value) {
    if (value instanceof Date) {
        return JSON.stringify(value.toISOString().slice(0, 16));
    }
    return JSON.stringify(value);
}

describe('CalDAV and import edits match PATCH /api/task/:uid', () => {
    let user, mate, apiToken;

    beforeEach(async () => {
        user = await createTestUser({
            email: `parity_${Date.now()}_${Math.random()}@example.com`,
            verified: true,
        });
        // The collaborator a share goes to, in the cases that share.
        mate = await createTestUser({
            email: `parity_mate_${Date.now()}_${Math.random()}@example.com`,
            verified: true,
        });
        ({ rawToken: apiToken } = await createApiToken({
            userId: user.id,
            name: 'Parity Token',
            expiresAt: null,
        }));
    });

    async function createTask(seed, subtaskStatus) {
        const task = await Task.create({
            user_id: user.id,
            name: 'Task',
            note: 'Original note',
            status: Task.STATUS.NOT_STARTED,
            ...seed,
        });
        if (subtaskStatus !== undefined) {
            await Task.create({
                user_id: user.id,
                name: 'Subtask',
                status: subtaskStatus,
                completed_at:
                    subtaskStatus === Task.STATUS.DONE ? new Date() : null,
                parent_task_id: task.id,
            });
        }
        return task;
    }

    // Everything an edit can leave behind: the row, its subtasks' statuses,
    // its history and the rows that give the collaborator access to it and
    // its subtasks.
    async function storedState(task) {
        const row = await Task.findByPk(task.id);
        const state = {};
        for (const column of COMPARED_COLUMNS) {
            state[column] = comparable(row[column]);
        }
        const subtasks = await Task.findAll({
            where: { parent_task_id: task.id },
            order: [['id', 'ASC']],
        });
        state.subtask_statuses = subtasks.map((subtask) => subtask.status);
        const events = await TaskEvent.findAll({
            where: { task_id: task.id },
            order: [['id', 'ASC']],
        });
        state.history = events.map(
            (event) => `${event.event_type}:${event.field_name}`
        );
        state.mate_rows = await mateRows([
            task.uid,
            ...subtasks.map((subtask) => subtask.uid),
        ]);
        return state;
    }

    function mateRows(uids) {
        return Permission.count({
            where: { user_id: mate.id, resource_uid: uids },
        });
    }

    async function login(account) {
        const agent = request.agent(app);
        await agent
            .post('/api/login')
            .send({ email: account.email, password: 'password123' });
        return agent;
    }

    async function shareWithMate(resourceType, resourceUid) {
        const ownerAgent = await login(user);
        const res = await ownerAgent.post('/api/shares').send({
            resource_type: resourceType,
            resource_uid: resourceUid,
            target_user_email: mate.email,
            access_level: 'rw',
        });
        expect(res.status).toBeLessThan(300);
        await acceptAllInvitations(await login(mate));
    }

    function differences(viaPatch, viaOther, label) {
        return Object.keys(viaPatch)
            .filter((key) => !sameValue(viaPatch[key], viaOther[key]))
            .map(
                (key) =>
                    `${key}: PATCH=${shown(viaPatch[key])} ${label}=${shown(viaOther[key])}`
            );
    }

    function patchTask(task, body) {
        return request(app)
            .patch(`/api/task/${task.uid}`)
            .set('Authorization', `Bearer ${apiToken}`)
            .send(body);
    }

    function icalUtc(date) {
        return date
            .toISOString()
            .replace(/[-:]/g, '')
            .replace(/\.\d{3}Z$/, 'Z');
    }

    // The VTODO a calendar app sends back after the edit: every property the
    // task carries, with the edited ones changed.
    function vtodoFor(task, edit) {
        const next = {
            name: task.name,
            note: task.note,
            status: task.status,
            ...edit,
        };
        const lines = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VTODO',
            `UID:${task.uid}`,
            `SUMMARY:${next.name}`,
            `DESCRIPTION:${next.note}`,
            `STATUS:${STATUS_TUDUDI_TO_ICAL[next.status]}`,
        ];
        // A calendar app echoes the PRIORITY it was served; a task without
        // one is served without the property.
        const priority = tududiToIcalPriority(task.priority);
        if (priority !== null) {
            lines.push(`PRIORITY:${priority}`);
        }
        if (next.status === Task.STATUS.DONE) {
            lines.push(`COMPLETED:${icalUtc(new Date())}`);
        }
        lines.push('END:VTODO', 'END:VCALENDAR');
        return lines.join('\r\n');
    }

    function putVtodo(task, edit, caller = user) {
        const basic = Buffer.from(`${caller.email}:password123`).toString(
            'base64'
        );
        return request(app)
            .put(
                `/caldav/${encodeURIComponent(caller.email)}/tasks/${task.uid}.ics`
            )
            .set('Authorization', `Basic ${basic}`)
            .set('Content-Type', 'text/calendar')
            .send(vtodoFor(task, edit));
    }

    const cases = [
        [
            'completing a task with a subtask',
            {},
            Task.STATUS.NOT_STARTED,
            { status: Task.STATUS.DONE },
        ],
        [
            'cancelling a task with a subtask',
            {},
            Task.STATUS.NOT_STARTED,
            { status: Task.STATUS.CANCELLED },
        ],
        [
            'reopening a done task with a done subtask',
            { status: Task.STATUS.DONE, completed_at: new Date() },
            Task.STATUS.DONE,
            { status: Task.STATUS.NOT_STARTED },
        ],
        [
            'renaming an example task',
            { example_of: 'welcome-1' },
            undefined,
            { name: 'Renamed' },
        ],
        [
            'editing the note of an example task',
            { example_of: 'welcome-1' },
            undefined,
            { note: 'Updated note' },
        ],
        [
            'completing an example task',
            { example_of: 'welcome-1' },
            undefined,
            { status: Task.STATUS.DONE },
        ],
    ];

    describe('CalDAV PUT', () => {
        it.each(cases)('%s', async (_label, seed, subtaskStatus, edit) => {
            const viaPatch = await createTask(seed, subtaskStatus);
            const viaPut = await createTask(seed, subtaskStatus);

            const patchResponse = await patchTask(viaPatch, edit);
            expect(patchResponse.status).toBe(200);
            const putResponse = await putVtodo(viaPut, edit);
            expect(putResponse.status).toBe(204);

            expect(
                differences(
                    await storedState(viaPatch),
                    await storedState(viaPut),
                    'CalDAV'
                )
            ).toEqual([]);
        });
    });

    describe('CalDAV PUT by someone who does not own the subtasks', () => {
        it('leaves the owner subtasks alone, as PATCH does', async () => {
            const assignee = await createTestUser({
                email: `parity_assignee_${Date.now()}_${Math.random()}@example.com`,
                verified: true,
            });
            // assigned_to names a person (people.uid), and the assignee's
            // access comes from the person linked to their account.
            const assigneePerson =
                await peopleService.createSelfPerson(assignee);
            const parent = await createTask(
                { assigned_to: assigneePerson.uid },
                Task.STATUS.NOT_STARTED
            );
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            const response = await putVtodo(
                parent,
                { status: Task.STATUS.DONE },
                assignee
            );
            expect(response.status).toBe(204);
            expect((await Task.findByPk(parent.id)).status).toBe(
                Task.STATUS.DONE
            );
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.NOT_STARTED
            );
        });
    });

    describe('spreadsheet import update row', () => {
        const STATUS_CELLS = {
            [Task.STATUS.NOT_STARTED]: 'Not started',
            [Task.STATUS.DONE]: 'Done',
            [Task.STATUS.CANCELLED]: 'Cancelled',
        };

        async function importCsv(csvText, caller = user) {
            const agent = request.agent(app);
            await agent
                .post('/api/login')
                .send({ email: caller.email, password: 'password123' });
            const upload = await agent
                .post('/api/imports')
                .attach('file', Buffer.from(csvText, 'utf8'), 'edit.csv');
            expect(upload.status).toBe(201);
            const job = upload.body;
            const commit = await agent
                .post(`/api/imports/${job.uid}/commit`)
                .send({
                    sheet: 0,
                    header_row: job.sheets[0].header_row,
                    mapping: job.sheets[0].suggested_mapping,
                    target: { mode: 'column' },
                    hierarchy: 'auto',
                    date_order: 'auto',
                });
            return { agent, job, commit };
        }

        async function importEdit(task, edit) {
            const next = {
                name: task.name,
                status: task.status,
                ...edit,
            };
            const { commit } = await importCsv(
                `UID,Name,Status\n${task.uid},${next.name},${STATUS_CELLS[next.status]}\n`
            );
            return commit;
        }

        // A long import: the cascade ran well after committed_at. The rows
        // the import wrote itself are saved before committed_at is set, so
        // the parent's updated_at moves back with it; only the subtask the
        // cascade changed afterwards is newer.
        async function ageImport(job, parent) {
            const then = new Date(Date.now() - 60_000);
            await ImportJob.update(
                { committed_at: then },
                { where: { uid: job.uid } }
            );
            await sequelize.query(
                'UPDATE tasks SET updated_at = :then WHERE id = :id',
                { replacements: { then: then.toISOString(), id: parent.id } }
            );
        }

        // An import row carries a name and a status, not a note.
        const importCases = cases.filter(
            ([, , , edit]) => edit.note === undefined
        );

        it.each(importCases)(
            '%s',
            async (_label, seed, subtaskStatus, edit) => {
                const viaPatch = await createTask(seed, subtaskStatus);
                const viaImport = await createTask(seed, subtaskStatus);

                const patchResponse = await patchTask(viaPatch, edit);
                expect(patchResponse.status).toBe(200);
                const importResponse = await importEdit(viaImport, edit);
                expect(importResponse.status).toBe(200);

                expect(
                    differences(
                        await storedState(viaPatch),
                        await storedState(viaImport),
                        'import'
                    )
                ).toEqual([]);
            }
        );

        // A Parent column naming another task moves the row's task under
        // it, which drops the access the old parent's share gave (#838).
        it('moving a subtask from a shared parent to an unshared one', async () => {
            const sharedParent = await createTask({ name: 'Shared parent' });
            const privateParent = await createTask({ name: 'Private parent' });
            const seed = { parent_task_id: sharedParent.id };
            const viaPatch = await createTask(seed);
            const viaImport = await createTask(seed);
            await shareWithMate('task', sharedParent.uid);
            // Both start shared, so a path that skips the step keeps rows
            // the other one dropped.
            expect((await storedState(viaPatch)).mate_rows).toBeGreaterThan(0);
            expect((await storedState(viaImport)).mate_rows).toBeGreaterThan(0);

            const patchResponse = await patchTask(viaPatch, {
                parent_task_id: privateParent.id,
            });
            expect(patchResponse.status).toBe(200);
            const { commit } = await importCsv(
                `UID,Name,Parent\n${viaImport.uid},${viaImport.name},${privateParent.uid}\n`
            );
            expect(commit.status).toBe(200);
            expect((await Task.findByPk(viaImport.id)).parent_task_id).toBe(
                privateParent.id
            );

            const afterPatch = await storedState(viaPatch);
            expect(afterPatch.mate_rows).toBe(0);
            expect(
                differences(afterPatch, await storedState(viaImport), 'import')
            ).toEqual([]);
        });

        it('undo does not keep access through a parent the task is no longer under', async () => {
            const firstParent = await createTask({ name: 'First parent' });
            const secondParent = await createTask({ name: 'Second parent' });
            const subtask = await createTask({
                parent_task_id: firstParent.id,
            });

            const { agent, job, commit } = await importCsv(
                `UID,Name,Parent\n${subtask.uid},${subtask.name},${secondParent.uid}\n`
            );
            expect(commit.status).toBe(200);
            // Shared once the subtask sits under it, so the share reaches
            // the subtask.
            await shareWithMate('task', secondParent.uid);
            expect(await mateRows([subtask.uid])).toBeGreaterThan(0);

            const undo = await agent.post(`/api/imports/${job.uid}/undo`);
            expect(undo.status).toBe(200);
            expect((await Task.findByPk(subtask.id)).parent_task_id).toBe(
                firstParent.id
            );
            expect(await mateRows([subtask.uid])).toBe(0);
            // The parent it left stays shared.
            expect(await mateRows([secondParent.uid])).toBeGreaterThan(0);
        });

        it('undo keeps access where the restored parent is still shared', async () => {
            const project = await Project.create({
                user_id: user.id,
                name: 'Shared',
            });
            const firstParent = await createTask({
                name: 'First parent',
                project_id: project.id,
            });
            const secondParent = await createTask({
                name: 'Second parent',
                project_id: project.id,
            });
            const subtask = await createTask({
                project_id: project.id,
                parent_task_id: firstParent.id,
            });
            await shareWithMate('project', project.uid);
            const before = await mateRows([subtask.uid]);
            expect(before).toBeGreaterThan(0);

            const { agent, job, commit } = await importCsv(
                `UID,Name,Parent\n${subtask.uid},${subtask.name},${secondParent.uid}\n`
            );
            expect(commit.status).toBe(200);
            expect((await Task.findByPk(subtask.id)).parent_task_id).toBe(
                secondParent.id
            );
            expect(await mateRows([subtask.uid])).toBe(before);

            const undo = await agent.post(`/api/imports/${job.uid}/undo`);
            expect(undo.status).toBe(200);
            expect((await Task.findByPk(subtask.id)).parent_task_id).toBe(
                firstParent.id
            );
            expect(await mateRows([subtask.uid])).toBe(before);
        });

        it('undo puts back subtasks the parent cascade closed', async () => {
            const parent = await createTask({}, Task.STATUS.NOT_STARTED);
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            const { agent, job, commit } = await importCsv(
                `UID,Name,Status\n${parent.uid},${parent.name},Done\n`
            );
            expect(commit.status).toBe(200);
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.DONE
            );

            const undo = await agent.post(`/api/imports/${job.uid}/undo`);
            expect(undo.status).toBe(200);
            const restoredParent = await Task.findByPk(parent.id);
            const restoredChild = await Task.findByPk(child.id);
            expect(restoredParent.status).toBe(Task.STATUS.NOT_STARTED);
            expect(restoredChild.status).toBe(Task.STATUS.NOT_STARTED);
            expect(restoredChild.completed_at).toBeNull();
        });

        it('undo restores a cascaded subtask touched after the 5 second window', async () => {
            const parent = await createTask({}, Task.STATUS.NOT_STARTED);
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            const { agent, job, commit } = await importCsv(
                `UID,Name,Status\n${parent.uid},${parent.name},Done\n`
            );
            expect(commit.status).toBe(200);
            await ageImport(job, parent);

            const undo = await agent.post(`/api/imports/${job.uid}/undo`);
            expect(undo.status).toBe(200);
            expect(undo.body.kept_changed).toBe(0);
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.NOT_STARTED
            );
        });

        it('undo keeps a cascaded subtask the user edited afterwards', async () => {
            const parent = await createTask({}, Task.STATUS.NOT_STARTED);
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            const { agent, job, commit } = await importCsv(
                `UID,Name,Status\n${parent.uid},${parent.name},Done\n`
            );
            expect(commit.status).toBe(200);
            await ageImport(job, parent);
            await sequelize.query(
                'UPDATE tasks SET status = :s, updated_at = :late WHERE id = :id',
                {
                    replacements: {
                        s: Task.STATUS.IN_PROGRESS,
                        late: new Date(Date.now() + 60_000).toISOString(),
                        id: child.id,
                    },
                }
            );

            const undo = await agent.post(`/api/imports/${job.uid}/undo`);
            expect(undo.status).toBe(200);
            expect(undo.body.kept_changed).toBe(1);
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.IN_PROGRESS
            );
        });

        it('an import by an assignee leaves the owner subtasks alone', async () => {
            const assignee = await createTestUser({
                email: `parity_import_assignee_${Date.now()}_${Math.random()}@example.com`,
                verified: true,
            });
            // assigned_to names a person (people.uid), and the assignee's
            // access comes from the person linked to their account.
            const assigneePerson =
                await peopleService.createSelfPerson(assignee);
            const parent = await createTask(
                { assigned_to: assigneePerson.uid },
                Task.STATUS.NOT_STARTED
            );
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            await importCsv(
                `UID,Name,Status\n${parent.uid},${parent.name},Done\n`,
                assignee
            );
            expect((await Task.findByPk(parent.id)).status).toBe(
                Task.STATUS.DONE
            );
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.NOT_STARTED
            );
        });

        it('a subtask row in the file keeps the status the file gives it', async () => {
            const parent = await createTask({}, Task.STATUS.NOT_STARTED);
            const child = await Task.findOne({
                where: { parent_task_id: parent.id },
            });

            const { commit } = await importCsv(
                `UID,Name,Status\n${parent.uid},${parent.name},Done\n${child.uid},${child.name},Not started\n`
            );
            expect(commit.status).toBe(200);
            expect((await Task.findByPk(parent.id)).status).toBe(
                Task.STATUS.DONE
            );
            expect((await Task.findByPk(child.id)).status).toBe(
                Task.STATUS.NOT_STARTED
            );
        });
    });
});
