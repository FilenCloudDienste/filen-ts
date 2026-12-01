import { onlineManager } from "@tanstack/react-query"
import type { AnyFile } from "@filen/sdk-rs"
import { type DriveItem } from "@/features/drive/lib/item"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import { sdkApi } from "@/lib/sdk/client"
import { runOp } from "@/lib/actions/outcome"
import { getRawPreview, previewCacheEpoch, setRawPreview } from "@/features/preview/lib/previewCache"
import { type RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"
import { type PreviewLoad, usePreviewFetch } from "@/features/preview/hooks/usePreviewFetch"
import { useProvidedPreviewOrigin, type PreviewAccessMode } from "@/features/preview/lib/accessMode"
import { isStoredFile } from "@/features/offline/lib/offlineStore"
import { THUMB_PDF_READ_MAX } from "@/features/drive/lib/thumbnails.logic"
import { thumbnailSdk } from "@/lib/sdk/thumbnailSdk"
import type { ByteOrigin } from "@/lib/sdk/byteOrigin"
import { log } from "@/lib/log"

export type UseRawPreviewResult =
	| Exclude<PreviewLoad<RawPreviewResult>, { status: "success" }>
	| { status: "success"; preview: RawPreviewResult; refetch: () => void }

// The drive file whose stored copy an offline preview reads (the SDK's from-stream call buffers the whole container, up
// to its 64 MiB `max_source_bytes`, where online it reads a chunk or two). Never a public link's file or an archive entry.
function storedSource(item: DriveItem, provided: ByteOrigin | null, accessMode: PreviewAccessMode): AnyFile | null {
	if (onlineManager.isOnline()) {
		return null
	}

	const file =
		provided === null ? (accessMode === "authed" ? narrowToAnyFile(item) : null) : provided.kind === "file" ? provided.file : null

	return file !== null && Number(file.size) <= THUMB_PDF_READ_MAX && isStoredFile(file.uuid) ? file : null
}

// The local preview in the thumbnail worker; null when it is not served or failed short of an abort (the SDK reads it).
async function localRawPreview(file: AnyFile, token: string, signal: AbortSignal): Promise<RawPreviewResult | null> {
	const cancel = () => {
		thumbnailSdk.cancel(token)
	}

	// A load already gone sends nothing.
	signal.throwIfAborted()
	signal.addEventListener("abort", cancel, { once: true })

	try {
		return await thumbnailSdk.makeLocalRawPreview(file.uuid, Number(file.size), token)
	} catch (error) {
		if (signal.aborted) {
			throw error
		}

		log.warn("useRawPreview", "stored copy unreadable; reading through the SDK", error)

		return null
	} finally {
		signal.removeEventListener("abort", cancel)
	}
}

// A RAW's embedded preview instead of the file's own bytes, with usePreviewFetch's lifecycle and the same
// authed/anon seam and session cache as usePreviewBytes; an archive's entry through its provided origin.
export function useRawPreview(item: DriveItem): UseRawPreviewResult {
	const provided = useProvidedPreviewOrigin()
	const load = usePreviewFetch(item, {
		seed: getRawPreview,
		run: async ({ token, signal, accessMode, cacheScope, uuid }) => {
			const epoch = previewCacheEpoch()
			const cached = getRawPreview(cacheScope, uuid)

			if (cached !== undefined) {
				return cached
			}

			const stored = storedSource(item, provided, accessMode)
			const local = stored === null ? null : await localRawPreview(stored, token, signal)
			// An archive's RAW entry: its embedded preview walked by range through the archive's reader.
			const preview =
				local ??
				(await runOp<RawPreviewResult>(
					provided !== null
						? sdkApi.fetchOriginRawPreview(provided, accessMode, token)
						: accessMode === "anon"
							? sdkApi.fetchLinkedRawPreviewAnon(narrowToAnyFile(item), token)
							: sdkApi.fetchRawPreview(narrowToAnyFile(item), token)
				))

			setRawPreview(cacheScope, uuid, preview, epoch)

			return preview
		}
	})

	return load.status === "success" ? { status: "success", preview: load.value, refetch: load.refetch } : load
}
