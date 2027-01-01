import Drive from "@/features/drive/components"
import { Fragment, useEffect } from "react"
import DriveSelectToolbar from "@/components/driveSelectToolbar"
import cache from "@/lib/cache"
import events from "@/lib/events"
import useDrivePath from "@/hooks/useDrivePath"
import useOnUnmountWithLatest from "@/hooks/useOnUnmountWithLatest"
import useDriveSelectStore from "@/features/drive/store/useDriveSelect.store"

const DriveSelectListener = () => {
	const drivePath = useDrivePath()

	useOnUnmountWithLatest(drivePath, current => {
		if (current.selectOptions && cache.rootUuid !== null && cache.rootUuid === current.uuid) {
			// A pick or copy the user dismissed resolves as cancelled; one already resolved ignores it.
			if (current.selectOptions.intention !== "move") {
				events.emit("driveSelect", {
					id: current.selectOptions.id,
					cancelled: true
				})
			}

			useDriveSelectStore.getState().closeSession(current.selectOptions.id)
		}
	})

	const options = drivePath.selectOptions
	// Where one directory is picked, a tick made on the screen below would win over the directory shown, unseen.
	const droppedSelectionOf =
		options?.intention === "select" && options.type === "single" && options.directories && drivePath.uuid !== cache.rootUuid
			? options.id
			: null

	useEffect(() => {
		if (droppedSelectionOf !== null) {
			useDriveSelectStore.getState().setSelectedItems(droppedSelectionOf, [])
		}
	}, [droppedSelectionOf])

	return null
}

const DriveSelect = () => {
	return (
		<Fragment>
			<Drive />
			<DriveSelectToolbar />
			<DriveSelectListener />
		</Fragment>
	)
}

export default DriveSelect
