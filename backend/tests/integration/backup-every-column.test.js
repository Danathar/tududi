// A backup writes every column of an area, goal, project, task and so on, but
// the restore copies them one by one from a hand-written list in
// services/userDataTransfer.js. A column added to a model and not to that list
// is lost on restore, and the restore still reports success.
//
// These tests restore one row per model with every column set to something
// other than its default, and compare it column by column. A new column fails
// here until the restore copies it, or it is named in LEFT_OUT with the reason.

const {
    Area,
    Goal,
    InboxItem,
    Note,
    Person,
    Project,
    Tag,
    Task,
    View,
} = require('../../models');
const {
    exportUserData,
    importUserData,
} = require('../../services/userDataTransfer');
const { createTestUser } = require('../helpers/testUtils');

const CREATED = new Date('2024-02-03T04:05:06.000Z');
const UPDATED = new Date('2024-03-04T05:06:07.000Z');
const LATER = new Date('2024-04-05T06:07:08.000Z');

// Set by the restore itself: a row gets its own id and owner, and a new uid
// when the backup's uid is taken.
const OWN_IDENTITY = ['id', 'uid', 'user_id'];

// Columns a restore leaves at their default on purpose.
const LEFT_OUT = {
    Project: {
        image_url: 'a stored file, carried as cover_image',
        ai_insights: 'generated text, made again on request',
        source_template_id: 'only written, nothing reads it',
    },
    Task: {
        ai_insights: 'generated text, made again on request',
        example_of:
            'marks onboarding examples, which "remove examples" deletes; a restored task is kept',
    },
    Note: {
        public_token: 'a restore must not publish a note again by itself',
        public_shared_at: 'a restore must not publish a note again by itself',
    },
    InboxItem: {
        suggested_type: 'worked out from the content, never stored',
        suggested_reason: 'worked out from the content, never stored',
        parsed_tags: 'worked out from the content, never stored',
        parsed_projects: 'worked out from the content, never stored',
        cleaned_content: 'worked out from the content, never stored',
    },
    Person: {
        linked_user_id: 'carried as linked_user_uid, see backup-instance.test',
    },
};

// Links and contact uids change on restore, so these are only checked for
// still being set. The other backup suites check where they point.
const isLink = (Model, column) =>
    !!Model.rawAttributes[column].references ||
    (Model === Task && ['assigned_to', 'involves'].includes(column));

const MODELS = {
    Area,
    Goal,
    InboxItem,
    Note,
    Person,
    Project,
    Tag,
    Task,
    View,
};

const restoredColumns = (name) =>
    Object.keys(MODELS[name].rawAttributes).filter(
        (column) =>
            MODELS[name].rawAttributes[column].type.key !== 'VIRTUAL' &&
            !OWN_IDENTITY.includes(column) &&
            !(column in (LEFT_OUT[name] || {}))
    );

const plain = (row) => JSON.parse(JSON.stringify(row));

// One row per model, every restored column set and none at its default.
async function seedEveryColumn(user) {
    const dates = { created_at: CREATED, updated_at: UPDATED };
    const create = (Model, fields) =>
        Model.create(
            { ...dates, ...fields, user_id: user.id },
            // No hooks and no touched dates: store the columns as given.
            { silent: true, hooks: false }
        );

    const rows = {};
    rows.Area = await create(Area, {
        name: 'Work',
        description: 'Day job',
        color: '#112233',
    });
    rows.Goal = await create(Goal, {
        title: 'Ship it',
        why: 'Because',
        horizon: 'year',
        target_date: '2030-01-02',
        status: 'achieved',
        color: '#223344',
        area_id: rows.Area.id,
    });
    rows.Tag = await create(Tag, {
        name: 'urgent',
        tag_type: 'system',
        pinned: true,
        color: '#334455',
    });
    rows.Person = await create(Person, {
        name: 'Dana',
        relationship_type: 'friend',
        email: 'dana@example.com',
        phone: '555-0100',
        notes: 'Met at work',
        archived: true,
        color: '#445566',
    });
    rows.Project = await create(Project, {
        name: 'Launch',
        description: 'Launch plan',
        pin_to_sidebar: true,
        priority: 2,
        due_date_at: LATER,
        start_date_at: CREATED,
        start_has_time: true,
        area_id: rows.Area.id,
        goal_id: rows.Goal.id,
        color: '#556677',
        task_show_completed: true,
        task_sort_order: 'name:asc',
        is_maintenance: true,
        visibility: 'restricted',
        is_template: true,
        template_category: 'work',
        clone_count: 3,
        status: 'done',
        completed_at: LATER,
    });
    const parent = await create(Task, { name: 'Parent' });
    rows.Task = await create(Task, {
        name: 'Every column',
        due_date: LATER,
        due_has_time: true,
        defer_until: CREATED,
        start_date: CREATED,
        start_has_time: true,
        reminder_at: LATER,
        reminder_sent_at: LATER,
        estimated_minutes: 25,
        priority: 2,
        status: Task.STATUS.IN_PROGRESS,
        note: 'Details',
        recurrence_type: 'monthly_weekday',
        recurrence_interval: 2,
        recurrence_end_date: LATER,
        recurrence_weekday: 3,
        recurrence_weekdays: [1, 3],
        recurrence_month_day: 14,
        recurrence_week_of_month: 2,
        completion_based: true,
        project_id: rows.Project.id,
        area_id: rows.Area.id,
        goal_id: rows.Goal.id,
        recurring_parent_id: parent.id,
        parent_task_id: parent.id,
        order: 7,
        completed_at: LATER,
        habit_mode: true,
        habit_target_count: 4,
        habit_frequency_period: 'weekly',
        habit_streak_mode: 'scheduled',
        habit_flexibility_mode: 'strict',
        habit_current_streak: 5,
        habit_best_streak: 6,
        habit_total_completions: 8,
        habit_last_completion_at: LATER,
        habit_polarity: 'quit',
        habit_unit: 'pages',
        habit_target_value: 9,
        habit_schedule_days: [2, 4],
        habit_interval_days: 3,
        habit_time_of_day: 'morning',
        habit_reminder_time: '08:30',
        habit_reminder_sent_on: '2024-04-05',
        habit_color: '#667788',
        habit_strength: 0.5,
        assigned_to: rows.Person.uid,
        involves: [rows.Person.uid],
    });
    rows.Note = await create(Note, {
        title: 'Minutes',
        content: 'What was said',
        project_id: rows.Project.id,
        color: '#778899',
        background: 'dots',
        public_inherit_style: false,
        pin_to_sidebar: true,
    });
    rows.InboxItem = await create(InboxItem, {
        content: 'Call back',
        title: 'Call',
        status: 'processed',
        source: 'telegram',
    });
    rows.View = await create(View, {
        name: 'Mine',
        search_query: 'launch',
        filters: ['Task'],
        priority: 'high',
        due: 'today',
        defer: 'tomorrow',
        tags: ['urgent'],
        extras: ['recurring'],
        recurring: 'recurring',
        task_status: 'active',
        is_pinned: true,
    });
    return rows;
}

