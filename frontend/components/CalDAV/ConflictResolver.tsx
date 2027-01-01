import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
    XMarkIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    CheckIcon,
} from '@heroicons/react/24/outline';
import { useToast } from '../Shared/ToastContext';
import {
    fetchConflicts,
    resolveConflict,
    type ConflictDetail,
} from '../../utils/caldavService';
import { format } from 'date-fns';

interface ConflictResolverProps {
    isOpen: boolean;
    calendarId: number;
    pushOnly?: boolean;
    onClose: () => void;
    onResolved: () => void;
}

type Choice = 'local' | 'remote';
type ChoiceMap = Record<number, Choice>;

interface FieldResolution {
    field: string;
    // Unset until the user picks a version.
    choice?: Choice;
}

// The server refused a save and its version has not been downloaded yet.
const isAwaitingVersions = (conflict: ConflictDetail): boolean =>
    !conflict.conflict_local_version && !conflict.conflict_remote_version;

const CONFLICT_FIELDS = [
    'name',
    'status',
    'priority',
    'due_date',
    'note',
    'completed_at',
];

const ConflictResolver: React.FC<ConflictResolverProps> = ({
    isOpen,
    calendarId,
    pushOnly = false,
    onClose,
    onResolved,
}) => {
    const { t } = useTranslation();
    const { showSuccessToast, showErrorToast } = useToast();

    const [conflicts, setConflicts] = useState<ConflictDetail[]>([]);
    const [currentIndex, setCurrentIndex] = useState(0);
    const [resolutions, setResolutions] = useState<
        Record<number, FieldResolution[]>
    >({});
    // The choice for a conflict that has no fields to choose between.
    const [wholeChoices, setWholeChoices] = useState<ChoiceMap>({});
    const [isLoading, setIsLoading] = useState(false);
    const [isResolving, setIsResolving] = useState(false);

    useEffect(() => {
        if (isOpen) {
            loadConflicts();
        }
    }, [isOpen, calendarId]);

    const loadConflicts = async () => {
        setIsLoading(true);
        try {
            const data = await fetchConflicts(calendarId);
            setConflicts(data);
            if (data.length > 0) {
                initializeResolutions(data);
            }
        } catch {
            showErrorToast(
                t(
                    'profile.conflictResolver.loadError',
                    'Failed to load conflicts'
                )
            );
        } finally {
            setIsLoading(false);
        }
    };

    const initializeResolutions = (conflictsList: ConflictDetail[]) => {
        const initialResolutions: Record<number, FieldResolution[]> = {};
        conflictsList.forEach((conflict) => {
            const changedFields = getChangedFields(conflict);
            initialResolutions[conflict.id] = changedFields.map((field) => ({
                field,
            }));
        });
        setResolutions(initialResolutions);
        setWholeChoices({});
    };

    const getChangedFields = (conflict: ConflictDetail): string[] => {
        const local = conflict.conflict_local_version;
        const remote = conflict.conflict_remote_version;
        const changed: string[] = [];

        if (!local || !remote) {
            return changed;
        }

        for (const field of CONFLICT_FIELDS) {
            if (
                JSON.stringify(local[field]) !== JSON.stringify(remote[field])
            ) {
                changed.push(field);
            }
        }

        return changed;
    };

    const handleFieldChoice = (
        conflictId: number,
        field: string,
        choice: 'local' | 'remote'
    ) => {
        setResolutions((prev) => ({
            ...prev,
            [conflictId]: prev[conflictId].map((res) =>
                res.field === field ? { ...res, choice } : res
            ),
        }));
    };

    // A push-only calendar never downloads the server's version, so there only
    // the local one can be kept.
    const canChoose = (conflict: ConflictDetail, choice: Choice): boolean =>
        !isAwaitingVersions(conflict) || (pushOnly && choice === 'local');

    const getChoice = (
        conflict: ConflictDetail
    ): Choice | 'mixed' | undefined => {
        const resolution = resolutions[conflict.id] || [];
        if (resolution.length === 0) {
            return wholeChoices[conflict.id];
        }
        if (resolution.some((r) => !r.choice)) {
            return undefined;
        }
        const { choice } = resolution[0];
        return resolution.every((r) => r.choice === choice) ? choice : 'mixed';
    };

    const resolvableConflicts = conflicts.filter((conflict) =>
        canChoose(conflict, 'local')
    );

    const handleUseAllLocal = () => {
        const conflict = conflicts[currentIndex];
        setWholeChoices((prev) => ({ ...prev, [conflict.id]: 'local' }));
        setResolutions((prev) => ({
            ...prev,
            [conflict.id]: prev[conflict.id].map((res) => ({
                ...res,
                choice: 'local',
            })),
        }));
    };

    const handleUseAllRemote = () => {
        const conflict = conflicts[currentIndex];
        setWholeChoices((prev) => ({ ...prev, [conflict.id]: 'remote' }));
        setResolutions((prev) => ({
            ...prev,
            [conflict.id]: prev[conflict.id].map((res) => ({
                ...res,
                choice: 'remote',
            })),
        }));
    };

    const handleResolveAll = async () => {
        for (const conflict of resolvableConflicts) {
            const choice = getChoice(conflict);

            if (!choice) {
                setCurrentIndex(conflicts.indexOf(conflict));
                showErrorToast(
                    t(
                        'profile.conflictResolver.choiceRequired',
                        'Please choose "Use all local" or "Use all remote" for this conflict.'
                    )
                );
                return;
            }

            if (choice === 'mixed') {
                showErrorToast(
                    t(
                        'profile.conflictResolver.mixedResolutionError',
                        'Please choose "Use all local" or "Use all remote" for each conflict. Mixed field selections are not yet supported.'
                    )
                );
                return;
            }
        }

        setIsResolving(true);

        try {
            for (const conflict of resolvableConflicts) {
                await resolveConflict(
                    conflict.task_id,
                    calendarId,
                    getChoice(conflict) as Choice
                );
            }

            showSuccessToast(
                resolvableConflicts.length === conflicts.length
                    ? t(
                          'profile.conflictResolver.resolveSuccess',
                          'All conflicts resolved successfully'
                      )
                    : t(
                          'profile.conflictResolver.resolvePartial',
                          'Conflicts resolved, except those still waiting for a sync'
                      )
            );
            onResolved();
        } catch {
            showErrorToast(
                t(
                    'profile.conflictResolver.resolveError',
                    'Failed to resolve conflicts'
                )
            );
        } finally {
            setIsResolving(false);
        }
    };

    const formatFieldValue = (
        field: string,
        value: any,
        version: any
    ): string => {
        if (value === null || value === undefined) {
            return t('common.none', 'None');
        }

        if (field === 'due_date' || field === 'completed_at') {
            const hasTime = field === 'due_date' && version.due_has_time;
            try {
                return format(new Date(value), hasTime ? 'PPp' : 'PPP');
            } catch {
                return String(value);
            }
        }

        if (field === 'note' && String(value).length > 100) {
            return String(value).substring(0, 100) + '...';
        }

        return String(value);
    };

    const getFieldLabel = (field: string): string => {
        const labels: Record<string, string> = {
            name: t('profile.conflictResolver.fields.name', 'Name'),
            status: t('profile.conflictResolver.fields.status', 'Status'),
            priority: t('profile.conflictResolver.fields.priority', 'Priority'),
            due_date: t('profile.conflictResolver.fields.dueDate', 'Due Date'),
            note: t('profile.conflictResolver.fields.note', 'Note'),
            completed_at: t(
                'profile.conflictResolver.fields.completedAt',
                'Completed'
            ),
        };
        return labels[field] || field;
    };

    const getNotice = (conflict: ConflictDetail): string => {
        if (isAwaitingVersions(conflict)) {
            return pushOnly
                ? t(
                      'profile.conflictResolver.pushOnlyNotice',
                      'The server refused this task because its copy changed. This calendar only sends changes, so that copy is not downloaded. "Use all local" replaces it with your version.'
                  )
                : t(
                      'profile.conflictResolver.awaitingSyncNotice',
                      "The server's version of this task has not been downloaded yet. Sync this calendar, then choose which version to keep."
                  );
        }
        if (!conflict.conflict_remote_version) {
            return t(
                'profile.conflictResolver.deletedRemotelyNotice',
                'This task was deleted on the server. "Use all local" keeps it and sends it again. "Use all remote" deletes it here too.'
            );
        }
        return t(
            'profile.conflictResolver.noVisibleDifferences',
            'The two versions differ only in details not shown here. Choose which version to keep.'
        );
    };

    if (!isOpen) return null;

    if (isLoading) {
        return createPortal(
            <div className="fixed inset-0 bg-gray-900 bg-opacity-80 z-50 flex items-center justify-center">
                <div className="bg-white dark:bg-gray-900 rounded-lg p-8">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
                    <p className="mt-4 text-gray-600 dark:text-gray-400">
                        {t('common.loading', 'Loading...')}
                    </p>
                </div>
            </div>,
            document.body
        );
    }

    if (conflicts.length === 0) {
        return createPortal(
            <div className="fixed inset-0 bg-gray-900 bg-opacity-80 z-50 flex items-center justify-center p-4">
                <div className="bg-white dark:bg-gray-900 rounded-lg p-8 max-w-md">
                    <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">
                        {t(
                            'profile.conflictResolver.noConflicts',
                            'No conflicts'
                        )}
                    </h3>
                    <p className="text-gray-600 dark:text-gray-400 mb-6">
                        {t(
                            'profile.conflictResolver.noConflictsDescription',
                            'There are no conflicts to resolve for this calendar.'
                        )}
                    </p>
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-full px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-md"
                    >
                        {t('common.close', 'Close')}
                    </button>
                </div>
            </div>,
            document.body
        );
    }

    const currentConflict = conflicts[currentIndex];
    const currentResolution = resolutions[currentConflict.id] || [];
    const changedFields = getChangedFields(currentConflict);
    const wholeChoice =
        changedFields.length === 0
            ? wholeChoices[currentConflict.id]
            : undefined;

    return createPortal(
        <div className="fixed inset-0 bg-gray-900 bg-opacity-80 z-50 flex items-center justify-center p-4">
            <div className="bg-white dark:bg-gray-900 rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] flex flex-col">
                <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
                    <div>
                        <h2 className="text-xl font-semibold text-gray-900 dark:text-white">
                            {t(
                                'profile.conflictResolver.title',
                                'Resolve Sync Conflicts'
                            )}
                        </h2>
                        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                            {t(
                                'profile.conflictResolver.conflictCount',
                                'Conflict {{current}} of {{total}}',
                                {
                                    current: currentIndex + 1,
                                    total: conflicts.length,
                                }
                            )}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={isResolving}
                        className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
                    >
                        <XMarkIcon className="w-6 h-6" />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6">
                    <div className="mb-4">
                        <h3 className="text-lg font-medium text-gray-900 dark:text-white">
                            {currentConflict.conflict_local_version?.name ||
                                t('common.untitled', 'Untitled')}
                        </h3>
                        {currentConflict.conflict_detected_at && (
                            <p className="text-sm text-gray-500 dark:text-gray-400">
                                {t(
                                    'profile.conflictResolver.detectedAt',
                                    'Detected: {{time}}',
                                    {
                                        time: format(
                                            new Date(
                                                currentConflict.conflict_detected_at
                                            ),
                                            'PPpp'
                                        ),
                                    }
                                )}
                            </p>
                        )}
                    </div>

                    <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
                        {changedFields.length > 0
                            ? t(
                                  'profile.conflictResolver.chooseVersion',
                                  'Choose which version to keep for each field:'
                              )
                            : getNotice(currentConflict)}
                    </p>

                    <div className="space-y-4">
                        {changedFields.map((field) => {
                            const resolution = currentResolution.find(
                                (r) => r.field === field
                            );
                            const localValue =
                                currentConflict.conflict_local_version[field];
                            const remoteValue =
                                currentConflict.conflict_remote_version[field];

                            return (
                                <div
                                    key={field}
                                    className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden"
                                >
                                    <div className="bg-gray-50 dark:bg-gray-800 px-4 py-2 font-medium text-sm text-gray-700 dark:text-gray-300">
                                        {getFieldLabel(field)}
                                    </div>
                                    <div className="grid grid-cols-2 divide-x divide-gray-200 dark:divide-gray-700">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                handleFieldChoice(
                                                    currentConflict.id,
                                                    field,
                                                    'local'
                                                )
                                            }
                                            className={`p-4 text-left transition-colors ${
                                                resolution?.choice === 'local'
                                                    ? 'bg-blue-50 dark:bg-blue-900/30 border-2 border-blue-500'
                                                    : 'hover:bg-gray-50 dark:hover:bg-gray-800'
                                            }`}
                                        >
                                            <div className="flex items-start justify-between mb-2">
                                                <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                                                    {t(
                                                        'profile.conflictResolver.local',
                                                        'Local (Tududi)'
                                                    )}
                                                </span>
                                                {resolution?.choice ===
                                                    'local' && (
                                                    <CheckIcon className="w-5 h-5 text-blue-600" />
                                                )}
                                            </div>
                                            <p className="text-sm text-gray-900 dark:text-white break-words">
                                                {formatFieldValue(
                                                    field,
                                                    localValue,
                                                    currentConflict.conflict_local_version
                                                )}
                                            </p>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                handleFieldChoice(
                                                    currentConflict.id,
                                                    field,
                                                    'remote'
                                                )
                                            }
                                            className={`p-4 text-left transition-colors ${
                                                resolution?.choice === 'remote'
                                                    ? 'bg-amber-50 dark:bg-amber-900/30 border-2 border-amber-500'
                                                    : 'hover:bg-gray-50 dark:hover:bg-gray-800'
                                            }`}
                                        >
                                            <div className="flex items-start justify-between mb-2">
                                                <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                                                    {t(
                                                        'profile.conflictResolver.remote',
                                                        'Remote (CalDAV)'
                                                    )}
                                                </span>
                                                {resolution?.choice ===
                                                    'remote' && (
                                                    <CheckIcon className="w-5 h-5 text-amber-600" />
                                                )}
                                            </div>
                                            <p className="text-sm text-gray-900 dark:text-white break-words">
                                                {formatFieldValue(
                                                    field,
                                                    remoteValue,
                                                    currentConflict.conflict_remote_version
                                                )}
                                            </p>
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    <div className="flex gap-2 mt-6">
                        <button
                            type="button"
                            onClick={handleUseAllLocal}
                            disabled={!canChoose(currentConflict, 'local')}
                            aria-pressed={wholeChoice === 'local'}
                            className={`flex-1 px-4 py-2 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded-md hover:bg-blue-200 dark:hover:bg-blue-900/50 transition-colors text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed ${
                                wholeChoice === 'local'
                                    ? 'ring-2 ring-blue-500'
                                    : ''
                            }`}
                        >
                            {t(
                                'profile.conflictResolver.useAllLocal',
                                'Use all local'
                            )}
                        </button>
                        <button
                            type="button"
                            onClick={handleUseAllRemote}
                            disabled={!canChoose(currentConflict, 'remote')}
                            aria-pressed={wholeChoice === 'remote'}
                            className={`flex-1 px-4 py-2 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-md hover:bg-amber-200 dark:hover:bg-amber-900/50 transition-colors text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed ${
                                wholeChoice === 'remote'
                                    ? 'ring-2 ring-amber-500'
                                    : ''
                            }`}
                        >
                            {t(
                                'profile.conflictResolver.useAllRemote',
                                'Use all remote'
                            )}
                        </button>
                    </div>
                </div>

                <div className="flex items-center justify-between p-6 border-t border-gray-200 dark:border-gray-700">
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={() =>
                                setCurrentIndex((prev) => Math.max(prev - 1, 0))
                            }
                            disabled={currentIndex === 0 || isResolving}
                            className={`inline-flex items-center px-4 py-2 rounded-md ${
                                currentIndex === 0 || isResolving
                                    ? 'text-gray-400 cursor-not-allowed'
                                    : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'
                            }`}
                        >
                            <ChevronLeftIcon className="w-5 h-5 mr-1" />
                            {t(
                                'profile.conflictResolver.prevConflict',
                                'Previous'
                            )}
                        </button>
                        <button
                            type="button"
                            onClick={() =>
                                setCurrentIndex((prev) =>
                                    Math.min(prev + 1, conflicts.length - 1)
                                )
                            }
                            disabled={
                                currentIndex === conflicts.length - 1 ||
                                isResolving
                            }
                            className={`inline-flex items-center px-4 py-2 rounded-md ${
                                currentIndex === conflicts.length - 1 ||
                                isResolving
                                    ? 'text-gray-400 cursor-not-allowed'
                                    : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'
                            }`}
                        >
                            {t(
                                'profile.conflictResolver.nextConflict',
                                'Next'
                            )}
                            <ChevronRightIcon className="w-5 h-5 ml-1" />
                        </button>
                    </div>

                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={onClose}
                            disabled={isResolving}
                            className="px-4 py-2 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-md"
                        >
                            {t('common.cancel', 'Cancel')}
                        </button>
                        <button
                            type="button"
                            onClick={handleResolveAll}
                            disabled={
                                isResolving || resolvableConflicts.length === 0
                            }
                            className={`px-4 py-2 rounded-md text-white ${
                                isResolving || resolvableConflicts.length === 0
                                    ? 'bg-gray-400 cursor-not-allowed'
                                    : 'bg-green-600 hover:bg-green-500'
                            }`}
                        >
                            {isResolving
                                ? t('common.resolving', 'Resolving...')
                                : t(
                                      'profile.conflictResolver.applyResolutions',
                                      'Apply Resolutions'
                                  )}
                        </button>
                    </div>
                </div>
            </div>
        </div>,
        document.body
    );
};

export default ConflictResolver;
