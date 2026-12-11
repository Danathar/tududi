import {
    DEFAULT_SHORTCUTS,
    formatShortcutDisplay,
    getShortcutKey,
    matchesShortcut,
} from '../keyboardShortcutsService';

const setPlatform = (platform: string) => {
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
};

describe('formatShortcutDisplay', () => {
    it('uses Mac key names on a Mac', () => {
        setPlatform('MacIntel');
        expect(formatShortcutDisplay(DEFAULT_SHORTCUTS[1])).toBe('Option + Shift + T');
    });

    it('uses Alt elsewhere', () => {
        setPlatform('Win32');
        expect(formatShortcutDisplay(DEFAULT_SHORTCUTS[1])).toBe('Alt + Shift + T');
    });
});

const keydown = (init: KeyboardEventInit & { keyCode?: number }) =>
    new KeyboardEvent('keydown', { altKey: true, shiftKey: true, ...init });

describe('Option shortcuts on a Mac', () => {
    const task = DEFAULT_SHORTCUTS[1];

    beforeEach(() => setPlatform('MacIntel'));

    it('matches when Option turns the letter into a symbol', () => {
        const event = keydown({ key: '\u02c7', code: 'KeyT', keyCode: 84 });
        expect(matchesShortcut(event, task)).toBe(true);
        expect(matchesShortcut(event, { ...task, key: 'T' })).toBe(true);
        expect(matchesShortcut(event, { ...task, key: 'p' })).toBe(false);
    });

    it('still matches a shortcut stored as the symbol itself', () => {
        const event = keydown({ key: '\u00c5', code: 'KeyA', keyCode: 65 });
        expect(matchesShortcut(event, { ...task, key: '\u00e5' })).toBe(true);
    });

    it.each([
        // AZERTY: the layout's letter wins over the US key position
        ['a', { key: '\u00c6', code: 'KeyQ', keyCode: 65 }],
        ['z', { key: '\u00c5', code: 'KeyW', keyCode: 90 }],
        // Dead keys carry no letter keyCode
        ['e', { key: 'Dead', code: 'KeyE', keyCode: 229 }],
        ['n', { key: '\u02dc', code: 'KeyN' }],
        // A plain letter is already right
        ['a', { key: 'A', code: 'KeyQ', keyCode: 81 }],
        // Not a letter key
        ['!', { key: '!', code: 'Digit1', keyCode: 49 }],
        ['arrowup', { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 }],
        ['\u00bf', { key: '\u00bf', code: 'KeyAB' }],
        ['\u00bf', { key: '\u00bf', code: 'XKeyA' }],
    ])('reads %s from %o', (expected, init) => {
        expect(getShortcutKey(keydown(init))).toBe(expected);
    });

    it('leaves the key alone without Option', () => {
        const event = keydown({
            altKey: false,
            key: '\u0415',
            code: 'KeyT',
            keyCode: 84,
        });
        expect(getShortcutKey(event)).toBe('\u0435');
    });
});

describe('Alt shortcuts elsewhere', () => {
    it('keeps the letter the layout reports', () => {
        setPlatform('Win32');
        const event = keydown({ key: '\u0415', code: 'KeyT', keyCode: 84 });
        expect(getShortcutKey(event)).toBe('\u0435');
    });
});
