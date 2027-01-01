const { AppError } = require('../../../shared/errors');
const logger = require('../../../services/logService');
const { Task, Project } = require('../../../models');
const SyncStateRepository = require('../repositories/sync-state-repository');
const CalendarRepository = require('../repositories/calendar-repository');
const ConflictResolver = require('./conflict-resolver');
const { uid: generateUid } = require('../../../utils/uid');
const { normalizeHref, extractUidFromHref } = require('../utils/href-utils');
const { STATUS_TUDUDI_TO_ICAL } = require('../icalendar/field-mappings');

class MergePhase {
    async execute(calendar, changedTasks, options = {}) {
        const { dryRun = false } = options;

        logger.logInfo(
            `Merge phase starting for calendar ${calendar.id} with ${changedTasks.length} changed tasks`
        );

        const results = {
            merged: [],
            conflicts: [],
            deleted: [],
            errors: [],
        };

        for (const change of changedTasks) {
            try {
                if (change.action === 'delete') {
                    await this._handleDeletion(
                        change,
                        calendar,
                        dryRun,
                        results
                    );
                } else if (change.action === 'create_or_update') {
                    await this._handleCreateOrUpdate(
                        change,
                        calendar,
                        dryRun,
                        results
                    );
                }
            } catch (error) {
                logger.logError(
                    `Failed to merge task ${change.href}: ${error.message}`,
                    error
                );
                results.errors.push({
                    href: change.href,
                    error: error.message,
                });
            }
        }

        logger.logInfo(
            `Merge phase completed: ${results.merged.length} merged, ${results.conflicts.length} conflicts, ${results.deleted.length} deleted, ${results.errors.length} errors`
        );

        return results;
    }

    async _handleDeletion(change, calendar, dryRun, results) {
        // Resolve by the href we recorded when the task was pulled. Only fall
        // back to reading a uid out of the filename for sync states written
        // before remote_href existed - for an externally created resource that
        // filename is not the uid, and guessing finds the wrong task or none.
        const hrefState = await SyncStateRepository.findByCalendarAndHref(
            calendar.id,
            change.href
        );

        const uid = extractUidFromHref(change.href);

        const existingTask = hrefState
            ? await Task.findOne({
                  where: { id: hrefState.task_id, user_id: calendar.user_id },
              })
            : await Task.findOne({
                  where: { uid, user_id: calendar.user_id },
              });

        if (!existingTask) {
            logger.logInfo(
                `Task for ${change.href} already deleted or doesn't exist, skipping`
            );

            // The row is gone but its sync state may not be: the task table is
            // written with foreign keys disabled, so the cascade never fires.
            if (!dryRun && hrefState) {
                await SyncStateRepository.destroy(hrefState);
            }
            return;
        }

        // A template's tasks are not synced, so removing an old remote copy of
        // one says nothing about the task: forget the copy on this calendar
        // and keep the task.
        if (await this._isTemplateTask(existingTask)) {
            if (!dryRun) {
                const state =
                    hrefState ||
                    (await SyncStateRepository.findByTaskAndCalendar(
                        existingTask.id,
                        calendar.id
                    ));
                if (state) {
                    await SyncStateRepository.destroy(state);
                }
            }
            return;
        }

        const taskUid = existingTask.uid;

        const syncState =
            hrefState ||
            (await SyncStateRepository.findByTaskAndCalendar(
                existingTask.id,
                calendar.id
            ));

        if (syncState && existingTask.updated_at > syncState.last_synced_at) {
            logger.logInfo(
                `Task ${taskUid} was modified locally after remote deletion, conflict detected`
            );

            if (calendar.conflict_resolution === 'manual') {
                if (!dryRun) {
                    await SyncStateRepository.markConflict(
                        existingTask.id,
                        calendar.id,
                        existingTask.toJSON(),
                        null
                    );
                }

                results.conflicts.push({
                    uid: taskUid,
                    taskId: existingTask.id,
                    type: 'remote_deleted_local_modified',
                });
                return;
            }

            // The local edit is the newer change, so it wins: forget the
            // remote copy and let the push phase create the resource again.
            // Leaving the state in 'conflict' (as before) meant the push phase
            // skipped the task forever, because nothing on the server could
            // ever settle a conflict about a resource that no longer exists.
            if (!dryRun) {
                await SyncStateRepository.createOrUpdate(
                    existingTask.id,
                    calendar.id,
                    {
                        etag: '',
                        remote_href: null,
                        sync_status: 'pending',
                        conflict_local_version: null,
                        conflict_remote_version: null,
                        conflict_detected_at: null,
                    }
                );
            }

            results.merged.push({
                uid: taskUid,
                taskId: existingTask.id,
                action: 'conflict_resolved',
                type: 'remote_deleted_local_modified',
                strategy: 'local',
            });
            return;
        }

        if (!dryRun) {
            await existingTask.destroy();
            await SyncStateRepository.deleteByTaskId(existingTask.id);
        }

        results.deleted.push({ uid: taskUid, taskId: existingTask.id });
        logger.logInfo(`Task ${taskUid} deleted`);
    }

