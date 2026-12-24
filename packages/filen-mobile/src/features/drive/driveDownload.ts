import { Platform } from "react-native"
import * as FileSystem from "expo-file-system"
import * as ReactNativeBlobUtil from "react-native-blob-util"
import * as MediaLibrary from "expo-media-library/legacy"
import { randomUUID } from "expo-crypto"
import { type TFunction } from "i18next"
import { run, runOrThrow, type Result, validateUuid } from "@filen/shared"
import { keepBothName, localCollisionKey } from "@filen/shared/localName"
import type { DriveItem } from "@/types"
import { ensureDirectory, listLocalDirectoryRecursive, STRAY_DOWNLOAD_EXTENSION } from "@/lib/fsUtils"
import { normalizeFilePathForSdk } from "@/lib/paths"
import { diskName } from "@/lib/diskName"
import { newTmpDir, newTmpStagedFile } from "@/lib/tmp"
import { createCompletionGate } from "@/lib/completionGate"
import { isFileItem } from "@/features/drive/driveSelectors"
import { linkedDirectoryContext } from "@/lib/sdkSources"
import type { DrivePath } from "@/hooks/useDrivePath"
import transfers from "@/features/transfers/transfers"
import { hasAllNeededMediaPermissions } from "@/hooks/useMediaPermissions"
import alerts from "@/lib/alerts"
import i18n from "@/lib/i18n"
import logger from "@/lib/logger"
import { loadMimeTypes } from "@/lib/utils"

// The target names of the running downloads. A name is all that decides where an item lands, so two items of one name
// (a selection can span directories) would replace each other. Files and directories share one namespace.
const claimedNames = new Map<string, { uuid: string; holders: number }>()

// The item's own name, or "name (1).ext" while a download of a different item holds it. A later download gets the plain
// name again and replaces the copy: an edited file has a new uuid, so the uuid alone never means "keep both".
function claimTargetName(item: DriveItem, name: string): { targetName: string; release: () => void } {
	const { uuid } = item.data

	for (let n = 0; ; n++) {
		const targetName = keepBothName(name, n, isFileItem(item) ? "file" : "directory")
		const key = localCollisionKey(targetName)
		const claim = claimedNames.get(key) ?? { uuid, holders: 0 }

		if (claim.uuid !== uuid) {
			continue
		}

		claim.holders++
		claimedNames.set(key, claim)

		return {
			targetName,
			release: () => {
				claim.holders--

				if (claim.holders === 0) {
					claimedNames.delete(key)
				}
			}
		}
	}
}

/**
 * Remove a public copy at the target path, before re-inserting (#86) and after a failed insert.
 *
 * MediaStore inserts never overwrite — they auto-rename ("name (1)"), so every copy must be
 * preceded by removing the previous copy or re-downloads duplicate forever. Under scoped
 * storage the app can stat and unlink its OWN contributed media by direct path (the normal
 * case: we created these files); files owned by another app or a previous install are
 * invisible to the FUSE view, so the unlink no-ops and the subsequent insert auto-renames —
 * the Android-conventional outcome. Best-effort by design: a failed unlink must never block
 * the copy (fresh content beats duplicate-avoidance), it only logs. Returns whether the path is
 * free, as far as the app can see.
 *
 * Replace-then-copy (iOS replaces its copy too, see replaceIn) is deliberately
 * NOT skip-when-exists: Filen rotates file uuids on content change, so re-downloading an
 * edited file is a normal flow — skipping would silently keep serving the stale local copy.
 * This also subsumes retry idempotency persistently (the previous in-process session cache
 * lost its memory on app restart and, worse, skipped the copy entirely after the user
 * deleted the file from Downloads — the transfer reported success with no file recreated).
 */
async function removeExistingPublicCopy(relativePath: string): Promise<boolean> {
	const publicPath = `${ReactNativeBlobUtil.default.fs.dirs.LegacyDownloadDir}/${relativePath}`

	try {
		if (await ReactNativeBlobUtil.default.fs.exists(publicPath)) {
			await ReactNativeBlobUtil.default.fs.unlink(publicPath)
		}

		return true
	} catch (e) {
		logger.warn("drive-download", "Could not remove public copy", {
			relativePath,
			error: e
		})

		return false
	}
}

