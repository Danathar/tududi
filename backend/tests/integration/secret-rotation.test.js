const { QueryTypes } = require('sequelize');
const {
    sequelize,
    User,
    Setting,
    CalDAVCalendar,
    CalDAVRemoteCalendar,
    OAuthClient,
} = require('../../models');
const secretCipher = require('../../shared/crypto/secretCipher');
const caldavCipher = require('../../modules/caldav/services/encryption-service');
const {
    checkEncryptionKey,
    CANARY_SETTING,
} = require('../../shared/crypto/keyCanary');
const {
    rotateSecrets,
    encryptPlainSecretsOnStart,
} = require('../../services/secretRotation');
const { createTestUser } = require('../helpers/testUtils');

const KEY_VARS = [
    'TUDUDI_ENCRYPTION_KEY',
    'TUDUDI_OIDC_SECRET_ENCRYPTION_KEY',
    'TUDUDI_SESSION_SECRET',
];

function withKeys(keys) {
    const env = { ...process.env };
    KEY_VARS.forEach((name) => delete env[name]);
    jest.replaceProperty(process, 'env', { ...env, ...keys });
}

async function rawUser(id) {
    const [row] = await sequelize.query(
        'SELECT telegram_bot_token, ai_api_key FROM users WHERE id = :id',
        { type: QueryTypes.SELECT, replacements: { id } }
    );
    return row;
}

async function setRaw(id, column, value) {
    await sequelize.query(
        `UPDATE users SET "${column}" = :value WHERE id = :id`,
        {
            type: QueryTypes.UPDATE,
            replacements: { id, value },
        }
    );
}

const TOKEN = '123456:ABC-telegram-token';

