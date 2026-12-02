'use strict';

const https = require('https');
const { User } = require('../../models');
const telegramPoller = require('../../modules/telegram/telegramPoller');
const { createTestUser } = require('../helpers/testUtils');

const KEY_VARS = [
    'TUDUDI_ENCRYPTION_KEY',
    'TUDUDI_OIDC_SECRET_ENCRYPTION_KEY',
    'TUDUDI_SESSION_SECRET',
];

const TOKEN = '123456:ABC-shared-bot-token';
const OTHER_TOKEN = '654321:XYZ-another-bot-token';
const CHAT_ID = '777000111';

function withKeys(keys) {
    const env = { ...process.env };
    KEY_VARS.forEach((name) => delete env[name]);
    jest.replaceProperty(process, 'env', { ...env, ...keys });
}

const startMessage = (chatId) => ({
    message: {
        from: { id: 1, username: 'someone' },
        chat: { id: Number(chatId) },
        text: '/start',
        message_id: 1,
    },
});

// processMessage reads the user the way the poller does, from the database.
const freshUser = (id) => User.findByPk(id);

describe('Telegram chat ownership with an encrypted bot token', () => {
    let requestSpy;

    beforeEach(() => {
        withKeys({ TUDUDI_SESSION_SECRET: 'session' });
        requestSpy = jest
            .spyOn(https, 'request')
            .mockImplementation((url, options, callback) => {
                const res = {
                    on: (event, handler) => {
                        if (event === 'data')
                            handler(JSON.stringify({ ok: true, result: {} }));
                        if (event === 'end') handler();
                        return res;
                    },
                };
                callback(res);
                const req = { on: () => req, write: () => {}, end: () => {} };
                return req;
            });
        jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => jest.restoreAllMocks());

    it('does not let a second user with the same token bind a chat the first one owns', async () => {
        const stamp = Date.now();
        const owner = await createTestUser({
            email: `tg-owner_${stamp}@example.com`,
            telegram_bot_token: TOKEN,
            telegram_chat_id: CHAT_ID,
        });
        const second = await createTestUser({
            email: `tg-second_${stamp}@example.com`,
            telegram_bot_token: TOKEN,
        });

        await telegramPoller._processMessage(
            await freshUser(second.id),
            startMessage(CHAT_ID)
        );

        expect((await freshUser(second.id)).telegram_chat_id).toBeNull();
        expect((await freshUser(owner.id)).telegram_chat_id).toBe(CHAT_ID);
        expect(requestSpy).not.toHaveBeenCalled();
    });

    it('still binds the chat for a user whose token differs from the owner', async () => {
        const stamp = Date.now();
        await createTestUser({
            email: `tg-owner2_${stamp}@example.com`,
            telegram_bot_token: TOKEN,
            telegram_chat_id: CHAT_ID,
        });
        const other = await createTestUser({
            email: `tg-other_${stamp}@example.com`,
            telegram_bot_token: OTHER_TOKEN,
        });

        await telegramPoller._processMessage(
            await freshUser(other.id),
            startMessage(CHAT_ID)
        );

        expect((await freshUser(other.id)).telegram_chat_id).toBe(CHAT_ID);
    });
});
