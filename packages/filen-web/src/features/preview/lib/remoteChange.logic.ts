import { isRevisionOf as isRevisionOfIdentity, settleHeldRevisions as settleHeld, type RevisionIdentity } from "@filen/shared"
import { isSharedOutFile, type DriveItem } from "@/features/drive/lib/item"

// The preview's side of @filen/shared's remote-change rules (remoteChange.ts): how an open preview answers
// a newer version of one of its files saved elsewhere. The drive socket announces every new version as a
// fileNew carrying the lineage's stableUUID (a version restore as fileArchiveRestored, naming the uuid it
// replaced), so a slot follows its file by that id and never by its uuid, which rotates with every save. Only a Shared
// by me file, listed without that id, is found by the uuid the version retired, until a first match tells its lineage.

export interface PreviewRevision {
	item: DriveItem
	// The uuid the revision replaced, when the event names it (a version restore).
	previousUuid?: string
	// The uuid a content save retired for it (contentSuccession.ts). Not a version restore, unlike previousUuid.
	retiredUuid?: string
	// Announced before without `retiredUuid`: only a slot whose lineage is unknown still needs it.
	repeat?: boolean
}

// The id of the user's own file across its versions, where its listing reports one.
export function lineageIdOf(item: DriveItem): string | undefined {
	return item.type === "file" || isSharedOutFile(item) ? item.data.stableUUID : undefined
}

function identityOf(item: DriveItem): RevisionIdentity {
	return { uuid: item.data.uuid, stableUuid: lineageIdOf(item) }
}

// Whether `revision` is a newer version of the file `displayed` shows. `lineage`: its lineage id, learned meanwhile where
// its listing reports none.
export function isRevisionOf(displayed: DriveItem, revision: PreviewRevision, lineage = lineageIdOf(displayed)): boolean {
	const sharedOut = isSharedOutFile(displayed)

	if ((displayed.type !== "file" && !sharedOut) || (revision.repeat === true && lineage !== undefined)) {
		return false
	}

	return isRevisionOfIdentity(
		{ uuid: displayed.data.uuid, stableUuid: lineage },
		{ ...identityOf(revision.item), previousUuid: revision.previousUuid ?? (sharedOut ? revision.retiredUuid : undefined) }
	)
}

export function settleHeldRevisions(
	held: readonly PreviewRevision[],
	savedUuid: string | null
): { replaced: boolean; newer: PreviewRevision[] } {
	return settleHeld(held, savedUuid, revision => revision.item.data.uuid)
}

function lineageOf(item: DriveItem): string {
	return item.type === "file" ? (item.data.stableUUID ?? item.data.uuid) : item.data.uuid
}

// settleHeldRevisions once the last save in flight of one slot has settled, as two saves of the same file can overlap:
// what was held is sorted by the saves that landed, the last of their echoes splitting it, the earlier ones dropped as
// the user's own. With no save landed, all of it is newer. A Shared by me version without a lineage id came from a
// listing asked for before the save settled: unless it is one of the landed ones, the save went over it.
export function settleHeldAcrossSaves(
	held: readonly PreviewRevision[],
	saved: readonly DriveItem[]
): { replaced: boolean; newer: PreviewRevision[] } {
	const savedByLineage = new Map<string, Set<string>>()

	for (const item of saved) {
		const lineage = lineageOf(item)
		const uuids = savedByLineage.get(lineage) ?? new Set<string>()

		uuids.add(item.data.uuid)
		savedByLineage.set(lineage, uuids)
	}

	let replaced = false
	const newer: PreviewRevision[] = []
	const lastEcho = new Map<string, number>()

	held.forEach((revision, index) => {
		const lineage = lineageOf(revision.item)

		if (savedByLineage.get(lineage)?.has(revision.item.data.uuid) === true) {
			lastEcho.set(lineage, index)
		}
	})

	held.forEach((revision, index) => {
		const lineage = lineageOf(revision.item)
		const own = savedByLineage.get(lineage)

		if (own === undefined) {
			if (saved.length === 0 || !isSharedOutFile(revision.item) || lineageIdOf(revision.item) !== undefined) {
				newer.push(revision)
			} else if (!saved.some(item => item.data.uuid === revision.item.data.uuid)) {
				replaced = true
			}

			return
		}

		if (own.has(revision.item.data.uuid)) {
			return
		}

		const echo = lastEcho.get(lineage)

		// Before its file's last own echo (or with none yet arrived): the save went over it.
		if (echo === undefined || index < echo) {
			replaced = true

			return
		}

		newer.push(revision)
	})

	return { replaced, newer }
}
