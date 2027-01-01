const BaseRepository = require('../../../shared/database/BaseRepository');
const { CalDAVSyncState } = require('../../../models');
const { normalizeHref } = require('../utils/href-utils');

class SyncStateRepository extends BaseRepository {
    constructor() {
        super(CalDAVSyncState);
    }

    async findByTaskId(taskId, options = {}) {
        return this.findAll({ task_id: taskId }, options);
    }

    async findByCalendarId(calendarId, options = {}) {
        return this.findAll({ calendar_id: calendarId }, options);
    }

    async findByTaskAndCalendar(taskId, calendarId, options = {}) {
        return this.findOne(
            { task_id: taskId, calendar_id: calendarId },
            options
        );
    }

    async findByETag(etag, options = {}) {
        return this.findOne({ etag }, options);
    }

    async findByCalendarAndHref(calendarId, remoteHref, options = {}) {
        const href = normalizeHref(remoteHref);
        if (!href) return null;

        return this.findOne(
            { calendar_id: calendarId, remote_href: href },
            options
        );
    }

    async findConflicts(calendarId = null, options = {}) {
        const where = { sync_status: 'conflict' };
        if (calendarId) {
            where.calendar_id = calendarId;
        }
        return this.findAll(where, options);
    }

    // A push the server refused (412) marks the conflict before either version
    // is known; the next pull fills them in. A remote deletion stores the local
    // version, so it does not match.
    isAwaitingVersions(syncState) {
        return (
            syncState.sync_status === 'conflict' &&
            !syncState.conflict_local_version &&
            !syncState.conflict_remote_version
        );
    }

    async createOrUpdate(taskId, calendarId, data, options = {}) {
        const existing = await this.findByTaskAndCalendar(taskId, calendarId);

        if (existing) {
            return this.update(existing, data, options);
        }

        return this.create(
            {
                task_id: taskId,
                calendar_id: calendarId,
                ...data,
            },
            options
        );
    }

    async updateETag(taskId, calendarId, etag, options = {}) {
        const syncState = await this.findByTaskAndCalendar(taskId, calendarId);
        if (!syncState) {
            throw new Error(
                `Sync state not found for task ${taskId} and calendar ${calendarId}`
            );
        }

        return this.update(
            syncState,
            {
                etag,
                last_modified: new Date(),
            },
            options
        );
    }

    async markSynced(taskId, calendarId, options = {}) {
        const syncState = await this.findByTaskAndCalendar(taskId, calendarId);
        if (!syncState) {
            throw new Error(
                `Sync state not found for task ${taskId} and calendar ${calendarId}`
            );
        }

        return this.update(
            syncState,
            {
                sync_status: 'synced',
                last_synced_at: new Date(),
                conflict_local_version: null,
                conflict_remote_version: null,
                conflict_detected_at: null,
            },
            options
        );
    }

    async markConflict(
        taskId,
        calendarId,
        localVersion,
        remoteVersion,
        options = {}
    ) {
        const syncState = await this.findByTaskAndCalendar(taskId, calendarId);
        if (!syncState) {
            throw new Error(
                `Sync state not found for task ${taskId} and calendar ${calendarId}`
            );
        }

        return this.update(
            syncState,
            {
                sync_status: 'conflict',
                conflict_local_version: localVersion,
                conflict_remote_version: remoteVersion,
                conflict_detected_at: new Date(),
            },
            options
        );
    }

    async resolveConflict(taskId, calendarId, resolution, etag, options = {}) {
        const syncState = await this.findByTaskAndCalendar(taskId, calendarId);
        if (!syncState) {
            throw new Error(
                `Sync state not found for task ${taskId} and calendar ${calendarId}`
            );
        }

        // A kept local version still has to be pushed, with an If-Match for
        // the remote version it replaces (none if that etag is unknown).
        // last_synced_at stays, so a remote copy that changed again is seen as
        // a new conflict and does not overwrite the local one.
        const outcome =
            resolution === 'local'
                ? { sync_status: 'pending', etag: etag || '' }
                : {
                      sync_status: 'synced',
                      last_synced_at: new Date(),
                      ...(etag ? { etag } : {}),
                  };

        return this.update(
            syncState,
            {
                ...outcome,
                conflict_local_version: null,
                conflict_remote_version: null,
                conflict_detected_at: null,
            },
            options
        );
    }

    async getSyncStats(calendarId, options = {}) {
        const syncStates = await this.findByCalendarId(calendarId, options);

        const stats = {
            total: syncStates.length,
            synced: 0,
            pending: 0,
            conflict: 0,
            error: 0,
            lastSyncedAt: null,
        };

        syncStates.forEach((state) => {
            if (state.sync_status === 'synced') stats.synced++;
            else if (state.sync_status === 'pending') stats.pending++;
            else if (state.sync_status === 'conflict') stats.conflict++;
            else if (state.sync_status === 'error') stats.error++;

            if (
                state.last_synced_at &&
                (!stats.lastSyncedAt ||
                    state.last_synced_at > stats.lastSyncedAt)
            ) {
                stats.lastSyncedAt = state.last_synced_at;
            }
        });

        return stats;
    }

    async deleteByCalendarId(calendarId, options = {}) {
        const syncStates = await this.findByCalendarId(calendarId, options);

        await Promise.all(
            syncStates.map((state) => this.destroy(state, options))
        );

        return syncStates.length;
    }

    async deleteByTaskId(taskId, options = {}) {
        const syncStates = await this.findByTaskId(taskId, options);

        await Promise.all(
            syncStates.map((state) => this.destroy(state, options))
        );

        return syncStates.length;
    }

    async deleteByTaskAndCalendar(taskId, calendarId, options = {}) {
        const syncState = await this.findByTaskAndCalendar(
            taskId,
            calendarId,
            options
        );
        if (!syncState) return 0;

        await this.destroy(syncState, options);
        return 1;
    }
}

module.exports = new SyncStateRepository();
