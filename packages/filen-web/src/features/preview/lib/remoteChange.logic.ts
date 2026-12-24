import { isRevisionOf as isRevisionOfIdentity, settleHeldRevisions as settleHeld, type RevisionIdentity } from "@filen/shared"
import { asDirectoryOrFile, type DriveItem } from "@/features/drive/lib/item"

// The preview's side of @filen/shared's remote-change rules (remoteChange.ts): how an open preview answers
// a newer version of one of its files saved elsewhere. The drive socket announces every new version as a
// fileNew carrying the lineage's stableUUID (a version restore as fileArchiveRestored, naming the uuid it
// replaced), so a slot follows its file by that id and never by its uuid, which rotates with every save.

export interface PreviewRevision {
	item: DriveItem
	// The uuid the revision replaced, when the event names it (a version restore).
	previousUuid?: string
}

function identityOf(item: DriveItem): RevisionIdentity {
	const base = asDirectoryOrFile(item)

	return { uuid: base.data.uuid, stableUuid: base.type === "file" ? base.data.stableUUID : undefined }
}

// Whether `revision` is a newer version of the file `displayed` shows. A Shared by me row has no stable id and
// matches by the replaced uuid alone.
export function isRevisionOf(displayed: DriveItem, revision: PreviewRevision): boolean {
	return (
		asDirectoryOrFile(displayed).type === "file" &&
		isRevisionOfIdentity(identityOf(displayed), { ...identityOf(revision.item), previousUuid: revision.previousUuid })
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
// the user's own. With no save landed, all of it is newer.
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
			newer.push(revision)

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
