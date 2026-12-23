import { constants } from "node:fs"
import path from "node:path"
import type {
	DesktopOpenAttention,
	DesktopOpenAttentionKind,
	DesktopOpenEvent,
	DesktopOpenItem,
	DesktopSdkRef,
	DesktopTransferError,
	DesktopTransferResult,
	DesktopTransferStart,
	DesktopUploadParent
} from "@filen/shared/desktop"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind } from "@filen/shared/offlineRules"
import { CHANNELS } from "../../shared/channels.ts"
import { nodeTransferCode } from "../../shared/nodeErrors.ts"
import { serialQueue } from "../../shared/serial.ts"
import { isTempSessionFile } from "../../shared/tempLayout.ts"
import { errorCode } from "../atomicFile.ts"
import type { DragTemp } from "../dragOut/temp.ts"
import type { Page } from "../pages.ts"
import { freeTarget } from "../transfers/paths.ts"
import type { TransfersService, UploadSettle } from "../transfers/service.ts"
import type { OpenInAppAlerts } from "./alerts.ts"
import { type CloudState, copyState, decideCopy, WATCH_MS } from "./decide.ts"
import type { CopySnapshot, EntryState, JournalAttention, JournalEntry } from "./journal.ts"
import { ORPHAN_MAX_AGE_MS, openCopy, type OpenCopyDeps, type OpenCopyOptions } from "./open.ts"

// Open in default app, after the open: each writable copy is watched (one fs.watch on its session directory, one
// debounce, one 24 h timer) and its saves go back to Filen as the decision table says, one at a time. A save that
// cannot reach the cloud waits for evidence the network works (never a timer); one that needs the user keeps the copy
// and asks. Everything acts only on the signed-in user's entries. Logs carry ids and codes only.

export const SAVE_DEBOUNCE_MS = 2_000

export interface OpenInAppDeps extends Omit<OpenCopyDeps, "temp" | "transfers" | "log"> {
	// Ids and codes only.
	log: { info(message: string): void; warn(message: string): void }
	temp: Pick<DragTemp, "sessionDir" | "deleteNow" | "sweep">
	transfers: Pick<TransfersService, "startDownload" | "startStoredDownload" | "startUpload">
	// The host's transfersOpenResolve and transfersFreeName.
	resolve(args: { stableUuid: string; openedUuid: string }): Promise<DesktopTransferResult<CloudState>>
	freeName(args: {
		parent: DesktopSdkRef
		name: string
		style: "editedCopy" | "keepBoth"
	}): Promise<DesktopTransferResult<{ name: string }>>
	// fs.watch on a directory; `filename` null when the OS does not say.
	watch(dir: string, listener: (filename: string | null) => void, onError: (error: unknown) => void): { close(): void }
	// A regular file only (never a directory an app saved in its place): EISDIR for anything else; nothing there is fine.
	unlinkFile(path: string): Promise<void>
	// What is at a path: a regular file, anything else, or nothing.
	nodeKind(path: string): Promise<"file" | "other" | null>
	// A session directory only when it is empty: true once it is gone (or was), false when it is not empty.
	rmdir(path: string): Promise<boolean>
	// The names in a session directory.
	listDir(path: string): Promise<string[]>
	// Into <Downloads>/<shellOpenInAppUnsavedDirectory>/ under keep-both names: that directory and the paths moved (a
	// file that could not be moved is left where it is).
	moveToDownloads(paths: readonly string[]): Promise<{ dir: string; moved: string[] }>
	// The signed-in user, null without a session.
	user(): Promise<string | null>
	shell: { showItemInFolder(path: string): void }
	dialogs: { confirmSignOut(unsynced: number): Promise<boolean> }
	alerts: OpenInAppAlerts
	// A sign-out moved unsaved edits into `dir`: always told.
	notifyMoved(dir: string): void
	// A sign-out could not move the unsaved edits of `count` copies, `path` among them: always told.
	notifyKept(count: number, path: string): void
	// Whether any save waits for the network changed: the host's demand follows waiting().
	demandChanged(): void
	// Unref'd.
	setTimer(run: () => void, ms: number): () => void
}

export interface OpenInAppService {
	open(item: DesktopOpenItem, options?: OpenCopyOptions): Promise<DesktopTransferResult<{ watching: boolean }>>
	resume(userId: string | null): Promise<void>
	networkBack(): void
	// The native host reached running: saves that waited on it (or on the network) go now.
	hostRunning(): void
	// A window got the focus or the app was activated: waiting saves go again (a timeout, a host that did not answer).
	activated(): void
	// Entries waiting for the network (of `userId` when given).
	waiting(userId?: string): number
	// Copies being saved now (of `userId` when given): the host stays up meanwhile.
	saving(userId?: string): number
	// The signed-in user's copies with a change not uploaded: waiting, saving or asking.
	unsynced(): number
	confirmSignOut(): Promise<boolean>
	signedOut(userId: string): () => Promise<void>
	attention(): Promise<DesktopOpenAttention[]>
	uploadTo(id: string, parent: DesktopUploadParent): Promise<DesktopTransferResult<null>>
	retry(id: string): Promise<DesktopTransferResult<null>>
	show(id: string): Promise<DesktopTransferResult<null>>
	discard(id: string): Promise<DesktopTransferResult<null>>
	subscribe(page: Page, on: boolean): void
	pageGone(pageId: number): void
}

// What a save goes up as: a new version of the head, an edited copy beside it, or a new file the user placed.
type UploadMode = "version" | "editedCopy" | "keepBoth"

// The kinds that keep an edit not uploaded (ask); editedCopy and savedAsVersion went up.
const UNSAVED_KINDS: ReadonlySet<DesktopOpenAttentionKind> = new Set([
	"fileGone",
	"parentGone",
	"storageFull",
	"refused",
	"unreadable",
	"copyMissing"
])

const DONE = { ok: true, value: null } as const

function failed(code: DesktopTransferError["code"], message?: string): { ok: false; error: DesktopTransferError } {
	return { ok: false, error: message === undefined ? { code } : { code, message } }
}

const UNAUTHENTICATED = failed("unauthenticated")

const NOT_FOUND = failed("invalidItem", "no such open copy")

