import { recurrenceEndTimeZone } from '../recurrenceEnd';

describe('recurrenceEndTimeZone', () => {
    it.each(['2030-04-10T00:00:00.000Z', '2030-04-10'])(
        'reads the end day %s in UTC',
        (end) => {
            expect(recurrenceEndTimeZone(end)).toBe('UTC');
        }
    );

    it('reads any other time in local time', () => {
        expect(
            recurrenceEndTimeZone('2030-04-11T03:59:59.999Z')
        ).toBeUndefined();
    });
});
