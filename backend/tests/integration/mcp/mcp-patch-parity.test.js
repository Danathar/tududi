'use strict';

// MCP's update_task and complete_task re-implement, by hand, what
// PATCH /api/task/:uid does after it saves a task: completed_at, recurring
// advance, subtask cascade, task history, clearing the example mark, due time,
// reminders and the today flag (today's plan). Each piece was copied over
// separately (#163, #165, #179), and every upstream sync can add one more step
// to PATCH that MCP never learns.
//
// This suite makes the same edit to two identical tasks, one through PATCH and
// one through MCP, and requires the stored results to match. A step added to
// PATCH but not to MCP (or the reverse) shows up here as a named difference
// instead of as a bug report later.
//
// A move to another goal or under another parent task also takes away the
// access a share of the old goal or parent gave (#838), so the rows that give
// a collaborator access are compared too.

const request = require('supertest');
const app = require('../../../app');
const {
    Task,
    Goal,
    Permission,
    TaskEvent,
    RecurringCompletion,
    DailyPlanItem,
} = require('../../../models');
const {
    createTestUser,
    acceptAllInvitations,
} = require('../../helpers/testUtils');
const { createApiToken } = require('../../../modules/users/apiTokenService');
const dailyPlanService = require('../../../modules/daily-plan/service');

// Columns PATCH and MCP can both change. Two dates match when they are less
// than a minute apart (or both empty), so the two requests running a few
// milliseconds apart do not count as a difference in completed_at, even when
// they fall either side of a minute boundary. The today flag has no column:
// it puts the task on today's plan, compared as plan_items below.
const COMPARED_COLUMNS = [
    'name',
    'note',
    'status',
    'priority',
    'due_date',
    'due_has_time',
    'reminder_at',
    'reminder_sent_at',
    'defer_until',
    'completed_at',
    'example_of',
];

const MCP_STATUS = {
    not_started: Task.STATUS.NOT_STARTED,
    in_progress: Task.STATUS.IN_PROGRESS,
    done: Task.STATUS.DONE,
};
const MCP_PRIORITY = { low: 0, medium: 1, high: 2 };

const DAILY = { recurrence_type: 'daily', recurrence_interval: 1 };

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

// Dates are shown to the minute in a reported difference.
function shown(value) {
    if (value instanceof Date) {
        return JSON.stringify(value.toISOString().slice(0, 16));
    }
    return JSON.stringify(value);
}

// The same edit in PATCH's body shape: numeric status and priority.
function asPatchBody(mcpArguments) {
    const body = { ...mcpArguments };
    if (body.status !== undefined) body.status = MCP_STATUS[body.status];
    if (body.priority !== undefined)
        body.priority = MCP_PRIORITY[body.priority];
    return body;
}

