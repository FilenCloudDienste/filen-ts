import { type } from "arktype"
import { DESKTOP_OFFLINE_UUID_RE, type DesktopOpenAttentionKind } from "@filen/shared/desktop"
import { absolutePathSchema, countSchema, stableUuidSchema } from "../../shared/nativeProtocol.ts"
import { pinned } from "../../shared/schema.ts"
import { serialQueue } from "../../shared/serial.ts"
import { type AtomicFile, codedError, errorCode } from "../atomicFile.ts"

// The open copies main watches or still owes the cloud, across restarts: `journal.json` in the open-copies root. Each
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
	// Rewrites entry `id` from what the journal holds when its turn among the writes comes (never a stale read); null when
	// there is no such entry. Rejects as put does.
	update(id: string, change: (entry: JournalEntry) => JournalEntry): Promise<JournalEntry | null>
	remove(id: string): Promise<void>
	// ok; corrupt: the file did not parse, was of another version or held invalid entries (for the whole run, even once
	// a write replaced it); unreadable: reading it failed, so nothing is known yet (no entries, and put and remove
	// reject until a read succeeds).
	status(): JournalStatus
	// Sweeps delete session directories only while the journal is ok: never while it is corrupt or unreadable.
	sweepAllowed(): boolean
	// Reads an unreadable journal again; true once it is read (the caller then resumes its entries).
	reload(): Promise<boolean>
}

export type JournalStatus = "ok" | "corrupt" | "unreadable"

export const JOURNAL_FILE = "journal.json"

const idSchema = type("0 < string <= 64")

const snapshotSchema = pinned<CopySnapshot>()(type({ size: countSchema, mtimeNs: /^(?:0|[1-9]\d{0,29})$/, "+": "delete" }))

