const {
    encrypt,
    decrypt,
    isEncrypted,
    isLegacyEncrypted,
    legacyDecrypt,
} = require('../../../../../modules/caldav/services/encryption-service');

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

describe('CalDAV Encryption Service', () => {
    // Without TUDUDI_ENCRYPTION_KEY / TUDUDI_SESSION_SECRET the older JSON
    // format is still written, under ENCRYPTION_KEY or SECRET_KEY.
    beforeEach(() => withKeys({}));
    afterEach(() => jest.restoreAllMocks());

    describe('encrypt', () => {
        it('should encrypt text and return JSON string', () => {
            const plaintext = 'my-secret-password';
            const encrypted = encrypt(plaintext);

            expect(typeof encrypted).toBe('string');
            const data = JSON.parse(encrypted);
            expect(data).toHaveProperty('iv');
            expect(data).toHaveProperty('encrypted');
            expect(data).toHaveProperty('authTag');
        });

        it('should produce different encrypted values for same input', () => {
            const plaintext = 'test-password';
            const encrypted1 = encrypt(plaintext);
            const encrypted2 = encrypt(plaintext);

            expect(encrypted1).not.toBe(encrypted2);
        });

        it('should throw error for empty text', () => {
            expect(() => encrypt('')).toThrow('Cannot encrypt empty text');
            expect(() => encrypt(null)).toThrow('Cannot encrypt empty text');
        });
    });

    describe('decrypt', () => {
        it('should decrypt encrypted text correctly', () => {
            const plaintext = 'my-secret-password';
            const encrypted = encrypt(plaintext);
            const decrypted = decrypt(encrypted);

            expect(decrypted).toBe(plaintext);
        });

        it('should handle special characters', () => {
            const plaintext = 'p@ssw0rd!#$%^&*()';
            const encrypted = encrypt(plaintext);
            const decrypted = decrypt(encrypted);

            expect(decrypted).toBe(plaintext);
        });

        it('should handle long text', () => {
            const plaintext = 'a'.repeat(1000);
            const encrypted = encrypt(plaintext);
            const decrypted = decrypt(encrypted);

            expect(decrypted).toBe(plaintext);
        });

        it('should throw error for empty data', () => {
            expect(() => decrypt('')).toThrow('Cannot decrypt empty data');
            expect(() => decrypt(null)).toThrow('Cannot decrypt empty data');
        });

        it('should throw error for invalid format', () => {
            expect(() => decrypt('invalid-json')).toThrow('Decryption failed');
        });

        it('should throw error for tampered data', () => {
            const plaintext = 'test-password';
            const encrypted = encrypt(plaintext);
            const data = JSON.parse(encrypted);
            data.encrypted = data.encrypted.replace(/.$/, 'X');
            const tampered = JSON.stringify(data);

            expect(() => decrypt(tampered)).toThrow(
                'Invalid auth tag or tampered data'
            );
        });
    });

    describe('short ENCRYPTION_KEY', () => {
        const { getConfig } = require('../../../../../config/config');

        it('round-trips with a key shorter than 32 bytes', () => {
            const config = getConfig();
            const previous = config.encryptionKey;
            config.encryptionKey = 'your-256-bit-encryption-key';
            try {
                const encrypted = encrypt('my-secret-password');
                expect(decrypt(encrypted)).toBe('my-secret-password');
            } finally {
                config.encryptionKey = previous;
            }
        });
    });

    describe('isEncrypted', () => {
        it('should return true for encrypted data', () => {
            const encrypted = encrypt('test');
            expect(isEncrypted(encrypted)).toBe(true);
        });

        it('should return false for plain text', () => {
            expect(isEncrypted('plain text')).toBe(false);
        });

        it('should return false for non-string values', () => {
            expect(isEncrypted(null)).toBe(false);
            expect(isEncrypted(undefined)).toBe(false);
            expect(isEncrypted(123)).toBe(false);
            expect(isEncrypted({})).toBe(false);
        });

        it('should return false for invalid JSON', () => {
            expect(isEncrypted('{"incomplete"')).toBe(false);
        });

        it('should return false for JSON without required fields', () => {
            expect(isEncrypted('{"iv":"abc"}')).toBe(false);
        });
    });

    describe('with the shared key', () => {
        beforeEach(() => withKeys({ TUDUDI_ENCRYPTION_KEY: 'shared-key' }));

        it('writes the shared secretCipher format', () => {
            const encrypted = encrypt('my-secret-password');
            expect(encrypted).toMatch(/^enc:v1:/);
            expect(isEncrypted(encrypted)).toBe(true);
            expect(decrypt(encrypted)).toBe('my-secret-password');
        });

        it('still reads passwords saved in the older format', () => {
            withKeys({});
            const legacy = encrypt('old-password');
            withKeys({ TUDUDI_ENCRYPTION_KEY: 'shared-key' });

            expect(isLegacyEncrypted(legacy)).toBe(true);
            expect(decrypt(legacy)).toBe('old-password');
        });
    });

    describe('legacyDecrypt with a malformed payload', () => {
        it.each(['iv', 'encrypted', 'authTag'])(
            'rejects a payload missing %s',
            (field) => {
                const payload = {
                    iv: '00'.repeat(16),
                    encrypted: '00',
                    authTag: '00'.repeat(16),
                };
                delete payload[field];

                expect(() => legacyDecrypt(JSON.stringify(payload))).toThrow(
                    'Invalid encrypted data format'
                );
            }
        );
    });

    describe('with no key outside the test environment', () => {
        it('says which variables to set', () => {
            withKeys({
                NODE_ENV: 'production',
                ENCRYPTION_KEY: '',
                SECRET_KEY: '',
            });
            const legacy = JSON.stringify({
                iv: '00'.repeat(16),
                encrypted: '00',
                authTag: '00'.repeat(16),
            });

            expect(() => legacyDecrypt(legacy)).toThrow(
                'No encryption key found. Set TUDUDI_ENCRYPTION_KEY (or TUDUDI_SESSION_SECRET)'
            );
        });
    });
});