describe('Telegram bot token at rest', () => {
    afterEach(() => jest.restoreAllMocks());

    it('is stored encrypted and read back plain', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg_${Date.now()}@example.com`,
        });
        await user.update({ telegram_bot_token: TOKEN });

        expect((await rawUser(user.id)).telegram_bot_token).toMatch(/^enc:v1:/);
        const reloaded = await User.findByPk(user.id);
        expect(reloaded.telegram_bot_token).toBe(TOKEN);
        expect(reloaded.toJSON().telegram_bot_token).toBe(TOKEN);
    });

    it('is encrypted through a bulk update too', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg-bulk_${Date.now()}@example.com`,
        });
        await User.update(
            { telegram_bot_token: TOKEN },
            { where: { id: user.id } }
        );

        expect((await rawUser(user.id)).telegram_bot_token).toMatch(/^enc:v1:/);
        expect((await User.findByPk(user.id)).telegram_bot_token).toBe(TOKEN);
    });

    it('reads a token saved before encryption as it is', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg-plain_${Date.now()}@example.com`,
        });
        await setRaw(user.id, 'telegram_bot_token', TOKEN);

        expect((await User.findByPk(user.id)).telegram_bot_token).toBe(TOKEN);
    });

    it('reads as null when the stored token was written under another key', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'somewhere else' });
        const foreign = secretCipher.encrypt(TOKEN);
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg-foreign_${Date.now()}@example.com`,
        });
        await setRaw(user.id, 'telegram_bot_token', foreign);

        expect((await User.findByPk(user.id)).telegram_bot_token).toBeNull();
    });

    it('stores no token when the token is cleared with a key set', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg-clear_${Date.now()}@example.com`,
        });
        await user.update({ telegram_bot_token: TOKEN });

        await user.update({ telegram_bot_token: null });

        expect((await rawUser(user.id)).telegram_bot_token).toBeNull();
        expect((await User.findByPk(user.id)).telegram_bot_token).toBeNull();
    });

    it('encrypts a value that already looks encrypted instead of keeping it', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const user = await createTestUser({
            email: `tg-enc_${Date.now()}@example.com`,
        });
        const encrypted = secretCipher.encrypt(TOKEN);
        await user.update({ telegram_bot_token: encrypted });

        const stored = (await rawUser(user.id)).telegram_bot_token;
        expect(stored).not.toBe(encrypted);
        expect(secretCipher.decrypt(stored)).toBe(encrypted);
        // Read back as the text that was given, never decrypted a second time.
        expect((await User.findByPk(user.id)).telegram_bot_token).toBe(
            encrypted
        );
    });

    it('stays plain on a server with no key', async () => {
        withKeys({});
        const user = await createTestUser({
            email: `tg-nokey_${Date.now()}@example.com`,
        });
        await user.update({ telegram_bot_token: TOKEN });

        expect((await rawUser(user.id)).telegram_bot_token).toBe(TOKEN);
    });
});

describe('secret rotation', () => {
    let user;

    beforeEach(async () => {
        await Setting.destroy({
            where: { key: [CANARY_SETTING, 'vapid_keys', 'oidc_config'] },
        });
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        user = await createTestUser({
            email: `rotate_${Date.now()}@example.com`,
        });
        await setRaw(user.id, 'ai_api_key', secretCipher.encrypt('sk-ai'));
        await setRaw(user.id, 'telegram_bot_token', TOKEN);
        await Setting.create({
            key: 'vapid_keys',
            value: JSON.stringify({
                publicKey: 'pub',
                privateKey: secretCipher.encrypt('vapid-private'),
            }),
        });
        await Setting.create({
            key: 'oidc_config',
            value: JSON.stringify({
                enabled: true,
                providers: [
                    {
                        slug: 'g',
                        clientSecret: secretCipher.encrypt('client-secret'),
                    },
                ],
            }),
        });
        await checkEncryptionKey(Setting);
    });

    afterEach(() => jest.restoreAllMocks());

    it('encrypts plain values at startup and leaves older-key values alone', async () => {
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        const before = await rawUser(user.id);

        await encryptPlainSecretsOnStart(sequelize);

        const after = await rawUser(user.id);
        expect(
            secretCipher.decryptWithSource(after.telegram_bot_token)
        ).toEqual({ plaintext: TOKEN, source: 'TUDUDI_ENCRYPTION_KEY' });
        expect(after.ai_api_key).toBe(before.ai_api_key);
    });

    it('reports without writing on a dry run', async () => {
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        const before = await rawUser(user.id);

        const report = await rotateSecrets(sequelize, { dryRun: true });

        expect(report.columns['users.ai_api_key']['reencrypted']).toBe(1);
        expect(report.changed).toBe(0);
        expect(await rawUser(user.id)).toEqual(before);
    });

    it('moves everything to the new key so the old one can go', async () => {
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        const report = await rotateSecrets(sequelize);
        expect(report.unreadable).toBe(0);
        expect(report.canaryMoved).toBe(true);

        // A different session secret now; only the new key is left.
        withKeys({
            TUDUDI_SESSION_SECRET: 'rotated',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        expect((await checkEncryptionKey(Setting)).status).toBe('ok');
        const after = await rawUser(user.id);
        expect(secretCipher.decrypt(after.ai_api_key)).toBe('sk-ai');
        expect((await User.findByPk(user.id)).telegram_bot_token).toBe(TOKEN);

        const vapid = JSON.parse(
            (await Setting.findOne({ where: { key: 'vapid_keys' } })).value
        );
        expect(secretCipher.decrypt(vapid.privateKey)).toBe('vapid-private');
        const oidc = JSON.parse(
            (await Setting.findOne({ where: { key: 'oidc_config' } })).value
        );
        expect(secretCipher.decrypt(oidc.providers[0].clientSecret)).toBe(
            'client-secret'
        );

        // A second run has nothing left to do.
        const again = await rotateSecrets(sequelize);
        expect(again.changed).toBe(0);
    });

    it('moves an OAuth client secret to the new key', async () => {
        const clientId = `rotate-client-${Date.now()}`;
        await OAuthClient.create({
            client_id: clientId,
            client_secret: secretCipher.encrypt('oauth-client-secret'),
            client_secret_expires_at: 0,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            metadata: {},
        });
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });

        const report = await rotateSecrets(sequelize);

        expect(
            report.columns['oauth_clients.client_secret'].reencrypted
        ).toBeGreaterThanOrEqual(1);
        const [row] = await sequelize.query(
            'SELECT client_secret FROM oauth_clients WHERE client_id = :clientId',
            { type: QueryTypes.SELECT, replacements: { clientId } }
        );
        expect(secretCipher.decryptWithSource(row.client_secret)).toEqual({
            plaintext: 'oauth-client-secret',
            source: 'TUDUDI_ENCRYPTION_KEY',
        });
        await OAuthClient.destroy({ where: { client_id: clientId } });
    });

    it('keeps the startup check on the old key while something cannot be read', async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'somewhere else' });
        const foreign = secretCipher.encrypt('foreign');
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        await setRaw(user.id, 'ai_api_key', foreign);

        const report = await rotateSecrets(sequelize);

        expect(report.unreadable).toBe(1);
        expect(report.canaryMoved).toBe(false);
        expect((await rawUser(user.id)).ai_api_key).toBe(foreign);
        expect((await checkEncryptionKey(Setting)).status).toBe('old-key');
    });

    it('converts CalDAV passwords saved in the older format', async () => {
        withKeys({});
        const legacy = caldavCipher.encrypt('dav-password');
        expect(caldavCipher.isLegacyEncrypted(legacy)).toBe(true);

        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        const calendar = await CalDAVCalendar.create({
            uid: `rotate-cal-${Date.now()}`,
            user_id: user.id,
            name: 'Cal',
            enabled: true,
            sync_direction: 'bidirectional',
            sync_interval_minutes: 15,
            conflict_resolution: 'last_write_wins',
        });
        const remote = await CalDAVRemoteCalendar.create({
            user_id: user.id,
            local_calendar_id: calendar.id,
            name: 'Remote',
            server_url: 'https://caldav.example.com',
            calendar_path: '/calendars/test/tasks/',
            username: 'u',
            password_encrypted: legacy,
            auth_type: 'basic',
            enabled: true,
            sync_direction: 'bidirectional',
        });

        await encryptPlainSecretsOnStart(sequelize);

        const stored = (await CalDAVRemoteCalendar.findByPk(remote.id))
            .password_encrypted;
        expect(stored).toMatch(/^enc:v1:/);
        expect(caldavCipher.decrypt(stored)).toBe('dav-password');
    });

    it('counts a CalDAV password in the older format that cannot be opened as unreadable', async () => {
        const broken = JSON.stringify({
            iv: '00'.repeat(16),
            encrypted: '00',
            authTag: '00'.repeat(16),
        });
        expect(caldavCipher.isLegacyEncrypted(broken)).toBe(true);
        const calendar = await CalDAVCalendar.create({
            uid: `rotate-broken-${Date.now()}`,
            user_id: user.id,
            name: 'Cal',
            enabled: true,
            sync_direction: 'bidirectional',
            sync_interval_minutes: 15,
            conflict_resolution: 'last_write_wins',
        });
        const remote = await CalDAVRemoteCalendar.create({
            user_id: user.id,
            local_calendar_id: calendar.id,
            name: 'Remote',
            server_url: 'https://caldav.example.com',
            calendar_path: '/calendars/test/broken/',
            username: 'u',
            password_encrypted: broken,
            auth_type: 'basic',
            enabled: true,
            sync_direction: 'bidirectional',
        });

        const report = await rotateSecrets(sequelize);

        expect(
            report.columns['caldav_remote_calendars.password_encrypted']
                .unreadable
        ).toBe(1);
        expect(report.unreadable).toBeGreaterThanOrEqual(1);
        expect(report.canaryMoved).toBe(false);
        expect(
            (await CalDAVRemoteCalendar.findByPk(remote.id)).password_encrypted
        ).toBe(broken);
    });

    it('skips a settings row that is not valid JSON', async () => {
        await Setting.update(
            { value: 'not json' },
            { where: { key: 'oidc_config' } }
        );

        const report = await rotateSecrets(sequelize);

        expect(report.columns['settings.oidc_config']).toBeUndefined();
        expect(
            (await Setting.findOne({ where: { key: 'oidc_config' } })).value
        ).toBe('not json');
    });

    it('skips an OIDC settings row with no providers', async () => {
        const noProviders = JSON.stringify({ enabled: false });
        await Setting.update(
            { value: noProviders },
            { where: { key: 'oidc_config' } }
        );

        const report = await rotateSecrets(sequelize);

        expect(report.columns['settings.oidc_config']).toBeUndefined();
        expect(
            (await Setting.findOne({ where: { key: 'oidc_config' } })).value
        ).toBe(noProviders);
    });

    it('keeps the SQL it runs out of the log', async () => {
        withKeys({
            TUDUDI_SESSION_SECRET: 'session',
            TUDUDI_ENCRYPTION_KEY: 'new key',
        });
        const query = jest.spyOn(sequelize, 'query');

        const report = await rotateSecrets(sequelize);

        // The settings rows were rewritten, so the settings UPDATE ran.
        expect(report.columns['settings.vapid_keys'].reencrypted).toBe(1);
        const updates = query.mock.calls.filter(([sql]) =>
            /^UPDATE settings/.test(sql)
        );
        expect(updates.length).toBeGreaterThan(0);
        query.mock.calls.forEach(([, options]) =>
            expect(options.logging).toBe(false)
        );
    });

    it('refuses to run with no key set', async () => {
        withKeys({});

        await expect(rotateSecrets(sequelize)).rejects.toThrow(
            'No encryption key is set: set TUDUDI_ENCRYPTION_KEY (or TUDUDI_SESSION_SECRET)'
        );
    });

    it('logs and carries on when the startup pass fails', async () => {
        const error = new Error('database went away');
        jest.spyOn(sequelize, 'query').mockRejectedValue(error);
        const logged = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        const report = await encryptPlainSecretsOnStart(sequelize);

        expect(report).toBeNull();
        expect(logged).toHaveBeenCalledWith(
            'Encryption: could not encrypt stored secrets:',
            error
        );
    });
});
