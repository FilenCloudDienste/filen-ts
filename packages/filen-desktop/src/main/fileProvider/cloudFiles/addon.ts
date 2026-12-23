import path from "node:path"
import { type AtomicFile, errorCode } from "../../atomicFile.ts"
import { serialQueue } from "../../../shared/serial.ts"
import type { FileProviderAddon, FileProviderDomain } from "../addon.ts"
import { domainIdentifier, fileProviderAuth } from "../authFile.ts"
import type { FileProviderStore, FileProviderSwitch } from "../store.ts"
import type { DesktopFileProviderAbandoned } from "@filen/shared/desktop"
import type { SessionRead } from "../../../shared/channels.ts"
import { CloudFilesError } from "./errors.ts"
import { type CloudFilesHelper, type CloudFilesHelperDeps, createCloudFilesHelper, type HelperCall, type HelperRequest } from "./helper.ts"
import type { CloudFilesIcon } from "./paths.ts"
import {
	type CloudFilesAbandonedReport,
	type CloudFilesEvent,
	type CloudFilesExplorerCommands,
	type CloudFilesIdentified,
	type CloudFilesKeptEarlier,
	type CloudFilesRootEntry,
	type CloudFilesUnregisterReport,
	isUserId
} from "./protocol.ts"

// What an abandon's reply tells the user: where what had not reached the drive is kept, how many items, how many saved
// incomplete and the text file listing them (in `keptIn`), how many not all on disk went, how many local changes were
// given up as operations. An abandon that only finished an earlier one carries no `abandoned`: its copies are among
// the kept items, or an earlier report's (capped lists both), so how many were saved incomplete is not known then.
export function abandonedOf(report: CloudFilesAbandonedReport): DesktopFileProviderAbandoned {
	const saved = report.abandoned

	return {
		keptIn: report.keptIn,
		kept: report.keptCount,
		incomplete: saved?.incompleteCount ?? null,
		manifest:
			saved?.manifest !== undefined && saved.manifest !== null && report.keptIn !== null
				? path.win32.join(report.keptIn, saved.manifest)
				: null,
		dropped: saved?.dropped ?? 0,
		pendingOperations: saved?.pendingOperations ?? null
	}
}

// What getState may take to answer the sign-out's question: the helper walks the root first.
export const PENDING_UPLOADS_WAIT_MS = 5000

// How long the conflict copies and kept items of a burst are gathered before the user is told, and the least time between
// two such notices: a sync that keeps many items tells them in one.
export const NOTICE_BATCH_MS = 10_000
export const NOTICE_GAP_MS = 60_000

// What the helper kept beside the drive's version since the last notice: conflict copies (`conflicts`), and items and
// directories the drive removed that held changes not uploaded yet, uploaded again (`kept`).
export interface CloudFilesNotice {
	conflicts: number
	kept: number
}

// `<key> <count>` for each key, in the order first seen.
function countsOf(keys: readonly string[]): string {
	const counts = new Map<string, number>()

	for (const key of keys) {
		counts.set(key, (counts.get(key) ?? 0) + 1)
	}

	return [...counts].map(([key, count]) => `${key} ${count}`).join(", ")
}

export interface CloudFilesAddonDeps {
	// The helper's process and log; its restart and event hooks are the addon's.
	helper: Omit<CloudFilesHelperDeps, "keepAlive" | "replay" | "onEvent">
	// The sync root every user's drive appears in.
	root: string
	// What File Explorer shows for the root, named in every register: its name, and its icon when there is one (else the
	// system's cloud icon).
	branding: { displayName: string; icon: CloudFilesIcon | null }
	// File Explorer's context menu commands, asked again for every register (a replay's too), so labels follow the UI's
	// language from the next one; null or absent names none, which leaves those an earlier register wrote.
	explorerCommands?(): CloudFilesExplorerCommands | null
	// `<LOCALAPPDATA>\@filen\desktop\cloud-files`, holding the state directory and the data directories.
	base: string
	stateDir: string
	dataDir(userId: string): string
	// True when the root lies inside or around one of the user's sync pairs or the network drive, which enabling refuses.
	rootConflict(userId: string): Promise<boolean>
	// unregister kept what had not reached the drive, renamed aside to `path`; once per report, also one the helper
	// reports again after a restart.
	onKept(kept: { count: number; path: string }): void
	// Conflict copies and kept items in the served root, gathered (NOTICE_BATCH_MS) and at most one notice per
	// NOTICE_GAP_MS; never one with nothing in it.
	onNoticed(notice: CloudFilesNotice): void
	fs: {
		// null when the file is not there.
		mtimeMs(file: string): Promise<number | null>
		// The names of the directories in `dir`; [] when it is not there.
		listDirs(dir: string): Promise<string[]>
		removeDir(dir: string): Promise<void>
	}
	// The mtime of the helper's roots.json after a sweep that left nothing to do; while it is unchanged, the launch's
	// sweep starts no helper.
	swept: AtomicFile
	log: { info(message: string): void; warn(message: string): void }
}

