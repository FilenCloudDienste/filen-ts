import { rmSync } from "node:fs"
import { readdir, rm } from "node:fs/promises"
import path from "node:path"
import { type } from "arktype"
import { type AtomicFile, errorCode } from "./atomicFile.ts"
import { serialQueue } from "../shared/serial.ts"

// A sign-out takes the signed-out user's local data with the session: the sync engine's state (`sync-engine/<userId>`:
// the baseline and cache databases name every synced file, shell.json holds the pairs), the network drive and servers
// (`mounts/<userId>`: their config and credentials, rclone's cache and state), the old client's stash (its pairs and
// mounts not imported yet), the offline store (`offline/<userId>`: plaintext copies of the items kept offline), the app
// lock's PIN record, the assistant's downloaded model (as the page's copy goes with the browser profile) and, last, the
// shell's logs. Without a known user every user's offline store goes but the signed-in one's: no plaintext copy of an
// unknown user stays. The files go once the native host has exited, so nothing holds them open. A drive cache that may still hold files not uploaded yet keeps its whole
// directory: they upload at the user's next sign-in. The browser profile (the page's storage, cookies and caches) is
// deleted on the next launch, before ready, when Chromium holds none of it open and the page cannot race it. Whatever
// cannot be deleted (a file Windows keeps open past the retries) is listed in a marker and deleted on the next start,
// before anything reads it.

export type WipePart = "sync" | "mounts" | "offline"

// What a sign-out deletes once, whoever signed out: the stash, the PIN record, the assistant's model, the logs and the
// browser profile; and, when the user is not known, every offline store but the signed-in user's.
type Global = "stash" | "lock" | "assistant" | "logs" | "profile" | "offline"

const GLOBALS: readonly Global[] = ["stash", "lock", "assistant", "logs", "profile", "offline"]

// Listed by every sign-out; "offline" only by one whose user is not known.
const EVERY_SIGN_OUT: readonly Global[] = ["stash", "lock", "assistant", "logs", "profile"]

export interface SignOutSteps {
	// Filen in Finder goes for the user (null: not known).
	fileProvider(userId: string | null): Promise<void>
	// Stops rclone's drive and servers; true when no upload is left in the drive's cache, so its directory may go.
	mounts(userId: string): Promise<boolean>
	// Stops the native host (watches, the engine, rclone) and settles once it exited; `userId` signs out (null: not known).
	stopHost(userId: string | null): Promise<void>
	// Drops what main holds in memory of the user's `parts`, before their files go.
	forget(userId: string, parts: readonly WipePart[]): void
	// Ends the old client's import (nothing more is read from it) and deletes its stash, in memory too.
	discardStash(): Promise<void>
	// Removes the PIN record and unlocks, in memory too.
	resetLock(): Promise<void>
	// Stops the assistant's engine and deletes its downloaded models.
	clearAssistant(): Promise<void>
	// Deletes the shell's logs directory (main.log, rclone.log) through the file log, which starts a new one.
	clearLogs(): Promise<void>
}

export type ProfileOutcome =
	| { result: "not-due" }
	| { result: "deleted" }
	// A session is stored again: the profile is the new session's.
	| { result: "signed-in" }
	| { result: "failed"; code: string }

export interface SignOutDeps {
	steps: SignOutSteps
	// `<userData>/sync-engine`, `<userData>/mounts` and the offline root (offlineRoot): a user's directory is
	// `<root>/<userId>`.
	syncRoot: string
	mountsRoot: string
	offlineRoot: string
	// The user the vault holds now (null: none); rejects when that cannot be known (an unreadable vault), and the wipe of
	// an unknown user's offline stores then waits for the next start.
	signedInUser(): Promise<string | null>
	// The PIN record, removed directly on a start (before the app lock reads it).
	lockFile: string
	marker: AtomicFile
	remove(target: string): Promise<void>
	// What wipeProfileBeforeReady did in this launch.
	profile(): ProfileOutcome
	// Windows: how long the wipe waits for the file provider's teardown (FILE_PROVIDER_WAIT_MS); absent, it waits for it
	// however long it takes.
	fileProviderWaitMs?: number
	log: { info(message: string): void; warn(message: string): void }
}