interface Live {
	id: string
	userId: string
	watcher: { close(): void } | null
	debounce: (() => void) | null
	expiry: (() => void) | null
	// Saves, uploads to a chosen directory: one at a time.
	queue: <T>(operation: () => Promise<T>) => Promise<T>
	// A check is queued and not started yet: later ones join it.
	queued: boolean
	// The queued check runs even for an unchanged copy (Retry).
	force: boolean
	// A resolve or an upload runs.
	saving: boolean
	// The last lstat said gone: a second one after the next debounce confirms it.
	gone: boolean
	// The last lstat failed: tried once more after the next debounce.
	retried: boolean
	// The last upload could not read the copy (in use, denied): tried once more after the next debounce, a repeat asks.
	uploadRetried: boolean
	// Our last version's uuid is not known (not reported, or not written): the copy as uploaded. The next save adopts
	// the head only when it is provably ours (our lineage, that size and modification time); otherwise it moved on.
	follow: CopySnapshot | null
	// A failed watch was set up again once.
	rearmed: boolean
	// The watch failed for good: changes are found at the expiry, by the sweep or at sign-out, and quit counts it.
	unwatched: boolean
	// The copy is gone but its directory holds files (an app's replacement in progress): the entry stays.
	absent: boolean
	closed: boolean
}

function isUnsavedAsk(entry: JournalEntry): boolean {
	return entry.state === "ask" && (entry.attention === null || UNSAVED_KINDS.has(entry.attention.kind))
}

function syncsBack(entry: JournalEntry): entry is JournalEntry & { stableUuid: string } {
	return entry.writable && entry.stableUuid !== null
}

// A failure the network, the host or the session explains: the save waits for evidence they work again.
function isWaitError(error: DesktopTransferError): boolean {
	return (
		isNetworkClassErrorKind(error.kind) ||
		isTlsVerificationErrorKind(error.kind) ||
		error.code === "hostUnavailable" ||
		error.code === "timeout" ||
		error.code === "interrupted" ||
		error.code === "unauthenticated"
	)
}

// Where an upload's failure leaves the entry.
type Failure = "recheck" | "retry" | "wait" | "idle" | DesktopOpenAttentionKind

function uploadFailure(settle: UploadSettle): Failure {
	if (settle.outcome === "cancelled") {
		return "idle"
	}

	const error = settle.error ?? { code: "unknown" }

	if (error.kind === "FileChangedDuringSync" || error.code === "localMissing") {
		return "recheck"
	}

	if (isWaitError(error)) {
		return "wait"
	}

	// The app held the copy while it was read (EBUSY, a sharing violation, EPERM): read again after the debounce.
	if (error.code === "localInUse" || error.code === "localDenied") {
		return "retry"
	}

	if (error.code === "storageFull" || error.kind === "MaxStorageReached") {
		return "storageFull"
	}

	return error.kind === "FolderNotFound" ? "parentGone" : "refused"
}

// The resolve's answer as the decision table reads it: a failure the network, the host or the session explains waits;
// any other (a head that did not decrypt, a parent that is not a directory, a server error) asks, the copy kept.
function cloudOf(result: Awaited<ReturnType<OpenInAppDeps["resolve"]>>): CloudState {
	if (result.ok) {
		return result.value
	}

	return isWaitError(result.error) ? { verdict: "offline" } : { verdict: "invalid" }
}

// The head is the version we uploaded as `copy`: our lineage (the resolve follows it), our size and the modification
// time the upload stamped from the copy's mtime (ms).
function provablyOurs(cloud: CloudState, copy: CopySnapshot): boolean {
	return (
		(cloud.verdict === "same" || cloud.verdict === "newer") &&
		cloud.size === copy.size &&
		cloud.modified !== undefined &&
		// sdk-rs rounds the mtime to the millisecond on macOS and Linux and floors it on Windows.
		Math.abs(cloud.modified - Number(BigInt(copy.mtimeNs) / 1_000_000n)) <= 1
	)
}

function askKindOf(cloud: CloudState): DesktopOpenAttentionKind {
	return cloud.verdict === "fileGone" || cloud.verdict === "parentGone" ? cloud.verdict : "unreadable"
}

