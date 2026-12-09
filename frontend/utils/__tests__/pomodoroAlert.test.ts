import { primePomodoroAlert, showPomodoroNotification } from '../pomodoroAlert';

jest.mock('../../config/paths', () => ({
    getAssetPath: (name: string) => `/assets/${name}`,
}));

type Win = Record<string, unknown>;
const win = window as unknown as Win;

const setGlobal = (name: string, value: unknown) => {
    Object.defineProperty(window, name, {
        value,
        configurable: true,
        writable: true,
    });
};

const removeGlobal = (name: string) => {
    delete win[name];
};

const makeAudioContext = () => {
    const oscillators: any[] = [];
    const gains: any[] = [];
    const ctx: any = {
        currentTime: 10,
        destination: { name: 'destination' },
        resume: jest.fn().mockResolvedValue(undefined),
        createOscillator: jest.fn(() => {
            const oscillator: any = {
                type: '',
                frequency: { value: 0 },
                // AudioNode.connect returns the node it was given
                connect: jest.fn((node: unknown) => node),
                start: jest.fn(),
                stop: jest.fn(),
            };
            oscillators.push(oscillator);
            return oscillator;
        }),
        createGain: jest.fn(() => {
            const gain = {
                gain: {
                    setValueAtTime: jest.fn(),
                    exponentialRampToValueAtTime: jest.fn(),
                },
                connect: jest.fn(),
            };
            gains.push(gain);
            return gain;
        }),
    };
    return { ctx, oscillators, gains };
};

// primePomodoroAlert keeps its AudioContext in module state, so each test
// loads a fresh copy of the module.
const freshModule = async () => {
    jest.resetModules();
    return import('../pomodoroAlert');
};

afterEach(() => {
    removeGlobal('AudioContext');
    removeGlobal('webkitAudioContext');
    removeGlobal('Notification');
    jest.restoreAllMocks();
});

describe('primePomodoroAlert', () => {
    it('creates an audio context on the first call and resumes it', async () => {
        const { ctx } = makeAudioContext();
        const Ctor = jest.fn(() => ctx);
        setGlobal('AudioContext', Ctor);
        const mod = await freshModule();

        mod.primePomodoroAlert();

        expect(Ctor).toHaveBeenCalledTimes(1);
        expect(ctx.resume).toHaveBeenCalledTimes(1);
    });

    it('reuses the audio context on later calls', async () => {
        const { ctx } = makeAudioContext();
        const Ctor = jest.fn(() => ctx);
        setGlobal('AudioContext', Ctor);
        const mod = await freshModule();

        mod.primePomodoroAlert();
        mod.primePomodoroAlert();

        expect(Ctor).toHaveBeenCalledTimes(1);
        expect(ctx.resume).toHaveBeenCalledTimes(2);
    });

    it('falls back to webkitAudioContext', async () => {
        const { ctx } = makeAudioContext();
        const Ctor = jest.fn(() => ctx);
        setGlobal('AudioContext', undefined);
        setGlobal('webkitAudioContext', Ctor);
        const mod = await freshModule();

        mod.primePomodoroAlert();

        expect(Ctor).toHaveBeenCalledTimes(1);
        expect(ctx.resume).toHaveBeenCalledTimes(1);
    });

    it('prefers AudioContext over webkitAudioContext', async () => {
        const standard = makeAudioContext();
        const legacy = makeAudioContext();
        setGlobal(
            'AudioContext',
            jest.fn(() => standard.ctx)
        );
        setGlobal(
            'webkitAudioContext',
            jest.fn(() => legacy.ctx)
        );
        const mod = await freshModule();

        mod.primePomodoroAlert();

        expect(standard.ctx.resume).toHaveBeenCalledTimes(1);
        expect(legacy.ctx.resume).not.toHaveBeenCalled();
    });

    it('does nothing for sound when the browser has no audio context', async () => {
        setGlobal('AudioContext', undefined);
        setGlobal('webkitAudioContext', undefined);
        const mod = await freshModule();

        expect(() => mod.primePomodoroAlert()).not.toThrow();
        expect(() => mod.playPomodoroAlarm()).not.toThrow();
    });

    it('drops a context that fails to start and tries again next time', async () => {
        const { ctx, oscillators } = makeAudioContext();
        const Ctor = jest
            .fn()
            .mockImplementationOnce(() => {
                throw new Error('blocked');
            })
            .mockImplementation(() => ctx);
        setGlobal('AudioContext', Ctor);
        const mod = await freshModule();

        expect(() => mod.primePomodoroAlert()).not.toThrow();
        mod.playPomodoroAlarm();
        expect(oscillators).toHaveLength(0);

        mod.primePomodoroAlert();
        expect(Ctor).toHaveBeenCalledTimes(2);
        mod.playPomodoroAlarm();
        expect(oscillators).toHaveLength(6);
    });

    it('drops a context whose resume throws', async () => {
        const broken = makeAudioContext();
        broken.ctx.resume.mockImplementation(() => {
            throw new Error('closed');
        });
        const good = makeAudioContext();
        const Ctor = jest
            .fn()
            .mockImplementationOnce(() => broken.ctx)
            .mockImplementation(() => good.ctx);
        setGlobal('AudioContext', Ctor);
        const mod = await freshModule();

        mod.primePomodoroAlert();
        mod.playPomodoroAlarm();
        expect(broken.oscillators).toHaveLength(0);

        mod.primePomodoroAlert();
        expect(Ctor).toHaveBeenCalledTimes(2);
    });

    it('asks for notification permission when it has not been decided', () => {
        const requestPermission = jest.fn().mockResolvedValue('granted');
        setGlobal('Notification', {
            permission: 'default',
            requestPermission,
        });

        primePomodoroAlert();

        expect(requestPermission).toHaveBeenCalledTimes(1);
    });

    it.each(['granted', 'denied'])(
        'does not ask again when permission is %s',
        (permission) => {
            const requestPermission = jest.fn().mockResolvedValue(permission);
            setGlobal('Notification', { permission, requestPermission });

            primePomodoroAlert();

            expect(requestPermission).not.toHaveBeenCalled();
        }
    );

    it('ignores a refused permission request', async () => {
        const requestPermission = jest
            .fn()
            .mockRejectedValue(new Error('refused'));
        setGlobal('Notification', {
            permission: 'default',
            requestPermission,
        });

        primePomodoroAlert();
        await Promise.resolve();

        expect(requestPermission).toHaveBeenCalledTimes(1);
    });

    it('does not fail where notifications do not exist', () => {
        removeGlobal('Notification');

        expect(() => primePomodoroAlert()).not.toThrow();
    });
});

