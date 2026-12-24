import type { File } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import { driveItemName, nameCollisionKey } from "@filen/shared"
import { REACHABILITY_PROBE } from "@filen/shared/reachability"
import { currentRootUuid } from "@/features/drive/lib/actions"
import { convertedCopyName } from "@/features/drive/lib/copyName"
import { asDirectoryOrFile, type DriveItem } from "@/features/drive/lib/item"
import { takenNamesInDirectory } from "@/features/drive/lib/nameTaken"
import { directoryGoneDTO, runPreviewSave, withOwnDirectory } from "@/features/drive/lib/previewSave.logic"
import { driveListingQueryUpdate, normalizeParentUuid } from "@/features/drive/queries/drive"
import { sdkApi } from "@/lib/sdk/client"
import { asErrorDTO, ErrorWithDTO, type ErrorDTO } from "@/lib/sdk/errors"
import { OFFLINE_QUERY_ERROR } from "@/queries/queryNow"

// A converted copy saved beside the file it came from (Save as .xlsx for a legacy workbook or a text file, Save as
// .docx for a Word 97–2003 document): the file's name with the new extension, or " (2)"… while that is taken. The
// original is left as it is.

export type ConvertedCopyOutcome = { status: "saved"; item: DriveItem; name: string } | { status: "error"; dto: ErrorDTO | null }

// Past one full repeated reachability check, so a short drop or a single probe that timed out (a line the upload itself
// fills) does not end an upload.
export const OFFLINE_GIVE_UP_MS = REACHABILITY_PROBE.unreachableIntervalMs + REACHABILITY_PROBE.timeoutMs + REACHABILITY_PROBE.minGapMs

// Offline, the SDK keeps an upload waiting for the network, while its caller waits behind a dialog and no transfer row
// can cancel it: it is ended once the connection stayed away. A hidden tab repeats no reachability check and shows
// nobody the dialog, so only visible time counts.
async function endWhenOffline(upload: (abortToken: string) => Promise<File>): Promise<File> {
	const abortToken = crypto.randomUUID()
	const gaveUp = Promise.withResolvers<never>()
	let timer: ReturnType<typeof setTimeout> | undefined
	const watch = (): void => {
		clearTimeout(timer)
		timer =
			onlineManager.isOnline() || document.visibilityState === "hidden"
				? undefined
				: setTimeout(() => {
						gaveUp.reject(new ErrorWithDTO(OFFLINE_QUERY_ERROR))
						void sdkApi.cancelPreviewDownload(abortToken)
					}, OFFLINE_GIVE_UP_MS)
	}
	const unsubscribe = onlineManager.subscribe(watch)

	document.addEventListener("visibilitychange", watch)
	watch()

	try {
		return await Promise.race([upload(abortToken), gaveUp.promise])
	} finally {
		unsubscribe()
		document.removeEventListener("visibilitychange", watch)
		clearTimeout(timer)
	}
}

export async function uploadConvertedCopy(item: DriveItem, converted: Uint8Array, extension: string): Promise<ConvertedCopyOutcome> {
	if (asDirectoryOrFile(item).type !== "file") {
		return { status: "error", dto: null }
	}

	// The callers tell it; each refuses offline where its action starts, before converting.
	if (!onlineManager.isOnline()) {
		return { status: "error", dto: OFFLINE_QUERY_ERROR }
	}

	const rootUuid = currentRootUuid()
	let own: DriveItem
	let name: string

	// The directory found (withOwnDirectory) and its names read once (its cached listing when current), every candidate
	// answered from them.
	try {
		const found = await withOwnDirectory(item)

		if (found === undefined) {
			return { status: "error", dto: directoryGoneDTO(item.data.uuid) }
		}

		own = found

		const taken = await takenNamesInDirectory(normalizeParentUuid(own.data.parent, rootUuid))

		name = await convertedCopyName(driveItemName(own), extension, candidate => Promise.resolve(taken.has(nameCollisionKey(candidate))))
	} catch (e) {
		return { status: "error", dto: asErrorDTO(e) }
	}

	const outcome = await runPreviewSave(
		{
			// The source's own type is not the copy's: an empty one lets the SDK take it from the new name.
			uploadFileBytes: (parentUuid, data, uploadName, _mime, options) =>
				endWhenOffline(abortToken => sdkApi.uploadFileBytes(parentUuid, data, uploadName, "", { ...options, abortToken })),
			patchListing: driveListingQueryUpdate,
			rootUuid
		},
		{ item: own, content: converted, asNewFile: name }
	)

	return outcome.status === "error" ? { status: "error", dto: outcome.dto } : { status: "saved", item: outcome.item, name }
}
