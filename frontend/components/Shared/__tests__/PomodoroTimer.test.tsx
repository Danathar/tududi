import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import PomodoroTimer from '../PomodoroTimer';
import {
    playPomodoroAlarm,
    primePomodoroAlert,
    showPomodoroNotification,
} from '../../../utils/pomodoroAlert';

jest.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('../../../utils/pomodoroAlert', () => ({
    playPomodoroAlarm: jest.fn(),
    primePomodoroAlert: jest.fn(),
    showPomodoroNotification: jest.fn().mockResolvedValue(undefined),
}));

describe('PomodoroTimer', () => {
    beforeEach(() => {
        localStorage.clear();
        jest.clearAllMocks();
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-09T10:00:00Z'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('ends on time from the clock and sounds the alarm with a notification', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));
        expect(primePomodoroAlert).toHaveBeenCalledTimes(1);

        // A background tab may run only a few ticks; the clock still counts
        act(() => {
            jest.setSystemTime(new Date('2026-12-09T10:25:00Z'));
            jest.advanceTimersByTime(1000);
        });

        expect(screen.getByText('00:00')).toBeInTheDocument();
        expect(screen.getByText(/pomodoro.complete$/)).toBeInTheDocument();
        expect(playPomodoroAlarm).toHaveBeenCalledTimes(1);
        expect(showPomodoroNotification).toHaveBeenCalledWith(
            'pomodoro.complete',
            'pomodoro.completeMessage'
        );

        // The session is over: the button offers play again, and later
        // ticks do not sound the alarm a second time
        expect(screen.getByLabelText('pomodoro.play')).toBeInTheDocument();
        expect(screen.queryByLabelText('pomodoro.pause')).toBeNull();
        act(() => {
            jest.advanceTimersByTime(5000);
        });
        expect(playPomodoroAlarm).toHaveBeenCalledTimes(1);
        expect(showPomodoroNotification).toHaveBeenCalledTimes(1);
    });

    it('restarts a finished timer from a full session without replaying the alarm', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));
        act(() => {
            jest.setSystemTime(new Date('2026-12-09T10:25:00Z'));
            jest.advanceTimersByTime(1000);
        });
        expect(playPomodoroAlarm).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByLabelText('pomodoro.play'));
        act(() => {
            jest.advanceTimersByTime(1000);
        });

        expect(playPomodoroAlarm).toHaveBeenCalledTimes(1);
        expect(showPomodoroNotification).toHaveBeenCalledTimes(1);
        expect(screen.getByLabelText('pomodoro.pause')).toBeInTheDocument();
        expect(screen.queryByText(/pomodoro.complete$/)).toBeNull();
    });

    it('shows the time left at once when it starts, without waiting a second', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);

        // The first read of the clock (the Play click) is at 10:00, every
        // read after it is 25 minutes later
        const start = Date.now();
        jest.spyOn(Date, 'now')
            .mockReturnValueOnce(start)
            .mockReturnValue(start + 25 * 60 * 1000);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));

        expect(screen.getByText('00:00')).toBeInTheDocument();
        expect(playPomodoroAlarm).toHaveBeenCalledTimes(1);
    });

    it('shows the time left while it runs', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));

        act(() => {
            jest.setSystemTime(new Date('2026-12-09T10:09:59Z'));
            jest.advanceTimersByTime(1000);
        });

        expect(screen.getByText('15:00')).toBeInTheDocument();
        expect(playPomodoroAlarm).not.toHaveBeenCalled();
    });

    // Every timer state written to storage from this point on
    const recordSavedTimes = () => {
        const setItem = jest.spyOn(Storage.prototype, 'setItem');
        return () =>
            setItem.mock.calls.map(([, value]) => JSON.parse(value).timeLeft);
    };

    it('resumes a paused timer from where it stopped', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));
        act(() => {
            jest.setSystemTime(new Date('2026-12-09T10:09:59Z'));
            jest.advanceTimersByTime(1000);
        });
        fireEvent.click(screen.getByLabelText('pomodoro.pause'));

        const savedTimes = recordSavedTimes();
        fireEvent.click(screen.getByLabelText('pomodoro.play'));

        expect(screen.getByText('15:00')).toBeInTheDocument();
        // Not even for a moment is a full session stored
        expect(savedTimes().length).toBeGreaterThan(0);
        expect(new Set(savedTimes())).toEqual(new Set([15 * 60]));
    });

    it('never stores a running timer at zero when a finished one restarts', () => {
        const { container } = render(<PomodoroTimer />);
        fireEvent.click(container.firstChild as HTMLElement);
        fireEvent.click(screen.getByLabelText('pomodoro.play'));
        act(() => {
            jest.setSystemTime(new Date('2026-12-09T10:25:00Z'));
            jest.advanceTimersByTime(1000);
        });

        const savedTimes = recordSavedTimes();
        fireEvent.click(screen.getByLabelText('pomodoro.play'));

        expect(savedTimes().length).toBeGreaterThan(0);
        expect(new Set(savedTimes())).toEqual(new Set([25 * 60]));
    });
});
