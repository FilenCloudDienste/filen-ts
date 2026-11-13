import { type } from "arktype"
import { type AtomicFile, errorCode } from "../atomicFile.ts"

// "unreadable": the record could not be read (a file Windows or an antivirus holds open); it may say on.
export type FileProviderSwitch = "on" | "off" | "unreadable"

// Whether a user switched Filen in Finder on: `<userData>/mounts/<userId>/fileProvider.json`, present only while on.
export interface FileProviderStore {
	// Off when unreadable, which is safe for what turns it on.
	enabled(userId: string): Promise<boolean>
	// For what an "on" read as off would undo: unreadable is told apart (Windows reads it again next time).
	status(userId: string): Promise<FileProviderSwitch>
	setEnabled(userId: string, enabled: boolean): Promise<void>
}

const recordSchema = type({ version: "1", enabled: "true" })

// Read once per user, served from memory; a read that failed counts as off for the rest of the run, unless
// `rereadUnreadable` (Windows, where another process may hold the file open for a moment) tries it again. The caller runs
// one operation at a time.
export function createFileProviderStore(
	fileFor: (userId: string) => AtomicFile,
	warn: (message: string) => void,
	options: { rereadUnreadable?: boolean } = {}
): FileProviderStore {
	const known = new Map<string, boolean>()

	async function read(userId: string): Promise<FileProviderSwitch> {
		let data: Buffer | null

		try {
			data = await fileFor(userId).read()
		} catch (error) {
			warn(`file provider: store unreadable: ${errorCode(error)}`)

			return "unreadable"
		}

		if (data === null) {
			return "off"
		}

		let json: unknown

		try {
			json = JSON.parse(data.toString("utf8"))
		} catch {
			json = null
		}

		if (!(recordSchema(json) instanceof type.errors)) {
			return "on"
		}

		warn("file provider: store is invalid; counted as off")

		return "off"
	}

	async function status(userId: string): Promise<FileProviderSwitch> {
		const enabled = known.get(userId)

		if (enabled !== undefined) {
			return enabled ? "on" : "off"
		}

		const found = await read(userId)

		if (found !== "unreadable" || options.rereadUnreadable !== true) {
			known.set(userId, found === "on")
		}

		return found
	}

	return {
		enabled: async userId => (await status(userId)) === "on",
		status,
		setEnabled: async (userId, enabled) => {
			if (known.get(userId) === enabled) {
				return
			}

			const file = fileFor(userId)

			if (enabled) {
				await file.write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
			} else {
				await file.remove()
			}

			known.set(userId, enabled)
		}
	}
}
