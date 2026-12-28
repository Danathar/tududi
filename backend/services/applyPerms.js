const { sequelize } = require('../models');

function maxAccess(a, b) {
    if (a === 'rw' || b === 'rw') return 'rw';
    if (a === 'ro' || b === 'ro') return 'ro';
    return 'none';
}

// The row holds the highest level anyone shared, so it names whoever gave that
// level: naming someone who shared less, or a share that gave less, would keep
// the level alive after the one that gave it is gone. On an equal level the latest
// sharer is named, except that a direct row keeps its sharer and source when
// someone else's share further up reaches it: both have to describe the same
// share, or a move and an unshare each take the other to back the row. A
// direct write row naming someone else than the item's owner therefore means
// the owner shared it read only (see assignmentCleanup).
function nextSharer(existing, u) {
    const latest = {
        granted_by_user_id: u.grantedByUserId,
        source_action_id: u.sourceActionId || existing.source_action_id || null,
    };
    if (maxAccess(existing.access_level, u.accessLevel) !== u.accessLevel) {
        return {};
    }
    if (existing.granted_by_user_id === u.grantedByUserId) return latest;
    if (
        existing.access_level === u.accessLevel &&
        existing.propagation === 'direct' &&
        u.propagation === 'inherited'
    ) {
        return {};
    }
    return latest;
}

async function applyPerms(tx, changes) {
    const { Permission } = require('../models');
    const upserts = changes.upserts || [];
    const deletes = changes.deletes || [];

    // Upserts: find+create/update inside the transaction
    for (const u of upserts) {
        const where = {
            user_id: u.userId,
            resource_type: u.resourceType,
            resource_uid: u.resourceUid,
        };
        const existing = await Permission.findOne({
            where,
            transaction: tx,
            lock: tx.LOCK.UPDATE,
        });
        if (existing) {
            const nextLevel = maxAccess(existing.access_level, u.accessLevel);
            // An already accepted share never drops back to pending because
            // the owner re-shared it; a pending one stays pending until the
            // recipient answers.
            const nextStatus =
                existing.status === 'accepted'
                    ? 'accepted'
                    : u.status || 'accepted';
            await existing.update(
                {
                    access_level: nextLevel,
                    // A direct share stays direct when an area or goal
                    // grant later reaches the same row, so taking the
                    // container's access back leaves it in place.
                    propagation:
                        existing.propagation === 'direct'
                            ? 'direct'
                            : u.propagation || existing.propagation,
                    ...nextSharer(existing, u),
                    status: nextStatus,
                },
                { transaction: tx }
            );
        } else {
            await Permission.create(
                {
                    user_id: u.userId,
                    resource_type: u.resourceType,
                    resource_uid: u.resourceUid,
                    access_level: u.accessLevel,
                    propagation: u.propagation || 'direct',
                    granted_by_user_id: u.grantedByUserId,
                    source_action_id: u.sourceActionId || null,
                    status: u.status || 'accepted',
                },
                { transaction: tx }
            );
        }
    }

    // Deletes
    for (const d of deletes) {
        await Permission.destroy({
            where: {
                user_id: d.userId,
                resource_type: d.resourceType,
                resource_uid: d.resourceUid,
            },
            transaction: tx,
        });
    }
}

module.exports = { applyPerms };
