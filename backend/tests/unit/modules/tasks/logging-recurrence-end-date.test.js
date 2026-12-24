jest.mock('../../../../modules/tasks/taskEventService', () => ({
    logTaskUpdate: jest.fn(),
    logEvent: jest.fn(),
}));

const {
    logTaskUpdate,
} = require('../../../../modules/tasks/taskEventService');
const {
    captureOldValues,
    logTaskChanges,
} = require('../../../../modules/tasks/utils/logging');

const STORED_END = new Date('2030-12-31T00:00:00.000Z');

// The changes handed to the event writer for one update request.
async function changesFor(storedEnd, reqBody, timezone = 'UTC') {
    const task = {
        id: 1,
        recurrence_type: 'weekly',
        recurrence_interval: 1,
        recurrence_end_date: storedEnd,
    };
    await logTaskChanges(
        task,
        captureOldValues(task),
        reqBody,
        undefined,
        1,
        'web',
        timezone
    );
    return logTaskUpdate.mock.calls[0]?.[2] ?? {};
}

describe('logTaskChanges recurrence end date', () => {
    beforeEach(() => jest.clearAllMocks());

    it.each(['UTC', 'America/New_York', 'Pacific/Auckland'])(
        'logs only the interval when the same end date is resent (%s)',
        async (timezone) => {
            const changes = await changesFor(
                STORED_END,
                {
                    recurrence_interval: 2,
                    recurrence_end_date: '2030-12-31T00:00:00.000Z',
                },
                timezone
            );

            expect(Object.keys(changes)).toEqual(['recurrence_interval']);
        }
    );

    it.each([
        ['the same day as YYYY-MM-DD', STORED_END, '2030-12-31'],
        ['an equal Date', STORED_END, new Date(STORED_END)],
        ['an empty value when there was no end date', null, ''],
    ])('logs nothing for %s', async (_name, storedEnd, sent) => {
        const changes = await changesFor(storedEnd, {
            recurrence_end_date: sent,
        });

        expect(changes).toEqual({});
        expect(logTaskUpdate).not.toHaveBeenCalled();
    });

    it.each([
        ['setting', null, '2030-12-31'],
        ['moving', STORED_END, '2031-01-31'],
        ['clearing', STORED_END, null],
    ])(
        'logs one change with the unchanged values when %s the end date',
        async (_name, storedEnd, sent) => {
            const changes = await changesFor(storedEnd, {
                recurrence_end_date: sent,
            });

            expect(changes).toEqual({
                recurrence_end_date: { oldValue: storedEnd, newValue: sent },
            });
            expect(logTaskUpdate).toHaveBeenCalledTimes(1);
        }
    );
});
