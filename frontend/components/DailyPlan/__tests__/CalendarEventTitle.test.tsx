import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import CalendarEventTitle from '../CalendarEventTitle';

describe('CalendarEventTitle', () => {
    it('opens the event link in a new tab', () => {
        render(
            <CalendarEventTitle
                event={{
                    title: 'Standup',
                    link: 'https://meet.google.com/abc-defg-hij',
                }}
            />
        );
        const link = screen.getByRole('link', { name: 'Standup' });
        expect(link).toHaveAttribute(
            'href',
            'https://meet.google.com/abc-defg-hij'
        );
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('shows plain text without a web link', () => {
        render(
            <CalendarEventTitle
                event={{ title: 'Lunch', link: 'javascript:alert(1)' }}
            />
        );
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        expect(screen.getByText('Lunch')).toBeInTheDocument();
    });

    it.each([
        'JAVASCRIPT:alert(1)',
        ' javascript:alert(1)',
        'java\tscript:alert(1)',
        'data:text/html,hello',
        'vbscript:msgbox(1)',
        '//example.com/a',
        '/profile',
        'javascript:open("https://example.com")',
    ])('does not link to %j', (link) => {
        render(<CalendarEventTitle event={{ title: 'Lunch', link }} />);
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it('links to a plain http address', () => {
        render(
            <CalendarEventTitle
                event={{ title: 'Standup', link: 'http://example.com/meet' }}
            />
        );
        expect(screen.getByRole('link', { name: 'Standup' })).toHaveAttribute(
            'href',
            'http://example.com/meet'
        );
    });

    it('keeps the given class on a linked title', () => {
        render(
            <CalendarEventTitle
                event={{ title: 'Standup', link: 'https://example.com/meet' }}
                className="truncate"
            />
        );
        expect(screen.getByRole('link', { name: 'Standup' })).toHaveClass(
            'truncate',
            'hover:underline'
        );
    });

    it('adds no class to plain text unless given one', () => {
        render(<CalendarEventTitle event={{ title: 'Lunch' }} />);
        expect(screen.getByText('Lunch')).toHaveAttribute('class', '');
    });
});