// Files an editor or the OS leaves in a directory on its own: Office's owner file (~$name), LibreOffice's lock
// (.~lock.name#), vim's swap file (.name.swp), Finder's .DS_Store and Explorer's Thumbs.db and desktop.ini. They never
// count as files the user saved beside a copy: they go with its directory, never moved or kept.
// Office's owner file and LibreOffice's lock exist while the document is open in that editor.
const EDITOR_LOCKS: readonly RegExp[] = [/^~\$/, /^\.~lock\..*#$/]
const EDITOR_LEFTOVERS: readonly RegExp[] = [...EDITOR_LOCKS, /^\..+\.swp$/, /^\.DS_Store$/, /^thumbs\.db$/i, /^desktop\.ini$/i]

export function isEditorLeftover(name: string): boolean {
	return EDITOR_LEFTOVERS.some(pattern => pattern.test(name))
}

// The files of `paths` into `dir` under keep-both names; a move across volumes copies (never over a file) and deletes. The
// copy is what counts: one whose source cannot be deleted is moved. Codes only are logged.
export async function moveIntoDirectory(
	dir: string,
	paths: readonly string[],
	fs: {
		mkdir(dir: string): Promise<unknown>
		rename(from: string, to: string): Promise<void>
		copyFile(from: string, to: string, mode: number): Promise<void>
		unlink(path: string): Promise<void>
		exists(path: string): Promise<boolean>
	},
	log: { warn(message: string): void }
): Promise<{ dir: string; moved: string[] }> {
	await fs.mkdir(dir)

	const moved: string[] = []

	for (const source of paths) {
		try {
			const target = await freeTarget(dir, path.basename(source), "file", fs.exists)

			try {
				await fs.rename(source, target)
			} catch (error) {
				if (errorCode(error) !== "EXDEV") {
					throw error
				}

				await fs.copyFile(source, target, constants.COPYFILE_EXCL)
				await fs.unlink(source).catch((unlinkError: unknown) => {
					log.warn(`open-in-app: moved file's source not deleted: ${errorCode(unlinkError)}`)
				})
			}

			moved.push(source)
		} catch (error) {
			// Left where it is: its entry and copy are kept.
			const code = errorCode(error)

			if (code !== "ENOENT") {
				log.warn(`open-in-app: unsaved file not moved: ${code}`)
			}
		}
	}

	return { dir, moved }
}

export function createOpenInAppService(deps: OpenInAppDeps): OpenInAppService {
	const { journal, log } = deps
	const lives = new Map<string, Live>()
	const pages = new Map<number, Page>()
	// Opens per user and lineage (uuid without one), one at a time: two never download twice.
	const opening = new Map<string, Promise<unknown>>()
	// The user the last user() read named: the synchronous counts answer for them.
	let signedIn: string | null = null
	let sweeping: Promise<void> | null = null
	// A resume running per user.
	const resuming = new Map<string, Promise<void>>()
	// Sign-outs so far: an open that saw another count ends without recording or opening anything.
	let signOuts = 0
	// Opens running per user: a sign-out's release waits for them before it reads the entries.
	const inFlight = new Map<string, Set<Promise<unknown>>>()

	const fold = deps.platform === "linux" ? (name: string) => name.normalize("NFC") : (name: string) => name.normalize("NFC").toLowerCase()

	async function currentUser(): Promise<string | null> {
		signedIn = await deps.user()
		// Alerts gathered for an account that is no longer signed in are never shown.
		deps.alerts.account(signedIn)

		return signedIn
	}

	function entryOf(id: string): JournalEntry | undefined {
		return journal.all().find(entry => entry.id === id)
	}

	function waiting(userId?: string): number {
		return journal.all().filter(entry => entry.state === "waiting" && (userId === undefined || entry.userId === userId)).length
	}

	function send(event: DesktopOpenEvent): void {
		for (const page of pages.values()) {
			page.send(CHANNELS.openInAppEvents, event)
		}
	}

	function attentionOf(userId: string | null): DesktopOpenAttention[] {
		if (userId === null) {
			return []
		}

		const list: DesktopOpenAttention[] = []

		for (const entry of journal.entries(userId)) {
			if (entry.attention !== null) {
				list.push({
					id: entry.id,
					kind: entry.attention.kind,
					name: entry.name,
					copyName: entry.attention.copyName,
					at: entry.attention.at
				})
			}
		}

		return list.sort((a, b) => b.at - a.at)
	}

	function emitAttention(): void {
		if (pages.size > 0) {
			send({ t: "attention", entries: attentionOf(signedIn) })
		}
	}

	// Changes the entry as the journal holds it when the write runs (a change racing another never undoes it); null when
	// it is gone or the write failed, which keeps the journal as it was (the save is then repeated, never lost).
	async function change(id: string, update: (entry: JournalEntry) => Partial<JournalEntry>): Promise<JournalEntry | null> {
		const before = waiting() > 0
		let next: JournalEntry | null

		try {
			next = await journal.update(id, entry => ({ ...entry, ...update(entry) }))
		} catch (error) {
			log.warn(`open-in-app: entry ${id} not written: ${errorCode(error)}`)

			return null
		}

		if (before !== waiting() > 0) {
			deps.demandChanged()
		}

		return next
	}

	function liveOf(entry: JournalEntry): Live {
		let live = lives.get(entry.id)

		if (live === undefined) {
			live = {
				id: entry.id,
				userId: entry.userId,
				watcher: null,
				debounce: null,
				expiry: null,
				queue: serialQueue(),
				queued: false,
				force: false,
				saving: false,
				gone: false,
				retried: false,
				uploadRetried: false,
				follow: null,
				rearmed: false,
				unwatched: false,
				absent: false,
				closed: false
			}
			lives.set(entry.id, live)
		}

		return live
	}

	function unwatch(live: Live): void {
		live.watcher?.close()
		live.watcher = null
		live.expiry?.()
		live.expiry = null
	}

	function close(live: Live): void {
		unwatch(live)
		live.debounce?.()
		live.debounce = null
		live.closed = true
		lives.delete(live.id)
	}

	function debounce(live: Live): void {
		live.debounce?.()
		live.debounce = deps.setTimer(() => {
			live.debounce = null
			void check(live)
		}, SAVE_DEBOUNCE_MS)
	}

	// The watch is gone for good: the entry rests idle (the sweep and sign-out read it), its expiry still saves the last
	// change, and quit counts it.
	async function watchLost(live: Live): Promise<void> {
		live.unwatched = true
		await change(live.id, entry => (entry.state === "watching" ? { state: "idle" } : {}))
	}

	// fs.watch on the copy's directory; false when it could not be set up.
	function attach(entry: JournalEntry, live: Live): boolean {
		const name = fold(path.basename(entry.path))

		try {
			live.watcher = deps.watch(
				path.dirname(entry.path),
				filename => {
					// While the copy is missing, any activity in its directory (an app writing its replacement under another
					// name) extends the wait before it counts as deleted.
					if (filename === null || live.gone || fold(filename) === name) {
						debounce(live)
					}
				},
				error => {
					log.warn(`open-in-app: ${entry.id} watch ended: ${errorCode(error)}`)
					live.watcher?.close()
					live.watcher = null
					debounce(live)

					if (live.rearmed) {
						void watchLost(live)

						return
					}

					live.rearmed = true
					deps.setTimer(() => {
						const current = entryOf(live.id)

						if (current !== undefined && !live.closed && live.watcher === null && !attach(current, live)) {
							void watchLost(live)
						}
					}, SAVE_DEBOUNCE_MS)
				}
			)
		} catch (error) {
			log.warn(`open-in-app: ${entry.id} not watched: ${errorCode(error)}`)

			return false
		}

		live.unwatched = false

		return true
	}

	// Watches the copy's directory for the rest of its 24 h; whatever the user saves restarts the debounce. The expiry
	// stands whether or not the watch could be set up.
	function watch(entry: JournalEntry): void {
		const live = liveOf(entry)
		const left = WATCH_MS - (deps.now() - entry.openedAt)

		if (live.closed || !syncsBack(entry) || left <= 0) {
			return
		}

		if (live.watcher === null && !attach(entry, live)) {
			void watchLost(live)
		}

		live.expiry ??= deps.setTimer(() => {
			void expire(live)
		}, left)
	}

	// 24 h after the open: the last change is saved, then the copy is no longer watched.
	// A copy that was gone or unwatched stops counting at quit then: what is left is read by the sweep and sign-out.
	async function expire(live: Live): Promise<void> {
		const openedAt = entryOf(live.id)?.openedAt

		unwatch(live)
		await check(live)
		await live.queue(() => Promise.resolve())

		// Reopened meanwhile: watched again from then.
		if (entryOf(live.id)?.openedAt !== openedAt) {
			return
		}

		live.absent = false
		live.unwatched = false
		await change(live.id, entry => (entry.state === "watching" && entry.openedAt === openedAt ? { state: "idle" } : {}))
	}

	// Nothing left to save: watching while watched, else idle.
	function restingState(live: Live): EntryState {
		return live.watcher !== null ? "watching" : "idle"
	}

	// The copy goes, then its session directory only if that left it empty: a file the user saved beside the copy (a Save
	// As) is never deleted. `gone` once the directory is; when something is left the entry stays, so the orphan sweep never
	// takes it and sign-out moves it to Downloads. `code`: why the copy itself was not deleted.
	async function deleteCopy(entry: JournalEntry): Promise<{ gone: boolean; code: string | null }> {
		if (!isTempSessionFile(deps.root, entry.path)) {
			log.warn(`open-in-app: ${entry.id} is not in a session directory; not deleted`)

			return { gone: true, code: null }
		}

		try {
			// A package directory an app saved in the copy's place is never deleted: it holds the user's edits.
			await deps.unlinkFile(entry.path)
		} catch (error) {
			const code = errorCode(error)

			log.warn(`open-in-app: ${entry.id} copy not deleted: ${code}`)

			return { gone: false, code }
		}

		return { gone: await removeEmptySession(entry), code: null }
	}

	// The entry goes: "all" deletes its copy first (and its directory once empty); "none" leaves the disk as it is (its
	// directory is gone already). With files left beside the deleted copy the entry stays, idle and without a notice.
	// Resolves with why the copy is still there, null otherwise.
	async function drop(entry: JournalEntry, session: "all" | "none" = "all"): Promise<string | null> {
		const live = lives.get(entry.id)
		const hadAttention = entry.attention !== null
		const deleted = session === "all" ? await deleteCopy(entry) : null

		if (deleted?.gone === false) {
			const copyGone = (await deps.nodeKind(entry.path).catch(() => "other" as const)) === null

			// The copy could not be deleted: nothing changes. It was: what is left stays under the entry.
			if (!copyGone) {
				return deleted.code ?? "copyNotDeleted"
			}

			log.info(`open-in-app: ${entry.id} copy deleted; files beside it kept`)
			await change(entry.id, () => ({ state: "idle", attention: null }))

			if (hadAttention) {
				emitAttention()
			}

			return null
		}

		if (live !== undefined) {
			close(live)
		}

		const before = waiting() > 0

		try {
			await journal.remove(entry.id)
		} catch (error) {
			log.warn(`open-in-app: entry ${entry.id} not removed: ${errorCode(error)}`)

			return null
		}

		if (before !== waiting() > 0) {
			deps.demandChanged()
		}

		if (hadAttention) {
			emitAttention()
		}

		return null
	}

	// The files in the copy's session directory; "missing" when the directory itself is gone; null when it cannot be
	// listed (kept, as if some were).
	async function sessionFiles(entry: JournalEntry): Promise<string[] | "missing" | null> {
		const dir = path.dirname(entry.path)

		try {
			return (await deps.listDir(dir)).filter(name => !isEditorLeftover(name)).map(name => path.join(dir, name))
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return "missing"
			}

			log.warn(`open-in-app: ${entry.id} session not listed: ${errorCode(error)}`)

			return null
		}
	}

	// True once the copy's session directory is gone (or never was there): only when it holds nothing but editor and OS
	// leftovers, which go with it.
	async function removeEmptySession(entry: JournalEntry): Promise<boolean> {
		if (!isTempSessionFile(deps.root, entry.path)) {
			return false
		}

		const dir = path.dirname(entry.path)

		try {
			const names = await deps.listDir(dir)

			if (!names.every(isEditorLeftover)) {
				return false
			}

			for (const name of names) {
				await deps.unlinkFile(path.join(dir, name))
			}
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return true
			}

			log.warn(`open-in-app: ${entry.id} session not deleted: ${errorCode(error)}`)

			return false
		}

		try {
			return await deps.rmdir(dir)
		} catch (error) {
			log.warn(`open-in-app: ${entry.id} session not deleted: ${errorCode(error)}`)

			return false
		}
	}

	// The copy is gone. Its entry goes only with an empty session directory; while anything is left there (an app's
	// replacement or lock file) it stays idle, still watched, counted at quit and sign-out and never swept, and the
	// copy coming back is a change.
	async function vanished(entry: JournalEntry): Promise<void> {
		const files = await sessionFiles(entry)

		// Its directory gone too: kept and listed until the user dismisses it, never taken for deleted on purpose.
		if (files === "missing") {
			await ask(entry, "copyMissing")

			return
		}

		// The directory goes first: an entry is never removed while its directory may still hold something.
		if (files !== null && files.length === 0 && (await removeEmptySession(entry))) {
			log.info(`open-in-app: ${entry.id} deleted; dropped`)
			await drop(entry, "none")

			return
		}

		const live = liveOf(entry)

		if (!live.absent) {
			log.info(`open-in-app: ${entry.id} gone, its directory not empty; kept`)
		}

		// Counted at quit while it is watched; after that the sweep and sign-out read what is left.
		live.absent = deps.now() - entry.openedAt < WATCH_MS
		await change(entry.id, current => (current.state === "watching" || current.state === "waiting" ? { state: "idle" } : {}))
	}

	// Raised once per question: whether it is new is read from the entry as written, so two asks at once raise one alert.
	async function ask(entry: JournalEntry, kind: DesktopOpenAttentionKind): Promise<void> {
		const asked = { first: false }
		const next = await change(entry.id, current => {
			const known = current.state === "ask" && current.attention?.kind === kind

			asked.first = !known

			return { state: "ask", attention: known ? current.attention : { kind, copyName: null, at: deps.now() } }
		})

		if (next !== null && asked.first) {
			log.info(`open-in-app: ${entry.id} kept, asking: ${kind}`)
			deps.alerts.raise(entry.userId, kind, entry.name)
			emitAttention()
		}
	}

	async function wait(entry: JournalEntry): Promise<void> {
		if (entry.state !== "waiting") {
			log.info(`open-in-app: ${entry.id} waits for the network`)
		}

		const answered = { ask: false }

		await change(entry.id, current => {
			answered.ask = current.attention !== null && isUnsavedAsk(current)

			return { state: "waiting", ...(answered.ask ? { attention: null } : {}) }
		})

		if (answered.ask) {
			emitAttention()
		}
	}

	// Saved, or nothing to save: watching while watched, else idle; any question about it answered.
	async function settled(entry: JournalEntry, live: Live, update: Partial<JournalEntry>): Promise<JournalEntry | null> {
		const answered = { ask: false }
		const next = await change(entry.id, current => {
			answered.ask = isUnsavedAsk(current)

			return { state: restingState(live), ...(answered.ask ? { attention: null } : {}), ...update }
		})

		if (answered.ask || update.attention !== undefined) {
			emitAttention()
		}

		return next
	}

	// Checks the copy once now, after the one running; checks asked for meanwhile join the queued one.
	function check(live: Live, force = false): Promise<void> {
		if (force) {
			live.force = true
		}

		if (live.queued) {
			return Promise.resolve()
		}

		live.queued = true

		return live.queue(async () => {
			live.queued = false

			const forced = live.force

			live.force = false

			try {
				await save(live, forced)
			} catch (error) {
				log.warn(`open-in-app: ${live.id} not saved: ${errorCode(error)}`)
			} finally {
				live.saving = false
			}
		})
	}

	async function save(live: Live, force: boolean): Promise<void> {
		const entry = entryOf(live.id)

		if (entry === undefined || live.closed || !syncsBack(entry) || (await currentUser()) !== entry.userId) {
			return
		}

		let snapshot: CopySnapshot | null

		try {
			snapshot = await deps.lstat(entry.path)
		} catch (error) {
			// EPERM, EBUSY: a moment the app holds the file. The watch stays; one more look after the debounce.
			log.warn(`open-in-app: ${entry.id} not read: ${errorCode(error)}`)

			if (!live.retried) {
				live.retried = true
				debounce(live)
			}

			return
		}

		live.retried = false

		if (snapshot === null) {
			// A safe save replaces the file: gone for a moment is not deleted.
			if (!live.gone) {
				live.gone = true
				debounce(live)

				return
			}

			await vanished(entry)

			return
		}

		live.gone = false

		// Back after it was gone: a change, whatever its bytes.
		const returned = live.absent

		live.absent = false

		const copy = returned ? "changed" : copyState(entry, snapshot)

		if (copy === "unchanged" && !force) {
			live.uploadRetried = false

			if (entry.state === "waiting") {
				await settled(entry, live, {})
			}

			return
		}

		live.saving = true

		let cloud = cloudOf(await deps.resolve({ stableUuid: entry.stableUuid, openedUuid: entry.uuid }))
		let current = entryOf(live.id)

		if (current === undefined || live.closed || !syncsBack(current)) {
			return
		}

		// Our last version's uuid is not known: the head is adopted only when provably ours; otherwise it moved on and
		// the decision table makes this save an edited copy.
		if (live.follow !== null && (cloud.verdict === "same" || cloud.verdict === "newer")) {
			const ours = provablyOurs(cloud, live.follow)

			live.follow = null

			if (cloud.verdict === "newer" && ours) {
				const head = cloud.uuid
				const adopted = await change(current.id, () => ({ uuid: head }))

				if (adopted === null || !syncsBack(adopted)) {
					return
				}

				current = adopted
				cloud = { ...cloud, verdict: "same" }
			}
		}

		const action = decideCopy(copy, cloud, deps.now() - current.openedAt, current.state === "stale")

		switch (action) {
			case "drop":
				await drop(current)

				return
			case "watch":
				await settled(current, live, {})

				return
			case "stale":
				// Still watched: a later save goes up as an edited copy, and quit counts it meanwhile.
				await change(current.id, () => ({ state: "stale" }))

				return
			case "wait":
				await wait(current)

				return
			case "ask":
				await ask(current, askKindOf(cloud))

				return
			case "upload":
			case "uploadEditedCopy": {
				if (cloud.verdict !== "same" && cloud.verdict !== "newer") {
					return
				}

				if (action === "upload") {
					await upload(live, current, snapshot, cloud.parent, cloud.name, "version")

					return
				}

				const free = await deps.freeName({ parent: cloud.parent.ref, name: cloud.name, style: "editedCopy" })

				if (!free.ok) {
					await uploadFailed(live, current, free.error)

					return
				}

				await upload(live, current, snapshot, cloud.parent, free.value.name, "editedCopy")

				return
			}
		}
	}

	// A failure before an upload started (a free name that could not be read): as the upload's own.
	async function uploadFailed(live: Live, entry: JournalEntry, error: DesktopTransferError): Promise<void> {
		await afterFailure(live, entry, uploadFailure({ id: "", outcome: "error", error, uploadedUuid: null, uploadedStableUuid: null }))
	}

	async function afterFailure(live: Live, entry: JournalEntry, failure: Failure): Promise<void> {
		switch (failure) {
			case "recheck":
				void check(live)

				return
			case "retry":
				if (live.uploadRetried) {
					// A Retry from the user starts over with one more look of its own.
					live.uploadRetried = false
					await ask(entry, "refused")

					return
				}

				live.uploadRetried = true
				await change(entry.id, current => (current.state === "ask" ? {} : { state: restingState(live) }))
				debounce(live)

				return
			case "wait":
				await wait(entry)

				return
			case "idle":
				if (entry.state !== "ask") {
					await change(entry.id, () => ({ state: restingState(live) }))
				}

				return
			default:
				await ask(entry, failure)
		}
	}

	// Uploads the copy as it was at `before` (taken before the start: a change landing later is uploaded next).
	// `started` hears whether the upload started.
	async function upload(
		live: Live,
		entry: JournalEntry,
		before: CopySnapshot,
		parent: DesktopUploadParent,
		name: string,
		mode: UploadMode,
		started?: (result: DesktopTransferResult<null>) => void
	): Promise<void> {
		let settledWith: (settle: UploadSettle) => void = () => undefined
		const settle = new Promise<UploadSettle>(resolve => {
			settledWith = resolve
		})
		let start: DesktopTransferResult<DesktopTransferStart>

		try {
			start = await deps.transfers.startUpload({
				path: entry.path,
				parent,
				origin: "open",
				name,
				uploadWatch: { onSettled: settledWith }
			})
		} catch (error) {
			start = failed("unknown", errorCode(error))
		}

		if (!start.ok || start.value.status !== "started" || start.value.ids.length === 0) {
			const error: DesktopTransferError = start.ok ? { code: "localMissing", message: "not started" } : start.error

			log.warn(`open-in-app: ${entry.id} upload not started: ${error.code}`)
			started?.(failed(error.code, error.message))
			// A new change tries again; a lost session waits for the next one.
			await afterFailure(live, entry, error.code === "unauthenticated" ? "wait" : "idle")

			return
		}

		started?.(DONE)

		const row = await settle
		const current = entryOf(entry.id)

		if (current === undefined || live.closed) {
			return
		}

		if (row.outcome !== "done") {
			const failure = uploadFailure(row)

			log.warn(`open-in-app: ${entry.id} upload ${row.outcome}: ${row.error?.code ?? "none"} ${row.error?.kind ?? ""}`.trimEnd())
			await afterFailure(live, current, failure)

			return
		}

		await uploaded(live, current, before, name, mode, row)
	}

	// A version went up without its uuid: the head is looked up once now and adopted only when provably ours (our
	// lineage at the size we uploaded). One that is not goes stale (its next save an edited copy, never over it); an
	// unanswered lookup is tried again by the next save.
	async function adoptHead(live: Live, entry: JournalEntry & { stableUuid: string }, before: CopySnapshot, name: string) {
		const cloud = cloudOf(await deps.resolve({ stableUuid: entry.stableUuid, openedUuid: entry.uuid }))

		if (cloud.verdict === "offline") {
			const written = await settled(entry, live, { uploaded: before, name })

			live.follow = before

			return written
		}

		if ((cloud.verdict === "same" || cloud.verdict === "newer") && provablyOurs(cloud, before)) {
			return settled(entry, live, { uploaded: before, uuid: cloud.uuid, name })
		}

		log.warn(`open-in-app: ${entry.id} uploaded version not reported and not provably the head; stale`)

		return change(entry.id, () => ({ uploaded: before, state: "stale" }))
	}

	async function uploaded(
		live: Live,
		entry: JournalEntry,
		before: CopySnapshot,
		name: string,
		mode: UploadMode,
		row: UploadSettle
	): Promise<void> {
		const { uploadedUuid, uploadedStableUuid } = row

		live.uploadRetried = false

		if (mode === "version") {
			if (uploadedStableUuid !== null && uploadedStableUuid !== entry.stableUuid) {
				log.warn(`open-in-app: ${entry.id} saved into another lineage than it follows`)
			}

			const written =
				uploadedUuid === null && syncsBack(entry)
					? await adoptHead(live, entry, before, name)
					: await settled(entry, live, { uploaded: before, uuid: uploadedUuid ?? entry.uuid, name })

			// Not written: the next save finds the head by our size instead of reading it as moved on.
			if (written === null) {
				live.follow = before
			}

			send({ t: "saved", name })

			return
		}

		// A new file: its uuid is its lineage. A stableUuid that differs means a file of that name appeared meanwhile and
		// the upload went up as its new version (nothing is lost: it is in that file's versions).
		const asVersion = uploadedUuid !== null && uploadedStableUuid !== null && uploadedUuid !== uploadedStableUuid
		const attention: JournalAttention | null = asVersion
			? { kind: "savedAsVersion", copyName: name, at: deps.now() }
			: mode === "editedCopy"
				? { kind: "editedCopy", copyName: name, at: deps.now() }
				: null

		if (uploadedUuid === null || uploadedStableUuid === null) {
			// Not followable: further edits go up as edited copies of what it followed, never over it.
			log.warn(`open-in-app: ${entry.id} uploaded file not reported; following the old file as stale`)
			await change(entry.id, () => ({ uploaded: before, state: "stale", attention }))
		} else {
			await settled(entry, live, {
				uploaded: before,
				uuid: uploadedUuid,
				stableUuid: uploadedStableUuid,
				writable: true,
				attention,
				// A new file the user placed is followed under its own name; an edited copy's row keeps the original's.
				...(mode === "keepBoth" ? { name } : {})
			})
		}

		if (asVersion) {
			log.info(`open-in-app: ${entry.id} went up as a new version of an existing file`)
		}

		if (attention?.kind === "editedCopy") {
			deps.alerts.raise(entry.userId, "editedCopy", entry.name, name)
		}

		if (attention === null) {
			send({ t: "saved", name })
		}

		emitAttention()
	}

	// Whether the copy's session directory holds an editor's lock (the document is still open there); a directory that
	// cannot be listed counts as one.
	async function editorHolds(entry: JournalEntry): Promise<boolean> {
		try {
			return (await deps.listDir(path.dirname(entry.path))).some(name => EDITOR_LOCKS.some(pattern => pattern.test(name)))
		} catch (error) {
			log.warn(`open-in-app: ${entry.id} session not listed: ${errorCode(error)}`)

			return true
		}
	}

	// At rest, nothing of it being saved, last opened 24 h ago or longer. A notice (an edited copy, a save as a version) stays
	// until the user dismisses it.
	function sweepable(entry: JournalEntry): boolean {
		return (
			(entry.state === "idle" || entry.state === "stale") &&
			entry.attention === null &&
			deps.now() - entry.openedAt >= WATCH_MS &&
			lives.get(entry.id)?.saving !== true
		)
	}

	async function sweep(userId: string): Promise<void> {
		// Never while the journal is corrupt or unreadable: what it lost may name copies with edits.
		if (!journal.sweepAllowed()) {
			return
		}

		for (const entry of journal.entries(userId)) {
			if (!sweepable(entry)) {
				continue
			}

			let snapshot: CopySnapshot | null

			try {
				snapshot = await deps.lstat(entry.path)
			} catch (error) {
				log.warn(`open-in-app: ${entry.id} not swept: ${errorCode(error)}`)

				continue
			}

			// Changed while unwatched: never swept. A copy that syncs back is saved; a read-only one stays (sign-out moves
			// it to Downloads).
			if (snapshot !== null && copyState(entry, snapshot) === "changed") {
				if (syncsBack(entry)) {
					void check(liveOf(entry))
				}

				continue
			}

			// Gone: never swept while its directory holds files.
			if (snapshot === null) {
				await vanished(entry)

				continue
			}

			// Still open in an editor that left its lock beside it: a later sweep looks again.
			if (await editorHolds(entry)) {
				continue
			}

			const current = entryOf(entry.id)

			// Reopened while it was looked at, or an open running may be handing it to its app: a later sweep looks again.
			if (current === undefined || !sweepable(current) || inFlight.has(userId)) {
				continue
			}

			await drop(current)
		}

		if (!journal.sweepAllowed()) {
			return
		}

		const kept = new Set(journal.all().map(entry => path.resolve(path.dirname(entry.path))))

		await deps.temp.sweep(ORPHAN_MAX_AGE_MS, dir => kept.has(path.resolve(dir)))
	}

	function sweepOnce(userId: string): Promise<void> {
		sweeping ??= sweep(userId)
			.catch((error: unknown) => {
				log.warn(`open-in-app: sweep failed: ${errorCode(error)}`)
			})
			.finally(() => {
				sweeping = null
			})

		return sweeping
	}

	// An entry as the app finds it at startup: unchanged copies need no request (younger than 24 h watched again, older
	// dropped); a changed one is saved, whatever its age.
	async function resumeEntry(entry: JournalEntry): Promise<void> {
		if (!syncsBack(entry)) {
			return
		}

		if (entry.state === "ask") {
			watch(entry)

			return
		}

		let snapshot: CopySnapshot | null

		try {
			snapshot = await deps.lstat(entry.path)
		} catch (error) {
			log.warn(`open-in-app: ${entry.id} not read at resume: ${errorCode(error)}`)

			return
		}

		if (snapshot === null) {
			await vanished(entry)

			if (entryOf(entry.id) !== undefined && deps.now() - entry.openedAt < WATCH_MS) {
				watch(entry)
			}

			return
		}

		const young = deps.now() - entry.openedAt < WATCH_MS

		if (copyState(entry, snapshot) === "changed") {
			watch(entry)
			void check(liveOf(entry))

			return
		}

		if (entry.state === "stale" || entry.state === "idle") {
			if (entry.state === "stale" && young) {
				watch(entry)
			}

			return
		}

		if (!young) {
			// A notice stays until it is dismissed, a copy still open in an editor until its lock is gone, any while an open
			// runs that may be handing it to its app: the sweep takes the copy after that.
			const kept = entry.attention !== null || (await editorHolds(entry)) || inFlight.has(entry.userId)

			// Not when it was reopened while it was looked at: that open watches it.
			if (entryOf(entry.id)?.openedAt === entry.openedAt) {
				await (kept ? change(entry.id, current => (current.openedAt === entry.openedAt ? { state: "idle" } : {})) : drop(entry))
			}

			return
		}

		watch(entry)

		if (entry.state === "waiting") {
			await settled(entry, liveOf(entry), {})
		}
	}

	async function resumeUser(userId: string): Promise<void> {
		if ((await currentUser()) !== userId) {
			return
		}

		// Another account's watches end: their copies wait, untouched, for that account.
		for (const live of [...lives.values()]) {
			if (live.userId !== userId) {
				close(live)
			}
		}

		if (journal.status() === "unreadable" && !(await journal.reload())) {
			log.warn("open-in-app: journal unreadable; nothing resumed")

			return
		}

		for (const entry of journal.entries(userId)) {
			await resumeEntry(entry)
		}

		await sweepOnce(userId)
		emitAttention()
	}

	async function forUser<T>(run: (userId: string) => Promise<DesktopTransferResult<T>>): Promise<DesktopTransferResult<T>> {
		const userId = await currentUser()

		return userId === null ? UNAUTHENTICATED : run(userId)
	}

	// The user's entry `id` whose copy is where open copies live.
	function ownEntry(userId: string, id: string): JournalEntry | null {
		const entry = entryOf(id)

		return entry !== undefined && entry.userId === userId && isTempSessionFile(deps.root, entry.path) ? entry : null
	}

	// Whether the copy holds an edit not uploaded (what a sign-out moves to Downloads): a read-only copy's local changes
	// too. An unreadable copy counts as one.
	async function unsavedEdit(entry: JournalEntry): Promise<boolean> {
		return (await unsavedFiles(entry)).length > 0
	}

	// What a sign-out moves of the entry: its copy when it holds an edit, or, when the copy is gone, whatever is left in
	// its session directory (an app's replacement in progress). An unreadable copy counts as an edit.
	async function unsavedFiles(entry: JournalEntry): Promise<string[]> {
		let snapshot: CopySnapshot | null

		try {
			snapshot = await deps.lstat(entry.path)
		} catch {
			return [entry.path]
		}

		const files = await sessionFiles(entry)

		// A directory that cannot be listed or is gone counts as an edit: never deleted unseen.
		if (files === null || files === "missing") {
			return [entry.path]
		}

		const own = path.resolve(entry.path)
		// Saved beside the copy (a Save As, an app's replacement): always moved.
		const beside = files.filter(file => path.resolve(file) !== own)

		if (snapshot === null) {
			// Not a regular file but something there (an app saved a package directory in its place): an edit.
			const there = await deps.nodeKind(entry.path).catch(() => "other" as const)

			return there === null ? beside : [entry.path, ...beside]
		}

		const edited = (syncsBack(entry) && (entry.state === "waiting" || isUnsavedAsk(entry))) || copyState(entry, snapshot) === "changed"

		return edited ? [entry.path, ...beside] : beside
	}

	async function release(userId: string): Promise<void> {
		// Opens still running end first (none records or opens anything after the sign-out): their entries are read below.
		await Promise.allSettled([...(inFlight.get(userId) ?? [])])

		if (journal.status() === "unreadable" && !(await journal.reload())) {
			log.warn("open-in-app: journal unreadable at sign-out; the copies stay until it reads")

			return
		}

		const entries = journal.entries(userId)
		const unsaved = new Map<JournalEntry, string[]>()

		for (const entry of entries) {
			const files = isTempSessionFile(deps.root, entry.path) ? await unsavedFiles(entry) : []

			if (files.length > 0) {
				unsaved.set(entry, files)
			}
		}

		const moved = new Set<string>()

		if (unsaved.size > 0) {
			try {
				const result = await deps.moveToDownloads([...unsaved.values()].flat())

				for (const file of result.moved) {
					moved.add(file)
				}

				if (moved.size > 0) {
					deps.notifyMoved(result.dir)
				}

				log.info(`open-in-app: ${moved.size} unsaved files of ${unsaved.size} copies moved to Downloads`)
			} catch (error) {
				log.warn(`open-in-app: unsaved copies not moved, kept: ${errorCode(error)}`)
			}
		}

		const kept: string[] = []

		// Counted by copy, as the sign-out dialog counts; a file that is gone is not kept.
		for (const files of unsaved.values()) {
			for (const file of files) {
				if (!moved.has(file) && (await deps.nodeKind(file).catch(() => "other" as const)) !== null) {
					kept.push(file)

					break
				}
			}
		}

		const [first] = kept

		if (first !== undefined) {
			deps.notifyKept(kept.length, first)
		}

		// A copy that could not be moved keeps its entry, for the user's next sign-in.
		for (const entry of entries) {
			const files = unsaved.get(entry)

			if (files === undefined || files.every(file => moved.has(file))) {
				await drop(entry)
			}
		}
	}

	// Evidence the network or the host works: every waiting save of the signed-in user is checked once. Nothing is read
	// while nothing of theirs waits (another account's copies wait for that account, never uploaded meanwhile).
	// A save in flight may still be asking the network that was gone: it is checked once more after it ends.
	function savingNow(userId: string | null): number {
		let count = 0

		for (const live of lives.values()) {
			if (live.saving && (userId === null || live.userId === userId)) {
				count++
			}
		}

		return count
	}

	function retryWaiting(reason: "network" | "host" | "activated"): void {
		const waits = waiting(signedIn ?? undefined)
		const saves = savingNow(signedIn)

		if (waits === 0 && saves === 0) {
			return
		}

		log.info(`open-in-app: ${reason}; ${waits} waiting, ${saves} saving`)

		void currentUser().then(userId => {
			if (userId === null) {
				return
			}

			for (const entry of journal.entries(userId)) {
				if (entry.state === "waiting" || lives.get(entry.id)?.saving === true) {
					void check(liveOf(entry))
				}
			}
		})
	}

	return {
		open: (item, options = {}) => {
			// A sign-out from here on ends the open: nothing is recorded, opened or watched after it.
			const epoch = signOuts
			const signedInStill = () => epoch === signOuts

			return forUser(async userId => {
				if (!signedInStill()) {
					return UNAUTHENTICATED
				}

				// By lineage: an open of the version a save just made and one of the version before it never race.
				const key = `${userId}\n${item.stableUuid ?? item.uuid}`
				let reused = false
				const run = (opening.get(key) ?? Promise.resolve()).then(async () => {
					// A save of this copy in flight settles first: the reuse decision reads the uuid it leaves.
					await Promise.all(
						journal
							.entries(userId)
							.filter(entry => entry.uuid === item.uuid || (item.stableUuid !== null && entry.stableUuid === item.stableUuid))
							.map(entry => lives.get(entry.id)?.queue(() => Promise.resolve()))
					)

					const startedAt = deps.now()
					const opened = await openCopy(deps, userId, item, options, signedInStill)

					// A copy this open made is newer.
					if (!opened.ok || !signedInStill() || opened.value.openedAt > startedAt) {
						return opened
					}

					reused = true

					// A reopened copy starts its 24 h over; one whose watch ended is watched again. Not written: open all the same.
					const renewed = await change(opened.value.id, current => ({
						openedAt: deps.now(),
						...(syncsBack(current) && current.state === "idle" && (lives.get(current.id)?.watcher ?? null) === null
							? { state: "watching" }
							: {})
					}))

					return { ok: true as const, value: renewed ?? opened.value }
				})
				const tail = run.then(
					() => undefined,
					() => undefined
				)
				const userOpens = inFlight.get(userId) ?? new Set<Promise<unknown>>()

				opening.set(key, tail)
				userOpens.add(tail)
				inFlight.set(userId, userOpens)
				void tail.then(() => {
					if (opening.get(key) === tail) {
						opening.delete(key)
					}

					userOpens.delete(tail)

					if (userOpens.size === 0 && inFlight.get(userId) === userOpens) {
						inFlight.delete(userId)
					}
				})

				const result = await run

				if (!result.ok) {
					return result
				}

				if (!signedInStill()) {
					return UNAUTHENTICATED
				}

				const entry = result.value
				const live = lives.get(entry.id)
				const unwatched = (live?.watcher ?? null) === null

				// Counted from this open, not the one before it.
				if (live !== undefined) {
					live.expiry?.()
					live.expiry = null
				}

				watch(entry)

				// Not watched until now (its watch ended, or it was read-only): what was edited in it meanwhile goes up now. An
				// unchanged copy needs nothing, one that asks waits for the user.
				if (reused && unwatched && entry.state !== "ask" && syncsBack(entry)) {
					void check(liveOf(entry))
				}

				// Not while the renewal is not written: the sweep would take the copy just opened.
				if (deps.now() - entry.openedAt < WATCH_MS) {
					void sweepOnce(userId)
				}

				return { ok: true, value: { watching: (lives.get(entry.id)?.watcher ?? null) !== null } }
			})
		},
		// One at a time per user (startup and a session change can ask together): a second call waits for the running one.
		resume: async userId => {
			if (userId === null) {
				return
			}

			const running = resuming.get(userId)

			if (running !== undefined) {
				await running

				return
			}

			const run = resumeUser(userId).finally(() => {
				resuming.delete(userId)
			})

			resuming.set(userId, run)
			await run
		},
		networkBack: () => {
			retryWaiting("network")
		},
		hostRunning: () => {
			retryWaiting("host")
		},
		activated: () => {
			retryWaiting("activated")
		},
		waiting,
		saving: userId => [...lives.values()].filter(live => live.saving && (userId === undefined || live.userId === userId)).length,
		unsynced: () => {
			if (signedIn === null) {
				return 0
			}

			// A copy whose watch failed or that is gone with files left beside it may hold an edit nothing saw: counted.
			return journal.entries(signedIn).filter(entry => {
				const live = lives.get(entry.id)

				return (
					entry.state === "waiting" ||
					isUnsavedAsk(entry) ||
					live?.saving === true ||
					live?.unwatched === true ||
					live?.absent === true
				)
			}).length
		},
		confirmSignOut: async () => {
			const userId = await currentUser()

			if (userId === null) {
				return true
			}

			let count = 0

			for (const entry of journal.entries(userId)) {
				if (await unsavedEdit(entry)) {
					count++
				}
			}

			return count === 0 || deps.dialogs.confirmSignOut(count)
		},
		signedOut: userId => {
			signOuts++

			for (const live of [...lives.values()]) {
				if (live.userId === userId) {
					close(live)
				}
			}

			deps.alerts.stop()

			if (signedIn === userId) {
				signedIn = null
				deps.alerts.account(null)
				send({ t: "attention", entries: [] })
			}

			return () => release(userId)
		},
		attention: async () => attentionOf(await currentUser()),
		uploadTo: (id, parent) =>
			forUser(userId => {
				const entry = ownEntry(userId, id)

				if (entry === null || !entry.writable || !isUnsavedAsk(entry)) {
					return Promise.resolve(NOT_FOUND)
				}

				const live = liveOf(entry)

				return new Promise<DesktopTransferResult<null>>(resolve => {
					void live
						.queue(async () => {
							const current = entryOf(id)
							const snapshot = current === undefined ? null : await deps.lstat(current.path).catch(() => null)

							if (current === undefined || snapshot === null) {
								resolve(failed("localMissing"))

								return
							}

							live.saving = true

							const free = await deps.freeName({ parent: parent.ref, name: current.name, style: "keepBoth" })

							if (!free.ok) {
								resolve(free)

								return
							}

							await upload(live, current, snapshot, parent, free.value.name, "keepBoth", resolve)
						})
						.catch((error: unknown) => {
							log.warn(`open-in-app: ${id} not uploaded: ${errorCode(error)}`)
							resolve(failed("unknown", errorCode(error)))
						})
						.finally(() => {
							live.saving = false
						})
				})
			}),
		retry: id =>
			forUser(userId => {
				const entry = ownEntry(userId, id)

				if (entry === null || !syncsBack(entry)) {
					return Promise.resolve(NOT_FOUND)
				}

				void check(liveOf(entry), true)

				return Promise.resolve(DONE)
			}),
		show: id =>
			forUser(userId => {
				const entry = ownEntry(userId, id)

				if (entry === null) {
					return Promise.resolve(NOT_FOUND)
				}

				deps.shell.showItemInFolder(entry.path)

				return Promise.resolve(DONE)
			}),
		discard: id =>
			forUser(async userId => {
				const entry = ownEntry(userId, id)

				// Only what Needs attention lists.
				if (entry === null || entry.attention === null) {
					return NOT_FOUND
				}

				// An edited copy or a save as a version went up: only its notice goes.
				if (entry.attention !== null && !UNSAVED_KINDS.has(entry.attention.kind)) {
					await change(id, () => ({ attention: null }))
					emitAttention()

					return DONE
				}

				const undeleted = await drop(entry)

				emitAttention()

				return undeleted === null ? DONE : failed(nodeTransferCode(undeleted), undeleted)
			}),
		subscribe: (page, on) => {
			if (!on) {
				pages.delete(page.id)

				return
			}

			pages.set(page.id, page)
			void currentUser().then(userId => {
				if (pages.get(page.id) === page) {
					page.send(CHANNELS.openInAppEvents, { t: "attention", entries: attentionOf(userId) } satisfies DesktopOpenEvent)
				}
			})
		},
		pageGone: pageId => {
			pages.delete(pageId)
		}
	}
}