export interface SignOut {
	// Deletes what an earlier sign-out left and records what wipeProfileBeforeReady did. Before the app lock, the
	// migration, the sync and the mounts stores read anything. Never rejects.
	resume(): Promise<void>
	// Before the session leaves the vault: the browser profile is listed, so a sign-out cut short after that has it
	// deleted on the next launch (unless a session is stored again), and with it everything the page's own flag would
	// finish, which the migration's purge of Local Storage may delete. Never rejects.
	begin(): Promise<void>
	// After the session left the vault. Never rejects.
	signOut(userId: string | null): Promise<void>
	// A sign-in as `userId`: what is left of an earlier sign-out is deleted now or kept for good, so that no later start
	// deletes what the new session writes. Never rejects.
	signedIn(userId: string): Promise<void>
}

// How long a sign-out on Windows waits for the file provider's teardown before the wipe goes on without it: it
// unregisters the Cloud Files root there, which may fetch what changed files lack, for minutes; the wipe touches none of
// its files (they live under LOCALAPPDATA, not userData), and the teardown finishes behind it, or the next launch's
// sweep does.
export const FILE_PROVIDER_WAIT_MS = 60_000

// Node retries EBUSY, EPERM, EMFILE, ENFILE and ENOTEMPTY with a linear backoff: about 3 s in all.
const REMOVE_RETRIES = 5
const REMOVE_RETRY_DELAY_MS = 200

export function removeTree(target: string): Promise<void> {
	return rm(target, { recursive: true, force: true, maxRetries: REMOVE_RETRIES, retryDelay: REMOVE_RETRY_DELAY_MS })
}

// The default session's storage in userData, every origin's: the page's localStorage, sessionStorage, IndexedDB,
// OPFS (File System), service workers with their Cache Storage, storage buckets (WebStorage), cookies, and the HTTP,
// code, GPU and WebGPU caches. LevelDB and SQLite keep deleted values on disk until a compaction, so the files go, not
// the entries. Chromium's own state (Local State, Preferences, spellcheck dictionaries) and the app's files stay.
export const PROFILE_ENTRIES: readonly string[] = [
	"Local Storage",
	"Session Storage",
	"IndexedDB",
	"File System",
	"Service Worker",
	"WebStorage",
	"Shared Dictionary",
	"SharedStorage",
	"SharedStorage-wal",
	"blob_storage",
	"Cookies",
	"Cookies-journal",
	path.join("Network", "Cookies"),
	path.join("Network", "Cookies-journal"),
	path.join("Network", "Trust Tokens"),
	path.join("Network", "Trust Tokens-journal"),
	"Cache",
	"Code Cache",
	"GPUCache",
	"DawnCache",
	"DawnGraphiteCache",
	"DawnWebGPUCache"
]

function removeTreeSync(target: string): void {
	rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

// Deletes every PROFILE_ENTRIES entry it can, synchronously; throws the first failure once all were tried.
export function deleteProfileStorage(userData: string, remove: (target: string) => void = removeTreeSync): void {
	let failure: unknown = null

	for (const entry of PROFILE_ENTRIES) {
		try {
			remove(path.join(userData, entry))
		} catch (error) {
			failure ??= error
		}
	}

	if (failure !== null) {
		throw failure
	}
}

export interface ProfileWipeDeps {
	// The marker's text, null when it is absent.
	readMarker(): string | null
	// The session vault file exists.
	sessionStored(): boolean
	// deleteProfileStorage.
	deleteProfile(): void
}

// The browser profile of a sign-out, deleted before ready: Chromium opens these stores once the default session
// exists, and Windows refuses to delete open files (EBUSY), so this runs synchronously after the single-instance lock.
// The page's own sign-out wipe has run (its flag that finishes one cut short lives in Local Storage, and everything it
// would finish is in what goes here). A session stored since (a sign-in after the sign-out, in a run that ended before
// it was recorded) keeps the profile: it is the new session's. `resume` records the outcome.
export function wipeProfileBeforeReady(deps: ProfileWipeDeps): ProfileOutcome {
	let read: Pending | null

	try {
		const text = deps.readMarker()

		read = text === null ? null : parsePending(text)
	} catch {
		// `resume` reads the marker again and logs the failure.
		return { result: "not-due" }
	}

	if (read?.globals.has("profile") !== true) {
		return { result: "not-due" }
	}

	if (deps.sessionStored()) {
		return { result: "signed-in" }
	}

	try {
		deps.deleteProfile()
	} catch (error) {
		return { result: "failed", code: errorCode(error) }
	}

	return { result: "deleted" }
}

// Names a directory under userData, so only a plain user id is ever joined to a path.
const userIdSchema = type(/^[1-9][0-9]{0,19}$/)

const markerSchema = type({
	version: "1",
	users: type({ "[string]": type("'sync' | 'mounts' | 'offline'").array() }),
	lock: "boolean",
	"stash?": "boolean",
	"assistant?": "boolean",
	"logs?": "boolean",
	"profile?": "boolean",
	"offline?": "boolean",
	"+": "delete"
})

interface Pending {
	users: Map<string, Set<WipePart>>
	globals: Set<Global>
}

const LABELS: Record<WipePart | Global, string> = {
	sync: "sync data",
	mounts: "network drive data",
	stash: "old client's stash",
	lock: "app lock",
	assistant: "assistant model",
	logs: "logs",
	profile: "browser profile",
	offline: "offline items"
}

function parsePending(text: string): Pending | null {
	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return null
	}

	const marker = markerSchema(json)

	if (marker instanceof type.errors) {
		return null
	}

	const users = new Map<string, Set<WipePart>>()

	for (const [userId, parts] of Object.entries(marker.users)) {
		if (!(userIdSchema(userId) instanceof type.errors) && parts.length > 0) {
			users.set(userId, new Set(parts))
		}
	}

	return { users, globals: new Set(GLOBALS.filter(entry => marker[entry] === true)) }
}

