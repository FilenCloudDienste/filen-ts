import { randomUUID } from "node:crypto"
import path from "node:path"
import type { DesktopOpenItem, DesktopTransferError, DesktopTransferResult, DesktopTransferStart } from "@filen/shared/desktop"
import { isExecutableName } from "@filen/shared/executables"
import { extensionStart } from "@filen/shared/fileExtensions"
import { localName, type LocalPlatform } from "@filen/shared/localName"
import { isTempSessionFile } from "../../shared/tempLayout.ts"
import { errorCode } from "../atomicFile.ts"
import type { DragTemp } from "../dragOut/temp.ts"
import type { DownloadSettle, TransfersService } from "../transfers/service.ts"
import { copyState, WATCH_MS } from "./decide.ts"
import type { CopySnapshot, JournalEntry, OpenJournal } from "./journal.ts"

// Opens a drive file in the default app from a quarantined temp copy the host wrote: one session directory per copy
// under the open-copies root, the file under its local name, recorded in the journal before the app sees it.

export const OPEN_COPY_WATCH_MS = WATCH_MS
export const ORPHAN_MAX_AGE_MS = 7 * 86_400_000

// MAX_PATH less its terminating NUL.
const WIN32_MAX_PATH = 259

// macOS and Linux: in userData; Windows: under LOCALAPPDATA, never the roaming userData. The journal lives in it.
export function openCopiesRoot(options: { platform: NodeJS.Platform; userData: string; localBase: string }): string {
	return options.platform === "win32"
		? path.win32.join(options.localBase, "open-copies")
		: path.posix.join(options.userData, "open-copies")
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff
}

// localName; on win32 the stem is cut (extension kept while any stem is left) so `dir\name` stays within MAX_PATH.
export function localCopyName(name: string, dir: string, platform: LocalPlatform): string {
	const local = localName(name, platform)
	const budget = WIN32_MAX_PATH - dir.length - 1

	if (platform !== "win32" || local.length <= budget) {
		return local
	}

	const extension = extensionStart(local)
	const tail = extension === -1 || local.length - extension >= budget ? "" : local.slice(extension)
	const base = tail === "" ? local : local.slice(0, extension)

	for (let end = budget - tail.length; ; end--) {
		const cut = end > 0 && isHighSurrogate(base.charCodeAt(end - 1)) ? end - 1 : end
		// Again through localName: a cut can end in a dot or space, or leave a device stem.
		const result = localName(base.slice(0, Math.max(cut, 0)) + tail, "win32")

		if (result.length <= budget || cut <= 0) {
			return result
		}
	}
}

export interface OpenCopyDeps {
	// The open-copies root every session directory of `temp` lives in.
	root: string
	temp: Pick<DragTemp, "sessionDir" | "deleteNow">
	transfers: Pick<TransfersService, "startDownload" | "startStoredDownload">
	journal: OpenJournal
	// Electron's shell.openPath: "" once opened, else why not.
	openPath(path: string): Promise<string>
	// null only when gone; regular files only (readSnapshot).
	lstat(path: string): Promise<CopySnapshot | null>
	platform: LocalPlatform
	now(): number
	// Ids and codes only.
	log: { warn(message: string): void }
}

// confirmedExecutable: set by main's IPC handler only once the user confirmed opening an executable.
export interface OpenCopyOptions {
	confirmedExecutable?: boolean
}

function failed(code: DesktopTransferError["code"], message: string): { ok: false; error: DesktopTransferError } {
	return { ok: false, error: { code, message } }
}

// The name an unconfirmed executable was refused by, kept beside its error (never in it: the message is logged).
const unconfirmed = new WeakMap<DesktopTransferError, string>()

export function notConfirmed(name: string): { ok: false; error: DesktopTransferError } {
	const result = failed("invalidItem", "executable not confirmed")

	unconfirmed.set(result.error, name)

	return result
}

// The name an open was refused by, as an executable the user has not confirmed yet (main asks, then opens again):
// the cloud name, or the name the OS would open when only that one is executable. null for any other result.
export function unconfirmedExecutableName(result: DesktopTransferResult<unknown>): string | null {
	return result.ok ? null : (unconfirmed.get(result.error) ?? null)
}

// Asked before every open, whatever the page said: by the cloud name and by the name the OS opens. The first executable
// one, or null.
function executable(names: readonly string[], options: OpenCopyOptions): string | null {
	return options.confirmedExecutable === true ? null : (names.find(isExecutableName) ?? null)
}

// The OS's text for a refused open can name the path: only this code reaches the page.
const OPEN_REFUSED = failed("unknown", "openPathRefused")

const SIGNED_OUT = failed("unauthenticated", "signed out")

// Resolves with the row's settle; a refused start answers at once.
async function download(deps: OpenCopyDeps, item: DesktopOpenItem, target: string): Promise<DesktopTransferResult<null>> {
	let settled: (settle: DownloadSettle) => void = () => undefined
	const settle = new Promise<DownloadSettle>(resolve => {
		settled = resolve
	})
	const watch = {
		onSettled: (row: DownloadSettle) => {
			settled(row)
		}
	}
	const started: DesktopTransferResult<DesktopTransferStart> =
		item.file === null
			? await deps.transfers.startStoredDownload({ uuid: item.uuid, name: item.name, size: item.size, target, watch })
			: await deps.transfers.startDownload({
					items: [{ kind: "file", ref: item.file, name: item.name, size: item.size }],
					destination: { kind: "exact", path: target, conflict: "replace" },
					origin: "open",
					revealable: false,
					watch
				})

	if (!started.ok) {
		return started
	}

	if (started.value.status !== "started") {
		return failed("interrupted", "cancelled")
	}

	const row = await settle

	if (row.outcome === "done") {
		return { ok: true, value: null }
	}

	return row.outcome === "cancelled" ? failed("interrupted", "cancelled") : { ok: false, error: row.error ?? { code: "unknown" } }
}

