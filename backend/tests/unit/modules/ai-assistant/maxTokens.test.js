const dns = require('dns');
const mockCreate = jest.fn();

jest.mock('openai', () => jest.fn());

const OpenAI = require('openai');
const { createTestUser } = require('../../../helpers/testUtils');
const aiAssistantService = require('../../../../modules/ai-assistant/service');
const secretCipher = require('../../../../shared/crypto/secretCipher');

describe('AI Assistant - configurable max_tokens', () => {
    const savedEnv = {};
    const ENV_KEYS = [
        'LLM_API_KEY',
        'LLM_BASE_URL',
        'LLM_MAX_TOKENS_DAILY_BRIEF',
        'LLM_MAX_TOKENS_TASK_INSIGHTS',
        'LLM_MAX_TOKENS_PROJECT_INSIGHTS',
        'LLM_DISABLE_THINKING',
        'LLM_EXTRA_BODY',
        'TUDUDI_SESSION_SECRET',
    ];

    beforeEach(() => {
        ENV_KEYS.forEach((key) => {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        });
        process.env.LLM_API_KEY = 'test-key';
        process.env.TUDUDI_SESSION_SECRET = 'x'.repeat(64);

        mockCreate.mockResolvedValue({
            choices: [{ message: { content: '{"insight":"ok"}' } }],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
        OpenAI.mockImplementation(() => ({
            chat: { completions: { create: (...args) => mockCreate(...args) } },
        }));
    });

    afterEach(() => {
        ENV_KEYS.forEach((key) => {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        });
    });

    it('defaults task insights to 1000 max_tokens when unset', async () => {
        await aiAssistantService.generateTaskInsights(
            { taskName: 'Write the report', taskStatus: 0, taskPriority: 1 },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 1000 })
        );
    });

    it('uses LLM_MAX_TOKENS_TASK_INSIGHTS when set', async () => {
        process.env.LLM_MAX_TOKENS_TASK_INSIGHTS = '222';

        await aiAssistantService.generateTaskInsights(
            { taskName: 'Write the report', taskStatus: 0, taskPriority: 1 },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 222 })
        );
    });

    it('defaults project insights to 600 max_tokens when unset', async () => {
        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 600 })
        );
    });

    it('uses LLM_MAX_TOKENS_PROJECT_INSIGHTS when set', async () => {
        process.env.LLM_MAX_TOKENS_PROJECT_INSIGHTS = '111';

        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 111 })
        );
    });

    it('falls back to the default when the env var is not a valid number', async () => {
        process.env.LLM_MAX_TOKENS_PROJECT_INSIGHTS = 'not-a-number';

        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 600 })
        );
    });

    it('defaults the daily brief to 1500 max_tokens when unset', async () => {
        const user = await createTestUser({ email: 'ai-tokens@example.com' });

        await aiAssistantService.generateDailyBrief(user.id);

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 1500 })
        );
    });

    it('uses LLM_MAX_TOKENS_DAILY_BRIEF when set', async () => {
        process.env.LLM_MAX_TOKENS_DAILY_BRIEF = '250';
        const user = await createTestUser({ email: 'ai-tokens-2@example.com' });

        await aiAssistantService.generateDailyBrief(user.id);

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({ max_tokens: 250 })
        );
    });

    it('does not send chat_template_kwargs by default', async () => {
        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        const params = mockCreate.mock.calls[0][0];
        expect(params.chat_template_kwargs).toBeUndefined();
    });

    it('sends chat_template_kwargs.enable_thinking=false when LLM_DISABLE_THINKING=true', async () => {
        process.env.LLM_DISABLE_THINKING = 'true';

        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(mockCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                chat_template_kwargs: { enable_thinking: false },
            })
        );
    });

    const projectInsightsParams = async (userId = null) => {
        await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            userId
        );
        return mockCreate.mock.calls[0][0];
    };

    it('adds LLM_EXTRA_BODY to the request body', async () => {
        process.env.LLM_EXTRA_BODY = '{"thinking":{"type":"disabled"}}';

        const params = await projectInsightsParams();

        expect(params.thinking).toEqual({ type: 'disabled' });
    });

    it('lets LLM_EXTRA_BODY win over LLM_DISABLE_THINKING', async () => {
        process.env.LLM_DISABLE_THINKING = 'true';
        process.env.LLM_EXTRA_BODY =
            '{"chat_template_kwargs":{"enable_thinking":true}}';

        const params = await projectInsightsParams();

        expect(params.chat_template_kwargs).toEqual({ enable_thinking: true });
    });

    it('does not let LLM_EXTRA_BODY replace fields tududi sets', async () => {
        process.env.LLM_EXTRA_BODY = JSON.stringify({
            model: 'other-model',
            messages: [],
            max_tokens: 99999,
            max_completion_tokens: 99999,
            response_format: { type: 'text' },
            stream: true,
            temperature: 0.1,
        });

        const params = await projectInsightsParams();

        expect(params.model).not.toBe('other-model');
        expect(params.messages).toHaveLength(2);
        expect(params.max_tokens).toBe(600);
        expect(params.max_completion_tokens).toBeUndefined();
        expect(params.response_format.type).toBe('json_schema');
        expect(params.stream).toBeUndefined();
        expect(params.temperature).toBe(0.1);
    });

    it.each(['["not", "an", "object"]', '{broken', 'null', '"text"'])(
        'ignores LLM_EXTRA_BODY set to %p',
        async (value) => {
            process.env.LLM_EXTRA_BODY = value;

            const params = await projectInsightsParams();

            expect(Object.keys(params).sort()).toEqual([
                'max_tokens',
                'messages',
                'model',
                'response_format',
            ]);
        }
    );

    it("sends LLM_EXTRA_BODY to the operator's own base URL", async () => {
        process.env.LLM_BASE_URL = 'http://localhost:11434/v1';
        process.env.LLM_EXTRA_BODY = '{"gateway_key":"operator-secret"}';

        const params = await projectInsightsParams();

        expect(params.gateway_key).toBe('operator-secret');
    });

    it("does not send LLM_EXTRA_BODY to a user's own base URL", async () => {
        process.env.LLM_EXTRA_BODY = '{"gateway_key":"operator-secret"}';
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: '93.184.216.34', family: 4 },
        ]);
        const user = await createTestUser({
            email: 'extra-body-user-url@example.com',
            ai_api_key: secretCipher.encrypt('user-key'),
            ai_base_url: 'https://user.example.com/v1',
        });

        const params = await projectInsightsParams(user.id);

        expect(params.gateway_key).toBeUndefined();
    });

    it('falls back to message.reasoning when content is null', async () => {
        mockCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: null,
                        reasoning:
                            '{"insight":"from reasoning field","next_action":"ship it","health":"on track","watch_out":null}',
                    },
                },
            ],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });

        const result = await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(result.insight).toBe('from reasoning field');
        expect(result.next_action).toBe('ship it');
    });

    it('falls back to message.reasoning_content when content is null', async () => {
        mockCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: null,
                        reasoning_content:
                            '{"insight":"from reasoning_content field","next_action":"ship it","health":"on track","watch_out":null}',
                    },
                },
            ],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });

        const result = await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(result.insight).toBe('from reasoning_content field');
    });

    it('prefers content over reasoning fields when both are present', async () => {
        mockCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content:
                            '{"insight":"from content field","next_action":"ship it","health":"on track","watch_out":null}',
                        reasoning: '{"insight":"should be ignored"}',
                    },
                },
            ],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });

        const result = await aiAssistantService.generateProjectInsights(
            { projectName: 'Website redesign' },
            null
        );

        expect(result.insight).toBe('from content field');
    });

    it('does not leak non-JSON chain-of-thought from reasoning_content into the daily brief', async () => {
        mockCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: null,
                        reasoning_content:
                            '<think>let me consider what the user needs today...',
                    },
                },
            ],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 1500 },
        });
        const user = await createTestUser({
            email: 'ai-tokens-leak-1@example.com',
        });

        const result = await aiAssistantService.generateDailyBrief(user.id);

        expect(result.focus).toBe('');
        expect(result.priority_actions).toEqual([]);
    });

    it('does not leak non-JSON chain-of-thought from reasoning into the daily brief', async () => {
        mockCreate.mockResolvedValue({
            choices: [
                {
                    message: {
                        content: null,
                        reasoning:
                            'Thinking Process:\n1. Analyze the user context...',
                    },
                },
            ],
            model: 'test-model',
            usage: { prompt_tokens: 10, completion_tokens: 1500 },
        });
        const user = await createTestUser({
            email: 'ai-tokens-leak-2@example.com',
        });

        const result = await aiAssistantService.generateDailyBrief(user.id);

        expect(result.focus).toBe('');
        expect(result.priority_actions).toEqual([]);
    });
});
