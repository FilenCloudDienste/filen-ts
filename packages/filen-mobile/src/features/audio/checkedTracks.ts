import useSocketStore from "@/stores/useSocket.store"

// What the playlist reads found out about their tracks, so a read asks the server only for tracks it knows nothing
// of. A track leaves the drive by a permanent deletion only (a trashed file or an old version is still found), which
// this device makes or the socket reports: what was found holds until one of them, or until the socket was down.

const found = new Set<string>()
// Not on the drive at their last check. A playlist file can still list them, where dropping them failed.
const gone = new Set<string>()
// Checks under way. A deletion meanwhile takes its track's out, so the older answer isn't kept.
const checking = new Map<string, symbol>()
// The connection `found` was collected over.
let connectedAt = 0

function hearsDeletions(): boolean {
	const socket = useSocketStore.getState()

	if (socket.state !== "connected" || socket.connectedAt !== connectedAt) {
		forgetFoundTracks()

		connectedAt = socket.connectedAt
	}

	return socket.state === "connected"
}

export function isTrackFound(uuid: string): boolean {
	return hearsDeletions() && found.has(uuid)
}

/** For a check as it starts; the returned function takes its answer. Not called for a check that failed. */
export function beginTrackCheck(uuid: string): (exists: boolean) => void {
	const check = Symbol(uuid)

	if (hearsDeletions()) {
		checking.set(uuid, check)
	}

	return exists => {
		if (exists) {
			gone.delete(uuid)
		} else {
			gone.add(uuid)
		}

		if (hearsDeletions() && checking.get(uuid) === check) {
			checking.delete(uuid)

			if (exists) {
				found.add(uuid)
			}
		}
	}
}

/** After a permanent deletion: of this file, or, without a uuid, of files nobody named. */
export function forgetFoundTracks(uuid?: string): void {
	if (uuid === undefined) {
		found.clear()
		checking.clear()

		return
	}

	found.delete(uuid)
	checking.delete(uuid)
}

export function goneTracks(): ReadonlySet<string> {
	return gone
}

export function resetCheckedTracks(): void {
	forgetFoundTracks()
	gone.clear()
}
