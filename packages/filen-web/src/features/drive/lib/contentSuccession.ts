import type { File, SocketEvent } from "@filen/sdk-rs"

type DriveEventPayload = Extract<SocketEvent, { type: "drive" }>["inner"]

// A content save: `file` replaced the version `retiredUuid`. `successorFirst`: its fileNew came before the event naming
// what it replaced.
export interface ContentSuccession {
	retiredUuid: string
	file: File
	successorFirst: boolean
}

// A content save retires a file's uuid in a fileArchived (or, without versioning, a fileTrash) naming its successor,
// whose fileNew may land first or second and names nothing it replaced. The two are paired here, whichever comes first
// waiting for the other, for what holds the file without its stable id (a Shared by me row). Brand-new files wait in
// vain, so only the latest are kept.
const MAX_WAITING = 64
// Successor uuid → the uuid it replaces.
const retiredBy = new Map<string, string>()
// Successor uuid → its file, until the uuid it replaces is named.
const successors = new Map<string, File>()

function wait<T>(waiting: Map<string, T>, successorUuid: string, value: T): void {
	waiting.delete(successorUuid)
	waiting.set(successorUuid, value)

	if (waiting.size > MAX_WAITING) {
		const oldest = waiting.keys().next()

		if (oldest.done !== true) {
			waiting.delete(oldest.value)
		}
	}
}

function take<T>(waiting: Map<string, T>, successorUuid: string): T | undefined {
	const value = waiting.get(successorUuid)

	waiting.delete(successorUuid)

	return value
}

// The content save `inner` completes, if it is the second of one's two events. Called once per event.
export function pairContentSuccession(inner: DriveEventPayload): ContentSuccession | null {
	switch (inner.type) {
		case "fileNew": {
			const { file } = inner
			const retiredUuid = take(retiredBy, file.uuid)

			if (retiredUuid === undefined) {
				wait(successors, file.uuid, file)

				return null
			}

			return { retiredUuid, file, successorFirst: false }
		}

		case "fileArchived":
		case "fileTrash": {
			const { uuid, newUUID } = inner

			if (newUUID === undefined) {
				return null
			}

			const file = take(successors, newUUID)

			if (file === undefined) {
				wait(retiredBy, newUUID, uuid)

				return null
			}

			return { retiredUuid: uuid, file, successorFirst: true }
		}

		default:
			return null
	}
}