export function createSignOut(deps: SignOutDeps): SignOut {
	const { steps, log } = deps
	const serial = serialQueue()
	const pending: Pending = { users: new Map(), globals: new Set() }
	// The marker file exists (or may: a removal that failed).
	let stored = false

	function directory(userId: string, part: WipePart): string {
		return path.join(part === "sync" ? deps.syncRoot : part === "mounts" ? deps.mountsRoot : deps.offlineRoot, userId)
	}

	// Writes what is pending, or removes the marker once nothing is.
	async function save(): Promise<void> {
		try {
			if (pending.users.size === 0 && pending.globals.size === 0) {
				if (stored) {
					await deps.marker.remove()
					stored = false
				}

				return
			}

			const users = Object.fromEntries([...pending.users].map(([userId, parts]) => [userId, [...parts]]))
			const globals = Object.fromEntries(GLOBALS.map(entry => [entry, pending.globals.has(entry)]))

			stored = true
			await deps.marker.write(Buffer.from(JSON.stringify({ version: 1, users, ...globals })))
		} catch (error) {
			log.warn(`sign-out: wipe marker not saved: ${errorCode(error)}`)
		}
	}

	// An unknown user's offline stores: every user's below the root but `keep`'s (the signed-in user's, whose host may
	// have it open), or the whole root when no one is signed in. Throws the first failure once all were tried.
	async function removeOffline(keep: string | null): Promise<void> {
		if (keep === null) {
			await deps.remove(deps.offlineRoot)

			return
		}

		let entries: string[]

		try {
			entries = await readdir(deps.offlineRoot)
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return
			}

			throw error
		}

		let failure: unknown = null

		for (const entry of entries) {
			if (entry === keep) {
				continue
			}

			try {
				await deps.remove(path.join(deps.offlineRoot, entry))
			} catch (error) {
				failure ??= error
			}
		}

		if (failure !== null) {
			throw failure
		}
	}

	// The signed-in user is read only now, when the wipe is due.
	async function removeOfflineButSignedIn(): Promise<void> {
		const keep = await deps.signedInUser()

		await removeOffline(keep !== null && !(userIdSchema(keep) instanceof type.errors) ? keep : null)
	}

	// Deletes the user's `part`; true once it is gone.
	async function removePart(userId: string, part: WipePart, when: string): Promise<boolean> {
		try {
			await deps.remove(directory(userId, part))
		} catch (error) {
			log.warn(`sign-out: ${LABELS[part]} not deleted ${when}: ${errorCode(error)}`)

			return false
		}

		const parts = pending.users.get(userId)

		parts?.delete(part)

		if (parts?.size === 0) {
			pending.users.delete(userId)
		}

		return true
	}

	// Runs the step of `entry`; true once it is done (and no longer pending).
	async function clear(entry: Global, when: string, operation: () => Promise<void>): Promise<boolean> {
		try {
			await operation()
		} catch (error) {
			log.warn(`sign-out: ${LABELS[entry]} not deleted ${when}: ${errorCode(error)}`)

			return false
		}

		pending.globals.delete(entry)

		return true
	}

	// A step that failed is logged and the sign-out goes on; undefined then.
	async function attempt<T>(label: string, operation: () => Promise<T>): Promise<T | undefined> {
		try {
			return await operation()
		} catch (error) {
			log.warn(`sign-out: ${label} failed: ${errorCode(error)}`)

			return undefined
		}
	}

	// Windows: the file provider's teardown, waited for up to `waitMs`; past that it goes on behind the wipe.
	async function fileProviderAtMost(user: string | null, waitMs: number): Promise<void> {
		let timer: NodeJS.Timeout | undefined
		const step = steps.fileProvider(user).then(
			() => true,
			(error: unknown) => {
				log.warn(`sign-out: file provider failed: ${errorCode(error)}`)

				return true
			}
		)
		const done = await Promise.race([
			step,
			new Promise<false>(resolve => {
				timer = setTimeout(() => {
					resolve(false)
				}, waitMs)
			})
		])

		clearTimeout(timer)

		if (!done) {
			log.warn("sign-out: the file provider is still tearing down; the wipe goes on")
		}
	}

	async function run(userId: string | null): Promise<void> {
		const user = userId !== null && !(userIdSchema(userId) instanceof type.errors) ? userId : null

		// Replaces anything listed for the user before: whether the mounts directory may go is known only after its step.
		if (user !== null) {
			pending.users.set(user, new Set<WipePart>(["sync", "offline"]))
		} else {
			pending.globals.add("offline")
		}

		for (const entry of EVERY_SIGN_OUT) {
			pending.globals.add(entry)
		}

		// Listed before the slow steps, so a sign-out cut short in one finishes on the next start. The steps need not wait
		// for the write, which never rejects.
		const listed = save()

		if (deps.fileProviderWaitMs === undefined) {
			await attempt("file provider", () => steps.fileProvider(user))
		} else {
			await fileProviderAtMost(user, deps.fileProviderWaitMs)
		}

		const mountsCleared = user !== null && (await attempt("mounts", () => steps.mounts(user))) === true

		await attempt("host stop", () => steps.stopHost(user))

		// After the host stopped: the offline store's database and copies are closed.
		const parts: WipePart[] = user === null ? [] : mountsCleared ? ["sync", "mounts", "offline"] : ["sync", "offline"]

		if (user !== null) {
			pending.users.set(user, new Set(parts))
			steps.forget(user, parts)
		}

		// Before anything is deleted: the mounts directory too, once its cache holds no upload. Marker writes never overlap.
		await listed
		await save()

		const when = "on sign-out, tried again next start"

		if (user !== null) {
			for (const part of parts) {
				if (await removePart(user, part, when)) {
					log.info(`sign-out: ${LABELS[part]} deleted`)
				}
			}

			if (!mountsCleared) {
				log.info(`sign-out: ${LABELS.mounts} kept for the uploads its cache may hold`)
			}
		} else if (await clear("offline", when, removeOfflineButSignedIn)) {
			log.info(`sign-out: an unknown user's ${LABELS.offline} deleted`)
		}

		if (await clear("stash", when, steps.discardStash)) {
			log.info(`sign-out: ${LABELS.stash} deleted`)
		}

		if (await clear("lock", when, steps.resetLock)) {
			log.info(`sign-out: ${LABELS.lock} removed`)
		}

		if (await clear("assistant", when, steps.clearAssistant)) {
			log.info(`sign-out: ${LABELS.assistant} deleted`)
		}

		log.info(`sign-out: the ${LABELS.profile} is deleted on the next launch`)
		// Last: what the wipe logged goes with them.
		await clear("logs", when, steps.clearLogs)
		await save()
	}

	// The profile as wipeProfileBeforeReady left it: done, kept for a stored session, or tried again next launch.
	function recordProfile(): void {
		if (!pending.globals.has("profile")) {
			return
		}

		const outcome = deps.profile()

		if (outcome.result === "deleted") {
			pending.globals.delete("profile")
			log.info(`sign-out: ${LABELS.profile} deleted`)
		} else if (outcome.result === "signed-in") {
			pending.globals.delete("profile")
			log.info(`sign-out: ${LABELS.profile} kept, a session is stored again`)
		} else if (outcome.result === "failed") {
			log.warn(`sign-out: ${LABELS.profile} not deleted, tried again next launch: ${outcome.code}`)
		}
	}

	async function resume(): Promise<void> {
		let data: Buffer | null

		try {
			data = await deps.marker.read()
		} catch (error) {
			log.warn(`sign-out: wipe marker unreadable: ${errorCode(error)}`)

			return
		}

		if (data === null) {
			return
		}

		stored = true

		const read = parsePending(data.toString("utf8"))

		if (read === null) {
			log.warn("sign-out: wipe marker is invalid; dropped")
			await save()

			return
		}

		for (const [userId, parts] of read.users) {
			pending.users.set(userId, parts)
		}

		for (const entry of read.globals) {
			pending.globals.add(entry)
		}

		const when = "after a sign-out, tried again next start"

		for (const [userId, parts] of [...pending.users]) {
			for (const part of [...parts]) {
				if (await removePart(userId, part, when)) {
					log.info(`sign-out: ${LABELS[part]} left by a sign-out deleted`)
				}
			}
		}

		if (pending.globals.has("offline") && (await clear("offline", when, removeOfflineButSignedIn))) {
			log.info(`sign-out: an unknown user's ${LABELS.offline} left by a sign-out deleted`)
		}

		if (pending.globals.has("stash") && (await clear("stash", when, steps.discardStash))) {
			log.info(`sign-out: ${LABELS.stash} left by a sign-out deleted`)
		}

		// Before the app lock is loaded: its file directly.
		if (pending.globals.has("lock") && (await clear("lock", when, () => deps.remove(deps.lockFile)))) {
			log.info(`sign-out: ${LABELS.lock} left by a sign-out removed`)
		}

		if (pending.globals.has("assistant") && (await clear("assistant", when, steps.clearAssistant))) {
			log.info(`sign-out: ${LABELS.assistant} left by a sign-out deleted`)
		}

		recordProfile()

		// Last, so the lines above go with them.
		if (pending.globals.has("logs")) {
			await clear("logs", when, steps.clearLogs)
		}

		await save()
	}

	async function signedIn(userId: string): Promise<void> {
		const parts = pending.users.get(userId)

		if (parts === undefined && pending.globals.size === 0) {
			return
		}

		const when = "before a sign-in, kept"

		if (parts !== undefined) {
			steps.forget(userId, [...parts])

			for (const part of [...parts]) {
				await removePart(userId, part, when)
			}

			pending.users.delete(userId)
		}

		// Every store but the new session's own; one still there is deleted later all the same, as an unknown user's copies
		// never stay.
		if (pending.globals.has("offline")) {
			await clear("offline", "before a sign-in, tried again next start", () => removeOffline(userId))
		}

		// The stash is never written again, so one still there is deleted later all the same.
		if (pending.globals.has("stash")) {
			await clear("stash", "before a sign-in, tried again next start", steps.discardStash)
		}

		if (pending.globals.has("lock")) {
			await clear("lock", when, steps.resetLock)
			pending.globals.delete("lock")
		}

		// What the new session downloads from now on is its own.
		if (pending.globals.has("assistant")) {
			await clear("assistant", when, steps.clearAssistant)
			pending.globals.delete("assistant")
		}

		// The profile and the logs are the new session's from now on.
		if (pending.globals.delete("profile")) {
			log.info(`sign-out: ${LABELS.profile} kept, signed in again before a launch`)
		}

		if (pending.globals.has("logs")) {
			await clear("logs", when, steps.clearLogs)
			pending.globals.delete("logs")
		}

		await save()
	}

	return {
		resume: () =>
			serial(resume).catch((error: unknown) => {
				log.warn(`sign-out: leftovers not deleted: ${errorCode(error)}`)
			}),
		begin: () =>
			serial(async () => {
				if (!pending.globals.has("profile")) {
					pending.globals.add("profile")
					await save()
				}
			}).catch((error: unknown) => {
				log.warn(`sign-out: start not recorded: ${errorCode(error)}`)
			}),
		signOut: userId =>
			serial(() => run(userId)).catch((error: unknown) => {
				log.warn(`sign-out: wipe failed: ${errorCode(error)}`)
			}),
		signedIn: userId =>
			serial(() => signedIn(userId)).catch((error: unknown) => {
				log.warn(`sign-out: leftovers before a sign-in failed: ${errorCode(error)}`)
			})
	}
}
