import { onlineManager } from "@tanstack/react-query"
import { holdNoteForRemoteEdit, releaseNoteHoldsFor } from "@/features/notes/lib/remoteEditHolds"
import { shownTabEditors } from "@/features/notes/lib/tabEditors"

// During a socket drop, a note on screen may have been saved elsewhere unheard. Its pushes are held from the
// drop on: the network returns before the socket does, and the outbox pushes at once then. They go once the
// note was read again (socketHandlers.ts). A socket that stays away while the app is online must not keep
// edits from the cloud: past this long online the pushes go anyway, with the push's own overwrite check,
// until the app goes offline again.
const DROP_HOLD_LIMIT_MS = 15_000

let holding = false
let stopWatching: (() => void) | null = null

// From the drop on, and again from the read that ends it, so that read has the whole limit.
export function startDropHolds(): void {
	let timer: ReturnType<typeof setTimeout> | undefined

	function onOnlineChange(online: boolean): void {
		clearTimeout(timer)

		if (online) {
			timer = setTimeout(letGo, DROP_HOLD_LIMIT_MS)
		} else {
			holdShownNotes()
		}
	}

	stopWatching?.()

	const unsubscribe = onlineManager.subscribe(onOnlineChange)

	stopWatching = () => {
		clearTimeout(timer)
		unsubscribe()
	}
	holdShownNotes()
	onOnlineChange(onlineManager.isOnline())
}

export function endDropHolds(): void {
	stopWatching?.()
	stopWatching = null
	letGo()
}

// A note whose editor is shown while a drop is open may be behind the cloud like one shown at the drop.
export function holdShownNoteForDrop(uuid: string): void {
	if (holding) {
		holdNoteForRemoteEdit(uuid, "drop")
	}
}

function holdShownNotes(): void {
	holding = true

	for (const uuid of shownTabEditors()) {
		holdShownNoteForDrop(uuid)
	}
}

function letGo(): void {
	holding = false
	releaseNoteHoldsFor("drop")
}
