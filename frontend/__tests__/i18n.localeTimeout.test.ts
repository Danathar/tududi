import i18n from 'i18next';
import '../i18n';

// Only the options handed to i18next are under test, so nothing loads.
jest.mock('i18next', () => {
    const instance = {
        use: jest.fn(() => instance),
        init: jest.fn(() => new Promise(() => {})),
        on: jest.fn(),
    };
    return { __esModule: true, default: instance };
});
jest.mock('i18next-http-backend', () => ({}));
jest.mock('i18next-browser-languagedetector', () => ({}));
jest.mock('react-i18next', () => ({ initReactI18next: {} }));

const options = (i18n.init as unknown as jest.Mock).mock.calls[0][0];
const localeFetch = options.backend.alternateFetch;
const url = 'locales/en/translation.json';

describe('loading translation files', () => {
    const originalFetch = global.fetch;
    const originalAbortController = global.AbortController;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        jest.useFakeTimers();
        fetchMock = jest.fn(() => new Promise(() => {}));
        global.fetch = fetchMock;
    });

    afterEach(() => {
        jest.useRealTimers();
        global.fetch = originalFetch;
        global.AbortController = originalAbortController;
    });

    it('retries once, so unreachable files do not hold the page', () => {
        expect(options.maxRetries).toBe(1);
        // i18next-http-backend ignores a function that takes no arguments.
        expect(localeFetch.length).toBeGreaterThanOrEqual(1);
    });

    it('gives up on a stalled request after five seconds', () => {
        localeFetch(url, { credentials: 'same-origin' });

        const [input, init] = fetchMock.mock.calls[0];
        expect(input).toBe(url);
        expect(init.credentials).toBe('same-origin');
        jest.advanceTimersByTime(4999);
        expect(init.signal.aborted).toBe(false);
        jest.advanceTimersByTime(1);
        expect(init.signal.aborted).toBe(true);
    });

    it('stops the clock once the server answers', async () => {
        const response = { ok: true };
        fetchMock.mockResolvedValue(response);

        await expect(localeFetch(url, {})).resolves.toBe(response);

        jest.advanceTimersByTime(5000);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
    });

    it('fetches without a time limit where requests cannot be aborted', () => {
        delete (global as { AbortController?: unknown }).AbortController;
        const init = { credentials: 'same-origin' };

        localeFetch(url, init);

        expect(fetchMock).toHaveBeenCalledWith(url, init);
        expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('signal');
    });
});
