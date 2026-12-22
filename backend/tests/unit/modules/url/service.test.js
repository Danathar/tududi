const dns = require('dns');
const EventEmitter = require('events');

jest.mock('http', () => ({ request: jest.fn() }));
jest.mock('https', () => ({ request: jest.fn() }));

const https = require('https');
const urlService = require('../../../../modules/url/service');

// Public IP - stands in for any hostname the tests use so DNS resolution
// never depends on real network access.
const PUBLIC_IP = '93.184.216.34';

function mockHttpResponse(mod, { statusCode, headers = {}, body = '' }) {
    mod.request.mockImplementationOnce((options, callback) => {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.headers = headers;
        res.resume = jest.fn();
        res.destroy = jest.fn();
        callback(res);
        const chunks = Array.isArray(body) ? body : body ? [body] : [];
        for (const chunk of chunks) {
            process.nextTick(() => res.emit('data', Buffer.from(chunk)));
        }
        process.nextTick(() => res.emit('end'));

        const req = new EventEmitter();
        req.end = jest.fn();
        return req;
    });
}

const { publicOnlyLookup } = require('../../../../modules/url/ssrfGuard');

describe('UrlService SSRF protections', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        // Only the third-party proxy fallback still uses fetch.
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            headers: { get: () => null },
            text: async () => '',
        });
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: PUBLIC_IP, family: 4 },
        ]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete global.fetch;
    });

    it('does not follow a redirect that points at a private IP', async () => {
        mockHttpResponse(https, {
            statusCode: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });

        const result = await urlService.getTitle('https://example.com/');

        // Only the initial request is made; the private hop is refused.
        expect(https.request).toHaveBeenCalledTimes(1);
        const fetched = global.fetch.mock.calls.map((call) => call[0]);
        expect(fetched.every((url) => !url.includes('169.254.169.254'))).toBe(
            true
        );
        expect(result.title).toBe(null);
    });

    it('follows a redirect to a public host and extracts its metadata', async () => {
        mockHttpResponse(https, {
            statusCode: 302,
            headers: { location: 'https://example.com/landing' },
        });
        mockHttpResponse(https, {
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: '<html><head><title>Landing Page</title></head></html>',
        });

        const result = await urlService.getTitle('https://example.com/');

        expect(https.request).toHaveBeenCalledTimes(2);
        expect(result.title).toBe('Landing Page');
    });

    it('pins every connection to a public address at connect time', async () => {
        mockHttpResponse(https, {
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><head><title>Pinned</title></head></html>',
        });

        await urlService.getTitle('https://example.com/');

        const [options] = https.request.mock.calls[0];
        expect(options.lookup).toBe(publicOnlyLookup);
    });

    it('ignores a response that is not HTML', async () => {
        mockHttpResponse(https, {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: '{"title":"not a page"}',
        });

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe(null);
    });

    it('treats a redirect with an unparseable Location as no metadata', async () => {
        mockHttpResponse(https, {
            statusCode: 302,
            headers: { location: 'http://[' },
        });

        const result = await urlService.getTitle('https://example.com/');

        expect(https.request).toHaveBeenCalledTimes(1);
        expect(result.title).toBe(null);
    });
});

