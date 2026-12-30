'use strict';

jest.mock('../../../../modules/people/repository', () => ({
    findAllByUser: jest.fn(),
}));

jest.mock('../../../../modules/people/service', () => ({
    VALID_RELATIONSHIP_TYPES: [],
}));

jest.mock('../../../../services/rolesService', () => ({}));

const peopleRepository = require('../../../../modules/people/repository');
const {
    registerPeopleTools,
} = require('../../../../modules/mcp/tools/peopleTools');

function getListPeopleTool(userId) {
    const tools = [];
    registerPeopleTools(null, { userId }, tools);
    return tools.find((entry) => entry.name === 'list_people');
}

describe('MCP list_people archived filter', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        peopleRepository.findAllByUser.mockResolvedValue([]);
    });

    it.each([{}, { archived: false }])(
        'returns only active contacts for %j',
        async (params) => {
            await getListPeopleTool(7).handler(params);

            expect(peopleRepository.findAllByUser).toHaveBeenCalledWith(7, {
                archived: false,
                sort: 'name',
                relationship_type: undefined,
            });
        }
    );

    it('returns active and archived contacts when archived is true', async () => {
        peopleRepository.findAllByUser.mockResolvedValue([
            { id: 1, uid: 'u1', name: 'Alice Active', archived: false },
            { id: 2, uid: 'u2', name: 'Carol Archived', archived: true },
        ]);

        const response = await getListPeopleTool(7).handler({
            archived: true,
        });

        expect(peopleRepository.findAllByUser).toHaveBeenCalledWith(7, {
            archived: null,
            sort: 'name',
            relationship_type: undefined,
        });
        const payload = JSON.parse(response.content[0].text);
        expect(payload.count).toBe(2);
        expect(payload.people.map((p) => p.name)).toEqual([
            'Alice Active',
            'Carol Archived',
        ]);
    });
});
