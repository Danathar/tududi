import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import TodayUnplanned from '../TodayUnplanned';

// Shows both the key and the fallback, so a test can tell which were asked for.
jest.mock('react-i18next', () => {
    const t = (key: string, fallback: string) => `${key}|${fallback}`;
    return { useTranslation: () => ({ t }) };
});

describe('TodayUnplanned', () => {
    it('labels an all-day event before its title', () => {
        render(
            <MemoryRouter>
                <TodayUnplanned
                    candidates={null}
                    events={[
                        {
                            uid: 'e-1',
                            title: 'Holiday',
                            all_day: true,
                            busy: false,
                            start: '2026-03-02',
                            end: '2026-03-03',
                            start_minute: null,
                            end_minute: null,
                            feed_uid: 'f-1',
                            feed_name: 'Work',
                            color: null,
                        },
                    ]}
                    freeMinutes={60}
                    hasFeeds
                    showsFeeds
                    calendarEnabled
                    hasDraft={false}
                />
            </MemoryRouter>
        );
        expect(screen.getByText('Holiday').parentElement?.textContent).toBe(
            'dailyPlan.allDay|All day · Holiday'
        );
    });
});
