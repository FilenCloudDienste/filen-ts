import { videoLibrary } from "@/features/videos/lib/index"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { defaultRevealDeps, runOpenContainingDirectory } from "@/features/drive/lib/reveal"
import { startDownloads } from "@/features/drive/lib/download"
import type { DriveNavigationTarget } from "@/features/drive/lib/navigate"

// The detail pages' More menu: the drive file behind a video (rebuilt by the index's worker, no request), shown in
// Cloud Drive or downloaded through the drive's own paths.

// The items of all these files; null when the index no longer has one of them (it leaves those out).
async function driveItems(stableUuids: readonly string[]): Promise<DriveItem[] | null> {
	const files = await videoLibrary.playableFiles([...stableUuids])

	return files.length === stableUuids.length ? files.map(file => narrowItem(file)) : null
}

// Opens the directory holding the file with the file revealed; false when the index no longer has it.
export async function revealVideoFile(stableUuid: string, navigate: (target: DriveNavigationTarget) => void): Promise<boolean> {
	const [item] = (await driveItems([stableUuid])) ?? []

	if (item === undefined) {
		return false
	}

	await runOpenContainingDirectory(defaultRevealDeps, item, navigate)

	return true
}

// Downloads a video, all of its parts; false, with nothing downloaded, when the index no longer has one of them.
export async function downloadVideoFile(stableUuids: readonly string[]): Promise<boolean> {
	const items = await driveItems(stableUuids)

	if (items === null) {
		return false
	}

	await startDownloads(items)

	return true
}
