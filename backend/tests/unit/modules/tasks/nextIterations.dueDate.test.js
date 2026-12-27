const {
    calculateNextIterations,
} = require('../../../../modules/tasks/operations/recurring');
const {
    calculateNextDueDate,
} = require('../../../../modules/tasks/recurringTaskService');

describe('calculateNextIterations for a task with a due date', () => {
    const due = (day) => new Date(`${day}T12:00:00.000Z`);

    it.each([
        [
            'every 3 months, due in a later month',
            {
                recurrence_type: 'monthly',
                recurrence_interval: 3,
                recurrence_month_day: 15,
                due_date: due('2027-03-15'),
            },
            '2027-01-10',
            ['2027-03-15', '2027-06-15', '2027-09-15'],
        ],
        [
            'monthly without a stored day of the month',
            {
                recurrence_type: 'monthly',
                recurrence_interval: 1,
                due_date: due('2027-01-20'),
            },
            '2027-01-10',
            ['2027-01-20', '2027-02-20', '2027-03-20'],
        ],
        [
            'monthly, due today',
            {
                recurrence_type: 'monthly',
                recurrence_interval: 1,
                recurrence_month_day: 10,
                due_date: due('2027-01-10'),
            },
            '2027-01-10',
            ['2027-01-10', '2027-02-10', '2027-03-10'],
        ],
        [
            'third Friday, due this month',
            {
                recurrence_type: 'monthly_weekday',
                recurrence_interval: 1,
                recurrence_weekday: 5,
                recurrence_week_of_month: 3,
                due_date: due('2027-01-15'),
            },
            '2027-01-05',
            ['2027-01-15', '2027-02-19', '2027-03-19'],
        ],
        [
            'last day of the month, due this month',
            {
                recurrence_type: 'monthly_last_day',
                recurrence_interval: 1,
                due_date: due('2027-01-31'),
            },
            '2027-01-05',
            ['2027-01-31', '2027-02-28', '2027-03-31'],
        ],
        [
            'every 2 months, overdue',
            {
                recurrence_type: 'monthly',
                recurrence_interval: 2,
                recurrence_month_day: 15,
                due_date: due('2026-10-15'),
            },
            '2027-01-10',
            ['2027-02-15', '2027-04-15', '2027-06-15'],
        ],
    ])('lists the real due dates: %s', async (_label, task, today, days) => {
        const iterations = await calculateNextIterations(task, today, 'UTC');

        expect(iterations.slice(0, 3).map(({ date }) => date)).toEqual(days);

        // Each listed date is where completing the one before it lands.
        for (let i = 1; i < iterations.length; i++) {
            expect(iterations[i].utc_date).toBe(
                calculateNextDueDate(
                    task,
                    new Date(iterations[i - 1].utc_date),
                    'UTC'
                ).toISOString()
            );
        }
    });
});