describe('playPomodoroAlarm', () => {
    it('does nothing before the alert was primed', async () => {
        const { ctx, oscillators } = makeAudioContext();
        setGlobal(
            'AudioContext',
            jest.fn(() => ctx)
        );
        const mod = await freshModule();

        mod.playPomodoroAlarm();

        expect(oscillators).toHaveLength(0);
        expect(ctx.resume).not.toHaveBeenCalled();
    });

    it('plays three pairs of beeps on a sine tone', async () => {
        const { ctx, oscillators, gains } = makeAudioContext();
        setGlobal(
            'AudioContext',
            jest.fn(() => ctx)
        );
        const mod = await freshModule();
        mod.primePomodoroAlert();
        ctx.resume.mockClear();

        mod.playPomodoroAlarm();

        expect(ctx.resume).toHaveBeenCalledTimes(1);
        expect(oscillators).toHaveLength(6);
        expect(gains).toHaveLength(6);

        const expectedStarts = [10.05, 10.25, 10.75, 10.95, 11.45, 11.65];
        oscillators.forEach((oscillator, i) => {
            const at = expectedStarts[i];
            expect(oscillator.type).toBe('sine');
            expect(oscillator.frequency.value).toBe(880);
            expect(oscillator.start).toHaveBeenCalledTimes(1);
            expect(oscillator.start.mock.calls[0][0]).toBeCloseTo(at, 5);
            expect(oscillator.stop.mock.calls[0][0]).toBeCloseTo(at + 0.16, 5);
            expect(oscillator.connect).toHaveBeenCalledWith(gains[i]);
            expect(gains[i].connect).toHaveBeenCalledWith(ctx.destination);

            const { setValueAtTime, exponentialRampToValueAtTime } =
                gains[i].gain;
            expect(setValueAtTime).toHaveBeenCalledTimes(1);
            expect(setValueAtTime.mock.calls[0][0]).toBe(0.0001);
            expect(setValueAtTime.mock.calls[0][1]).toBeCloseTo(at, 5);
            expect(exponentialRampToValueAtTime).toHaveBeenCalledTimes(2);
            expect(exponentialRampToValueAtTime.mock.calls[0][0]).toBe(0.3);
            expect(exponentialRampToValueAtTime.mock.calls[0][1]).toBeCloseTo(
                at + 0.02,
                5
            );
            expect(exponentialRampToValueAtTime.mock.calls[1][0]).toBe(0.0001);
            expect(exponentialRampToValueAtTime.mock.calls[1][1]).toBeCloseTo(
                at + 0.15,
                5
            );
        });
    });

    it('stays quiet without throwing when the audio graph fails', async () => {
        const { ctx } = makeAudioContext();
        ctx.createOscillator.mockImplementation(() => {
            throw new Error('no audio device');
        });
        setGlobal(
            'AudioContext',
            jest.fn(() => ctx)
        );
        const mod = await freshModule();
        mod.primePomodoroAlert();

        expect(() => mod.playPomodoroAlarm()).not.toThrow();
    });
});