export interface CloudFilesAddon extends FileProviderAddon {
	readonly teardownOrder: "removeDomainFirst"
	// How many items in the root hold what the drive does not have yet; 0 when no helper runs or no root is registered,
	// null when the helper cannot say (registered but not serving, still looking at the root, busy with another request
	// past the wait), which may mean some.
	pendingUploads(): Promise<number | null>
	// The helper's last pendingUploads event, without asking it: 0 before one came, while no helper runs (a crash's
	// backoff, a helper stopped for good) and once the root is removed. For what must not wait on the helper (a quit's or
	// a restart's confirm).
	heldPendingUploads(): number
	// Unregisters every root but `keepUser`'s the helper's index still names (an elevated uninstall's, a failed
	// teardown's) and deletes data directories it does not know. For a launch without a user who has it on (addDomain
	// does the same for one who has); runs before anything else the addon does then.
	sweep(keepUser: string | null): Promise<void>
	// The user whose root a register in this run succeeded for, until it was removed.
	registered(): string | null
	// The helper serves the root but could not write File Explorer's entries for it (another Windows account may own
	// them): it shows without status icons and pin commands. As the last register or setAuth reply that said.
	unbranded(): boolean
	// The other users whose root the launch's sweep or a register found and could not unregister in this run, until an
	// unregister of it goes, each with why the last try failed: the helper refuses another user's register while one is
	// there.
	unsettledRoots(): { userId: string; error: unknown }[]
	// The users whose root the helper holds (an unregister with `hold` that could not finish), as it last said: every
	// listing of the roots, a register's or setAuth's reply and its status events tell it. Its helper runs as long as one
	// is held, as a held root still uploads its changes with the session it had.
	heldRoots(): string[]
	// Unregisters `userId`'s root the helper holds although changed files cannot be fetched, saving what is on disk of
	// each: only on that user's explicit request. The helper's listing decides whether it holds it, never what this run
	// remembers. Rejects with a local notHeld when it lists that root as not held (another user's may be), with a local
	// helperOutdated when the helper predates abandon, and with a local changedWhileSaved when a file changed while it
	// was being saved (the helper's unsyncedChanges, which an abandon means as "try again"); else with the helper's
	// refusal, the root still held.
	abandon(userId: string): Promise<CloudFilesAbandonedReport>
	// A helper runs, so quitting waits for it.
	active(): boolean
	// For quitting.
	stop(): Promise<void>
	// Starts over after the helper crashed repeatedly or refused to start.
	retry(): void
	// Main's network state changed: a running helper is told, none is started for it.
	networkChanged(): void
	// The Transfers card's files-at-once cap may have changed: told like the network state.
	maxConcurrentFilesChanged(): void
	// The drive item at `path` in the root, from the helper's placeholder and cache alone (nothing is downloaded). Rejects
	// with the helper's code (notInRoot, notFound, notSynced, unknownItem, notServing), and with a local notRegistered
	// while no register in this run holds the root, without starting a helper.
	identify(path: string): Promise<CloudFilesIdentified>
}

export interface LaunchSweepDeps {
	vault: { get(): Promise<SessionRead> }
	store: Pick<FileProviderStore, "status">
	sweep(keepUser: null): Promise<void>
}

