'use strict';

const { Op, literal } = require('sequelize');

// The tasks inside a project template are ordinary task rows that belong to
// the template's owner, but they are not work to do. Every query that lists,
// counts or notifies about a user's tasks leaves them out with this condition;
// ownershipOrPermissionWhere('task') already includes it.
function notInTemplate() {
    return {
        [Op.or]: [
            { project_id: null },
            {
                project_id: {
                    [Op.notIn]: literal(
                        '(SELECT id FROM projects WHERE is_template = true)'
                    ),
                },
            },
        ],
    };
}

module.exports = { notInTemplate };
