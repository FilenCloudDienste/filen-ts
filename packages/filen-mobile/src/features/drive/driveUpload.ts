import { AppState } from "react-native"
import { type TFunction } from "i18next"
import { AnyNormalDir } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import * as FileSystem from "expo-file-system"
import * as MediaLibrary from "expo-media-library/legacy"
import { run, Semaphore, type Result } from "@filen/shared"
import auth from "@/lib/auth"
import cache from "@/lib/cache"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import prompts from "@/lib/prompts"
import i18n from "@/lib/i18n"
import { extnameOf } from "@/lib/previewType"
import { isTrashParent } from "@/lib/sdkUnwrap"
import { uploadNameOrOwn } from "@/lib/uploadNames"
import { isConvertHeicToJpgEnabled, convertHeicToJpg, isHeicFile } from "@/lib/imageConversion"
import { unlockedForegroundGate, whenUnlockedForeground } from "@/lib/unlockedForeground"
import {
	deleteCaptures,
	deleteCaptureSession,
	keepCaptures,
	leftoverCaptureSessions,
	remainingCaptures,
	type Capture,
	type CaptureSession
} from "@/lib/captures"
import transfers from "@/features/transfers/transfers"
import { stoppedByLeaving } from "@/features/transfers/leftForeground"
import { uploadQuotaRefusal } from "@/features/transfers/quota"
import { ensureSaveToPhotosPermission } from "@/features/drive/driveDownload"
import { planUploadNames, type PlannedUploadNames } from "@/features/drive/nameConflicts"

export type UploadAsset = {
	uri: string
	name: string
	mime: string | undefined
	created?: number
	modified?: number
}

function jpgNameOf(name: string): string {
	return `${FileSystem.Paths.basename(name, extnameOf(name))}.jpg`
}

// Convert a picked HEIC/HEIF asset to JPG when the global option is on, adjusting the
// upload name + mime to match. Returns the file to upload plus the converted tmp file
// (if any) so the caller can clean it up. convertHeicToJpg no-ops on non-HEIC input and
// returns the original on failure, so a non-image or a failed conversion uploads as-is.
async function maybeConvertHeicForUpload({
	file,
	name,
	mime,
	enabled
}: {
	file: FileSystem.File
	name: string
	mime: string | undefined
	enabled: boolean
}): Promise<{
	file: FileSystem.File
	name: string
	mime: string | undefined
	convertedTmpFile: FileSystem.File | null
}> {
	const converted = enabled ? await convertHeicToJpg(file) : file

	if (converted.uri === file.uri) {
		return {
			file,
			name,
			mime,
			convertedTmpFile: null
		}
	}

	return {
		file: converted,
		name: jpgNameOf(name),
		mime: "image/jpeg",
		convertedTmpFile: converted
	}
}

// Pure, unit-testable tally of a settled upload fan-out. `transfers.upload` resolves `null`
// when the transfer was cancelled, or stopped by the app leaving the foreground — that is neither a success nor a failure, so
// aborted entries are excluded from BOTH counts (an all-aborted batch must not produce an
// "Upload complete" toast, and aborts must not inflate the "{{failed}} failed" suffix).
export function summarizeTransferResults(results: PromiseSettledResult<Result<unknown>>[]): {
	succeeded: number
	failed: number
	aborted: number
	errors: unknown[]
} {
	let succeeded = 0
	let aborted = 0
	const errors: unknown[] = []

	for (const r of results) {
		if (r.status === "rejected") {
			errors.push(r.reason)
		} else if (!r.value.success) {
			errors.push(r.value.error)
		} else if (r.value.data === null) {
			aborted++
		} else {
			succeeded++
		}
	}

	return {
		succeeded,
		failed: errors.length,
		aborted,
		errors
	}
}

function deleteFile(file: FileSystem.File): void {
	if (file.exists) {
		file.delete()
	}
}

type NamedAsset = {
	asset: UploadAsset
	name: string
}

