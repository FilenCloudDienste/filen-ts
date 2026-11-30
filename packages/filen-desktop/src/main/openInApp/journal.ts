import { type } from "arktype"
import { DESKTOP_OFFLINE_UUID_RE, type DesktopOpenAttentionKind } from "@filen/shared/desktop"
import { absolutePathSchema, countSchema, stableUuidSchema } from "../../shared/nativeProtocol.ts"
import { pinned } from "../../shared/schema.ts"
import { serialQueue } from "../../shared/serial.ts"
import { type AtomicFile, readStoreFile } from "../atomicFile.ts"

// The open copies main watches or still owes the cloud, across restarts: `<userData>/open-copies/journal.json`. Each
// entry belongs to the user who opened it and is acted on only while that user is signed in. Read once, served from
// memory, written only when an entry changes.

// lstat with { bigint: true }: `mtimeNs` is the nanosecond mtime as a decimal string.
export interface CopySnapshot {
	size: number
	mtimeNs: string
}

export type EntryState = "watching" | "idle" | "waiting" | "stale" | "ask"

export interface JournalAttention {
	kind: DesktopOpenAttentionKind
	copyName: string | null
	at: number
}

// `uuid`: the cloud file the copy's saves follow; `opened`: the copy as downloaded; `uploaded`: as last uploaded.
export interface JournalEntry {
	id: string
	userId: string
	path: string
	sessionId: string
	uuid: string
	stableUuid: string | null
	name: string
	writable: boolean
	openedAt: number
	opened: CopySnapshot
	uploaded: CopySnapshot | null
	state: EntryState
	attention: JournalAttention | null
}

export interface OpenJournal {
	entries(userId: string): JournalEntry[]
	// Every user's, for the sweep's ownership check only.
	all(): readonly JournalEntry[]
	// Resolves once written; a failed write rejects and keeps the journal as it was.
	put(entry: JournalEntry): Promise<void>
	remove(id: string): Promise<void>
	// True when the startup read was corrupt: sweeps then delete nothing but orphans older than 7 days.
	corrupt(): boolean
}

export const JOURNAL_FILE = "journal.json"

const idSchema = type("0 < string <= 64")

const snapshotSchema = pinned<CopySnapshot>()(type({ size: countSchema, mtimeNs: /^(?:0|[1-9]\d{0,29})$/, "+": "delete" }))

const attentionSchema = pinned<JournalAttention>()(
	type({
		kind: type.enumerated("fileGone", "parentGone", "storageFull", "refused", "editedCopy"),
		copyName: type("0 < string <= 1024").or("null"),
		at: countSchema,
		"+": "delete"
	})
)

const entrySchema = pinned<JournalEntry>()(
	type({
		id: idSchema,
		userId: idSchema,
		path: absolutePathSchema,
		sessionId: idSchema,
		uuid: type(DESKTOP_OFFLINE_UUID_RE),
		stableUuid: stableUuidSchema.or("null"),
		name: "0 < string <= 1024",
		writable: "boolean",
		openedAt: countSchema,
		opened: snapshotSchema,
		uploaded: snapshotSchema.or("null"),
		state: type.enumerated("watching", "idle", "waiting", "stale", "ask"),
		attention: attentionSchema.or("null"),
		"+": "delete"
	})
)

const fileSchema = type({ version: "1", entries: "unknown[]", "+": "delete" })

interface Parsed {
	entries: Map<string, JournalEntry>
	corrupt: boolean
}

// A missing file is empty. One that is not JSON or of another version is empty and corrupt; an invalid entry is
// dropped alone and marks it corrupt. One warning per read.
function parseJournal(data: string | null, warn: (message: string) => void): Parsed {
	const entries = new Map<string, JournalEntry>()

	if (data === null) {
		return { entries, corrupt: false }
	}

	let json: unknown

	try {
		json = JSON.parse(data)
	} catch {
		warn("open copies journal is not JSON; starting empty")

		return { entries, corrupt: true }
	}

	const file = fileSchema(json)

	if (file instanceof type.errors) {
		warn("open copies journal is invalid or of an unknown version; starting empty")

		return { entries, corrupt: true }
	}

	let dropped = 0

	for (const raw of file.entries) {
		const entry = entrySchema(raw)

		if (entry instanceof type.errors) {
			dropped++
		} else {
			entries.set(entry.id, entry)
		}
	}

	if (dropped > 0) {
		warn(`open copies journal: dropped ${dropped} invalid entries`)
	}

	return { entries, corrupt: dropped > 0 }
}

function sameEntry(a: JournalEntry, b: JournalEntry): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

// The caller creates the directory. A file that could not be read at startup counts as corrupt; it is read again
// before the first write and adopted if it reads then (readStoreFile). A corrupt one is kept until a write replaces it.
export async function openJournal(file: AtomicFile, log: { warn(message: string): void }): Promise<OpenJournal> {
	const warn = (message: string) => {
		log.warn(message)
	}
	const stored = await readStoreFile(
		file,
		data => parseJournal(data, warn),
		{ entries: new Map(), corrupt: true },
		"open copies journal",
		warn
	)
	const corrupt = stored.value.corrupt
	let current = stored.value.entries
	const serial = serialQueue()

	// Applies `change` to a copy and writes it when it changed anything; memory follows only a written journal.
	const update = (change: (entries: Map<string, JournalEntry>) => boolean) =>
		serial(async () => {
			current = (await stored.beforeWrite())?.entries ?? current

			const next = new Map(current)

			if (!change(next)) {
				return
			}

			await file.write(Buffer.from(JSON.stringify({ version: 1, entries: [...next.values()] })))
			current = next
		})

	return {
		entries: userId => [...current.values()].filter(entry => entry.userId === userId),
		all: () => [...current.values()],
		put: entry =>
			update(entries => {
				const existing = entries.get(entry.id)

				if (existing !== undefined && sameEntry(existing, entry)) {
					return false
				}

				entries.set(entry.id, entry)

				return true
			}),
		remove: id => update(entries => entries.delete(id)),
		corrupt: () => corrupt
	}
}