async function copyToPublicDownloads({
	name,
	parentFolder,
	mimeType,
	sourceUri
}: {
	name: string
	parentFolder: string
	mimeType: string
	sourceUri: string
}): Promise<void> {
	const targetFree = await removeExistingPublicCopy(`${parentFolder}/${name}`)

	// A plain path, never a file:// URL: blob-util percent-decodes a file:// source, so a real name
	// such as "Report%202024.pdf" would resolve to a file that does not exist.

	try {
		await ReactNativeBlobUtil.default.media.copyToMediaStore(
			{
				name,
				parentFolder,
				mimeType
			},
			"Download",
			sourceUri
		)
	} catch (e) {
		// blob-util leaves the bytes it wrote before the failure under the real name. When the old copy could not be
		// removed, MediaStore renamed the new one and the path still holds the old.
		if (targetFree) {
			await removeExistingPublicCopy(`${parentFolder}/${name}`)
		}

		throw e
	}
}

// The SDK writes a file to "<uuid>.filendl" beside its path before renaming it into place.
function isSdkTempFile(name: string): boolean {
	return name.endsWith(STRAY_DOWNLOAD_EXTENSION) && validateUuid(name.slice(0, -STRAY_DOWNLOAD_EXTENSION.length))
}

function deleteStagedFile(file: FileSystem.File): void {
	try {
		file.delete()
	} catch {
		// Best-effort: the whole staging directory is deleted at the end, and the SDK removes its own temp files.
	}
}

// iOS: moves a download from its staging directory into `directory`. A previous entry of that name is set aside in the
// staging directory (deleted at the end) and comes back if the move fails. A directory with missing files goes into the
// previous one entry by entry instead, as on Android: what arrived lands, the rest of the old copy stays.
function replaceIn({
	directory,
	name,
	staged,
	stagingDirectory,
	complete
}: {
	directory: FileSystem.Directory
	name: string
	staged: FileSystem.File | FileSystem.Directory
	stagingDirectory: FileSystem.Directory
	complete: boolean
}): void {
	const path = FileSystem.Paths.join(directory.uri, name)
	const previous = [new FileSystem.File(path), new FileSystem.Directory(path)].find(entry => entry.exists)

	if (!complete && staged instanceof FileSystem.Directory && previous instanceof FileSystem.Directory) {
		for (const entry of staged.list()) {
			replaceIn({ directory: previous, name: entry.name, staged: entry, stagingDirectory, complete })
		}

		return
	}

	const move = (entry: FileSystem.File | FileSystem.Directory, to: string): void => {
		entry.moveSync(entry instanceof FileSystem.File ? new FileSystem.File(to) : new FileSystem.Directory(to))
	}

	// Out of the way first: a directory moved onto an existing one lands inside it.
	if (previous) {
		move(previous, FileSystem.Paths.join(stagingDirectory.uri, randomUUID()))
	}

	try {
		move(staged, path)
	} catch (e) {
		if (previous) {
			move(previous, path)
		}

		throw e
	}
}

/**
 * Download a single Drive item (file or directory) to the device's downloads
 * area. Stages the download, then moves it into Documents/Downloads on iOS or
 * copies it to MediaStore on Android. Used by both the single-item context-menu
 * action and the bulk Download action. A link view passes its `drivePath`, so
 * a directory in it downloads through the link.
 *
 * Returns a Result<void, Error> via `run()`. Throws nothing.
 */
