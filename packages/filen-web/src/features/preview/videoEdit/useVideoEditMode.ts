import { useEffect, useRef, useState } from "react"
import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoEditClient, VideoEditRecipe, VideoSourceInfo } from "@/features/preview/videoEdit/types"
import { log } from "@/lib/log"

// The preview overlay's video edit mode: opening a client for the file on screen, reading the source once, opening the
// editor only when this browser can show its picture, and ending the client when the editor closes (or the overlay
// does). The overlay decides when Edit is offered (canEditVideo, the slot's category) and checks the open session still
// belongs to the slot on screen (frozenUuid, uuid), as it does for the image editor.

export interface VideoEditState {
	client: VideoEditClient
	info: VideoSourceInfo
	// The pager slot's uuid as it opened, and the version's.
	frozenUuid: string
	uuid: string
}

export type EnterVideoEditOutcome = "ready" | "unavailable" | "failed" | "superseded"

// Files found to have no picture this browser can show, this session: Edit is not offered for them again.
const unpreviewable = new Set<string>()

export function knownUnpreviewable(uuid: string): boolean {
	return unpreviewable.has(uuid)
}

export function useVideoEditMode(createClient: (item: DriveItem, recipe?: VideoEditRecipe) => VideoEditClient): {
	state: VideoEditState | null
	entering: boolean
	// `recipe`: the edits the editor starts with.
	enter: (item: DriveItem, frozenUuid: string, recipe?: VideoEditRecipe) => Promise<EnterVideoEditOutcome>
	// Stops an entry still reading its source; an open editor stays.
	cancelEntry: () => void
	exit: () => void
} {
	const [state, setState] = useState<VideoEditState | null>(null)
	const [entering, setEntering] = useState(false)
	// The client of the entry still reading its source. Whatever overtakes the entry (another one, an exit, an unmount)
	// takes it from here and ends it at once: every client shares one preview worker, where a late end would close the
	// next one's source.
	const pending = useRef<VideoEditClient | null>(null)

	useEffect(() => {
		if (state === null) {
			return
		}

		const client = state.client

		return () => {
			client.dispose()
		}
	}, [state])

	useEffect(() => {
		const current = pending

		return () => {
			current.current?.dispose()
			current.current = null
		}
	}, [])

	const cancelEntry = (): void => {
		const client = pending.current

		if (client === null) {
			return
		}

		pending.current = null
		client.dispose()
		setEntering(false)
	}

	const enter = async (item: DriveItem, frozenUuid: string, recipe?: VideoEditRecipe): Promise<EnterVideoEditOutcome> => {
		cancelEntry()

		const client = recipe === undefined ? createClient(item) : createClient(item, recipe)

		pending.current = client
		setEntering(true)

		const info = await client.loadSource().catch((error: unknown) => {
			// An overtaken entry's read is cut off by its client's end.
			if (pending.current === client) {
				log.error("video-edit", "reading the source failed", error)
			}

			return null
		})

		if (pending.current !== client) {
			return "superseded"
		}

		pending.current = null
		setEntering(false)

		if (info === null) {
			client.dispose()

			return "failed"
		}

		if (!info.previewable) {
			unpreviewable.add(item.data.uuid)
			client.dispose()

			return "unavailable"
		}

		setState({ client, info, frozenUuid, uuid: item.data.uuid })

		return "ready"
	}

	const exit = (): void => {
		cancelEntry()
		setState(null)
	}

	return { state, entering, enter, cancelEntry, exit }
}