// Before the launch registers anything: the roots an elevated uninstall or an unfinished sign-out left go. Only with a
// readable vault and a signed-in user whose switch reads as off (registering does the same for one who has it on): a
// switch that cannot be read may be on, and a sweep would unregister that user's own root. True when it swept.
export async function sweepAtLaunch(deps: LaunchSweepDeps): Promise<boolean> {
	const read = await deps.vault.get()

	if (read.status === "unreadable") {
		return false
	}

	const auth = read.status === "present" ? fileProviderAuth(read.blob, "win32") : null

	if (auth !== null && (await deps.store.status(auth.userId)) !== "off") {
		return false
	}

	await deps.sweep(null)

	return true
}

// The root where no sync pair or network drive of `userId` may be: while a register in this run holds it, or while the
// user's switch reads on or cannot be read. Windows keeps a root registered across runs and while no helper runs, so
// what this run registered alone would leave it open until the launch's register.
export async function reservedCloudFilesRoots(deps: {
	root: string
	registered: string | null
	status(): Promise<FileProviderSwitch>
}): Promise<string[]> {
	return deps.registered !== null || (await deps.status()) !== "off" ? [deps.root] : []
}

const IDENTIFIER = /^io\.filen\.drive\.([1-9]\d{0,19})$/

// The user of a domain identifier.
function userOf(identifier: string): string {
	const userId = IDENTIFIER.exec(identifier)?.[1]

	if (userId === undefined || !isUserId(userId)) {
		throw new CloudFilesError("invalidArgument", "local")
	}

	return userId
}

function code(error: unknown): string {
	return error instanceof CloudFilesError ? error.code : errorCode(error)
}

