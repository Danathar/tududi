// services/secretRotation.js finds stored secrets from a fixed list of
// tables, columns and settings rows. Once it has rewritten everything it can
// read, it moves the startup check value to the new key and
// scripts/secrets-rotate.js says the old key can be removed. A secret the
// list does not name is never read, so it never counts as unreadable: it
// stays under the old key, and removing that key loses it.
//
// These tests tie the list to the code that encrypts. Every backend file
// that encrypts a value is pinned below with the places it writes, and the
// rotation must visit each of them. A new file that encrypts, or a place
// dropped from the rotation, fails here.

const fs = require('fs');
const path = require('path');

const BACKEND = path.join(__dirname, '../../..');

// Files that only define or run the ciphers, not store a secret.
const NOT_WRITERS = new Set([
    'shared/crypto/secretCipher.js',
    'shared/crypto/keyCanary.js', // the startup check value, moved by moveCanary
    'services/secretRotation.js',
]);

// Each file that encrypts a value, and where that value is stored.
// `table.column`, or `settings.<key>` for a secret inside a settings row.
const WRITERS = {
    'models/user.js': ['users.telegram_bot_token'],
    'modules/apprise/service.js': ['users.apprise_url', 'users.apprise_key'],
    'modules/caldav/api/remote-calendar-controller.js': [
        'caldav_remote_calendars.password_encrypted',
    ],
    'modules/caldav/services/encryption-service.js': [
        'caldav_remote_calendars.password_encrypted',
    ],
    'modules/calendar-feeds/service.js': ['calendar_feeds.url_encrypted'],
    'modules/mfa/service.js': ['user_mfa.secret_encrypted'],
    'modules/oauth/service.js': ['oauth_clients.client_secret'],
    'modules/oidc/configService.js': ['settings.oidc_config'],
    'modules/push/vapid.js': ['settings.vapid_keys'],
    'modules/users/service.js': ['users.ai_api_key'],
    'modules/webhooks/service.js': ['webhooks.url', 'webhooks.secret'],
};

const CIPHER_MODULE =
    /(?:shared\/crypto\/secretCipher|services\/encryption-service)['"]\s*\)/;

function sourceFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'tests', 'coverage'].includes(entry.name)) {
            continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) sourceFiles(full, out);
        else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

// True when the file imports one of the ciphers and calls its encrypt,
// whether through the imported name or a destructured `encrypt`.
function encrypts(source) {
    if (!CIPHER_MODULE.test(source)) return false;
    const names = [];
    const binding =
        /(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"][^'"]*(?:shared\/crypto\/secretCipher|services\/encryption-service)['"]\s*\)/g;
    for (const match of source.matchAll(binding)) names.push(match[1]);
    const destructured =
        /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"][^'"]*(?:shared\/crypto\/secretCipher|services\/encryption-service)['"]\s*\)/g;
    for (const match of source.matchAll(destructured)) {
        for (const part of match[1].split(',')) {
            const [imported, local] = part.split(':').map((s) => s.trim());
            if (imported === 'encrypt') names.push(`!${local || imported}`);
        }
    }
    return names.some((name) =>
        name.startsWith('!')
            ? new RegExp(`\\b${name.slice(1)}\\(`).test(source)
            : new RegExp(`\\b${name}\\.encrypt\\(`).test(source)
    );
}

// Every place rotateSecrets reads, recorded from the queries it sends.
async function placesRotated() {
    const secretCipher = require('../../../shared/crypto/secretCipher');
    jest.spyOn(secretCipher, 'hasKeyMaterial').mockReturnValue(true);
    jest.spyOn(secretCipher, 'keySource').mockReturnValue(
        'TUDUDI_ENCRYPTION_KEY'
    );
    const { rotateSecrets } = require('../../../services/secretRotation');

    const places = new Set();
    const sequelize = {
        query: async (sql, options = {}) => {
            const column = /^SELECT id, "(\w+)" AS value FROM "(\w+)"/.exec(
                sql
            );
            if (column) places.add(`${column[2]}.${column[1]}`);
            else if (/^SELECT value FROM settings/.test(sql)) {
                places.add(`settings.${options.replacements.key}`);
            }
            return [];
        },
    };
    await rotateSecrets(sequelize, { dryRun: true });
    return places;
}

describe('secret rotation registry', () => {
    it('knows every backend file that encrypts a stored value', () => {
        const found = sourceFiles(BACKEND)
            .map((file) =>
                path.relative(BACKEND, file).split(path.sep).join('/')
            )
            .filter((rel) => !NOT_WRITERS.has(rel))
            .filter((rel) =>
                encrypts(fs.readFileSync(path.join(BACKEND, rel), 'utf8'))
            )
            .sort();

        // A file listed here but not found: drop it from WRITERS.
        // A file found but not listed: add it to WRITERS with the places it
        // writes, and make sure services/secretRotation.js rotates them.
        expect(found).toEqual(Object.keys(WRITERS).sort());
    });

    it('rotates every place an encrypting file writes', async () => {
        const rotated = await placesRotated();
        const written = [...new Set(Object.values(WRITERS).flat())].sort();
        const missing = written.filter((place) => !rotated.has(place));

        // Anything listed here is encrypted but never rotated: add it to
        // COLUMNS or SETTING_FIELDS in services/secretRotation.js.
        expect(missing).toEqual([]);
    });

    it('spots encrypt calls through an imported name or a destructured import', () => {
        expect(
            encrypts(
                "const c = require('../../shared/crypto/secretCipher');\nc.encrypt(x);"
            )
        ).toBe(true);
        expect(
            encrypts(
                "const { encrypt: seal } = require('../shared/crypto/secretCipher');\nseal(x);"
            )
        ).toBe(true);
        expect(
            encrypts(
                "const enc = require('../services/encryption-service');\nenc.encrypt(p);"
            )
        ).toBe(true);
        expect(
            encrypts(
                "const c = require('../../shared/crypto/secretCipher');\nc.decrypt(x);"
            )
        ).toBe(false);
    });
});