    async _isTemplateTask(task) {
        if (!task.project_id) return false;
        const templates = await Project.count({
            where: { id: task.project_id, is_template: true },
        });
        return templates > 0;
    }

    async _handleCreateOrUpdate(change, calendar, dryRun, results) {
        const { task: remoteTask, etag, href } = change;

        // Ensure the remote task has a UID. Some CalDAV servers may omit the
        // UID property (protocol violation) — assign a Tududi-generated one so
        // the task can still be stored and accessed.
        if (!remoteTask.uid) {
            remoteTask.uid = generateUid();
            logger.logInfo(
                `Remote task from ${href} had no UID; assigned ${remoteTask.uid}`
            );
        }

        // Tasks with no name cannot be stored. Use the href filename as a
        // fallback so the task is still created rather than silently dropped.
        if (!remoteTask.name) {
            const hrefBasename = href
                ? href
                      .replace(/\.ics$/i, '')
                      .split('/')
                      .pop()
                : null;
            remoteTask.name = hrefBasename || 'Untitled';
            logger.logInfo(
                `Remote task ${remoteTask.uid} had no name; using fallback "${remoteTask.name}"`
            );
        }

        let existingTask = await Task.findOne({
            where: { uid: remoteTask.uid, user_id: calendar.user_id },
        });

        if (!existingTask) {
            // A task whose local uid differs from the remote UID (see below)
            // is found again through the href recorded when it was pulled.
            const hrefState = await SyncStateRepository.findByCalendarAndHref(
                calendar.id,
                href
            );
            if (hrefState) {
                existingTask = await Task.findOne({
                    where: {
                        id: hrefState.task_id,
                        user_id: calendar.user_id,
                    },
                });
            }
        }

        if (!existingTask) {
            // Task.uid is unique across all users. When another user already
            // holds this UID (two accounts syncing the same shared calendar),
            // creating the task would fail on every sync, so give the local
            // copy its own uid.
            const uidTaken = await Task.findOne({
                where: { uid: remoteTask.uid },
            });
            if (uidTaken) {
                const localUid = generateUid();
                logger.logInfo(
                    `Remote task UID ${remoteTask.uid} belongs to another user; assigned ${localUid}`
                );
                remoteTask.uid = localUid;
            }

            await this._createNewTask(
                remoteTask,
                calendar,
                etag,
                dryRun,
                results,
                null,
                href
            );
            return;
        }

        const syncState = await SyncStateRepository.findByTaskAndCalendar(
            existingTask.id,
            calendar.id
        );

        if (!syncState) {
            await this._createNewTask(
                remoteTask,
                calendar,
                etag,
                dryRun,
                results,
                existingTask,
                href
            );
            return;
        }

        // A push that failed its If-Match leaves the state in 'conflict', and
        // the push phase skips it from then on. Unless the user asked to settle
        // conflicts by hand, resolve it here on the next pull, whether or not
        // the remote copy changed again, so the task does not stay stuck. With
        // 'manual', this records the two versions the user has to choose from.
        if (
            syncState.sync_status === 'conflict' &&
            (calendar.conflict_resolution !== 'manual' ||
                SyncStateRepository.isAwaitingVersions(syncState))
        ) {
            await this._handleConflict(
                existingTask,
                remoteTask,
                calendar,
                etag,
                dryRun,
                results
            );
            return;
        }

        if (syncState.etag === etag) {
            logger.logInfo(
                `Task ${remoteTask.uid} unchanged (ETag match), skipping`
            );
            return;
        }

        const locallyModified =
            existingTask.updated_at > syncState.last_synced_at;
        const remotelyModified = syncState.etag !== etag;

        if (locallyModified && remotelyModified) {
            await this._handleConflict(
                existingTask,
                remoteTask,
                calendar,
                etag,
                dryRun,
                results
            );
            return;
        }

        if (remotelyModified) {
            await this._updateTaskFromRemote(
                existingTask,
                remoteTask,
                calendar,
                etag,
                dryRun,
                results,
                href
            );
        }
    }

