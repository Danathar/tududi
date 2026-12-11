// Jest setup for frontend tests
import '@testing-library/jest-dom';

// jsdom doesn't expose TextEncoder/TextDecoder, but react-router-dom requires
// them at import time. Polyfill from Node's util module.
import { TextEncoder, TextDecoder } from 'util';

if (typeof (globalThis as any).TextEncoder === 'undefined') {
    (globalThis as any).TextEncoder = TextEncoder;
}
if (typeof (globalThis as any).TextDecoder === 'undefined') {
    (globalThis as any).TextDecoder = TextDecoder;
}

// jsdom has no fetch. i18n.ts calls it once the first translation load
// settles, which a test file can now outlive because a failed load is retried
// only once. Reject like an unreachable server; tests that care about requests
// set their own mock.
if (typeof (globalThis as any).fetch === 'undefined') {
    (globalThis as any).fetch = () =>
        Promise.reject(new TypeError('fetch is not available in tests'));
}