describe('UrlService metadata extraction', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            headers: { get: () => null },
            text: async () => '',
        });
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: PUBLIC_IP, family: 4 },
        ]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete global.fetch;
    });

    function serveHtml(head) {
        mockHttpResponse(https, {
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: `<html><head>${head}</head></html>`,
        });
    }

    it('keeps an apostrophe inside a double-quoted og:title', async () => {
        serveHtml(
            '<meta property="og:title" content="Bob\'s Burgers: the best"><title>x</title>'
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe("Bob's Burgers: the best");
    });

    it('keeps a double quote inside a single-quoted twitter:title', async () => {
        serveHtml(
            `<meta name='twitter:title' content='The "best" burgers'><title>x</title>`
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('The "best" burgers');
    });

    it('decodes named, decimal and hex character references', async () => {
        serveHtml(
            '<meta property="og:title" content="Bob&#x27;s &amp; Al&apos;s &#39;diner&#39; &lt;3">'
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe("Bob's & Al's 'diner' <3");
    });
});

describe('UrlService metadata decoding', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        global.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 404,
            headers: { get: () => null },
            text: async () => '',
        });
        jest.spyOn(dns.promises, 'lookup').mockResolvedValue([
            { address: PUBLIC_IP, family: 4 },
        ]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete global.fetch;
    });

    const page = (head, headers = { 'content-type': 'text/html' }) =>
        mockHttpResponse(https, {
            statusCode: 200,
            headers,
            body: Buffer.isBuffer(head)
                ? head
                : `<html><head>${head}</head><body></body></html>`,
        });

    it('decodes numeric entities in the title', async () => {
        page('<title>The Hitchhiker&#039;s Guide &#x2014; Wikipedia</title>');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe("The Hitchhiker's Guide \u2014 Wikipedia");
    });

    it('decodes &amp; in og:image and the description', async () => {
        page(
            '<title>T</title>' +
                '<meta property="og:image" content="https://img.example.com/a.png?w=1&amp;h=2">' +
                '<meta name="description" content="Kent&#x27;s &quot;blog&quot;">'
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.image).toBe('https://img.example.com/a.png?w=1&h=2');
        expect(result.description).toBe('Kent\'s "blog"');
    });

    it('decodes entities only once', async () => {
        page('<title>a &amp;lt; b</title>');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('a &lt; b');
    });

    it('reads meta tags with content before property', async () => {
        page(
            '<meta content="Jenkins" property="og:title">' +
                "<meta content='/logo.png' property='og:image'>"
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Jenkins');
        expect(result.image).toBe('https://example.com/logo.png');
    });

    it('keeps an apostrophe inside a double-quoted value', async () => {
        page(`<meta property="og:title" content="Don't Panic">`);

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe("Don't Panic");
    });

    it('decodes a Shift_JIS page using the Content-Type charset', async () => {
        page(
            Buffer.concat([
                Buffer.from('<html><head><title>'),
                Buffer.from('89bf8a692e636f6d', 'hex'),
                Buffer.from('</title></head></html>'),
            ]),
            { 'content-type': 'text/html; charset=Shift_JIS' }
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('\u4fa1\u683c.com');
    });

    it('decodes an EUC-KR page using its meta charset', async () => {
        page(
            Buffer.concat([
                Buffer.from('<html><head><meta charset="euc-kr"><title>'),
                Buffer.from('bfb9bdba3234', 'hex'),
                Buffer.from('</title></head></html>'),
            ])
        );

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('\uc608\uc2a424');
    });

    it('keeps a UTF-8 character that is split across chunks', async () => {
        const bytes = Buffer.from(
            '<html><head><title>Caf\u00e9</title></head></html>'
        );
        const cut = bytes.indexOf(0xc3) + 1;
        mockHttpResponse(https, {
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: [bytes.subarray(0, cut), bytes.subarray(cut)],
        });

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Caf\u00e9');
    });

    it('leaves a surrogate character reference as typed', async () => {
        page('<title>a&#xD800;b&#xDFFF;c&#xE000;</title>');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('a&#xD800;b&#xDFFF;c');
    });

    it('reads unquoted attribute values', async () => {
        page('<meta property=og:title content=Jenkins>');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Jenkins');
    });

    it('treats an attribute without a value as empty', async () => {
        page('<meta property="og:title" content><title>Fallback</title>');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Fallback');
    });

    it('gives no description when it is only whitespace', async () => {
        page('<title>T</title><meta name="description" content="  &#32; ">');

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('T');
        expect(result.description).toBeNull();
    });

    it('cuts a title longer than 100 characters', async () => {
        page(`<title>${'a'.repeat(100)}bcd</title>`);

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe(`${'a'.repeat(100)}...`);
    });

    it('reads a page with an unknown charset as UTF-8', async () => {
        page(Buffer.from('<html><head><title>Café</title></head></html>'), {
            'content-type': 'text/html; charset=x-no-such-charset',
        });

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Café');
    });

    it('parses a page as soon as it reaches the size cap', async () => {
        // A destroyed response sends no 'end', so the cap must parse on its
        // own instead of waiting for one.
        https.request.mockImplementationOnce((options, callback) => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/html' };
            res.resume = jest.fn();
            let destroyed = false;
            res.destroy = jest.fn(() => {
                destroyed = true;
            });
            callback(res);
            process.nextTick(() =>
                res.emit(
                    'data',
                    Buffer.from(
                        `<html><head><title>Big</title>${'x'.repeat(50000)}`
                    )
                )
            );
            process.nextTick(() => {
                if (!destroyed) {
                    res.emit('end');
                }
            });

            const req = new EventEmitter();
            req.end = jest.fn();
            return req;
        });

        const result = await urlService.getTitle('https://example.com/');
        expect(result.title).toBe('Big');
    });
});