    // Returns a plain object with only the fields that the Task model accepts,
    // with values clamped to valid ranges so that no Sequelize validation error
    // is raised for otherwise well-formed CalDAV data.
    _sanitizeRemoteTask(remoteTask) {
        const {
            uid,
            name,
            note,
            due_date,
            due_has_time,
            defer_until,
            reminder_at,
            completed_at,
            status,
            priority,
            recurrence_type,
            recurrence_interval,
            recurrence_end_date,
            recurrence_weekdays,
            recurrence_month_day,
            recurrence_weekday,
            recurrence_week_of_month,
            completion_based,
            habit_mode,
            habit_current_streak,
            habit_total_completions,
            order,
        } = remoteTask;

        // Clamp week_of_month: -1 means "last week" and is valid per iCalendar
        // BYDAY semantics.  The model allows -1 through 5.
        const safeWeekOfMonth =
            recurrence_week_of_month !== null &&
            recurrence_week_of_month !== undefined
                ? Math.max(-1, Math.min(5, recurrence_week_of_month))
                : null;

        // Clamp month_day: -1 means "last day", 1–31 are regular days.
        const safeMonthDay =
            recurrence_month_day !== null && recurrence_month_day !== undefined
                ? Math.max(-1, Math.min(31, recurrence_month_day))
                : null;

        return {
            uid,
            name,
            note,
            due_date,
            due_has_time: due_has_time ?? false,
            defer_until,
            reminder_at,
            completed_at,
            status: status ?? 0,
            // A remote task without PRIORITY has no priority, not Low: the old
            // default is what made 2Do's tasks come back as PRIORITY:7.
            priority: priority ?? null,
            recurrence_type: recurrence_type || 'none',
            recurrence_interval,
            recurrence_end_date,
            recurrence_weekdays,
            recurrence_month_day: safeMonthDay,
            recurrence_weekday,
            recurrence_week_of_month: safeWeekOfMonth,
            completion_based: completion_based ?? false,
            habit_mode: habit_mode ?? false,
            habit_current_streak: habit_current_streak ?? 0,
            habit_total_completions: habit_total_completions ?? 0,
            order,
        };
    }

    // iCalendar has fewer statuses than Tududi: planned and waiting go out as
    // NEEDS-ACTION and archived as COMPLETED. When the remote status is the one
    // the local status maps to, the remote side did not change it, so keep the
    // Tududi status instead of resetting a waiting task to "not started" or
    // bringing an archived task back as done. Same rule as the CalDAV PUT
    // handler (webdav/task-handlers.js).
    _remoteTaskData(existingTask, remoteTask) {
        const taskData = this._sanitizeRemoteTask(remoteTask);

        if (
            existingTask &&
            STATUS_TUDUDI_TO_ICAL[existingTask.status] ===
                STATUS_TUDUDI_TO_ICAL[taskData.status]
        ) {
            taskData.status = existingTask.status;
            if (!taskData.completed_at) {
                taskData.completed_at = existingTask.completed_at;
            }
        }

        return taskData;
    }

