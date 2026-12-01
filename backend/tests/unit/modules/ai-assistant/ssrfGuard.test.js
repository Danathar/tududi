const dns = require('dns');
const mockCreate = jest.fn();

jest.mock('openai', () => jest.fn());

const OpenAI = require('openai');
const { createTestUser } = require('../../../helpers/testUtils');
const aiAssistantService = require('../../../../modules/ai-assistant/service');
const secretCipher = require('../../../../shared/crypto/secretCipher');
const { getConfig } = require('../../../../config/config');
const {
    PRIVATE_ADDRESS_MESSAGE,
} = require('../../../../modules/caldav/services/safe-request');

// A user-configured ai_base_url drives a server-side outbound request
// (getOpenAIClient in modules/ai-assistant/service.js), so it must be
// re-validated the same way modules/url/service.js validates user-supplied
// URLs before fetching them - otherwise any account could point the server
// at internal infrastructure (cloud metadata, other services on the host).
describe('AI Assistant - SSRF guard on user-configured base URL', () => {
    const savedEnv = {};
    const ENV_KEYS = [
        'LLM_API_KEY',
        'OPENAI_API_KEY',
        'LLM_BASE_URL',
        'OPENAI_BASE_URL',
        'TUDUDI_SESSION_SECRET',
    ];

    beforeEach(() => {
        ENV_KEYS.forEach((key) => {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        });
        process.env.TUDUDI_SESSION_SECRET = 'x'.repeat(64);

        mockCreate.mockReset();
        OpenAI.mockReset();
        OpenAI.mockImplementation(() => ({
            chat: { completions: { create: (...args) => mockCreate(...args) } },
        }));
    });

    afterEach(() => {
        ENV_KEYS.forEach((key) => {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        });
        jest.restoreAllMocks();
    });

    it('refuses to call out to a user-configured base URL that resolves to a private address', async () => {
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: '169.254.169.254', family: 4 },
        ]);
        const user = await createTestUser({
            email: 'ssrf-client@example.com',
            ai_api_key: secretCipher.encrypt('user-key'),
            ai_base_url: 'https://internal.example.com/v1',
        });

        await expect(
            aiAssistantService.generateProjectInsights(
                { projectName: 'Website redesign' },
                user.id
            )
        ).rejects.toMatchObject({ code: 'AI_BASE_URL_UNSAFE' });

        expect(mockCreate).not.toHaveBeenCalled();
    });

    it('rejects a user-configured private IP literal outright, with no DNS lookup', async () => {
        const lookupSpy = jest.spyOn(dns.promises, 'lookup');
        const user = await createTestUser({
            email: 'ssrf-client-ip@example.com',
            ai_api_key: secretCipher.encrypt('user-key'),
            ai_base_url: 'http://169.254.169.254/latest/meta-data/',
        });

        await expect(
            aiAssistantService.generateProjectInsights(
                { projectName: 'Website redesign' },
                user.id
            )
        ).rejects.toMatchObject({ code: 'AI_BASE_URL_UNSAFE' });

        expect(mockCreate).not.toHaveBeenCalled();
        expect(lookupSpy).not.toHaveBeenCalled();
    });

    it('allows a user-configured LAN base URL when CALDAV_ALLOW_PRIVATE_HOSTS is on (#2133)', async () => {
        const config = getConfig();
        config.caldav.allowPrivateHosts = true;
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: '192.168.1.20', family: 4 },
        ]);
        mockCreate.mockResolvedValue({
            choices: [{ message: { content: '{"insight":"ok"}' } }],
            model: 'test-model',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
        const user = await createTestUser({
            email: 'ssrf-client-lan@example.com',
            ai_api_key: secretCipher.encrypt('user-key'),
            ai_base_url: 'https://llm.home.example.com/v1',
        });

        try {
            await aiAssistantService.generateProjectInsights(
                { projectName: 'Website redesign' },
                user.id
            );
        } finally {
            config.caldav.allowPrivateHosts = false;
        }

        expect(mockCreate).toHaveBeenCalledTimes(1);
        expect(OpenAI).toHaveBeenCalledWith(
            expect.objectContaining({
                baseURL: 'https://llm.home.example.com/v1',
            })
        );
    });

    // The pre-check resolves DNS once. A rebinding host answers it with a
    // public address and the connection with a private one, so the socket
    // itself must refuse (dns.lookup is what the connection resolves with).
    async function getUserFetch(email) {
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: '93.184.216.34', family: 4 },
        ]);
        mockCreate.mockResolvedValue({
            choices: [{ message: { content: '{"insight":"ok"}' } }],
            model: 'test-model',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
        const user = await createTestUser({
            email,
            ai_api_key: secretCipher.encrypt('user-key'),
            ai_base_url: 'https://rebind.example.com/v1',
        });
        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            user.id
        );
        return OpenAI.mock.calls[0][0].fetch;
    }

    it('refuses the connection when the host answers a private address after the pre-check (DNS rebinding)', async () => {
        const safeFetch = await getUserFetch('ssrf-rebind@example.com');
        const socketLookup = jest
            .spyOn(dns, 'lookup')
            .mockImplementation((hostname, options, callback) =>
                callback(null, [{ address: '127.0.0.1', family: 4 }])
            );

        await expect(
            safeFetch('https://rebind.example.com/v1/chat/completions', {
                method: 'POST',
                body: '{}',
            })
        ).rejects.toMatchObject({ message: PRIVATE_ADDRESS_MESSAGE });

        expect(socketLookup).toHaveBeenCalled();
    });

    it('still refuses a link-local answer at connect time when private hosts are allowed', async () => {
        const config = getConfig();
        const safeFetch = await getUserFetch('ssrf-rebind-ll@example.com');
        jest.spyOn(dns, 'lookup').mockImplementation(
            (hostname, options, callback) =>
                callback(null, [{ address: '169.254.169.254', family: 4 }])
        );
        config.caldav.allowPrivateHosts = true;

        try {
            await expect(
                safeFetch('https://rebind.example.com/v1/chat/completions', {
                    method: 'POST',
                    body: '{}',
                })
            ).rejects.toMatchObject({
                message: expect.stringContaining('link-local'),
            });
        } finally {
            config.caldav.allowPrivateHosts = false;
        }
    });

    it('still allows an operator-configured .env base URL pointing at localhost', async () => {
        process.env.LLM_API_KEY = 'env-key';
        process.env.LLM_BASE_URL = 'http://localhost:11434/v1';
        mockCreate.mockResolvedValue({
            choices: [{ message: { content: '{"insight":"ok"}' } }],
            model: 'test-model',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });

        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(mockCreate).toHaveBeenCalledTimes(1);
        expect(OpenAI).toHaveBeenCalledWith(
            expect.objectContaining({ baseURL: 'http://localhost:11434/v1' })
        );
    });
});