describe('showPomodoroNotification', () => {
    const makeNotification = (permission: string) => {
        const instances: any[] = [];
        const Ctor: any = jest.fn(function (this: any, title, options) {
            this.title = title;
            this.options = options;
            this.close = jest.fn();
            instances.push(this);
        });
        Ctor.permission = permission;
        setGlobal('Notification', Ctor);
        return { Ctor, instances };
    };

    const setServiceWorker = (value: unknown) => {
        Object.defineProperty(navigator, 'serviceWorker', {
            value,
            configurable: true,
        });
    };

    beforeEach(() => {
        window.history.pushState({}, '', '/tasks?view=today');
    });

    afterEach(() => {
        delete (navigator as unknown as Win).serviceWorker;
    });

    it('does nothing where notifications do not exist', async () => {
        removeGlobal('Notification');

        await expect(
            showPomodoroNotification('Done', 'Take a break')
        ).resolves.toBeUndefined();
    });

    it.each(['default', 'denied'])(
        'does nothing when permission is %s',
        async (permission) => {
            const { Ctor } = makeNotification(permission);
            const getRegistration = jest.fn();
            setServiceWorker({ getRegistration });

            await showPomodoroNotification('Done', 'Take a break');

            expect(Ctor).not.toHaveBeenCalled();
            expect(getRegistration).not.toHaveBeenCalled();
        }
    );

    it('shows it through the service worker when there is one', async () => {
        const { Ctor } = makeNotification('granted');
        const showNotification = jest.fn().mockResolvedValue(undefined);
        setServiceWorker({
            getRegistration: jest.fn().mockResolvedValue({ showNotification }),
        });

        await showPomodoroNotification('Done', 'Take a break');

        expect(showNotification).toHaveBeenCalledTimes(1);
        expect(showNotification).toHaveBeenCalledWith('Done', {
            body: 'Take a break',
            tag: 'tududi-pomodoro',
            requireInteraction: true,
            icon: '/assets/icon-logo.png',
            data: { url: '/tasks?view=today' },
        });
        expect(Ctor).not.toHaveBeenCalled();
    });

    it('opens a plain notification when no service worker is registered', async () => {
        const { Ctor, instances } = makeNotification('granted');
        setServiceWorker({
            getRegistration: jest.fn().mockResolvedValue(undefined),
        });

        await showPomodoroNotification('Done', 'Take a break');

        expect(Ctor).toHaveBeenCalledTimes(1);
        expect(Ctor).toHaveBeenCalledWith('Done', {
            body: 'Take a break',
            tag: 'tududi-pomodoro',
            requireInteraction: true,
            icon: '/assets/icon-logo.png',
            data: { url: '/tasks?view=today' },
        });
        expect(instances).toHaveLength(1);
    });

    it('opens a plain notification where there is no service worker support', async () => {
        const { Ctor } = makeNotification('granted');

        await showPomodoroNotification('Done', 'Take a break');

        expect(Ctor).toHaveBeenCalledTimes(1);
    });

    it('brings the app back and closes the notification when clicked', async () => {
        const { instances } = makeNotification('granted');
        const focus = jest.spyOn(window, 'focus').mockImplementation(() => {});

        await showPomodoroNotification('Done', 'Take a break');
        const [notification] = instances;
        expect(focus).not.toHaveBeenCalled();
        expect(notification.close).not.toHaveBeenCalled();

        notification.onclick();

        expect(focus).toHaveBeenCalledTimes(1);
        expect(notification.close).toHaveBeenCalledTimes(1);
    });

    it('swallows a browser that refuses the notification', async () => {
        const Ctor: any = jest.fn(() => {
            throw new TypeError('Illegal constructor');
        });
        Ctor.permission = 'granted';
        setGlobal('Notification', Ctor);

        await expect(
            showPomodoroNotification('Done', 'Take a break')
        ).resolves.toBeUndefined();
        expect(Ctor).toHaveBeenCalledTimes(1);
    });

    it('swallows a failing service worker lookup', async () => {
        makeNotification('granted');
        setServiceWorker({
            getRegistration: jest.fn().mockRejectedValue(new Error('gone')),
        });

        await expect(
            showPomodoroNotification('Done', 'Take a break')
        ).resolves.toBeUndefined();
    });
});