export async function downloadDriveItemToDevice({
	item,
	drivePath
}: {
	item: DriveItem
	drivePath?: DrivePath
}): Promise<ReturnType<typeof run<void>>> {
	return await run<void>(async defer => {
		if (!item.data.decryptedMeta) {
			throw new Error("Missing decrypted metadata")
		}

		// Before the first await: a bulk download starts all its items in one synchronous loop, so every name is claimed
		// before the first of them can finish.
		const { targetName, release } = claimTargetName(item, diskName(item.data.decryptedMeta.name))

		defer(release)

		// Only a file has a mime of its own; a directory's entries resolve theirs by name.
		const fileMime = isFileItem(item) ? item.data.decryptedMeta.mime : null
		const stagingDirectory = newTmpDir()
		const path = FileSystem.Paths.join(stagingDirectory.uri, targetName)
		const destination = fileMime === null ? new FileSystem.Directory(path) : new FileSystem.File(path)

		// Never destination.parentDirectory: the iOS move below rebinds the handle to Documents/Downloads.
		defer(() => {
			if (stagingDirectory.exists) {
				stagingDirectory.delete()
			}
		})

		ensureDirectory(stagingDirectory)

		const gate = createCompletionGate()

		// Safety net: abort (null result), a download throw and the missing-files throw below all
		// skip the MediaStore block whose own defer normally opens the gate.
		defer(gate.open)

		const result = await transfers.download({
			item,
			destination,
			directoryContext:
				drivePath?.type === "linked" && item.type === "directory" ? linkedDirectoryContext(item.data.uuid) : undefined,
			awaitExternalCompletionBeforeMarkingAsFinished: () =>
				Platform.select({
					android: gate.wait(),
					default: Promise.resolve()
				})
		})

		if (!result) {
			return
		}

		// Per-entry download failures (directory downloads resolve Ok and report them only via
		// the SDK's error callbacks). The throw is deferred to AFTER the Android MediaStore block
		// so everything that DID download still gets copied to Downloads first. The entries a scan
		// error dropped from the download set never reach `errors`.
		const failedFileCount = "errors" in result ? result.errors.length : 0
		const scanErrorCount = "scanErrors" in result ? result.scanErrors.length : 0
		const missingFileCount = failedFileCount + scanErrorCount
		const diskFull = "errors" in result && result.diskFull === true

		if (diskFull && destination instanceof FileSystem.Directory) {
			// The stopped download may not have removed its temp files yet.
			for (const entry of listLocalDirectoryRecursive(destination)) {
				if (entry instanceof FileSystem.File && isSdkTempFile(entry.name)) {
					deleteStagedFile(entry)
				}
			}
		}

		if (Platform.OS === "ios" && destination.exists) {
			const downloads = new FileSystem.Directory(FileSystem.Paths.join(FileSystem.Paths.document, "Downloads"))

			ensureDirectory(downloads)
			replaceIn({
				directory: downloads,
				name: targetName,
				staged: destination,
				stagingDirectory,
				complete: missingFileCount === 0
			})
		}

		let mediaStoreCopyResult: Result<void> | null = null

		if (Platform.OS === "android") {
			mediaStoreCopyResult = await run<void>(async defer => {
				defer(gate.open)

				if (fileMime !== null && destination instanceof FileSystem.File) {
					await copyToPublicDownloads({
						name: targetName,
						parentFolder: "Filen",
						mimeType: fileMime,
						sourceUri: normalizeFilePathForSdk(destination.uri)
					})

					return
				}

				if (destination instanceof FileSystem.Directory) {
					const files = listLocalDirectoryRecursive(destination).filter(entry => entry instanceof FileSystem.File)
					const mimeTypes = await loadMimeTypes()

					const copyEntry = async (entry: FileSystem.File): Promise<void> => {
						const normalizedEntryPath = normalizeFilePathForSdk(entry.uri)
						const destinationUriNormalized = normalizeFilePathForSdk(destination.uri)

						// Relative path of this entry inside the destination dir — drives the
						// public Download/ path (parentFolder) for this entry.
						const relPath = normalizedEntryPath.slice(destinationUriNormalized.length)

						// `entry.name` (already decoded by expo's Paths.basename) and the decrypted
						// plaintext name are passed raw — decoding them again threw URIError on names
						// with a bare "%" (e.g. "50% off.jpg"). The parentFolder segments are
						// different: FileSystem.Paths.join re-encodes them (" " -> "%20", "%" -> "%25"),
						// so they must be decoded back, otherwise files land in literally mis-named
						// directories ("Sub%20Folder"). The per-segment decode is guarded so a malformed
						// sequence falls back to the raw segment instead of throwing.
						const parentFolder = FileSystem.Paths.join("Filen", targetName, FileSystem.Paths.dirname(relPath))
							.split("/")
							.map(segment => {
								if (segment.length === 0) {
									return segment
								}

								try {
									return decodeURIComponent(segment)
								} catch {
									return segment
								}
							})
							.join("/")

						const normalizedParentFolder = parentFolder.startsWith("/") ? parentFolder.slice(1) : parentFolder

						// Replace-then-copy per entry (see removeExistingPublicCopy): keeps retries
						// duplicate-free WITHOUT the old session cache, and recreates entries the
						// user deleted from Downloads.
						await copyToPublicDownloads({
							name: entry.name,
							parentFolder: normalizedParentFolder,
							mimeType: mimeTypes.lookup(entry.name) || "application/octet-stream",
							sourceUri: normalizedEntryPath
						})
					}

					let results: PromiseSettledResult<void>[] = []

					if (diskFull) {
						// The staging directory shares the full volume with Downloads: one at a time, each copy
						// followed by deleting its source, so the next one has room.
						for (const entry of files) {
							results.push(...(await Promise.allSettled([copyEntry(entry)])))
							deleteStagedFile(entry)
						}
					} else {
						// Use allSettled so a single failure does not abort sibling copies that are
						// still in flight, and so the defer does not delete the staging dir while a
						// copy is still reading from it.
						// Each staged file goes right after its own copy, so the device does not need room
						// for the whole directory twice.
						results = await Promise.allSettled(
							files.map(async entry => {
								await copyEntry(entry)

								deleteStagedFile(entry)
							})
						)
					}

					const failures = results.filter(r => r.status === "rejected")
					const failedCount = failures.length

					if (failedCount > 0) {
						logger.error("drive-download", "MediaStore copy partially failed", {
							uuid: item.data.uuid,
							failedCount,
							total: results.length,
							error: failures[0]?.reason
						})
						throw new Error(i18n.t("download_partial_failure", { failed: failedCount, total: results.length }))
					}
				}
			})
		}

		// One alert per run, root cause first: files the SDK never downloaded outrank a
		// (secondary) MediaStore copy failure of the files that DID download — a retry
		// surfaces whatever failure class remains.
		if (diskFull) {
			logger.error("drive-download", "directory download stopped: device storage full", { uuid: item.data.uuid, missingFileCount })
			throw new Error(i18n.t("download_device_storage_full"))
		}

		if (missingFileCount > 0) {
			logger.error("drive-download", "directory download incomplete: some files missing", {
				uuid: item.data.uuid,
				failedFileCount,
				scanErrorCount
			})
			throw new Error(i18n.t("download_missing_files", { count: missingFileCount }))
		}

		// Propagate the MediaStore copy failure — without this rethrow, run() silently
		// swallows the aggregated partial-failure error into its discarded Result.
		if (mediaStoreCopyResult && !mediaStoreCopyResult.success) {
			throw mediaStoreCopyResult.error
		}
	})
}

