import { toast } from "sonner"
import { driveItemName } from "@filen/shared"
import { DESKTOP_OFFLINE_UUID_RE, type DesktopOfflineScope, type DesktopOpenItem, type DesktopTransferError } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { isLinkedEmbedItem, type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { refOf, sdkFileOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { toastNativeFailure } from "@/features/transfers/lib/nativeHost"
import { fetchOwnRow, offlineMarkLookup } from "@/features/offline/lib/offlineActions"

// Open in the default app (desktop app): main copies the file to a temp file, opens it in the app the OS picks and saves
// the edits of an own file back to Filen. Main asks before an executable opens; the page asks nothing.

// An Offline row of a file only the store holds, as Open in default app reads it (the Offline screen's rows have this
// shape).
export interface StoredOpenRow {
	uuid: string
	name: string
	size: number
	stableUuid: string | null
	scope: DesktopOfflineScope | null
}

const READ_ONLY_TOAST_ID = "open-in-app-read-only"

// The item as main opens it: an own file writable when it carries its lineage (from any surface: a listing, search,
// recents, favorites, links, Shared by me), a file shared with the user read-only. null for directories, undecryptable
// items and linked embeds. No parent is sent: main finds it from the lineage. A Shared by me root opens as the own file
// behind it when a cached listing holds it, else read-only through the share (openInDefaultApp fetches that own file
// first).
export function openItemOf(item: DriveItem, variant: DriveVariant = "drive"): DesktopOpenItem | null {
	if (!opensInApp(item)) {
		return null
	}

	const uuid = item.data.uuid
	const name = driveItemName(item)
	const size = Number(item.data.size)

	switch (item.type) {
		case "file": {
			const stableUuid = item.data.stableUUID ?? null

			return { uuid, stableUuid, name, size, file: refOf("AnyFile.File", sdkFileOf(item.data)), writable: stableUuid !== null }
		}
		case "sharedFile":
			// Shared by me lists the user's own files.
			return variant === "sharedOut"
				? openItemOf({ type: "file", data: item.data }, "drive")
				: { uuid, stableUuid: null, name, size, file: refOf("AnyFile.File", sdkFileOf(item.data)), writable: false }
		case "sharedRootFile": {
			const own = variant === "sharedOut" ? offlineMarkLookup().ownRow(uuid) : undefined

			return (
				(own?.type === "file" ? openItemOf(own, "drive") : null) ?? {
					uuid,
					stableUuid: null,
					name,
					size,
					file: refOf("AnyFile.Shared", item.data.shareSource),
					writable: false
				}
			)
		}
		default:
			return null
	}
}

// Whether openItemOf maps the item, without building it (the menus ask on every build).
export function opensInApp(item: DriveItem): boolean {
	return (
		(item.type === "file" || item.type === "sharedFile" || item.type === "sharedRootFile") &&
		!item.data.undecryptable &&
		!isLinkedEmbedItem(item) &&
		DESKTOP_OFFLINE_UUID_RE.test(item.data.uuid)
	)
}

// main's executable prompt, declined: nothing to say.
function declined(error: DesktopTransferError): boolean {
	return error.code === "interrupted" && error.message === "cancelled"
}

async function open(item: DesktopOpenItem): Promise<void> {
	const openInApp = desktopBridge()?.openInApp

	if (openInApp === undefined) {
		return
	}

	let result: Awaited<ReturnType<typeof openInApp.open>>

	try {
		result = await openInApp.open(item)
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		if (!declined(result.error)) {
			toastNativeFailure(result.error)
		}

		return
	}

	if (!result.value.watching) {
		toast.info(i18n.t("drive:driveOpenInAppReadOnly"), { id: READ_ONLY_TOAST_ID })
	}
}

// A Shared by me root no cached listing holds the own file of: that file, by one request, so it opens writable as the
// user's own; the read-only share item only when the request fails.
async function ownSharedRootItem(item: DriveItem & { type: "sharedRootFile" }): Promise<DesktopOpenItem | null> {
	try {
		const own = await fetchOwnRow(item)

		if (own?.type === "file") {
			return openItemOf(own, "drive") ?? openItemOf(item, "sharedOut")
		}
	} catch {
		// Opened read-only through the share.
	}

	return openItemOf(item, "sharedOut")
}

// The menus' and the preview's entry, on the item it was offered for on `variant`.
export async function openInDefaultApp(item: DriveItem, variant: DriveVariant = "drive"): Promise<void> {
	const openItem =
		item.type === "sharedRootFile" &&
		variant === "sharedOut" &&
		opensInApp(item) &&
		offlineMarkLookup().ownRow(item.data.uuid) === undefined
			? await ownSharedRootItem(item)
			: openItemOf(item, variant)

	if (openItem !== null) {
		await open(openItem)
	}
}

// An Offline row the store alone holds: main opens the stored copy; own with a lineage opens writable.
export async function openStoredInDefaultApp(row: StoredOpenRow): Promise<void> {
	await open({
		uuid: row.uuid,
		stableUuid: row.stableUuid,
		name: row.name,
		size: row.size,
		file: null,
		writable: row.scope === "own" && row.stableUuid !== null
	})
}
