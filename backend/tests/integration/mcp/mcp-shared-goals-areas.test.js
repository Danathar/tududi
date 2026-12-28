'use strict';

const request = require('supertest');
const app = require('../../../app');
const { Area, Goal, Permission } = require('../../../models');
const { createTestUser } = require('../../helpers/testUtils');
const { createApiToken } = require('../../../modules/users/apiTokenService');

// list_goals and list_areas include what others shared with the user, so the
// single-item tools must follow the same access rules as the web app.
describe('MCP: goals and areas shared with the user', () => {
    let owner, member, memberToken, strangerToken, area, goal;

    const tokenFor = async (user) =>
        (
            await createApiToken({
                userId: user.id,
                name: 'MCP shared goals test',
                expiresAt: null,
            })
        ).rawToken;

    const callTool = async (token, name, args = {}) => {
        const response = await request(app)
            .post('/api/mcp')
            .set('Authorization', `Bearer ${token}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
                jsonrpc: '2.0',
                method: 'tools/call',
                params: { name, arguments: args },
                id: 1,
            });
        const data = response.text
            .split('\n')
            .find((line) => line.startsWith('data: '));
        const { result } = JSON.parse(data.slice('data: '.length));
        const { text } = result.content[0];
        return result.isError ? { error: text } : { content: JSON.parse(text) };
    };

    const share = async (accessLevel) => {
        for (const [type, item] of [
            ['area', area],
            ['goal', goal],
        ]) {
            await Permission.create({
                user_id: member.id,
                resource_type: type,
                resource_uid: item.uid,
                access_level: accessLevel,
                propagation: 'direct',
                granted_by_user_id: owner.id,
            });
        }
    };

    beforeEach(async () => {
        owner = await createTestUser({ email: 'mcp-goal-owner@example.com' });
        member = await createTestUser({ email: 'mcp-goal-member@example.com' });
        const stranger = await createTestUser({
            email: 'mcp-goal-stranger@example.com',
        });
        memberToken = await tokenFor(member);
        strangerToken = await tokenFor(stranger);
        area = await Area.create({ name: 'Family', user_id: owner.id });
        goal = await Goal.create({
            title: 'Move house',
            user_id: owner.id,
            area_id: area.id,
        });
    });

    it('opens every goal and area it lists', async () => {
        await share('ro');

        const { content: goals } = await callTool(memberToken, 'list_goals');
        expect(goals.goals.map((g) => g.uid)).toEqual([goal.uid]);
        const { content: one } = await callTool(memberToken, 'get_goal', {
            uid: goal.uid,
        });
        expect(one.goal.title).toBe('Move house');

        const { content: areas } = await callTool(memberToken, 'list_areas');
        expect(areas.areas.map((a) => a.uid)).toEqual([area.uid]);
        const { content: single } = await callTool(memberToken, 'get_area', {
            uid: area.uid,
        });
        expect(single.area.name).toBe('Family');
    });

    it('edits with edit access, but leaves deleting to the owner', async () => {
        await share('rw');

        const { content: goalEdit } = await callTool(
            memberToken,
            'update_goal',
            { uid: goal.uid, title: 'Move soon' }
        );
        expect(goalEdit.goal).toMatchObject({
            title: 'Move soon',
            area: { uid: area.uid },
        });
        const { content: areaEdit } = await callTool(
            memberToken,
            'update_area',
            { uid: area.uid, name: 'Home' }
        );
        expect(areaEdit.area.name).toBe('Home');

        const goalDelete = await callTool(memberToken, 'delete_goal', {
            uid: goal.uid,
        });
        expect(goalDelete.error).toMatch(/only the owner/i);
        const areaDelete = await callTool(memberToken, 'delete_area', {
            uid: area.uid,
        });
        expect(areaDelete.error).toMatch(/only the owner/i);

        await goal.reload();
        await area.reload();
        expect(goal.title).toBe('Move soon');
        expect(area.name).toBe('Home');
    });

    it('refuses edits with view access', async () => {
        await share('ro');

        const goalEdit = await callTool(memberToken, 'update_goal', {
            uid: goal.uid,
            title: 'Renamed',
        });
        expect(goalEdit.error).toMatch(/forbidden/i);
        const areaEdit = await callTool(memberToken, 'update_area', {
            uid: area.uid,
            name: 'Renamed',
        });
        expect(areaEdit.error).toMatch(/forbidden/i);

        await goal.reload();
        await area.reload();
        expect(goal.title).toBe('Move house');
        expect(area.name).toBe('Family');
    });

    it('hides unshared goals and areas from other users', async () => {
        for (const [name, args] of [
            ['get_goal', { uid: goal.uid }],
            ['update_goal', { uid: goal.uid, title: 'Renamed' }],
            ['delete_goal', { uid: goal.uid }],
            ['get_area', { uid: area.uid }],
            ['update_area', { uid: area.uid, name: 'Renamed' }],
            ['delete_area', { uid: area.uid }],
        ]) {
            const { error } = await callTool(strangerToken, name, args);
            expect(error).toMatch(/not found/i);
        }
        await goal.reload();
        await area.reload();
        expect(goal.title).toBe('Move house');
        expect(area.name).toBe('Family');
    });

    it('lets the owner delete', async () => {
        const token = await tokenFor(owner);
        await callTool(token, 'delete_goal', { uid: goal.uid });
        await callTool(token, 'delete_area', { uid: area.uid });
        expect(await Goal.findByPk(goal.id)).toBeNull();
        expect(await Area.findByPk(area.id)).toBeNull();
    });
});
