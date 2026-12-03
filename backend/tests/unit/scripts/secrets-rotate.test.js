// scripts/secrets-rotate.js is the command docs/32-encryption-keys.md tells
// people to run before removing an old encryption key: step 4 says to take
// the old key away only after it reports "older keys can be removed". These
// tests pin when it says that, which exit code it returns, and that
// --dry-run reaches rotateSecrets. The rotation itself is covered in
// tests/integration/secret-rotation.test.js.

const path = require('path');

const SCRIPT = path.join(__dirname, '../../../scripts/secrets-rotate.js');
const MODELS = path.join(__dirname, '../../../models');
const ROTATION = path.join(__dirname, '../../../services/secretRotation');
const SAFE_TO_REMOVE =
    'Every secret now uses the current key; older keys can be removed.';

function report(overrides = {}) {
    return {
        key: 'TUDUDI_ENCRYPTION_KEY',
        columns: {
            'users.telegram_bot_token': { 'old-key': 2, reencrypted: 2 },
        },
        changed: 2,
        unreadable: 0,
        canaryMoved: true,
        ...overrides,
    };
}

// Loads the script with the database and the rotation replaced, and resolves
// once it calls process.exit.
function runScript({ argv = [], rotate }) {
    return new Promise((resolve) => {
        const rotateSecrets = jest.fn(rotate);
        const close = jest.fn(() => Promise.resolve());
        const out = [];
        const err = [];
        jest.spyOn(console, 'log').mockImplementation((line) => out.push(line));
        jest.spyOn(console, 'error').mockImplementation((...parts) =>
            err.push(parts.join(' '))
        );
        jest.replaceProperty(process, 'argv', ['node', SCRIPT, ...argv]);
        jest.spyOn(process, 'exit').mockImplementation((code) => {
            resolve({ code, out, err, rotateSecrets, close });
        });

        jest.isolateModules(() => {
            jest.doMock('dotenv', () => ({ config: jest.fn() }));
            jest.doMock(MODELS, () => ({ sequelize: { close } }));
            jest.doMock(ROTATION, () => ({ rotateSecrets }));
            require(SCRIPT);
        });
    });
}

describe('secrets-rotate script', () => {
    it('rewrites, exits 0 and says older keys can go when every value was opened', async () => {
        const result = await runScript({ rotate: async () => report() });

        expect(result.rotateSecrets).toHaveBeenCalledWith(expect.anything(), {
            dryRun: false,
        });
        expect(result.code).toBe(0);
        expect(result.close).toHaveBeenCalled();
        expect(result.err).toEqual([]);
        expect(result.out).toEqual([
            'Current key: TUDUDI_ENCRYPTION_KEY',
            '  users.telegram_bot_token: 2 older key, 2 re-encrypted',
            'Rewritten: 2',
            'The startup check now uses the current key.',
            SAFE_TO_REMOVE,
        ]);
    });

    it('passes --dry-run through and never says older keys can go', async () => {
        const result = await runScript({
            argv: ['--dry-run'],
            rotate: async () =>
                report({
                    columns: { 'users.ai_api_key': { 'old-key': 1 } },
                    changed: 0,
                    canaryMoved: false,
                }),
        });

        expect(result.rotateSecrets).toHaveBeenCalledWith(expect.anything(), {
            dryRun: true,
        });
        expect(result.code).toBe(0);
        expect(result.out).toEqual([
            'Dry run: nothing written. Current key: TUDUDI_ENCRYPTION_KEY',
            '  users.ai_api_key: 1 older key',
        ]);
    });

    it('exits 1 and keeps the old key when a value could not be opened', async () => {
        const result = await runScript({
            rotate: async () =>
                report({
                    columns: {
                        'settings.webhook_secret': {
                            current: 1,
                            unreadable: 1,
                        },
                    },
                    changed: 0,
                    unreadable: 1,
                    canaryMoved: false,
                }),
        });

        expect(result.code).toBe(1);
        expect(result.close).toHaveBeenCalled();
        expect(result.out).not.toContain(SAFE_TO_REMOVE);
        expect(result.out).toEqual([
            'Current key: TUDUDI_ENCRYPTION_KEY',
            '  settings.webhook_secret: 1 current key, 1 UNREADABLE',
            'Rewritten: 0',
        ]);
        expect(result.err).toEqual([
            '1 value(s) could not be opened with any configured key. Keep the old key set, or re-enter those secrets.',
        ]);
    });

    it('reports when there are no stored secrets', async () => {
        const result = await runScript({
            rotate: async () =>
                report({ columns: {}, changed: 0, canaryMoved: false }),
        });

        expect(result.code).toBe(0);
        expect(result.out).toEqual([
            'Current key: TUDUDI_ENCRYPTION_KEY',
            '  no stored secrets',
            'Rewritten: 0',
            SAFE_TO_REMOVE,
        ]);
    });

    it('exits 1 and reports the error when the rotation throws', async () => {
        const result = await runScript({
            rotate: async () => {
                throw new Error('No encryption key is set');
            },
        });

        expect(result.code).toBe(1);
        expect(result.out).toEqual([]);
        expect(result.err).toEqual([
            'Rotation failed: No encryption key is set',
        ]);
    });
});