// Reopens the user's live copy of `item.uuid` (an unsynced change included), else downloads a fresh one, records it
// (watching when it can be saved back) and opens it. The journal must take the entry first: a copy whose saves could
// not be followed is never opened. `signedIn` (never from the page) turns false once the user signed out meanwhile:
// nothing is then recorded or opened, and a fresh copy goes.
export async function openCopy(
	deps: OpenCopyDeps,
	userId: string,
	item: DesktopOpenItem,
	options: OpenCopyOptions = {},
	signedIn: () => boolean = () => true
): Promise<DesktopTransferResult<JournalEntry>> {
	const { journal } = deps
	const remove = (id: string) =>
		journal.remove(id).catch((error: unknown) => {
			deps.log.warn(`open-in-app: entry ${id} not removed: ${errorCode(error)}`)
		})

	// First: an unreadable journal lists no entries, and a live copy must be found before a second one is made.
	if (journal.status() === "unreadable" && !(await journal.reload())) {
		return failed("unknown", "journalUnreadable")
	}

	// The live copy of this version first; then any copy of the file's lineage (an older version, a stale one) that holds
	// an edit not uploaded yet: reopened rather than a second document, its edit then going up as an edited copy.
	// A read-only copy of this version reused by an open that can save back is made writable first (upgradable): its
	// edits then sync back too.
	const exact = (entry: JournalEntry) => entry.uuid === item.uuid && entry.state !== "stale"
	const upgradable = (entry: JournalEntry) => exact(entry) && !entry.writable && item.writable && item.stableUuid !== null
	const candidates = journal
		.entries(userId)
		.filter(entry => exact(entry) || (item.stableUuid !== null && entry.stableUuid === item.stableUuid))
		.sort((a, b) => Number(exact(b)) - Number(exact(a)))

	for (const entry of candidates) {
		if (!isTempSessionFile(deps.root, entry.path)) {
			return failed("invalidItem", "not an open copy path")
		}

		let snapshot: CopySnapshot | null

		try {
			snapshot = await deps.lstat(entry.path)
		} catch (error) {
			return failed("localDenied", errorCode(error))
		}

		// Gone on disk: left to the service, which looks at what its directory still holds.
		if (snapshot === null) {
			continue
		}

		if (!exact(entry) && entry.state !== "waiting" && entry.state !== "ask" && copyState(entry, snapshot) !== "changed") {
			continue
		}

		const asked = executable([item.name, path.basename(entry.path)], options)

		if (asked !== null) {
			return notConfirmed(asked)
		}

		if (!signedIn()) {
			return SIGNED_OUT
		}

		let reused = entry

		// Written before the app sees it: a copy whose saves could not be followed is never opened.
		if (upgradable(entry) && item.stableUuid !== null) {
			reused = { ...entry, writable: true, stableUuid: item.stableUuid, state: "idle" }

			try {
				await journal.put(reused)
			} catch (error) {
				return failed("unknown", errorCode(error))
			}
		}

		// A refusal keeps the copy: it may hold an edit not uploaded yet.
		const refused = await deps.openPath(reused.path)

		return refused === "" ? { ok: true, value: reused } : OPEN_REFUSED
	}

	const cloud = executable([item.name], options)

	if (cloud !== null) {
		return notConfirmed(cloud)
	}

	const id = randomUUID()
	let dir: string

	try {
		dir = await deps.temp.sessionDir(id)
	} catch (error) {
		return failed("localDenied", errorCode(error))
	}

	const target = path.join(dir, localCopyName(item.name, dir, deps.platform))

	if (!isTempSessionFile(deps.root, target)) {
		await deps.temp.deleteNow(id)

		return failed("invalidItem", "not an open copy path")
	}

	// The cloud name is not executable but the name made for this OS is: asked by that name.
	const local = executable([path.basename(target)], options)

	if (local !== null) {
		await deps.temp.deleteNow(id)

		return notConfirmed(local)
	}

	const downloaded = await download(deps, item, target)

	if (!downloaded.ok) {
		await deps.temp.deleteNow(id)

		return downloaded
	}

	const opened = await deps.lstat(target).catch(() => null)

	if (opened === null) {
		await deps.temp.deleteNow(id)

		return failed("localMissing", "the copy is gone")
	}

	if (!signedIn()) {
		await deps.temp.deleteNow(id)

		return SIGNED_OUT
	}

	const entry: JournalEntry = {
		id,
		userId,
		path: target,
		sessionId: id,
		uuid: item.uuid,
		stableUuid: item.stableUuid,
		name: item.name,
		writable: item.writable,
		openedAt: deps.now(),
		opened,
		uploaded: null,
		state: item.writable && item.stableUuid !== null ? "watching" : "idle",
		attention: null
	}

	try {
		await journal.put(entry)
	} catch (error) {
		await deps.temp.deleteNow(id)

		return failed("unknown", errorCode(error))
	}

	// Signed out while the entry was written: it goes again, the app never sees the copy.
	if (!signedIn()) {
		await remove(id)
		await deps.temp.deleteNow(id)

		return SIGNED_OUT
	}

	const refused = await deps.openPath(target)

	if (refused !== "") {
		await remove(id)
		await deps.temp.deleteNow(id)

		return OPEN_REFUSED
	}

	return { ok: true, value: entry }
}