    async _createNewTask(
        remoteTask,
        calendar,
        etag,
        dryRun,
        results,
        existingTask = null,
        href = null
    ) {
        if (dryRun) {
            results.merged.push({
                uid: remoteTask.uid,
                action: 'create',
                dryRun: true,
            });
            return;
        }

        const taskData = this._remoteTaskData(existingTask, remoteTask);

        let task;
        if (existingTask) {
            await existingTask.update({
                ...taskData,
                uid: existingTask.uid,
                user_id: calendar.user_id,
            });
            task = existingTask;
        } else {
            task = await Task.create({
                ...taskData,
                user_id: calendar.user_id,
            });
        }

        await SyncStateRepository.createOrUpdate(task.id, calendar.id, {
            etag,
            // Omitted rather than nulled when the server gave no href, so an
            // already-recorded path is never overwritten with nothing.
            ...(normalizeHref(href)
                ? { remote_href: normalizeHref(href) }
                : {}),
            last_modified: new Date(),
            last_synced_at: new Date(),
            sync_status: 'synced',
        });

        results.merged.push({
            uid: remoteTask.uid,
            taskId: task.id,
            action: 'create',
        });

        logger.logInfo(`Task ${remoteTask.uid} created from remote`);
    }

    async _updateTaskFromRemote(
        existingTask,
        remoteTask,
        calendar,
        etag,
        dryRun,
        results,
        href = null
    ) {
        if (dryRun) {
            results.merged.push({
                uid: remoteTask.uid,
                taskId: existingTask.id,
                action: 'update',
                dryRun: true,
            });
            return;
        }

        await existingTask.update({
            ...this._remoteTaskData(existingTask, remoteTask),
            id: existingTask.id,
            uid: existingTask.uid,
            user_id: existingTask.user_id,
        });

        await SyncStateRepository.createOrUpdate(existingTask.id, calendar.id, {
            etag,
            // Omitted rather than nulled when the server gave no href, so an
            // already-recorded path is never overwritten with nothing.
            ...(normalizeHref(href)
                ? { remote_href: normalizeHref(href) }
                : {}),
            last_modified: new Date(),
            last_synced_at: new Date(),
            sync_status: 'synced',
        });

        results.merged.push({
            uid: remoteTask.uid,
            taskId: existingTask.id,
            action: 'update',
        });

        logger.logInfo(`Task ${remoteTask.uid} updated from remote`);
    }

    async _handleConflict(
        existingTask,
        remoteTask,
        calendar,
        etag,
        dryRun,
        results
    ) {
        logger.logInfo(
            `Conflict detected for task ${existingTask.uid}: both local and remote modified`
        );

        const resolutionStrategy =
            calendar.conflict_resolution || 'last_write_wins';

        const resolved = await ConflictResolver.resolve(
            existingTask,
            remoteTask,
            resolutionStrategy
        );

        if (resolved.strategy === 'manual') {
            if (!dryRun) {
                await SyncStateRepository.markConflict(
                    existingTask.id,
                    calendar.id,
                    existingTask.toJSON(),
                    // The etag of this remote version, for resolveConflict.
                    { ...remoteTask, etag }
                );
            }

            results.conflicts.push({
                uid: existingTask.uid,
                taskId: existingTask.id,
                type: 'both_modified',
                strategy: 'manual',
            });

            logger.logInfo(
                `Task ${existingTask.uid} conflict marked for manual resolution`
            );
            return;
        }

        if (!dryRun) {
            if (resolved.winner === 'local') {
                // Keep the local task as it is and record the server's current
                // etag, so the push phase sends the local version with an
                // If-Match the server accepts. Marking it synced instead (as
                // before) meant the winning local edit was never pushed.
                await SyncStateRepository.createOrUpdate(
                    existingTask.id,
                    calendar.id,
                    {
                        etag,
                        last_modified: new Date(),
                        sync_status: 'pending',
                    }
                );
            } else {
                await existingTask.update({
                    ...this._remoteTaskData(existingTask, remoteTask),
                    id: existingTask.id,
                    uid: existingTask.uid,
                    user_id: existingTask.user_id,
                });

                await SyncStateRepository.createOrUpdate(
                    existingTask.id,
                    calendar.id,
                    {
                        etag,
                        last_modified: new Date(),
                        last_synced_at: new Date(),
                        sync_status: 'synced',
                    }
                );
            }
        }

        results.merged.push({
            uid: existingTask.uid,
            taskId: existingTask.id,
            action: 'conflict_resolved',
            strategy: resolved.strategy,
        });

        logger.logInfo(
            `Task ${existingTask.uid} conflict resolved using strategy: ${resolved.strategy}`
        );
    }

