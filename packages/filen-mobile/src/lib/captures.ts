import * as FileSystem from "expo-file-system"
import { randomUUID } from "expo-crypto"
import { ensureDirectory } from "@/lib/fsUtils"
import { CAPTURES_DIRECTORY } from "@/lib/storageRoots"
import logger from "@/lib/logger"

// Photos, videos and scans made in the app, kept from the moment they are handed over until they are uploaded, saved to
// the device or discarded: the camera and the scanner write them nowhere else. One directory per capture session, with
// what its upload needs in captures.json, so a session the process did not finish is offered again (driveUpload.ts).

export type Capture = {
	uri: string
	name: string
	mime: string | undefined
	created: number
	modified: number
}

export type CaptureSession = {
	directory: FileSystem.Directory
	// The directory the captures upload into.
	parentUuid: string
	captures: Capture[]
}

const INDEX_NAME = "captures.json"

// By name within the session's directory: a container path does not survive an app update on iOS.
type StoredCapture = Omit<Capture, "uri"> & { file: string }

type StoredSession = {
	parentUuid: string
	captures: StoredCapture[]
}

function isStoredCapture(value: unknown): value is StoredCapture {
	return (
		typeof value === "object" &&
		value !== null &&
		"file" in value &&
		typeof value.file === "string" &&
		"name" in value &&
		typeof value.name === "string" &&
		"created" in value &&
		typeof value.created === "number" &&
		"modified" in value &&
		typeof value.modified === "number" &&
		(!("mime" in value) || value.mime === undefined || typeof value.mime === "string")
	)
}

function parseSession(text: string): StoredSession | null {
	const parsed: unknown = JSON.parse(text)

	return typeof parsed === "object" &&
		parsed !== null &&
		"parentUuid" in parsed &&
		typeof parsed.parentUuid === "string" &&
		"captures" in parsed &&
		Array.isArray(parsed.captures)
		? { parentUuid: parsed.parentUuid, captures: parsed.captures.filter(isStoredCapture) }
		: null
}

// Moves the captures into a session of their own. One that can't be moved stays where it was made, usable for as long as
// this process runs.
export async function keepCaptures(parentUuid: string, captures: readonly Capture[]): Promise<CaptureSession> {
	const directory = new FileSystem.Directory(FileSystem.Paths.join(CAPTURES_DIRECTORY.uri, randomUUID()))
	let files: string[]

	try {
		files = captures.map(capture => FileSystem.Paths.basename(capture.uri))

		ensureDirectory(directory)

		const stored: StoredSession = {
			parentUuid,
			captures: captures.map(({ name, mime, created, modified }, index) => ({
				file: files[index] ?? "",
				name,
				mime,
				created,
				modified
			}))
		}

		// Before the files, so none is ever kept without what its upload needs.
		new FileSystem.File(FileSystem.Paths.join(directory.uri, INDEX_NAME)).writeSync(JSON.stringify(stored))
	} catch (e) {
		logger.error("captures", "failed to keep captures", { error: e, count: captures.length })

		return { directory, parentUuid, captures: captures.slice() }
	}

	const kept: Capture[] = []

	for (const [index, capture] of captures.entries()) {
		const target = new FileSystem.File(FileSystem.Paths.join(directory.uri, files[index] ?? ""))

		try {
			await new FileSystem.File(capture.uri).move(target)

			kept.push({ ...capture, uri: target.uri })
		} catch (e) {
			logger.error("captures", "failed to move a capture", { error: e, uri: capture.uri })
			kept.push(capture)
		}
	}

	return { directory, parentUuid, captures: kept }
}

// The captures whose files are still there.
export function remainingCaptures(captures: readonly Capture[]): Capture[] {
	return captures.filter(capture => new FileSystem.File(capture.uri).exists)
}

export function deleteCaptures(captures: readonly Capture[]): void {
	for (const capture of captures) {
		const file = new FileSystem.File(capture.uri)

		if (file.exists) {
			file.delete()
		}
	}
}

export function deleteCaptureSession(session: CaptureSession): void {
	deleteCaptures(session.captures)

	if (session.directory.exists) {
		session.directory.delete()
	}
}

// The sessions an earlier process left behind. One with nothing left to upload is deleted.
export function leftoverCaptureSessions(): CaptureSession[] {
	if (!CAPTURES_DIRECTORY.exists) {
		return []
	}

	const sessions: CaptureSession[] = []

	for (const entry of CAPTURES_DIRECTORY.list()) {
		if (!(entry instanceof FileSystem.Directory)) {
			continue
		}

		try {
			// Nothing but the index left. Checked before reading it: it is cut short when the process ended as it was written.
			if (entry.list().every(file => file.name === INDEX_NAME)) {
				entry.delete()

				continue
			}

			const stored = parseSession(new FileSystem.File(FileSystem.Paths.join(entry.uri, INDEX_NAME)).textSync())

			if (stored === null) {
				throw new Error("Unusable capture index")
			}

			sessions.push({
				directory: entry,
				parentUuid: stored.parentUuid,
				captures: remainingCaptures(
					stored.captures.map(({ file, name, mime, created, modified }) => ({
						uri: FileSystem.Paths.join(entry.uri, file),
						name,
						mime,
						created,
						modified
					}))
				)
			})
		} catch (e) {
			logger.error("captures", "failed to read a capture session", { error: e, uri: entry.uri })
		}
	}

	return sessions
}

// Logout.
export async function clearCaptures(): Promise<void> {
	if (CAPTURES_DIRECTORY.exists) {
		CAPTURES_DIRECTORY.delete()
	}
}
