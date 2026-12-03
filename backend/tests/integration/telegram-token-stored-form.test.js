'use strict';

// The profile form accepts any text as the Telegram bot token, and the
// profile read hands the token back decrypted. Every stored secret (AI keys,
// two-factor secrets, webhook secrets, CalDAV passwords) uses the same
// encrypted format and key, so a value in that format must never be kept as
// given: anyone holding a copy of a stored secret (a database dump, a backup)
// could otherwise read its plain value back through their own profile.

const request = require('supertest');
const { QueryTypes } = require('sequelize');
const app = require('../../app');
const { sequelize } = require('../../models');
const secretCipher = require('../../shared/crypto/secretCipher');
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

describe('Telegram bot token given in the stored secret format', () => {
    let user;
    let agent;

    beforeEach(async () => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        user = await createTestUser({
            email: `tg-stored-form_${Date.now()}@example.com`,
        });
        agent = request.agent(app);
        await agent
            .post('/api/login')
            .send({ email: user.email, password: 'password123' });
    });

    afterEach(() => jest.restoreAllMocks());

    it('does not hand back the plain value of another stored secret', async () => {
        // Stands in for a value copied out of the database, such as another
        // user's AI key or two-factor secret.
        const otherSecret = 'JBSWY3DPEHPK3PXP-someone-elses-secret';
        const copied = secretCipher.encrypt(otherSecret);

        const update = await agent
            .patch('/api/profile')
            .send({ telegram_bot_token: copied });
        expect(update.status).toBe(200);
        expect(update.body.telegram_bot_token).toBe(copied);

        const profile = await agent.get('/api/profile');
        expect(profile.status).toBe(200);
        expect(profile.body.telegram_bot_token).toBe(copied);
        expect(JSON.stringify(profile.body)).not.toContain(otherSecret);

        const [row] = await sequelize.query(
            'SELECT telegram_bot_token FROM users WHERE id = :id',
            { type: QueryTypes.SELECT, replacements: { id: user.id } }
        );
        expect(row.telegram_bot_token).not.toBe(copied);
        expect(secretCipher.decrypt(row.telegram_bot_token)).toBe(copied);
    });
});
