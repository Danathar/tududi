const {
    calculateNextIterations,
} = require('../../../../modules/tasks/operations/recurring');

describe('calculateNextIterations with an end date', () => {
    // West of UTC, midnight UTC on the end day is still the day before.
    const timezone = 'America/New_York';
    const dailyTask = {
        recurrence_type: 'daily',
        recurrence_interval: 1,
        recurrence_end_date: new Date('2030-04-10T00:00:00.000Z'),
    };

    it.each([
        ['with a due date', new Date('2030-04-08T16:00:00.000Z'), '16'],
        ['without a due date', null, '04'],
    ])(
        'lists the end day and nothing after it for a task %s',
        async (_label, due_date, hour) => {
            const iterations = await calculateNextIterations(
                { ...dailyTask, due_date },
                '2030-04-08',
                timezone
            );
            expect(iterations.map(({ utc_date }) => utc_date)).toEqual([
                `2030-04-08T${hour}:00:00.000Z`,
                `2030-04-09T${hour}:00:00.000Z`,
                `2030-04-10T${hour}:00:00.000Z`,
            ]);
        }
    );
});
