import { useEffect, useState } from "react"
import { isRevisionOf } from "@filen/shared"
import type { DriveItem } from "@/types"
import events from "@/lib/events"
import { dropFileVersion } from "@/features/drive/heldFileVersions"

/**
 * Whether the file, as it was when its versions screen opened, stopped being the current one: a newer version was
 * saved or an old one restored, here or elsewhere, or it was trashed or deleted. What is current is judged against
 * that file, so the screen would go on offering a restored version, now the live file, for deletion. That version
 * leaves the list and the selection at once: a delete already asking for confirmation outlives the screen.
 */
export default function useFileSuperseded(item: DriveItem | null): boolean {
	const [superseded, setSuperseded] = useState(false)
	const uuid = item?.type === "file" ? item.data.uuid : null
	const stableUuid = item?.type === "file" ? item.data.stableUuid : undefined

	useEffect(() => {
		if (uuid === null) {
			return
		}

		const supersededBy = (successorUuid: string) => {
			dropFileVersion({
				fileUuid: uuid,
				versionUuid: successorUuid
			})

			setSuperseded(true)
		}

		const subscriptions = [
			events.subscribe("driveFileRevised", ({ item: revision, previousUuid }) => {
				if (
					revision.type === "file" &&
					isRevisionOf({ uuid, stableUuid }, { uuid: revision.data.uuid, stableUuid: revision.data.stableUuid, previousUuid })
				) {
					supersededBy(revision.data.uuid)
				}
			}),
			// A version restored or a content save here; a rename or move keeps the uuid.
			events.subscribe("driveItemUpdated", ({ item: updated, previousUuid }) => {
				if (previousUuid === uuid && updated.data.uuid !== uuid) {
					supersededBy(updated.data.uuid)
				}
			}),
			// By uuid only: the event of a deleted old version names the lineage too.
			events.subscribe("driveFileGone", gone => {
				if (gone.uuid === uuid) {
					setSuperseded(true)
				}
			})
		]

		return () => {
			for (const subscription of subscriptions) {
				subscription.remove()
			}
		}
	}, [uuid, stableUuid])

	return superseded
}