// The part of uploadAssets once its names are settled: the quota gate, the uploads and their report.
async function sendAssets({
	parent,
	sending,
	names,
	convertHeicEnabled,
	keepUnsent,
	signal: startSignal,
	cancelAllSignal,
	drop,
	label,
	t
}: {
	parent: AnyNormalDir
	sending: readonly NamedAsset[]
	names: PlannedUploadNames
	convertHeicEnabled: boolean
	keepUnsent: boolean
	signal: AbortSignal
	cancelAllSignal: AbortSignal
	drop: (assets: readonly UploadAsset[]) => void
	label: string
	t: TFunction
}): Promise<void> {
	// Refuses a batch that won't fit before any transfer row exists, shown like any failed upload.
	const refusal = await uploadQuotaRefusal(
		sending.map(({ asset }) => {
			const file = new FileSystem.File(asset.uri)

			return file.exists ? file.size : 0
		})
	)

	if (refusal) {
		drop(sending.map(({ asset }) => asset))
		alerts.error(refusal)

		return
	}

	// The app was left and is in use again before anything was sent, e.g. while the names were asked about: that had
	// nothing to stop.
	const signal =
		startSignal.aborted && !cancelAllSignal.aborted && AppState.currentState === "active" ? transfers.scopeSignal(false) : startSignal

	// Android decodes each conversion to a full-resolution bitmap the moment it starts, so an unbounded
	// fan-out holds one per picked HEIC at once. Non-HEIC assets never wait on it.
	const conversionLimit = new Semaphore(2)

	const transferResult = await run(async () => {
		return await Promise.allSettled(
			sending.map(async ({ asset, name }) => {
				return await run(
					async defer => {
						const assetFile = new FileSystem.File(asset.uri)
						let uploaded = false

						defer(() => {
							if (uploaded || !keepUnsent) {
								deleteFile(assetFile)
							}
						})

						if (!assetFile.exists) {
							throw new Error("Asset file does not exist")
						}

						// Stopped while it waited for its turn: not worth a conversion.
						const convert = () =>
							maybeConvertHeicForUpload({
								file: assetFile,
								name,
								mime: asset.mime,
								enabled: convertHeicEnabled && !signal.aborted
							})

						const converted =
							convertHeicEnabled && isHeicFile(assetFile.uri) ? await conversionLimit.withPermit(convert) : await convert()

						if (converted.convertedTmpFile) {
							const convertedTmpFile = converted.convertedTmpFile

							defer(() => {
								deleteFile(convertedTmpFile)
							})
						}

						// Cancelled before it had a row. One the app stopped goes on: its upload settles at once, as a row that
						// says so.
						if (signal.aborted && !stoppedByLeaving(signal)) {
							return null
						}

						const result = await transfers.upload({
							localFileOrDir: converted.file,
							parent,
							signal,
							// Settled only now: a failed conversion keeps its extension.
							name: names.settle(converted.name),
							mime: converted.mime,
							created: asset.created,
							modified: asset.modified
						})

						uploaded = result !== null

						return result
					},
					{
						throw: true
					}
				)
			})
		)
	})

	if (!transferResult.success) {
		logger.error("drive-upload", `${label} fan-out failed`, { error: transferResult.error, count: sending.length })
		alerts.error(transferResult.error)

		return
	}

	const { succeeded, failed, errors } = summarizeTransferResults(transferResult.data)

	for (const error of errors) {
		logger.error("drive-upload", "upload item failed", { error: error })
		alerts.error(error)
	}

	if (succeeded === 0) {
		return
	}

	alerts.normal(
		failed > 0
			? t("upload_complete_with_failures", {
					count: succeeded,
					failed
				})
			: t("upload_complete", {
					count: succeeded
				})
	)
}

/**
 * The shared fan-out: names settled (names the directory holds are asked about, before anything starts), quota gate,
 * then each asset uploaded (after optional HEIC conversion). Per-item failures are surfaced, then a success toast
 * summarizes the batch: only when at least one upload ACTUALLY succeeded (an all-failed batch is already fully covered
 * by the error banners, and nothing of an all-aborted batch was uploaded, where a "success" toast would be a lie).
 *
 * Each asset's file is deleted whatever the outcome, or with `keepUnsent` only once it is uploaded.
 */
export async function uploadAssets({
	parent,
	assets,
	convertHeic,
	keepUnsent = false,
	label,
	t
}: {
	parent: AnyNormalDir
	assets: readonly UploadAsset[]
	convertHeic: boolean
	keepUnsent?: boolean
	label: string
	t: TFunction
}): Promise<void> {
	// Before the first await: each upload reads its scope only as it starts, by which time Cancel all or leaving the
	// app may have installed a fresh one.
	const cancelAllSignal = transfers.cancelAllSignal()
	const signal = transfers.scopeSignal(false)

	const drop = (dropped: readonly UploadAsset[]): void => {
		if (keepUnsent) {
			return
		}

		for (const { uri } of dropped) {
			deleteFile(new FileSystem.File(uri))
		}
	}

	const convertHeicEnabled = convertHeic && (await isConvertHeicToJpgEnabled())
	const named: (NamedAsset & { expectedName: string })[] = []

	for (const asset of assets) {
		// A name the SDK refuses uploads encoded; the OS's junk is left out, counted like an abort.
		const name = uploadNameOrOwn(asset.name)

		if (name === null) {
			drop([asset])

			continue
		}

		named.push({ asset, name, expectedName: convertHeicEnabled && isHeicFile(asset.uri) ? jpgNameOf(name) : name })
	}

	const names = await planUploadNames({ parent, names: named.map(({ expectedName }) => expectedName) })

	if (names === null) {
		drop(named.map(({ asset }) => asset))

		return
	}

	try {
		const sending = named.filter((_, index) => !names.skipped.has(index))

		drop(named.filter((_, index) => names.skipped.has(index)).map(({ asset }) => asset))

		if (sending.length > 0) {
			await sendAssets({ parent, sending, names, convertHeicEnabled, keepUnsent, signal, cancelAllSignal, drop, label, t })
		}
	} finally {
		names.release()
	}
}

