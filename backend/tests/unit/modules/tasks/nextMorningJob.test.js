jest.mock('node-cron', () => ({
    schedule: jest.fn(),
}));
jest.mock('../../../../models', () => ({ User: {} }));
jest.mock('../../../../modules/tasks/taskSummaryService', () => ({}));
jest.mock('../../../../config/config', () => ({
    getConfig: () => ({ environment: 'production', disableScheduler: false }),
}));
jest.mock('../../../../services/jobLock', () => ({
    withJobLock: jest.fn(),
}));
jest.mock('../../../../services/engagementEmailService', () => ({
    nudgeNextMorning: jest.fn(),
}));

const cron = require('node-cron');
const { withJobLock } = require('../../../../services/jobLock');
const {
    nudgeNextMorning,
} = require('../../../../services/engagementEmailService');
const taskScheduler = require('../../../../modules/tasks/taskScheduler');

describe('next_morning_emails job', () => {
    // Set here: resetMocks wipes implementations given in the factories.
    beforeEach(() => {
        cron.schedule.mockImplementation(() => ({
            start: jest.fn(),
            stop: jest.fn(),
        }));
        withJobLock.mockImplementation((name, fn) => fn());
        nudgeNextMorning.mockResolvedValue([]);
    });
    afterEach(() => taskScheduler.stop());

    it('runs hourly, in UTC, under its own job lock', async () => {
        await taskScheduler.initialize();
        expect(taskScheduler.getStatus().jobs).toContain('next_morning_emails');

        const [, handler, options] = cron.schedule.mock.calls.find(
            ([expression]) => expression === '10 * * * *'
        );
        expect(options.timezone).toBe('UTC');
        expect(nudgeNextMorning).not.toHaveBeenCalled();

        await handler();
        expect(nudgeNextMorning).toHaveBeenCalledTimes(1);
        expect(withJobLock).toHaveBeenCalledWith(
            'task-scheduler:next_morning_emails',
            expect.any(Function)
        );
    });
});
