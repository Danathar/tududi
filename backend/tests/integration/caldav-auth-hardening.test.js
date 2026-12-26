const request = require('supertest');
const app = require('../../app');
const { User } = require('../../models');
const { createTestUser } = require('../helpers/testUtils');
const { createApiToken } = require('../../modules/users/apiTokenService');

const basic = (email, password) =>
    `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;

describe('CalDAV Basic auth hardening', () => {
    it('rejects a passwordless (SSO) account with 401, not 500', async () => {
        const sso = await User.create({
            email: `caldav_sso_${Date.now()}@example.com`,
            password_digest: null,
        });

        const res = await request(app)
            .propfind(`/caldav/${sso.email}/`)
            .set('Authorization', basic(sso.email, 'anything'))
            .set('Content-Type', 'application/xml')
            .send('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"/>');

        expect(res.status).toBe(401);
    });

    it('matches the username case-insensitively', async () => {
        const user = await createTestUser({
            email: `caldav_case_${Date.now()}@example.com`,
        });

        const res = await request(app)
            .options(`/caldav/${user.email}/`)
            .set(
                'Authorization',
                basic(user.email.toUpperCase(), 'password123')
            );

        expect([200, 204]).toContain(res.status);
    });

    it('refuses an account whose email is not verified, like /api/login', async () => {
        const user = await createTestUser({
            email: `caldav_unverified_${Date.now()}@example.com`,
            email_verified: false,
        });

        const login = await request(app)
            .post('/api/login')
            .send({ email: user.email, password: 'password123' });
        expect(login.status).toBe(403);

        const res = await request(app)
            .propfind(`/caldav/${user.email}/`)
            .set('Authorization', basic(user.email, 'password123'))
            .set('Content-Type', 'application/xml')
            .send('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"/>');

        expect(res.status).toBe(403);
    });

    it('records when a calendar app last signed in as the user', async () => {
        const user = await createTestUser({
            email: `caldav_seen_${Date.now()}@example.com`,
        });
        const lastSeen = async () =>
            (await User.findByPk(user.id, { attributes: ['last_seen_at'] }))
                .last_seen_at;
        expect(await lastSeen()).toBeNull();

        await request(app)
            .propfind(`/caldav/${user.email}/`)
            .set('Authorization', basic(user.email, 'password123'))
            .set('Content-Type', 'application/xml')
            .send('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"/>');

        // Written without holding up the request.
        for (let i = 0; i < 50 && !(await lastSeen()); i++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await lastSeen()).not.toBeNull();
    });

    it.each(['session', 'Bearer token'])(
        'records a sign-in by %s as well',
        async (method) => {
            const user = await createTestUser({
                email: `caldav_by_${method[0]}_${Date.now()}@example.com`,
            });
            const agent = request.agent(app);
            const headers = {};
            if (method === 'session') {
                await agent
                    .post('/api/login')
                    .send({ email: user.email, password: 'password123' })
                    .expect(200);
            } else {
                const { rawToken } = await createApiToken({
                    userId: user.id,
                    name: 'calendar',
                });
                headers.Authorization = `Bearer ${rawToken}`;
            }
            await User.update(
                { last_seen_at: null },
                { where: { id: user.id }, hooks: false }
            );
            const lastSeen = async () =>
                (await User.findByPk(user.id, { attributes: ['last_seen_at'] }))
                    .last_seen_at;

            const res = await agent
                .options(`/caldav/${user.email}/`)
                .set(headers);
            expect([200, 204]).toContain(res.status);

            for (let i = 0; i < 50 && !(await lastSeen()); i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(await lastSeen()).not.toBeNull();
        }
    );

    describe('when password login is disabled', () => {
        let originalEnv;

        beforeAll(() => {
            originalEnv = process.env.PASSWORD_AUTH_ENABLED;
            process.env.PASSWORD_AUTH_ENABLED = 'false';
        });

        afterAll(() => {
            if (originalEnv === undefined) {
                delete process.env.PASSWORD_AUTH_ENABLED;
            } else {
                process.env.PASSWORD_AUTH_ENABLED = originalEnv;
            }
        });

        it('refuses Basic auth even with the right password', async () => {
            const user = await createTestUser({
                email: `caldav_sso_only_${Date.now()}@example.com`,
            });

            const res = await request(app)
                .propfind(`/caldav/${user.email}/`)
                .set('Authorization', basic(user.email, 'password123'))
                .set('Content-Type', 'application/xml')
                .send('<?xml version="1.0"?><D:propfind xmlns:D="DAV:"/>');

            expect(res.status).toBe(403);
        });
    });
});
