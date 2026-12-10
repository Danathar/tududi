import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import KeyboardShortcutsTab from '../KeyboardShortcutsTab';
import { getDefaultConfig } from '../../../../utils/keyboardShortcutsService';

jest.mock('react-i18next', () => {
    const t = (key: string, fallback?: string) => fallback ?? key;
    const value = { t };
    return { useTranslation: () => value };
});

describe('KeyboardShortcutsTab recorder', () => {
    it('stores the letter when Option types a symbol on a Mac', () => {
        Object.defineProperty(navigator, 'platform', {
            value: 'MacIntel',
            configurable: true,
        });
        const onChange = jest.fn();
        render(
            <KeyboardShortcutsTab
                isActive
                config={getDefaultConfig()}
                onChange={onChange}
            />
        );

        fireEvent.click(screen.getAllByText('Edit')[0]);
        fireEvent.click(screen.getByText('Record'));
        fireEvent.keyDown(document, {
            key: '\u02c7',
            code: 'KeyT',
            keyCode: 84,
            altKey: true,
            shiftKey: true,
        });
        fireEvent.click(screen.getByText('Save'));

        expect(onChange.mock.calls[0][0].shortcuts[0]).toEqual({
            action: 'inbox',
            key: 't',
            modifiers: { alt: true, shift: true, ctrl: false, meta: false },
        });
    });
});