type CaptureAction = "retry" | "save" | "discard"

async function captureParentOf(parentUuid: string): Promise<AnyNormalDir> {
	const { authedSdkClient } = await auth.getSdkClients()
	const root = authedSdkClient.root()

	if (parentUuid === root.uuid) {
		return new AnyNormalDir.Root(root)
	}

	const cached = cache.directoryUuidToAnyNormalDir.get(parentUuid)

	if (cached) {
		return cached
	}

	// Asked again at once rather than after the SDK's retries.
	if (!onlineManager.isOnline()) {
		throw new Error(i18n.t("youre_offline"))
	}

	const dir = await authedSdkClient.getDirOptional(parentUuid)

	if (!dir || isTrashParent(dir.parent)) {
		throw new Error(i18n.t("directory_not_found"))
	}

	return new AnyNormalDir.Dir(dir)
}

async function saveCapturesToDevice(captures: readonly Capture[]): Promise<void> {
	if (!(await ensureSaveToPhotosPermission(i18n.t))) {
		return
	}

	let saved = 0

	for (const capture of captures) {
		await MediaLibrary.saveToLibraryAsync(capture.uri)

		deleteCaptures([capture])

		saved++
	}

	if (saved > 0) {
		alerts.normal(i18n.t("captures_saved_to_device"))
	}
}

// Runs `action` on a session's captures and, for as long as some are left (their upload failed, was stopped or refused,
// or was cancelled, which reads the same here), asks what becomes of them: only an upload, a save to the device or
// Discard deletes one. A dismissed prompt leaves them for the next start. Offline, an upload waits for the network like
// any other. `parent`: null to look the session's directory up.
async function settleCaptures({
	session,
	parent,
	action,
	label
}: {
	session: CaptureSession
	parent: AnyNormalDir | null
	action: CaptureAction | null
	label: string
}): Promise<void> {
	const epoch = transfers.sessionEpoch
	let next = action

	for (;;) {
		const captures = remainingCaptures(session.captures)

		if (next === "discard" || captures.length === 0) {
			deleteCaptureSession(session)

			return
		}

		if (next === null) {
			// The upload may have been stopped by the app leaving the front, or by a logout, which wipes the files.
			await whenUnlockedForeground()

			if (transfers.sessionEpoch !== epoch) {
				return
			}

			next = await prompts.choose<CaptureAction>({
				title: i18n.t("captures_not_uploaded_title", { count: captures.length }),
				message: i18n.t("captures_not_uploaded_message"),
				choices: [
					{ value: "retry", text: i18n.t("captures_retry") },
					{ value: "save", text: i18n.t("captures_save_to_device") },
					{ value: "discard", text: i18n.t("captures_discard"), destructive: true }
				],
				// Retry and Save can keep failing (offline, a full account, no photo access), and an iOS alert has no other
				// way out.
				cancelText: i18n.t("cancel"),
				gate: unlockedForegroundGate
			})

			if (next === null) {
				return
			}

			continue
		}

		const chosen = next
		const result = await run(async () => {
			if (chosen === "save") {
				await saveCapturesToDevice(captures)

				return
			}

			await uploadAssets({
				parent: parent ?? (await captureParentOf(session.parentUuid)),
				assets: captures,
				convertHeic: true,
				keepUnsent: true,
				label,
				t: i18n.t
			})
		})

		if (!result.success) {
			logger.error("drive-upload", `${label}: ${chosen} failed`, { error: result.error, count: captures.length })
			alerts.error(result.error)
		}

		next = null
	}
}

// Uploads what the camera or the scanner just made. The files are often the only copy, see settleCaptures.
export async function uploadCaptures({
	parent,
	captures,
	label
}: {
	parent: AnyNormalDir
	captures: readonly Capture[]
	label: string
}): Promise<void> {
	await settleCaptures({ session: await keepCaptures(parent.inner[0].uuid, captures), parent, action: "retry", label })
}

let leftoversOffered = false

// Asks about the captures an earlier process left behind. Once per process, on the first setup() with the app in use:
// setup() re-runs, by which point captures of this process may be uploading.
export async function offerLeftoverCaptures(): Promise<void> {
	if (leftoversOffered) {
		return
	}

	leftoversOffered = true

	for (const session of leftoverCaptureSessions()) {
		await settleCaptures({ session, parent: null, action: null, label: "leftoverCaptures" })
	}
}