const NAME_COLUMN = { Goal: 'title', Note: 'title', InboxItem: 'content' };

describe('Backup restores every column', () => {
    let source;
    let restored;

    beforeEach(async () => {
        const user = await createTestUser({
            email: `every-column-source_${Date.now()}@example.com`,
        });
        const target = await createTestUser({
            email: `every-column-target_${Date.now()}@example.com`,
        });
        const seeded = await seedEveryColumn(user);
        source = {};
        for (const [name, row] of Object.entries(seeded)) {
            source[name] = plain(await MODELS[name].findByPk(row.id));
        }

        // Through JSON, as a real backup file goes.
        await importUserData(target.id, plain(await exportUserData(user.id)));

        restored = {};
        for (const name of Object.keys(MODELS)) {
            const key = NAME_COLUMN[name] || 'name';
            restored[name] = plain(
                await MODELS[name].findOne({
                    where: { user_id: target.id, [key]: source[name][key] },
                })
            );
        }
    });

    it.each(Object.keys(MODELS))('%s', (name) => {
        const Model = MODELS[name];
        const unset = [];
        const lost = [];
        for (const column of restoredColumns(name)) {
            const before = source[name][column];
            const after = restored[name][column];
            const fallback = Model.rawAttributes[column].defaultValue ?? null;
            if (before === null || before === fallback) unset.push(column);
            const kept = isLink(Model, column)
                ? after !== null
                : JSON.stringify(after) === JSON.stringify(before);
            if (!kept) lost.push(`${column}: ${before} -> ${after}`);
        }
        // A new column: set it in seedEveryColumn, or name it in LEFT_OUT.
        expect(unset).toEqual([]);
        // Copy these in importOwnData, or name them in LEFT_OUT.
        expect(lost).toEqual([]);
    });

    it('restores a backup made before these columns existed', async () => {
        const user = await createTestUser({
            email: `every-column-old-source_${Date.now()}@example.com`,
        });
        const target = await createTestUser({
            email: `every-column-old-target_${Date.now()}@example.com`,
        });
        await seedEveryColumn(user);
        const backup = plain(await exportUserData(user.id));
        for (const project of backup.data.projects) delete project.visibility;
        for (const task of backup.data.tasks) {
            delete task.habit_reminder_sent_on;
        }
        for (const note of backup.data.notes) {
            delete note.pin_to_sidebar;
            delete note.public_inherit_style;
        }
        for (const person of backup.data.people) {
            delete person.created_at;
            delete person.updated_at;
        }

        await importUserData(target.id, backup);

        const where = { user_id: target.id };
        const project = await Project.findOne({ where });
        expect(project.visibility).toBe('area');
        const note = await Note.findOne({ where });
        expect(note.pin_to_sidebar).toBe(false);
        expect(note.public_inherit_style).toBe(true);
        const person = await Person.findOne({
            where: { ...where, name: 'Dana' },
        });
        expect(person.updated_at.getTime()).toBeGreaterThan(UPDATED.getTime());
    });

    it('names only real columns in LEFT_OUT', () => {
        for (const [name, columns] of Object.entries(LEFT_OUT)) {
            expect(Object.keys(MODELS[name].rawAttributes)).toEqual(
                expect.arrayContaining(Object.keys(columns))
            );
        }
    });
});