// Requests photo-library write access for save-to-photos. Alerts and returns false when the
// action must not proceed.
export async function ensureSaveToPhotosPermission(t: TFunction): Promise<boolean> {
	const result = await run(async () => {
		return await hasAllNeededMediaPermissions({ shouldRequest: true, library: "any", needCamera: false })
	})

	if (!result.success) {
		logger.warn("drive-download", "save to photos: media permissions check failed", { error: result.error })
		alerts.error(result.error)

		return false
	}

	if (!result.data) {
		alerts.error(t("no_permissions_enable_manually"))

		return false
	}

	return true
}

// Stages the file in a fresh tmp directory, downloads it and saves it to the OS photo library.
// Returns quietly on abort, throws on failure.
export async function saveDriveItemToPhotos(item: DriveItem): Promise<void> {
	await runOrThrow(async defer => {
		if (!item.data.decryptedMeta) {
			throw new Error("Missing decrypted metadata")
		}

		const destination = newTmpStagedFile(item.data.decryptedMeta.name)

		defer(() => {
			if (destination.parentDirectory.exists) {
				destination.parentDirectory.delete()
			}
		})

		if (!(await transfers.download({ item, destination }))) {
			return
		}

		await MediaLibrary.saveToLibraryAsync(destination.uri)
	})
}

// Stages a single file in a fresh tmp directory and downloads it there. Returns null on abort,
// throws on failure. The caller owns deleting the staging directory. interactive: the user waits on it (Open
// with), so it runs ahead of bulk transfers and outside the files-at-once cap; Export stays bulk.
export async function downloadFileItemToTmp(item: DriveItem, options?: { interactive?: boolean }): Promise<FileSystem.File | null> {
	if (!item.data.decryptedMeta) {
		throw new Error("Missing decrypted metadata")
	}

	const destination = newTmpStagedFile(item.data.decryptedMeta.name)
	const downloadResult = await transfers.download({
		item,
		destination,
		interactive: options?.interactive
	})

	if (!downloadResult) {
		return null
	}

	if (!("files" in downloadResult) || downloadResult.files.length === 0 || downloadResult.directories.length > 0 || !downloadResult.files[0] || !destination.exists) {
		throw new Error("Downloaded item is not a file")
	}

	return destination
}