const attentionSchema = pinned<JournalAttention>()(
	type({
		kind: type.enumerated(
			"fileGone",
			"parentGone",
			"storageFull",
			"refused",
			"unreadable",
			"copyMissing",
			"editedCopy",
			"savedAsVersion"
		),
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
	// Entries that did not validate, as read: never acted on, written back unchanged.
	invalid: unknown[]
	// The whole file was unusable (not JSON, another version): it is set aside before the first write replaces it.
	unusable: boolean
}

// A missing file is empty. One that is not JSON or of another version is empty and unusable; an invalid entry is kept
// raw. One warning per read.
function parseJournal(data: string | null, warn: (message: string) => void): Parsed {
	const entries = new Map<string, JournalEntry>()
	const invalid: unknown[] = []

	if (data === null) {
		return { entries, invalid, unusable: false }
	}

	let json: unknown

	try {
		json = JSON.parse(data)
	} catch {
		warn("open copies journal is not JSON; starting empty, sweeping nothing")

		return { entries, invalid, unusable: true }
	}

	const file = fileSchema(json)

	if (file instanceof type.errors) {
		warn("open copies journal is invalid or of an unknown version; starting empty, sweeping nothing")

		return { entries, invalid, unusable: true }
	}

	for (const raw of file.entries) {
		const entry = entrySchema(raw)

		if (entry instanceof type.errors) {
			invalid.push(raw)
		} else {
			entries.set(entry.id, entry)
		}
	}

	if (invalid.length > 0) {
		warn(`open copies journal: ${invalid.length} invalid entries kept as they are, sweeping nothing`)
	}

	return { entries, invalid, unusable: false }
}

function sameEntry(a: JournalEntry, b: JournalEntry): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

// The caller creates the directory. Writes run one at a time (they share the file's temp sibling).
export async function openJournal(file: AtomicFile, log: { warn(message: string): void }): Promise<OpenJournal> {
	const warn = (message: string) => {
		log.warn(message)
	}
	const load = async (): Promise<Parsed | null> => {
		try {
			return parseJournal((await file.read())?.toString("utf8") ?? null, warn)
		} catch (error) {
			warn(`open copies journal unreadable, acting on nothing until it reads: ${errorCode(error)}`)

			return null
		}
	}
	let status: JournalStatus = "unreadable"
	let current = new Map<string, JournalEntry>()
	let invalid: unknown[] = []
	let setAside = false
	const adopt = (parsed: Parsed | null) => {
		if (parsed === null) {
			return
		}

		current = parsed.entries
		invalid = parsed.invalid
		setAside = parsed.unusable
		status = parsed.unusable || parsed.invalid.length > 0 ? "corrupt" : "ok"
	}
	const serial = serialQueue()

	adopt(await load())

	// Applies `change` to a copy and writes it when it changed anything; memory follows only a written journal. An
	// unreadable journal is read first and never written over; an unusable one is set aside before it is replaced.
	const apply = (change: (entries: Map<string, JournalEntry>) => boolean) =>
		serial(async () => {
			if (status === "unreadable") {
				adopt(await load())

				if (status === "unreadable") {
					throw codedError("journalUnreadable")
				}
			}

			const next = new Map(current)

			if (!change(next)) {
				return
			}

			if (setAside) {
				// Gone meanwhile: nothing left to keep.
				await file.setAside?.("corrupt").catch((error: unknown) => {
					if (errorCode(error) !== "ENOENT") {
						throw error
					}
				})
				setAside = false
			}

			await file.write(Buffer.from(JSON.stringify({ version: 1, entries: [...next.values(), ...invalid] })))
			current = next
		})

	return {
		entries: userId => [...current.values()].filter(entry => entry.userId === userId),
		all: () => [...current.values()],
		put: entry =>
			apply(entries => {
				const existing = entries.get(entry.id)

				if (existing !== undefined && sameEntry(existing, entry)) {
					return false
				}

				entries.set(entry.id, entry)

				return true
			}),
		update: async (id, change) => {
			let result: JournalEntry | null = null

			await apply(entries => {
				const existing = entries.get(id)

				if (existing === undefined) {
					return false
				}

				const next = change(existing)

				result = next

				if (sameEntry(existing, next)) {
					return false
				}

				entries.set(id, next)

				return true
			})

			return result
		},
		remove: id => apply(entries => entries.delete(id)),
		status: () => status,
		sweepAllowed: () => status === "ok",
		reload: () =>
			serial(async () => {
				if (status === "unreadable") {
					adopt(await load())
				}

				return status !== "unreadable"
			})
	}
}

// A journal still being opened (its directory made, its file read): it reads as unreadable until then, and reload, put and
// remove wait for it. An open that failed is tried again by the next reload.
export function deferredJournal(open: () => Promise<OpenJournal>, log: { warn(message: string): void }): OpenJournal {
	let journal: OpenJournal | null = null
	let opening: Promise<OpenJournal | null> | null = null
	const ready = (): Promise<OpenJournal | null> => {
		if (journal !== null) {
			return Promise.resolve(journal)
		}

		opening ??= open().then(
			opened => {
				journal = opened

				return opened
			},
			(error: unknown) => {
				log.warn(`open copies journal not opened: ${errorCode(error)}`)
				opening = null

				return null
			}
		)

		return opening
	}
	const opened = async (): Promise<OpenJournal> => {
		const value = await ready()

		if (value === null) {
			throw codedError("journalUnreadable")
		}

		return value
	}

	void ready()

	return {
		entries: userId => journal?.entries(userId) ?? [],
		all: () => journal?.all() ?? [],
		put: async entry => {
			await (await opened()).put(entry)
		},
		update: async (id, change) => (await opened()).update(id, change),
		remove: async id => {
			await (await opened()).remove(id)
		},
		status: () => journal?.status() ?? "unreadable",
		sweepAllowed: () => journal?.sweepAllowed() ?? false,
		reload: async () => {
			const value = await ready()

			return value === null ? false : await value.reload()
		}
	}
}