describe('MCP task edits match PATCH /api/task/:uid', () => {
    let user, mate, apiToken;

    beforeEach(async () => {
        user = await createTestUser({
            email: `mcp_parity_${Date.now()}@example.com`,
        });
        // The collaborator a share goes to, in the cases that share.
        mate = await createTestUser({
            email: `mcp_parity_mate_${Date.now()}@example.com`,
        });
        ({ rawToken: apiToken } = await createApiToken({
            userId: user.id,
            name: 'MCP Parity Token',
            expiresAt: null,
        }));
    });

    // A seed's onToday puts the new task on today's plan.
    async function createTask(seed, { withSubtask }) {
        const { onToday, ...attributes } = seed;
        const task = await Task.create({
            user_id: user.id,
            name: 'Task',
            status: Task.STATUS.NOT_STARTED,
            ...attributes,
        });
        if (onToday) {
            await dailyPlanService.setTaskOnToday(user, task.uid, true);
        }
        if (withSubtask) {
            await Task.create({
                user_id: user.id,
                name: 'Subtask',
                status: Task.STATUS.NOT_STARTED,
                parent_task_id: task.id,
            });
        }
        return task;
    }

    // Everything an edit can leave behind: the row, its subtasks' statuses,
    // its history (without the web/mcp source, which is meant to differ), its
    // recorded recurring completions, its daily plan entries and the rows
    // that give the collaborator access to it and its subtasks.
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
        state.recurring_completions = await RecurringCompletion.count({
            where: { task_id: task.id },
        });
        state.plan_items = await DailyPlanItem.count({
            where: { task_id: task.id },
        });
        state.mate_rows = await Permission.count({
            where: {
                user_id: mate.id,
                resource_uid: [task.uid, ...subtasks.map((s) => s.uid)],
            },
        });
        return state;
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

    function differences(viaPatch, viaMcp) {
        return Object.keys(viaPatch)
            .filter((key) => !sameValue(viaPatch[key], viaMcp[key]))
            .map(
                (key) =>
                    `${key}: PATCH=${shown(viaPatch[key])} MCP=${shown(viaMcp[key])}`
            );
    }

    function patchTask(task, body) {
        return request(app)
            .patch(`/api/task/${task.uid}`)
            .set('Authorization', `Bearer ${apiToken}`)
            .send(body);
    }

    function callMcpTool(name, args) {
        return request(app)
            .post('/api/mcp')
            .set('Authorization', `Bearer ${apiToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
                jsonrpc: '2.0',
                method: 'tools/call',
                params: { name, arguments: args },
                id: 1,
            });
    }

    function expectMcpSuccess(response) {
        expect(response.status).toBe(200);
        expect(response.text).not.toContain('"isError":true');
    }

    describe('update_task', () => {
        const cases = [
            ['completing a task with a subtask', {}, true, { status: 'done' }],
            [
                'completing a recurring task',
                { ...DAILY, due_date: new Date('2030-01-10T23:59:00Z') },
                false,
                { status: 'done' },
            ],
            [
                'completing a recurring task whose reminder was sent',
                {
                    ...DAILY,
                    due_date: new Date('2030-01-10T17:00:00Z'),
                    due_has_time: true,
                    reminder_at: new Date('2030-01-10T16:00:00Z'),
                    reminder_sent_at: new Date('2030-01-10T16:00:05Z'),
                },
                false,
                { status: 'done' },
            ],
            [
                'reopening a done task with a subtask',
                { status: Task.STATUS.DONE, completed_at: new Date() },
                true,
                { status: 'not_started' },
            ],
            [
                'starting a task with a subtask',
                {},
                true,
                { status: 'in_progress' },
            ],
            [
                'setting a due date with a time',
                {},
                false,
                { due_date: '2030-02-01', due_time: '09:30' },
            ],
            [
                'adding a time to an existing due date',
                { due_date: new Date('2030-02-01T23:59:59Z') },
                false,
                { due_time: '09:30' },
            ],
            [
                'changing only the due date drops its time',
                {
                    due_date: new Date('2030-02-01T09:30:00Z'),
                    due_has_time: true,
                },
                false,
                { due_date: '2030-02-03' },
            ],
            [
                'setting a reminder',
                {},
                false,
                { reminder_at: '2030-03-01T10:00:00Z' },
            ],
            [
                'removing a sent reminder',
                {
                    reminder_at: new Date('2030-03-01T10:00:00Z'),
                    reminder_sent_at: new Date('2030-03-01T10:00:01Z'),
                },
                false,
                { reminder_at: null },
            ],
            [
                'deferring a task',
                { due_date: new Date('2030-05-01T23:59:00Z') },
                false,
                { defer_until: '2030-04-01T08:00:00Z' },
            ],
            [
                'editing an example task',
                { example_of: 'welcome-1' },
                false,
                { priority: 'high' },
            ],
            ['renaming', {}, false, { name: 'Renamed' }],
            ['editing the note', {}, false, { note: 'Updated note' }],
            ['adding to Today', {}, false, { today: true }],
            ['taking off Today', { onToday: true }, false, { today: false }],
        ];

        it.each(cases)('%s', async (_label, seed, withSubtask, edit) => {
            const viaPatch = await createTask(seed, { withSubtask });
            const viaMcp = await createTask(seed, { withSubtask });

            const patchResponse = await patchTask(viaPatch, asPatchBody(edit));
            expect(patchResponse.status).toBe(200);
            expectMcpSuccess(
                await callMcpTool('update_task', { id: viaMcp.uid, ...edit })
            );

            expect(
                differences(
                    await storedState(viaPatch),
                    await storedState(viaMcp)
                )
            ).toEqual([]);
        });
    });

    // Moving a task out of a shared goal, or a subtask out from under a shared
    // parent, drops the collaborator's rows for it (#838). update_task runs
    // that step by hand, as PATCH does.
    describe('update_task moving a task out of a share', () => {
        async function expectSameMove(viaPatch, viaMcp, edit) {
            // Both tasks start shared, so a path that skips the step keeps
            // rows the other one dropped.
            expect((await storedState(viaPatch)).mate_rows).toBeGreaterThan(0);
            expect((await storedState(viaMcp)).mate_rows).toBeGreaterThan(0);

            const patchResponse = await patchTask(viaPatch, asPatchBody(edit));
            expect(patchResponse.status).toBe(200);
            expectMcpSuccess(
                await callMcpTool('update_task', { id: viaMcp.uid, ...edit })
            );

            const afterPatch = await storedState(viaPatch);
            expect(afterPatch.mate_rows).toBe(0);
            expect(
                differences(afterPatch, await storedState(viaMcp))
            ).toEqual([]);
        }

        it('moving a task with a subtask out of a shared goal', async () => {
            const goal = await Goal.create({ user_id: user.id, title: 'Goal' });
            const seed = { goal_id: goal.id };
            const viaPatch = await createTask(seed, { withSubtask: true });
            const viaMcp = await createTask(seed, { withSubtask: true });
            await shareWithMate('goal', goal.uid);

            await expectSameMove(viaPatch, viaMcp, { goal_id: null });
        });

        it('moving a subtask from a shared parent to an unshared one', async () => {
            const sharedParent = await createTask(
                { name: 'Shared parent' },
                { withSubtask: false }
            );
            const privateParent = await createTask(
                { name: 'Private parent' },
                { withSubtask: false }
            );
            const seed = { parent_task_id: sharedParent.id };
            const viaPatch = await createTask(seed, { withSubtask: false });
            const viaMcp = await createTask(seed, { withSubtask: false });
            await shareWithMate('task', sharedParent.uid);

            await expectSameMove(viaPatch, viaMcp, {
                parent_task_id: privateParent.id,
            });
        });
    });

    // complete_task toggles between done and not started, so it is compared
    // with PATCH sending the status the toggle lands on.
    describe('complete_task', () => {
        const cases = [
            ['completing a task with a subtask', {}, true],
            [
                'completing a recurring task',
                { ...DAILY, due_date: new Date('2030-01-10T23:59:00Z') },
                false,
            ],
            [
                'reopening a done task with a subtask',
                { status: Task.STATUS.DONE, completed_at: new Date() },
                true,
            ],
            ['completing an example task', { example_of: 'welcome-1' }, false],
        ];

        it.each(cases)('%s', async (_label, seed, withSubtask) => {
            const viaPatch = await createTask(seed, { withSubtask });
            const viaMcp = await createTask(seed, { withSubtask });
            const toggledStatus =
                viaPatch.status === Task.STATUS.DONE
                    ? Task.STATUS.NOT_STARTED
                    : Task.STATUS.DONE;

            const patchResponse = await patchTask(viaPatch, {
                status: toggledStatus,
            });
            expect(patchResponse.status).toBe(200);
            expectMcpSuccess(
                await callMcpTool('complete_task', { id: viaMcp.uid })
            );

            expect(
                differences(
                    await storedState(viaPatch),
                    await storedState(viaMcp)
                )
            ).toEqual([]);
        });
    });
});