    async getConflicts(calendarId) {
        return await SyncStateRepository.findConflicts(calendarId);
    }

    async resolveConflict(taskId, calendarId, resolution) {
        const conflict = await SyncStateRepository.findByTaskAndCalendar(
            taskId,
            calendarId
        );

        if (!conflict || conflict.sync_status !== 'conflict') {
            throw new AppError('No conflict found for this task', 404);
        }

        const task = await Task.findByPk(taskId);
        if (!task) {
            throw new AppError('Task not found', 404);
        }

        if (resolution !== 'local' && resolution !== 'remote') {
            throw new AppError('Invalid resolution strategy', 400);
        }

        if (SyncStateRepository.isAwaitingVersions(conflict)) {
            // The server refused a push and no pull has fetched its version
            // yet, so it is not known whether that copy was changed or deleted.
            // A push-only calendar never pulls: there the local version can
            // still be kept, and replaces whatever the server has.
            const calendar = await CalendarRepository.findById(calendarId);
            if (
                resolution !== 'local' ||
                calendar?.sync_direction !== 'push_only'
            ) {
                throw new AppError(
                    "The server's version of this task has not been downloaded yet. Sync the calendar, then resolve the conflict.",
                    409
                );
            }
        } else if (!conflict.conflict_remote_version) {
            // A conflict with only a local version is one where the remote copy
            // was deleted while the task was edited locally (_handleDeletion).
            return this._resolveDeletedRemotelyConflict(
                task,
                calendarId,
                resolution
            );
        }

        // Conflicts recorded before the etag was saved with them have none.
        const { etag, ...remoteVersion } =
            conflict.conflict_remote_version || {};

        // The task itself is the local version. The stored copy is older when
        // the task was edited while the conflict was waiting.
        if (resolution === 'remote') {
            await task.update(remoteVersion);
        }

        await SyncStateRepository.resolveConflict(
            taskId,
            calendarId,
            resolution,
            etag
        );

        logger.logInfo(
            `Conflict resolved for task ${taskId} using ${resolution} version`
        );

        return task;
    }

    async _resolveDeletedRemotelyConflict(task, calendarId, resolution) {
        if (resolution === 'remote') {
            // The remote side deleted the task, and the user chose that.
            await task.destroy();
            await SyncStateRepository.deleteByTaskId(task.id);

            logger.logInfo(
                `Conflict resolved for task ${task.id}: deleted, as on the remote`
            );
            return task;
        }

        // Keep the local task and recreate it on the server. With the old
        // href and etag left in place the push phase would not recreate the
        // resource and the next pull would delete the task. This is what
        // _handleDeletion does when the conflict is not left to the user.
        await SyncStateRepository.createOrUpdate(task.id, calendarId, {
            etag: '',
            remote_href: null,
            sync_status: 'pending',
            conflict_local_version: null,
            conflict_remote_version: null,
            conflict_detected_at: null,
        });

        logger.logInfo(
            `Conflict resolved for task ${task.id}: kept locally, will be pushed again`
        );
        return task;
    }
}

module.exports = MergePhase;
