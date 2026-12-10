/**
 * Server rendering: no window, no audio, no notifications. Stryker's own
 * node environment is used so the run reports coverage to the mutation check.
 *
 * @jest-environment @stryker-mutator/jest-runner/jest-env/node
 */
import {
    playPomodoroAlarm,
    primePomodoroAlert,
    showPomodoroNotification,
} from '../pomodoroAlert';

jest.mock('../../config/paths', () => ({
    getAssetPath: (name: string) => `/assets/${name}`,
}));

describe('pomodoroAlert without a browser', () => {
    it('primes and plays without a window, audio or notifications', async () => {
        expect(typeof window).toBe('undefined');

        expect(() => primePomodoroAlert()).not.toThrow();
        expect(() => playPomodoroAlarm()).not.toThrow();
        await expect(
            showPomodoroNotification('Done', 'Take a break')
        ).resolves.toBeUndefined();
    });
});
