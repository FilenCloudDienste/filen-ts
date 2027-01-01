/**
 * Shared mock of @filen/shared for Vitest.
 *
 * Replaces Semaphore and KeyedSemaphores (no-ops) and createExecutableTimeout (spy); every other export
 * below is the real implementation.
 *
 * Usage in test files:
 *
 *   vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
 *
 * To extend with additional exports:
 *
 *   vi.mock("@filen/shared", async () => ({
 *       ...await import("@/tests/mocks/filenShared"),
 *       formatBytes: vi.fn()
 *   }))
 */

import { vi } from "vitest"

export class Semaphore {
	async acquire(): Promise<void> {}
	release(): void {}
	async withPermit<T>(fn: () => Promise<T> | T): Promise<T> {
		return await fn()
	}
}

export class KeyedSemaphores {
	for(): Semaphore {
		return new Semaphore()
	}
	async acquire(): Promise<() => void> {
		return () => {}
	}
}

export const createExecutableTimeout = vi.fn()

// Plain helpers with no timing-sensitive behavior (unlike Semaphore's no-op above), so there is nothing
// to fake — pull them through vi.importActual, bypassing this factory's own interception of the bare
// specifier.
export const {
	run,
	runOrThrow,
	runEffect,
	InFlight,
	upsertItem,
	applyMembershipPatch,
	ancestryHits,
	MAX_ANCESTRY_DEPTH,
	isHiddenName,
	fileIconKey,
	hashNoteContent,
	exceedsNoteContentLimit,
	MAX_NOTE_CONTENT_BYTES,
	mergeInflight,
	buildInflightEntries,
	newestEntry,
	pruneAndRebaseNoteOutboxAfterPush,
	reconcileNoteOutboxAgainstCloud,
	noteBulkActionAvailability,
	partitionNotesByBucket,
	parsePlaylist,
	comparePlaylists,
	createPlaylist,
	renamePlaylist,
	addTracksToPlaylist,
	removeTracksFromPlaylist,
	reorderPlaylistFile,
	reorderPlaylistTrack,
	pruneDeadTracks,
	buildShuffleOrder,
	buildLapShuffleOrder,
	AUDIO_FORMATS,
	sdkNetworkOnline,
	shareIdentityFromRole,
	segmentMessage,
	stripMessageCode,
	exceedsChatMessageLimit,
	isEmojiOnly,
	upsertItems,
	createMinuteTick,
	createCopyJob,
	copyJobGlyph,
	applyCopyUpdate,
	settleCopyJob,
	isQuotaPreflightFailure,
	copyMaxBytes,
	copyJobPercent,
	copyJobRate,
	resolveQuotaVerdict,
	sumBytes,
	PushEchoes,
	isRevisionOf,
	decideRevision,
	settleHeldRevisions,
	conflictCopyStamp,
	conflictCopyName,
	sanitizeFileName,
	errorMessage,
	validateUuid,
	isValidNickname,
	isStorageOverLimit,
	CODE_FILE_EXTENSIONS,
	fileStem,
	resolveFileKind,
	verdictChangesKind,
	boundedVerdicts,
	isStoredVerdict,
	VERDICT_KV_PREFIX,
	VERDICT_MAX_RECORDS,
	isNoteOwner,
	hasNoteWriteAccess,
	sortParams,
	driveItemName,
	planSizeCapEviction,
	dirColorHex,
	directoryFolderTint,
	compareChats,
	isListedChat,
	isOneOnOneWithBlocked,
	newestMessage,
	mergeInflightQueuesByUnion,
	isPermanentRejection,
	isTlsVerificationErrorKind,
	TLS_VERIFICATION_ERROR_KIND,
	MAX_NON_RETRYABLE_REJECTIONS,
	resendDelay,
	createTypingSender,
	DOT_FILEN_DIR_NAME,
	DOT_FILEN_SUBDIRS,
	dotFilenSubdirLookupNames,
	dotFilenSubdirRename,
	isDotFilenName,
	isRootDotFilen,
	filterHiddenItems,
	nameCollisionKey,
	driveKeepBothName,
	findNameConflicts,
	choiceFor,
	primaryChoice,
	resolveNames,
	isTrashParent,
	isUnsetVideoDate,
	isGoneOrTrashed,
	isGoneListingErrorKind,
	isListingDegraded,
	isSyncableContextTag,
	classifyParentLookup,
	filesByNameKey,
	sharedRootFilesByNameKey,
	vanishedFileVerdict,
	canonicalUploadName,
	chatAttachmentName,
	isOsJunkName,
	resolveUploadName
} = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")
