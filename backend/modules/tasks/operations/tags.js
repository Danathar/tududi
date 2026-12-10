const { Tag, sequelize } = require('../../../models');
const { validateTagName } = require('../../tags/tagsService');
const { ValidationError } = require('../../../shared/errors');

// Tags live in a join table, so changing them alone leaves the task row (and
// its updated_at) untouched. CalDAV ETags, the collection CTag and the outbound
// sync all key off updated_at, so touch it when the set of tags really changed
// (#1822).
//
// `attributes` are other edits to the task. The tag rows are written first and
// saved together with them, so one webhook event lists the new tags.
async function setTagsAndTouch(task, tags, { isNew = false, attributes } = {}) {
    await sequelize.transaction(async (transaction) => {
        const before = (await task.getTags({ attributes: ['id'], transaction }))
            .map((tag) => tag.id)
            .sort((a, b) => a - b);
        const after = tags.map((tag) => tag.id).sort((a, b) => a - b);
        const tagsChanged = before.join(',') !== after.join(',');

        await task.setTags(tags, { transaction });

        if (!tagsChanged && !attributes) return;
        if (attributes) task.set(attributes);
        if (tagsChanged) task.changed('updated_at', true);
        // tagsChanged lets the webhook hook report the tags (#2145). For a
        // task being created, stay quiet: the creator sends task.created
        // after the tags are saved.
        await task.save({
            transaction,
            ...(isNew ? { skipWebhooks: true } : { tagsChanged }),
        });
    });
}

// Checks the shape and names of a tags payload without touching the
// database, and returns the distinct valid names. Routes call it before they
// write the task, so a bad payload is refused with nothing saved (#245).
function validateTagsInput(tagsData) {
    if (!tagsData) return [];

    if (!Array.isArray(tagsData)) {
        throw new ValidationError('Tags must be an array of tag names.');
    }

    const normalizedTags = tagsData.map((tag) =>
        typeof tag === 'string' ? { name: tag } : tag
    );

    const validTagNames = [];
    const invalidTags = [];

    for (const tag of normalizedTags) {
        if (!tag || typeof tag.name !== 'string') {
            invalidTags.push({
                name: tag && tag.name !== undefined ? tag.name : tag,
                error: 'Tag name must be a string',
            });
            continue;
        }
        const validation = validateTagName(tag.name);
        if (validation.valid) {
            if (!validTagNames.includes(validation.name)) {
                validTagNames.push(validation.name);
            }
        } else {
            invalidTags.push({ name: tag.name, error: validation.error });
        }
    }

    if (invalidTags.length > 0) {
        throw new ValidationError(
            `Invalid tag names: ${invalidTags.map((t) => `"${t.name}" (${t.error})`).join(', ')}`
        );
    }

    return validTagNames;
}

async function updateTaskTags(task, tagsData, userId, options = {}) {
    if (!tagsData) {
        if (options.attributes) await task.update(options.attributes);
        return;
    }

    const validTagNames = validateTagsInput(tagsData);

    if (validTagNames.length === 0) {
        await setTagsAndTouch(task, [], options);
        return;
    }

    const existingTags = await Tag.findAll({
        where: { user_id: userId, name: validTagNames },
    });

    const existingTagNames = existingTags.map((tag) => tag.name);
    const newTagNames = validTagNames.filter(
        (name) => !existingTagNames.includes(name)
    );

    const createdTags = await Promise.all(
        newTagNames.map((name) => Tag.create({ name, user_id: userId }))
    );

    const allTags = [...existingTags, ...createdTags];
    await setTagsAndTouch(task, allTags, options);
}

module.exports = {
    validateTagsInput,
    updateTaskTags,
};