// Filen in File Explorer: the FileProviderAddon over the Cloud Files helper (one sync root, one user at a time). The
// helper starts on the first call only, and stops again once no root is registered. The session it is pushed stays in
// memory for a restart's replay and is never logged.
export function createCloudFilesAddon(deps: CloudFilesAddonDeps): CloudFilesAddon {
	const serial = serialQueue()
	const { info, warn } = deps.log
	// The user whose root a register in this run succeeded for, until it is removed.
	let registered: string | null = null
	// The last session pushed in this run.
	let lastAuth: { userId: string; json: string } | null = null
	let pendingCount: number | null = null
	// Whether File Explorer's entries for the registered root were written, as the helper last said; null before it said,
	// which it does only once it serves the root.
	let branded: boolean | null = null
	let lastStatus = ""
	// The kept reports told in this run, by id: the helper reports one again when it was killed before main's next
	// request, not knowing whether its reply was read.
	const told = new Set<string>()
	// Other users' roots the sweep or a register could not unregister, with why the last try failed.
	const unsettled = new Map<string, unknown>()
	// The roots the helper holds, by user, as it last said.
	const held = new Set<string>()
	// The user whose root the helper serves, as its last listing said. It may be neither registered in this run nor held:
	// an unregister serves a root to fetch what it needs, and serves on once it is refused.
	let served: string | null = null
	// What the next notice tells, and when the last one went.
	let notice: CloudFilesNotice = { conflicts: 0, kept: 0 }
	let noticeTimer: NodeJS.Timeout | undefined
	let noticedAt: number | null = null

	function noticed(kind: keyof CloudFilesNotice, count: number): void {
		if (count === 0) {
			return
		}

		notice[kind] += count

		if (noticeTimer !== undefined) {
			return
		}

		const now = deps.helper.now()
		const delay = Math.max(NOTICE_BATCH_MS, noticedAt === null ? 0 : noticedAt + NOTICE_GAP_MS - now)

		noticeTimer = setTimeout(() => {
			const told = notice

			noticeTimer = undefined
			notice = { conflicts: 0, kept: 0 }
			noticedAt = deps.helper.now()
			deps.onNoticed(told)
		}, delay)
	}

	function onEvent(event: CloudFilesEvent): void {
		switch (event.t) {
			case "status": {
				const status = `${event.state}${event.watching ? ", watching" : ""}`

				// A status names the root it is about; idle says nothing of a root held but not registered in this run.
				if (event.userId !== null && event.state !== "idle" && event.state !== "stopping") {
					noteHeld(event.userId, event.state === "held")
				}

				if (status !== lastStatus) {
					lastStatus = status
					info(`cloud-files: ${status}`)
				}

				return
			}
			case "pendingUploads":
				pendingCount = event.count

				return
			case "authRevoked":
				// The vault and the native host stay the session's authority; the next push replaces it.
				warn("cloud-files: the served session stopped being accepted")

				return
			// Names and paths are the user's drive: the log has kinds, reasons and counts only.
			case "conflict":
				info(`cloud-files: conflict ${event.kind}, both kept`)
				noticed("conflicts", 1)

				return
			case "skippedNames": {
				const more = event.dropped ?? 0

				info(`cloud-files: not synced: ${countsOf(event.entries.map(entry => entry.reason))}${more > 0 ? ` and ${more} more` : ""}`)

				return
			}
			case "activity": {
				const summary = countsOf(event.entries.map(entry => entry.kind))

				info(`cloud-files: ${summary}${event.dropped !== undefined ? `, ${event.dropped} more` : ""}`)
				noticed("kept", event.entries.filter(entry => entry.kind === "keptLocal" || entry.kind === "dirKept").length)

				return
			}
			case "protocolError":
				warn(`cloud-files: the helper could not read a line (${event.code})`)

				return
			case "unregisterAll":
				return
		}
	}

	function noteHeld(userId: string, isHeld: boolean): void {
		if (isHeld) {
			held.add(userId)
		} else {
			held.delete(userId)
		}
	}

	function noLongerServed(userId: string): void {
		if (served === userId) {
			served = null
		}
	}

	function registerRequest(userId: string): HelperRequest<"register"> {
		const { displayName, icon } = deps.branding
		const explorerCommands = deps.explorerCommands?.() ?? null

		return {
			t: "register",
			root: deps.root,
			userId,
			dataDir: deps.dataDir(userId),
			displayName,
			...(icon !== null ? { iconPath: icon.path, iconIndex: icon.index } : {}),
			...(explorerCommands !== null ? { explorerCommands } : {})
		}
	}

	// A register or setAuth reply's `branded`, which only a reply that started serving the root carries.
	function noteBranded(value: boolean | undefined): void {
		if (value === undefined) {
			return
		}

		branded = value

		if (!value) {
			warn("cloud-files: File Explorer's entries for the root were not written; it shows without status icons")
		}
	}

	// A helper started again after another went away serves the registered root again: a sealed session resumes, else
	// the last session pushed goes again. A register that fails rejects, so the helper tries the replay again before its
	// next request; a session that is not taken waits for the next one pushed.
	async function replay(call: HelperCall): Promise<void> {
		// What the helper that went away counted.
		pendingCount = null

		const userId = registered

		if (userId === null) {
			return
		}

		branded = null

		const value = await call(registerRequest(userId))

		info(`cloud-files: registered again (${value.state}${value.resumed ? ", resumed" : ""})`)
		noteHeld(userId, value.state === "held")
		noteBranded(value.branded)
		keptEarlier(value.keptEarlier)

		// Held: only the user's own sign-in lifts the hold, never a session this run pushed before it.
		if ((value.state === "serving" && value.resumed) || value.state === "held") {
			return
		}

		if (lastAuth?.userId === userId) {
			try {
				noteBranded((await call({ t: "setAuth", userId, json: lastAuth.json })).branded)
				info("cloud-files: session pushed again")
			} catch (error) {
				warn(`cloud-files: session not pushed again: ${code(error)}`)
			}
		}
	}

	const helper: CloudFilesHelper = createCloudFilesHelper({
		...deps.helper,
		keepAlive: () => registered !== null || held.size > 0,
		replay,
		onEvent
	})

	function tell(id: string | undefined, count: number, keptIn: string | null): void {
		if (count === 0) {
			return
		}

		if (id !== undefined) {
			if (told.has(id)) {
				return
			}

			told.add(id)
		}

		// Nowhere the helper knows of (moved or deleted since): told all the same, pointing beside the root, where an
		// unregister moves what it keeps.
		const shown = keptIn ?? path.win32.dirname(deps.root)

		info(`cloud-files: kept ${count} items in ${keptIn ?? `a place not known, beside ${deps.root}`}`)
		deps.onKept({ count, path: shown })
	}

	// What earlier unregisters kept that the helper could not report before it went away.
	function keptEarlier(earlier: CloudFilesKeptEarlier[] | undefined): void {
		for (const entry of earlier ?? []) {
			tell(entry.id, entry.keptCount, entry.keptIn)
		}
	}

	// What the roots listed kept and the helper could not report otherwise (a register it refuses carries none), and
	// which of them it holds and serves: a listing names every root, so it replaces what was known.
	function listed(roots: CloudFilesRootEntry[]): void {
		held.clear()
		served = roots.find(entry => entry.serving)?.userId ?? null

		for (const entry of roots) {
			keptEarlier(entry.keptEarlier)

			if (entry.held === true) {
				held.add(entry.userId)
			}
		}
	}

	function kept(report: CloudFilesUnregisterReport): void {
		tell(report.keptId, report.keptCount, report.keptIn)
		keptEarlier(report.keptEarlier)
	}

	// Which roots the helper holds after an unregister with `hold` failed: a refusal it answered left the root held, but
	// for one that failed before (io, the index not written), and a helper that went away may or may not have held it.
	async function heldAfter(userId: string, error: unknown): Promise<void> {
		if (error instanceof CloudFilesError && error.kind === "reply" && error.code !== "io") {
			held.add(userId)

			return
		}

		try {
			listed((await helper.call({ t: "listRoots" })).roots)
		} catch (listError) {
			warn(`cloud-files: the held roots not listed: ${code(listError)}`)
		}
	}

	// With `hold`, a failure leaves the root held. A helper that predates hold refuses the field (invalidMessage, nothing
	// changed): the unregister goes again without it, as that helper unregistered before.
	async function unregister(userId: string, hold: boolean): Promise<CloudFilesUnregisterReport> {
		let holding = hold
		let report: CloudFilesUnregisterReport

		try {
			try {
				report = await helper.call({ t: "unregister", userId, deleteHydrated: true, ...(hold ? { hold } : {}) })
			} catch (error) {
				if (!(hold && error instanceof CloudFilesError && error.kind === "reply" && error.code === "invalidMessage")) {
					throw error
				}

				warn("cloud-files: the helper predates holding a root; unregistering without")
				holding = false
				report = await helper.call({ t: "unregister", userId, deleteHydrated: true })
			}
		} catch (error) {
			if (holding) {
				await heldAfter(userId, error)
			}

			throw error
		}

		unsettled.delete(userId)
		held.delete(userId)
		noLongerServed(userId)

		info(
			`cloud-files: unregistered ${userId}: ${report.unregistered ? "done" : "nothing registered"}, ${report.deletedHydrated} downloaded files deleted${report.dataDeleted ? "" : ", data left"}${report.keyDeleted ? "" : ", key left"}`
		)
		kept(report)

		return report
	}

	// Deletes the data directories the helper's index does not name (what a sign-out it never finished left), but
	// `keep`'s; false when one could not be deleted.
	async function removeUnknownDataDirs(listed: ReadonlySet<string>, keep: string | null): Promise<boolean> {
		let removed = true

		for (const name of await deps.fs.listDirs(deps.base)) {
			if (/^\d+$/.test(name) && !listed.has(name) && name !== keep) {
				try {
					await deps.fs.removeDir(path.win32.join(deps.base, name))
					info(`cloud-files: removed leftover data of ${name}`)
				} catch (error) {
					removed = false
					warn(`cloud-files: leftover data not removed: ${errorCode(error)}`)
				}
			}
		}

		return removed
	}

	// Stops a helper nothing needs any more: no root registered in this run, and none held or served, which uploads while
	// it runs.
	async function idleWhenUnused(): Promise<void> {
		if (registered === null && held.size === 0 && served === null && helper.running()) {
			await helper.idle()
		}
	}

	// `operation` in the queue, then stops a helper it left with nothing to do. Not after one that went away, was killed
	// for not answering in time or answered `internal` (a request that panicked, after which it stops by itself): its exit
	// is to count as a crash.
	function serialThenIdle<T>(operation: () => Promise<T>): Promise<T> {
		return serial(async () => {
			let value: T

			try {
				value = await operation()
			} catch (error) {
				if (error instanceof CloudFilesError && error.kind === "reply" && error.code !== "internal") {
					await idleWhenUnused()
				}

				throw error
			}

			await idleWhenUnused()

			return value
		})
	}

	return {
		teardownOrder: "removeDomainFirst",
		addDomain: ({ identifier }) =>
			serialThenIdle(async () => {
				const userId = userOf(identifier)

				if (await deps.rootConflict(userId)) {
					throw new CloudFilesError("rootOverlap", "local")
				}

				// Another user's root the index still names: a register would be refused while it stays. Held, should it
				// stay: never served to this user's programs.
				const { roots } = await helper.call({ t: "listRoots" })

				listed(roots)

				for (const entry of roots) {
					if (entry.userId !== userId) {
						await unregister(entry.userId, true).catch((error: unknown) => {
							unsettled.set(entry.userId, error)
							warn(`cloud-files: another user's root not unregistered: ${code(error)}`)
						})
					}
				}

				await removeUnknownDataDirs(new Set(roots.map(entry => entry.userId)), userId)

				branded = null

				const value = await helper.call(registerRequest(userId))

				registered = userId
				unsettled.delete(userId)

				if (lastAuth !== null && lastAuth.userId !== userId) {
					lastAuth = null
				}

				info(`cloud-files: registered (${value.state}${value.resumed ? ", resumed" : ""})`)
				noteHeld(userId, value.state === "held")
				noteBranded(value.branded)
				keptEarlier(value.keptEarlier)
			}),
		removeDomain: ({ identifier, hold }) =>
			serial(async () => {
				const userId = userOf(identifier)

				await unregister(userId, hold === true)

				if (registered === userId) {
					registered = null
					pendingCount = null
					branded = null
				}

				if (lastAuth?.userId === userId) {
					lastAuth = null
				}
			}),
		listDomains: () =>
			serialThenIdle(async (): Promise<FileProviderDomain[]> => {
				const { roots } = await helper.call({ t: "listRoots" })

				listed(roots)

				// Windows has no switch of its own for a root: a registered one is on.
				return roots
					.filter(entry => entry.registered)
					.map(entry => ({
						identifier: domainIdentifier(entry.userId),
						displayName: entry.root,
						userEnabled: true,
						// Not one only a refused unregister serves: the next helper would not get it back.
						...(entry.serving && entry.held !== true && entry.userId === registered ? { serving: true } : {})
					}))
			}),
		pushAuth: ({ identifier, json }) =>
			serial(async () => {
				const userId = userOf(identifier)
				lastAuth = { userId, json }

				const value = await helper.call({ t: "setAuth", userId, json })

				// The user signed in again: a hold of the root is lifted.
				held.delete(userId)
				info(`cloud-files: session pushed${value.adopted ? " to the served root" : ""}`)
				noteBranded(value.branded)
			}),
		clearAuth: ({ identifier }) =>
			serial(async () => {
				const userId = userOf(identifier)

				if (lastAuth?.userId === userId) {
					lastAuth = null
				}

				const value = await helper.call({ t: "clearAuth", userId })

				noLongerServed(userId)
				info(`cloud-files: session ${value.cleared ? "cleared" : "was not there"}`)
				await idleWhenUnused()
			}),
		// A helper that is not running uploads nothing, whatever it counted last.
		heldPendingUploads: () => (helper.running() ? (pendingCount ?? 0) : 0),
		pendingUploads: async () => {
			// A root registered in this run is asked about even while its helper is away (it starts again), as it may hold
			// what is not uploaded yet.
			if (!helper.running() && registered === null) {
				return 0
			}

			// Always asked: the events count only what the helper was told of, and Windows tells it nothing of an edit its
			// editor still holds open, which only the walk getState runs first finds.
			let timer: NodeJS.Timeout | undefined
			const asked = helper.call({ t: "getState" }).then(
				// No root registered holds nothing; a root the helper does not serve, or not yet looked at whole, may.
				state => (state.state === "idle" ? 0 : state.pendingUploads),
				() => null
			)
			const count = await Promise.race([
				asked,
				new Promise<null>(resolve => {
					timer = setTimeout(() => {
						resolve(null)
					}, PENDING_UPLOADS_WAIT_MS)
				})
			])

			clearTimeout(timer)

			return count === null ? null : Math.max(count, pendingCount ?? 0)
		},
		sweep: keepUser =>
			serial(async () => {
				const index = path.win32.join(deps.stateDir, "roots.json")
				const before = await deps.fs.mtimeMs(index)

				if (before === null) {
					return
				}

				const marker = await deps.swept.read().catch(() => null)

				if (marker?.toString("utf8") === String(before)) {
					return
				}

				let left = false

				try {
					const { roots } = await helper.call({ t: "listRoots" })
					const names = new Set(roots.map(entry => entry.userId))

					listed(roots)

					for (const entry of roots) {
						// Nor the root a register in this run holds, should one have come first.
						if (entry.userId === keepUser || entry.userId === registered) {
							continue
						}

						// Held, should it stay: what was left of a sign-out is never served to other programs.
						try {
							const report = await unregister(entry.userId, true)

							left ||= !report.unregistered || !report.dataDeleted || !report.keyDeleted
						} catch (error) {
							left = true
							unsettled.set(entry.userId, error)
							warn(`cloud-files: leftover root not unregistered: ${code(error)}`)
						}
					}

					if (!(await removeUnknownDataDirs(names, keepUser))) {
						left = true
					}
				} finally {
					await idleWhenUnused()
				}

				const after = await deps.fs.mtimeMs(index)

				if (!left && after !== null) {
					await deps.swept.write(Buffer.from(String(after))).catch((error: unknown) => {
						warn(`cloud-files: sweep not recorded: ${errorCode(error)}`)
					})
				}
			}),
		registered: () => registered,
		unbranded: () => branded === false,
		unsettledRoots: () => [...unsettled].map(([userId, error]) => ({ userId, error })),
		heldRoots: () => [...held],
		abandon: userId =>
			serial(async () => {
				const { roots } = await helper.call({ t: "listRoots" })

				listed(roots)

				if (!roots.some(entry => entry.userId === userId && entry.held === true)) {
					await idleWhenUnused()

					throw new CloudFilesError("notHeld", "local")
				}

				let report: CloudFilesAbandonedReport

				try {
					report = await helper.call({ t: "abandon", userId, deleteHydrated: true })
				} catch (error) {
					if (error instanceof CloudFilesError && error.kind === "reply" && error.code === "unknownMessage") {
						warn("cloud-files: the helper predates abandon")

						throw new CloudFilesError("helperOutdated", "local")
					}

					// A file written to while the abandon saved what it had: nothing went, and it may be tried again.
					if (error instanceof CloudFilesError && error.kind === "reply" && error.code === "unsyncedChanges") {
						warn("cloud-files: a file changed while the abandon saved it")

						throw new CloudFilesError("changedWhileSaved", "local")
					}

					throw error
				}

				held.delete(userId)
				unsettled.delete(userId)
				noLongerServed(userId)

				if (registered === userId) {
					registered = null
					pendingCount = null
					branded = null
				}

				if (lastAuth?.userId === userId) {
					lastAuth = null
				}

				info(
					`cloud-files: abandoned ${userId}: ${report.unregistered ? "done" : "nothing registered"}, ${report.abandoned?.incompleteCount ?? 0} saved incomplete, ${report.abandoned?.dropped ?? 0} not on disk dropped`
				)
				kept(report)
				await idleWhenUnused()

				return report
			}),
		active: () => helper.running(),
		stop: () => helper.stop(),
		retry: () => {
			helper.retry()
		},
		networkChanged: () => {
			helper.networkChanged()
		},
		maxConcurrentFilesChanged: () => {
			helper.maxConcurrentFilesChanged()
		},
		// Not behind the addon's queue, so a click waits on none of the addon's own steps. The helper still answers its
		// requests one at a time, in the order sent: an identify waits for a register or an unregister sent before it.
		identify: target =>
			registered === null
				? Promise.reject(new CloudFilesError("notRegistered", "local"))
				: helper.call({ t: "identify", path: target })
	}
}
