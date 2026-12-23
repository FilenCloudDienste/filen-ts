import path from "node:path"
import type {
	DesktopFileProviderAbandoned,
	DesktopFileProviderErrorCode,
	DesktopFileProviderResult,
	DesktopFileProviderState
} from "@filen/shared/desktop"
import type { SessionRead } from "../../shared/channels.ts"
import { type AtomicFile, codedError, errorCode } from "../atomicFile.ts"
import { serialQueue } from "../../shared/serial.ts"
import { ADDON_ERROR_DOMAIN, type FileProviderAddon, type FileProviderDomain } from "./addon.ts"
import { domainIdentifier, type FileProviderAuth, fileProviderAuth, type FileProviderPlatform } from "./authFile.ts"
import { CloudFilesError, cloudFilesErrorCode } from "./cloudFiles/errors.ts"
import type { FileProviderStore } from "./store.ts"

// What the user is about to do that switches the domain off.
export type FileProviderOffAction = "turnOff" | "signOut" | "setPin"

export interface FileProviderDeps {
	// macOS 14 or later with the addon present; decided without loading it.
	supported(): boolean
	// Loads the addon on first use; throws when it cannot be loaded.
	addon(): FileProviderAddon | null
	vault: { get(): Promise<SessionRead> }
	store: FileProviderStore
	// Present while the extension may still hold a session it was told to forget but never confirmed.
	clearOwed: AtomicFile
	// The domain identifiers whose removal failed (a JSON array), tried again at launch and before a registration.
	removeOwed: AtomicFile
	// A PIN app lock is set (or one is set but unreadable).
	pinSet(): boolean
	// The app runs from a translocated copy or a disk image.
	translocated(): boolean
	// `~/Library/CloudStorage`, where Finder keeps each domain's directory; `list` names its directories ([] when absent).
	cloudStorage: { root: string; list(): Promise<string[]> }
	// macOS: a removed domain left files that were not uploaded yet at `path`, by the system's word.
	onKept?(path: string): void
	// macOS: `pending` items (null: not known, there may be some) have not finished syncing; true to go on with what
	// switches the domain off all the same.
	confirmOff?(action: FileProviderOffAction, pending: number | null): Promise<boolean>
	// macOS: false while the network is known to be gone, so new files may wait that the system never lists.
	networkOnline?(): boolean
	// "" on success, else the reason (Electron's shell.openPath).
	openPath(target: string): Promise<string>
	openSettings(): Promise<void>
	// Windows (Filen in File Explorer) only; absent on macOS, where none of what it enables happens.
	windows?: {
		// Starts the helper over that a crash loop or a refusal to start stopped; called before what the user asked for.
		startOver(): void
		// A switch-off the user did not ask for (a sign-out, an app lock, another user's session) was held back, as the
		// helper did not unregister the root (changed files not all on disk and nothing can fetch them now, offline; or a
		// timeout, a crash, an io or os error); the user is told it goes later.
		onSwitchOffHeld(): void
		// The users whose root the helper holds: listed in File Explorer, its files not on disk refused to every program,
		// its changes still uploaded with the session it had (see FileProviderAddon.removeDomain's `hold`).
		heldRoots(): readonly string[]
		// Removes the root of `userId` the helper holds anyway (its listing decides whether it does), keeping what is on
		// disk; rejects with the helper's refusal, or notHeld when it holds none of theirs.
		abandon(userId: string): Promise<DesktopFileProviderAbandoned>
		// The helper serves the root but could not write File Explorer's entries for it.
		unbranded(): boolean
		// The users whose root the helper still holds after the launch's sweep or a register could not unregister it, each
		// with why the last try failed.
		unsettledRoots(): readonly { userId: string; error: unknown }[]
		// The Filen directory to open in File Explorer, which reveal opens instead of Finder's; null while it is not there.
		revealDirectory(): Promise<string | null>
		// The helper's executable is not there (a damaged install): told on the page, and enabling is refused.
		helperMissing(): boolean
	}
	log: { info(message: string): void; warn(message: string): void }
}

// macOS: how long the system may take to list the domain and its pending items before the user is asked without a count.
// Longer than the addon's own limit for the items, which the domain listing has none of.
export const PENDING_ITEMS_TIMEOUT_MS = 6_000

// Windows: how long a held switch-off, or another user's root the launch's sweep or a register could not unregister,
// waits before it is first tried again, while the app runs; each try that fails doubles the wait, up to
// HELD_SWITCH_OFF_RETRY_MAX_MS. The next launch's sweep also tries it.
export const HELD_SWITCH_OFF_RETRY_MS = 5 * 60_000
export const HELD_SWITCH_OFF_RETRY_MAX_MS = 60 * 60_000

// Windows: the wait before try `tries` (0 for the first) of a held switch-off.
export function heldRetryDelay(tries: number): number {
	return Math.min(HELD_SWITCH_OFF_RETRY_MS * 2 ** Math.min(tries, 16), HELD_SWITCH_OFF_RETRY_MAX_MS)
}

type Result<T> = DesktopFileProviderResult<T>

// Windows: a held switch-off. `clearSession`: its session goes before it is tried again (`cleared` once the helper
// confirmed it), as a try failed for another reason than changed files only that session can still fetch, which every
// failed try decides again; `asked`: the user switched it off, still signed in, so it is tried without holding the root
// and its session stays.
interface Hold {
	timer: NodeJS.Timeout
	tries: number
	clearSession: boolean
	cleared: boolean
	asked: boolean
}

export interface FileProviderService {
	state(): Promise<DesktopFileProviderState>
	enable(): Promise<Result<DesktopFileProviderState>>
	disable(): Promise<Result<DesktopFileProviderState>>
	reveal(): Promise<Result<null>>
	openSettings(): Promise<void>
	// Asks before a sign-out or a first PIN switches it off while items have not finished syncing; true to go on, also
	// when nothing is pending or it is off. `disable` asks by itself.
	confirmOff(action: FileProviderOffAction): Promise<boolean>
	// Once after startup: a user who has it on gets the domain and the session again.
	launch(): Promise<void>
	// The vault holds a new session (a sign-in, a changed password): pushed while switched on.
	sessionChanged(blob: string): Promise<void>
	// A sign-out (asked for, a lock reset, a revoked session); null when the user is not known.
	signedOut(userId: string | null): Promise<void>
	// A PIN was set: the extension goes off.
	pinChanged(): Promise<void>
	// Windows, on the user's explicit request only: the signed-in user's root the helper holds goes anyway. Refused
	// elsewhere.
	abandon(): Promise<Result<DesktopFileProviderAbandoned>>
}

// The addon's NSError domain and code, else the usual code.
function describe(error: unknown): string {
	if (error instanceof Error && "domain" in error && "code" in error) {
		return `${String(error.domain)} ${String(error.code)}`
	}

	return errorCode(error)
}

const FILE_PROVIDER_ERROR_DOMAIN = "NSFileProviderErrorDomain"

function isSystemError(error: unknown): boolean {
	return error instanceof Error && "domain" in error && error.domain === FILE_PROVIDER_ERROR_DOMAIN
}

// NSFileProviderError.h: providerNotFound, providerTranslocated, domainDisabled, providerDomainNotFound and
// applicationExtensionNotFound.
const PROVIDER_NOT_FOUND = -2001
const PROVIDER_TRANSLOCATED = -2002
const DOMAIN_DISABLED = -2011
const DOMAIN_NOT_FOUND = -2013
const EXTENSION_NOT_FOUND = -2014
// The addon's XPC call unanswered in time.
const ADDON_TIMEOUT = 4
// The addon found no manager for the domain: it is gone.
const ADDON_NO_MANAGER = 2

function isGoneDomain(error: unknown): boolean {
	return (
		error instanceof Error &&
		"domain" in error &&
		"code" in error &&
		error.domain === ADDON_ERROR_DOMAIN &&
		error.code === ADDON_NO_MANAGER
	)
}

const UNSERVED: ReadonlySet<unknown> = new Set([
	PROVIDER_NOT_FOUND,
	PROVIDER_TRANSLOCATED,
	DOMAIN_DISABLED,
	DOMAIN_NOT_FOUND,
	EXTENSION_NOT_FOUND
])

// macOS serves no such domain: never registered, gone, or switched off in System Settings. Nothing in it can sync.
function isUnservedDomain(error: unknown): boolean {
	return isGoneDomain(error) || (isSystemError(error) && error instanceof Error && "code" in error && UNSERVED.has(error.code))
}

// The owed removals as written; anything unreadable as none, so the marker cannot stick.
function owedIdentifiers(raw: Buffer | null): string[] {
	if (raw === null) {
		return []
	}

	try {
		const parsed: unknown = JSON.parse(raw.toString("utf8"))

		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []
	} catch {
		return []
	}
}

const REFUSALS: ReadonlyMap<string, DesktopFileProviderErrorCode> = new Map([
	["file provider unsupported", "unsupported"],
	["app lock set", "appLocked"],
	["no session", "noSession"],
	["translocated", "translocated"],
	["elevated", "elevated"],
	["not found", "notFound"]
])

// What a failure means to the user: main's own refusals by their code, the system's by its NSError, the Windows helper's
// by its code.
export function fileProviderErrorCode(error: unknown): DesktopFileProviderErrorCode {
	if (error instanceof CloudFilesError) {
		return cloudFilesErrorCode(error)
	}

	if (error instanceof Error && "domain" in error && "code" in error) {
		if (error.domain === FILE_PROVIDER_ERROR_DOMAIN) {
			switch (error.code) {
				case PROVIDER_TRANSLOCATED:
					return "translocated"
				case PROVIDER_NOT_FOUND:
				case EXTENSION_NOT_FOUND:
					return "extensionMissing"
			}
		} else if (error.domain === ADDON_ERROR_DOMAIN && error.code === ADDON_TIMEOUT) {
			return "timeout"
		}

		return "unknown"
	}

	return REFUSALS.get(errorCode(error)) ?? "unknown"
}

// Finder names a domain's directory "<app>-<display name>": the release build's name first, then any Filen build's (a
// development one). Names compare in NFC, as the file system may hand them back decomposed.
export function fileProviderDirectory(entries: readonly string[], displayName: string): string | null {
	const suffix = `-${displayName}`.normalize("NFC")
	const exact = `Filen${suffix}`
	let fallback: string | null = null

	for (const entry of entries) {
		const name = entry.normalize("NFC")

		if (name === exact) {
			return entry
		}

		if (fallback === null && name.startsWith("Filen") && name.endsWith(suffix)) {
			fallback = entry
		}
	}

	return fallback
}

// The app runs from where macOS refuses a File Provider: a translocated copy (a quarantined app opened from Downloads)
// or a mounted disk image. Development runs are never refused.
export function runsTranslocated(options: { packaged: boolean; inApplications: boolean; appPath: string }): boolean {
	return (
		options.packaged &&
		!options.inApplications &&
		(options.appPath.includes("/AppTranslocation/") || options.appPath.startsWith("/Volumes/"))
	)
}

// Every operation runs one at a time. The addon loads only when a user has the extension on, or to switch it off. The
// session goes over XPC only, never into the app group; an unreadable vault is never acted on. Leaving it off fails
// closed: the domain is removed even when the extension did not confirm forgetting the session, and the next
// registration tells it again.
export function createFileProviderService(deps: FileProviderDeps): FileProviderService {
	const serial = serialQueue()
	const { info, warn } = deps.log
	// Whose file provider the session goes to: Windows sets `windows`. Linux has none: the service runs unsupported there and
	// sends no session.
	const platform: FileProviderPlatform = deps.windows !== undefined ? "win32" : "darwin"
	// The user whose domain this run registered.
	let registered: string | null = null
	// macOS refused the domain as translocated; that holds for the rest of the run.
	let translocatedSeen = false
	// Windows: the helper refused to run as the app runs elevated; that holds for the rest of the run.
	let elevatedSeen = false
	// Windows: the user of the last session seen in the vault, for a sign-out whose user main does not know.
	let lastUser: string | null = null
	// Windows: the held switch-offs waiting to be tried again, by user, with the roots the launch's sweep or a register could
	// not unregister.
	const held = new Map<string, Hold>()
	// Windows: a held switch-off is being tried again; the page's state reads are answered from `lastState` meanwhile, as
	// the try may wait on the helper for minutes.
	let retrying = false
	let lastState: DesktopFileProviderState | null = null
	// Windows: the vault's user as the last state read found them, whose held root `lastState`'s `rootHeld` tells of.
	let lastStateUser: string | null = null
	// The user the last sign-in, session push or launch found in the vault, null since a sign-out: a session pushed for
	// another user is a sign-in.
	let sessionUser: string | null = null
	// Windows: why the switched-on user's root is not served, as the last register or listing in this run failed; null
	// once a register went, a listing finds the root served (the addon registers it again on a restarted helper by itself)
	// or it was switched off.
	let lastFailure: DesktopFileProviderErrorCode | null = null

	function addon(): FileProviderAddon {
		const loaded = deps.addon()

		if (loaded === null) {
			throw codedError("file provider unsupported")
		}

		return loaded
	}

	async function presentAuth(): Promise<FileProviderAuth | null> {
		const read = await deps.vault.get()
		const auth = read.status === "present" ? fileProviderAuth(read.blob, platform) : null

		if (auth !== null && deps.windows !== undefined) {
			lastUser = auth.userId
		}

		return auth
	}

	// The user's directory to open: Finder's under `~/Library/CloudStorage`, or on Windows the Filen directory.
	async function revealDirectory(auth: FileProviderAuth): Promise<string | null> {
		if (deps.windows !== undefined) {
			return deps.windows.revealDirectory()
		}

		const directory = fileProviderDirectory(await deps.cloudStorage.list(), auth.displayName)

		// A macOS path, so posix on whichever host runs it.
		return directory === null ? null : path.posix.join(deps.cloudStorage.root, directory)
	}

	// Windows: the state's `elevated`, present once the helper refused an elevated run.
	function elevation(): { elevated?: true } {
		return elevatedSeen ? { elevated: true } : {}
	}

	// Windows: the helper refused to run as the app runs elevated, which holds for the rest of the run.
	function noteElevated(error: unknown): void {
		if (fileProviderErrorCode(error) === "elevated") {
			elevatedSeen = true
		}
	}

	// Windows: what the user asked for starts the helper over that a crash loop or a refusal stopped.
	function startOver(): void {
		deps.windows?.startOver()
	}

	// Windows: the state's `held`, present while a switch-off or another user's root waits to be tried again, or while the
	// helper holds a root (whatever this run remembers of it); `rootHeld` too while the root it holds is `userId`'s, the
	// vault's user.
	function holding(userId: string | null): { held?: true; rootHeld?: true } {
		const heldRoots = deps.windows?.heldRoots() ?? []
		const rootHeld = userId !== null && heldRoots.includes(userId)

		return held.size > 0 || heldRoots.length > 0 ? { held: true, ...(rootHeld ? { rootHeld: true } : {}) } : {}
	}

	// Windows: the state's `failure`: a missing helper always, else while switched on the last register's or listing's,
	// but an elevated run's, which `elevated` tells.
	function failureOf(enabled: boolean): { failure?: DesktopFileProviderErrorCode } {
		if (deps.windows === undefined) {
			return {}
		}

		if (deps.windows.helperMissing()) {
			return { failure: "extensionMissing" }
		}

		return enabled && lastFailure !== null && lastFailure !== "elevated" ? { failure: lastFailure } : {}
	}

	// Windows: a register or a listing failed, which the state tells until the root is served.
	function noteFailure(error: unknown): void {
		if (deps.windows !== undefined) {
			lastFailure = fileProviderErrorCode(error)
		}
	}

	// The user's domain is wanted again, or went: a held switch-off of it is not tried again.
	function release(userId: string): void {
		clearTimeout(held.get(userId)?.timer)
		held.delete(userId)
	}

	// Windows: the held root of `userId` stops serving: its session goes, which the helper's unregister then does without.
	// Never for a root held for changed files only that session can still fetch. False when it did not go (the next try
	// asks again).
	async function clearHeldSession(userId: string): Promise<boolean> {
		try {
			await addon().clearAuth({ identifier: domainIdentifier(userId) })
			info("file provider: held root's session cleared")

			return true
		} catch (error) {
			warn(`file provider: held root's session not cleared (${describe(error)})`)

			return false
		}
	}

	// Windows: the helper holds the root of `userId`, who signs in (again): it never left File Explorer, so the switch goes
	// on again, and the register's session lifts the hold. Only for a sign-in, never for a user who stayed signed in (a
	// new session of theirs, a launch), whose switch may be off as they asked; not under an app lock, which keeps it off.
	async function wantHeldRoot(userId: string): Promise<void> {
		if (deps.windows?.heldRoots().includes(userId) === true && !deps.pinSet()) {
			await deps.store.setEnabled(userId, true)
			info("file provider: the held root's user signed in; on again")
		}
	}

	// Windows: once another user's root went, the vault's user who has it on and whose register it held back (an account
	// change while it was held, the helper refusing a register while it stayed) registers.
	async function registerHeldBack(): Promise<void> {
		if (registered !== null || deps.pinSet()) {
			return
		}

		const auth = await presentAuth()

		if (auth !== null && (await deps.store.enabled(auth.userId))) {
			await register(auth)
		}
	}

	// Tries the held switch-off of `userId` again after heldRetryDelay(tries), until it goes or is released. A try never
	// starts the helper over that a crash loop stopped (only what the user asks for does), and waits while the helper is
	// missing.
	function retryLater(userId: string, hold: Omit<Hold, "timer">): void {
		release(userId)

		const entry: Hold = {
			...hold,
			timer: setTimeout(() => {
				void background("held switch-off", async () => {
					// Released or armed again since it fired (the user's register, an enable): not this try's any more. A
					// held root of this run stays `registered` (teardown), so that says nothing here.
					if (held.get(userId) !== entry) {
						return
					}

					const next = { ...hold, tries: hold.tries + 1 }

					if (deps.windows?.helperMissing() === true) {
						retryLater(userId, next)

						return
					}

					retrying = true

					try {
						if (next.clearSession && !next.cleared) {
							next.cleared = await clearHeldSession(userId)

							if (!next.cleared) {
								retryLater(userId, next)

								return
							}
						}

						held.delete(userId)

						try {
							await teardown(userId, !next.asked)
						} catch (error) {
							// Held again (the teardown logged why); its session goes at once should this try have failed for
							// another reason than changed files only it can fetch.
							if (!next.asked && !next.clearSession && fileProviderErrorCode(error) !== "unsyncedChanges") {
								next.clearSession = true
								next.cleared = await clearHeldSession(userId)
							}

							retryLater(userId, next)

							return
						}
					} finally {
						retrying = false
					}

					info("file provider: held switch-off done")
					await registerHeldBack()
				})
			}, heldRetryDelay(hold.tries))
		}

		// Quitting never waits for it: the next launch's sweep tries it.
		entry.timer.unref()
		held.set(userId, entry)
	}

	// Windows: another user's root the launch's sweep or a register could not unregister is tried again later, as a held
	// switch-off is; never the root this run registered, nor `keep`'s, whose register is under way. As for a sign-out, its
	// session stays only when changed files it could still fetch stopped the unregister, and goes at once otherwise.
	async function retryUnsettled(windows: NonNullable<FileProviderDeps["windows"]>, keep: string | null): Promise<void> {
		for (const { userId, error } of windows.unsettledRoots()) {
			if (userId !== registered && userId !== keep && !held.has(userId)) {
				const clearSession = fileProviderErrorCode(error) !== "unsyncedChanges"

				retryLater(userId, { tries: 0, asked: false, clearSession, cleared: clearSession && (await clearHeldSession(userId)) })
			}
		}
	}

	// Every removal of a domain goes through here, so what the system kept of it is always told.
	async function removeDomain(fp: FileProviderAddon, options: Parameters<FileProviderAddon["removeDomain"]>[0]): Promise<void> {
		const kept = await fp.removeDomain(options)

		if (typeof kept === "string") {
			deps.onKept?.(kept)
		}
	}

	async function countPending(fp: FileProviderAddon, identifier: string): Promise<number | null> {
		const domain = (await fp.listDomains()).find(entry => entry.identifier === identifier)

		if (domain?.userEnabled !== true) {
			return 0
		}

		const pending = (await fp.pendingItems?.({ identifier })) ?? null

		// The system lists no new file before its first upload, which waits while offline.
		return pending === 0 && deps.networkOnline?.() === false ? null : pending
	}

	// How many items of the signed-in user's domain have not finished syncing; null when that is not known, also as macOS
	// did not answer in time. None where macOS serves no domain of theirs, as waiting would change nothing (a removal
	// still tells what it kept). The addon loads only for a user who has it on.
	async function pendingItems(): Promise<number | null> {
		const userId = deps.supported() ? ((await presentAuth())?.userId ?? registered) : null

		if (userId === null || (registered !== userId && !(await deps.store.enabled(userId)))) {
			return 0
		}

		let timer: NodeJS.Timeout | undefined

		try {
			return await Promise.race([
				countPending(addon(), domainIdentifier(userId)),
				new Promise<null>(resolve => {
					timer = setTimeout(() => {
						warn("file provider: pending items not read in time")
						resolve(null)
					}, PENDING_ITEMS_TIMEOUT_MS)
				})
			])
		} catch (error) {
			if (isUnservedDomain(error)) {
				return 0
			}

			warn(`file provider: pending items not read: ${describe(error)}`)

			return null
		} finally {
			clearTimeout(timer)
		}
	}

	// Never inside `serial`: an open dialog would hold up the page's state reads and a revoked session's sign-out.
	async function confirmOff(action: FileProviderOffAction): Promise<boolean> {
		if (deps.confirmOff === undefined) {
			return true
		}

		const pending = await pendingItems()

		return pending === 0 || deps.confirmOff(action, pending)
	}

	async function writeOwedRemovals(identifiers: readonly string[]): Promise<void> {
		await (identifiers.length === 0 ? deps.removeOwed.remove() : deps.removeOwed.write(Buffer.from(JSON.stringify(identifiers))))
	}

	// A removal that failed is owed until it succeeds or the domain is gone. Never rejects.
	async function oweRemoval(identifier: string): Promise<void> {
		try {
			const owed = owedIdentifiers(await deps.removeOwed.read())

			if (!owed.includes(identifier)) {
				await writeOwedRemovals([...owed, identifier])
			}
		} catch (error) {
			warn(`file provider: owed domain removal not recorded: ${errorCode(error)}`)
		}
	}

	// The removals an earlier teardown could not finish: the session is cleared (best effort) and the domain removed.
	// The addon loads only when one is owed. Never rejects: what is still owed stays for the next try and is returned.
	async function settleOwedRemovals(): Promise<readonly string[]> {
		try {
			const raw = await deps.removeOwed.read()

			return raw === null ? [] : await removeOwedDomains(owedIdentifiers(raw))
		} catch (error) {
			warn(`file provider: owed domain removals not settled: ${describe(error)}`)

			return []
		}
	}

	// A domain registered again is wanted: a later retry would remove it in use. Never rejects.
	async function dropOwedRemoval(identifier: string): Promise<void> {
		try {
			await writeOwedRemovals(owedIdentifiers(await deps.removeOwed.read()).filter(owed => owed !== identifier))
		} catch (error) {
			warn(`file provider: owed domain removal not dropped: ${errorCode(error)}`)
		}
	}

	async function removeOwedDomains(owed: readonly string[]): Promise<readonly string[]> {
		if (owed.length === 0) {
			await deps.removeOwed.remove()

			return []
		}

		const fp = addon()
		const left: string[] = []
		let listed: Promise<readonly string[] | null> | null = null

		// Where the domain goes first (Windows), its session is cleared only once it went.
		const removeFirst = fp.teardownOrder === "removeDomainFirst"

		for (const identifier of owed) {
			if (!removeFirst) {
				await fp.clearAuth({ identifier }).catch(() => undefined)
			}

			try {
				await removeDomain(fp, { identifier })

				if (removeFirst) {
					await fp.clearAuth({ identifier }).catch(() => undefined)
				}

				info("file provider: owed domain removal done")
			} catch (error) {
				listed ??= fp.listDomains().then(
					domains => domains.map(domain => domain.identifier),
					() => null
				)

				const present = await listed

				if (isGoneDomain(error) || (present !== null && !present.includes(identifier))) {
					info("file provider: owed domain removal done (the domain is gone)")
				} else {
					warn(`file provider: owed domain removal failed: ${describe(error)}`)
					left.push(identifier)
				}
			}
		}

		await writeOwedRemovals(left)

		return left
	}

	async function register(auth: FileProviderAuth): Promise<void> {
		try {
			await registerOnce(auth)
		} catch (error) {
			noteFailure(error)

			throw error
		}

		lastFailure = null
	}

	async function registerOnce(auth: FileProviderAuth): Promise<void> {
		const stillOwed = await settleOwedRemovals()
		const fp = addon()
		const identifier = domainIdentifier(auth.userId)

		release(auth.userId)

		if (registered !== null && registered !== auth.userId) {
			if (deps.windows === undefined) {
				await teardown(registered)
			} else {
				await previousGone(deps.windows, registered)
			}
		}

		try {
			await fp.addDomain({ identifier, displayName: auth.displayName })
		} finally {
			if (deps.windows !== undefined) {
				await retryUnsettled(deps.windows, auth.userId)
			}
		}

		registered = auth.userId

		if (stillOwed.includes(identifier)) {
			await dropOwedRemoval(identifier)
		}

		if ((await deps.clearOwed.read()) !== null) {
			try {
				await fp.clearAuth({ identifier })
				await deps.clearOwed.remove()
				info("file provider: owed session clear done")
			} catch (error) {
				warn(`file provider: owed session clear failed: ${describe(error)}`)
			}
		}

		await fp.pushAuth({ identifier, json: auth.json })
		info("file provider: session pushed")
	}

	// The extension forgets the session; a failure is owed to the next registration.
	async function clearOrOwe(fp: FileProviderAddon, identifier: string): Promise<void> {
		try {
			await fp.clearAuth({ identifier })
			info("file provider: session cleared")
		} catch (error) {
			warn(`file provider: session clear failed (${describe(error)}); owed to the next registration`)
			await deps.clearOwed.write(Buffer.alloc(0)).catch((markError: unknown) => {
				warn(`file provider: owed clear not recorded: ${errorCode(markError)}`)
			})
		}
	}

	// The extension forgets the session, then the domain goes with its replicated files; those not uploaded yet stay on
	// disk and are told (removeDomain), as they exist nowhere else. Where the addon asks for it (Windows), the domain goes
	// first, while the session still serves it, and the session is cleared only once it went: a removal that failed (the
	// helper refused it as changed files are not all on disk and no session could fetch them, offline; or a timeout, a
	// crash, an io or os error) keeps the domain and the session, as a later try needs the session to fetch them, and a
	// root left registered without one could not be finished. There `hold` (a removal the user did not ask for) leaves
	// the root held when it fails; macOS never gets it.
	async function teardown(userId: string, hold = false): Promise<void> {
		const fp = addon()
		const identifier = domainIdentifier(userId)

		if (fp.teardownOrder === "removeDomainFirst") {
			// Another user's root left behind (unsettledRoots) was never this run's.
			const ours = registered === userId

			if (ours) {
				registered = null
			}

			try {
				await removeDomain(fp, hold ? { identifier, hold } : { identifier })
			} catch (error) {
				if (ours) {
					registered = userId
				}

				warn(`file provider: domain removal held (${describe(error)}); the domain and the session stay`)

				throw error
			}

			info("file provider: domain removed")
			await clearOrOwe(fp, identifier)

			return
		}

		await clearOrOwe(fp, identifier)

		if (registered === userId) {
			registered = null
		}

		try {
			await removeDomain(fp, { identifier })
		} catch (error) {
			await oweRemoval(identifier)

			throw error
		}

		info("file provider: domain removed")
	}

	// Off for the user whatever the teardown did; its failure is the caller's. On Windows `asked` is whether the user
	// asked for it (switchOffOrHold).
	async function switchOff(userId: string, asked = false): Promise<void> {
		if (deps.windows !== undefined) {
			await switchOffOrHold(deps.windows, userId, asked)

			return
		}

		try {
			await teardown(userId)
		} finally {
			await deps.store.setEnabled(userId, false)
		}
	}

	// Windows: off for the user, except a disable (`asked`) the helper refused as changed files are not all on disk,
	// which stays on, as nothing was removed, and is refused: the root stays served as before, as the user is still
	// signed in. Any other teardown that failed keeps the domain and is tried again later (held); a disable's failure is
	// the caller's, any other is told. One the user did not ask for (a sign-out, an app lock, another account's session)
	// writes off before the teardown starts, so one cut short (the app quit) never registers again on the next sign-in,
	// and is not started again while it is held. It asks the helper to hold the root should it stay: listed in File
	// Explorer, but no other program downloads its files. For changed files not all on disk, which only the session can
	// still fetch, the session stays in the helper, which keeps uploading the root's changes; for any other failure it
	// goes at once, and the root waits unserved.
	async function switchOffOrHold(windows: NonNullable<FileProviderDeps["windows"]>, userId: string, asked: boolean): Promise<void> {
		if (!asked) {
			await deps.store.setEnabled(userId, false).catch((error: unknown) => {
				warn(`file provider: switch not written off before the teardown: ${errorCode(error)}`)
			})

			// Held for a sign-out already; one held by a disable while signed in is tried again now, holding the root.
			if (held.get(userId)?.asked === false) {
				return
			}
		}

		try {
			await teardown(userId, !asked)
		} catch (error) {
			const unsynced = fileProviderErrorCode(error) === "unsyncedChanges"

			if (asked && unsynced) {
				throw error
			}

			const clearSession = !asked && !unsynced

			retryLater(userId, { tries: 0, asked, clearSession, cleared: clearSession && (await clearHeldSession(userId)) })
			await deps.store.setEnabled(userId, false)

			if (asked) {
				throw error
			}

			windows.onSwitchOffHeld()

			return
		}

		release(userId)
		lastFailure = null
		await deps.store.setEnabled(userId, false)
	}

	// Windows: another user's root goes before this user's registers. While it is held, the helper would refuse the
	// register (alreadyRegistered, rootInUse); it is refused here as the root in use, and the held one is tried again.
	async function previousGone(windows: NonNullable<FileProviderDeps["windows"]>, previous: string): Promise<void> {
		await switchOffOrHold(windows, previous, false)

		if (held.has(previous)) {
			throw new CloudFilesError("rootInUse", "local")
		}
	}

	async function currentState(): Promise<DesktopFileProviderState> {
		const supported = deps.supported()
		const auth = supported ? await presentAuth() : null
		const state = await readState(supported, auth)

		lastState = state
		lastStateUser = auth?.userId ?? null

		return state
	}

	async function readState(supported: boolean, auth: FileProviderAuth | null): Promise<DesktopFileProviderState> {
		const state: DesktopFileProviderState = {
			supported,
			enabled: false,
			lockBlocked: deps.pinSet(),
			userEnabled: null,
			translocated: supported && (translocatedSeen || deps.translocated()),
			...elevation(),
			...holding(auth?.userId ?? null),
			...failureOf(false)
		}

		if (!state.supported) {
			return state
		}

		if (auth === null || !(await deps.store.enabled(auth.userId))) {
			return state
		}

		const identifier = domainIdentifier(auth.userId)
		let domains: FileProviderDomain[]

		try {
			domains = await addon().listDomains()
		} catch (error) {
			if (!isSystemError(error) && !(error instanceof CloudFilesError)) {
				throw error
			}

			// macOS answers for no domain of this app (no extension, a translocated copy), or the Windows helper is not
			// there: on, but not registered.
			warn(`file provider: domains not listed: ${describe(error)}`)

			if (fileProviderErrorCode(error) === "translocated") {
				translocatedSeen = true
			}

			noteElevated(error)
			noteFailure(error)

			return {
				...state,
				enabled: true,
				translocated: state.translocated || translocatedSeen,
				...elevation(),
				...failureOf(true)
			}
		}

		const domain = domains.find(entry => entry.identifier === identifier)
		const userEnabled = domain?.userEnabled ?? null

		// Never for one only registered, which a refused register or session leaves unserved, nor for one no register in
		// this run succeeded for.
		if (domain?.serving === true) {
			lastFailure = null
		}

		// Windows: `unbranded`, present while the registered root shows without File Explorer's entries.
		return {
			...state,
			enabled: true,
			userEnabled,
			...(userEnabled === true && deps.windows?.unbranded() === true ? { unbranded: true } : {}),
			...failureOf(true)
		}
	}

	// A page's request: a failure is logged and answered as its code.
	function result<T>(what: string, operation: () => Promise<T>): Promise<Result<T>> {
		return serial(async (): Promise<Result<T>> => {
			try {
				return { ok: true, value: await operation() }
			} catch (error) {
				const code = fileProviderErrorCode(error)

				warn(`file provider: ${what} failed: ${describe(error)}`)

				return { ok: false, error: code === "unknown" ? { code, message: describe(error) } : { code } }
			}
		})
	}

	function background(what: string, operation: () => Promise<void>): Promise<void> {
		return serial(operation).catch((error: unknown) => {
			warn(`file provider: ${what} failed: ${describe(error)}`)
		})
	}

	return {
		// Windows: while a held switch-off is tried again, the last state read, which still says `held`, with what the helper
		// holds as the addon last heard it.
		state: () =>
			retrying && lastState !== null
				? Promise.resolve({ ...lastState, held: true, ...holding(lastStateUser) })
				: serial(currentState),
		enable: () =>
			result("enable", async () => {
				if (!deps.supported()) {
					throw codedError("file provider unsupported")
				}

				if (deps.pinSet()) {
					throw codedError("app lock set")
				}

				if (translocatedSeen || deps.translocated()) {
					throw codedError("translocated")
				}

				if (elevatedSeen) {
					throw codedError("elevated")
				}

				if (deps.windows?.helperMissing() === true) {
					throw new CloudFilesError("extensionMissing", "local")
				}

				const auth = await presentAuth()

				if (auth === null) {
					throw codedError("no session")
				}

				startOver()
				await deps.store.setEnabled(auth.userId, true)

				try {
					await register(auth)
				} catch (error) {
					// Nothing the next launch could retry: it stays off until the app runs from Applications.
					if (fileProviderErrorCode(error) === "translocated") {
						translocatedSeen = true
						await deps.store.setEnabled(auth.userId, false)
					}

					// An elevated run's stays on, for the next start that is not elevated.
					noteElevated(error)

					throw error
				}

				info("file provider: enabled")

				return currentState()
			}),
		disable: async () => {
			if (!(await confirmOff("turnOff"))) {
				return result("disable", currentState)
			}

			return result("disable", async () => {
				const user = (await presentAuth())?.userId ?? registered

				if (deps.supported() && user !== null) {
					startOver()
					await switchOff(user, true)
					info("file provider: disabled")
				}

				return currentState()
			})
		},
		reveal: () =>
			result("reveal", async () => {
				if (!deps.supported()) {
					throw codedError("file provider unsupported")
				}

				const auth = await presentAuth()

				if (auth === null) {
					throw codedError("no session")
				}

				const directory = (await deps.store.enabled(auth.userId)) ? await revealDirectory(auth) : null

				if (directory === null) {
					throw codedError("not found")
				}

				const failure = await deps.openPath(directory)

				if (failure !== "") {
					throw codedError("not found")
				}

				return null
			}),
		openSettings: async () => {
			if (deps.supported()) {
				await deps.openSettings()
			}
		},
		confirmOff,
		launch: () =>
			background("launch", async () => {
				if (!deps.supported()) {
					return
				}

				await settleOwedRemovals()

				// Windows: what the sweep before could not unregister is tried again later, as the register does for what it
				// could not.
				if (deps.windows !== undefined) {
					await retryUnsettled(deps.windows, null)
				}

				const auth = await presentAuth()

				sessionUser = auth?.userId ?? null

				if (auth === null || !(await deps.store.enabled(auth.userId))) {
					return
				}

				// A PIN set while it was on (the old client's, imported) keeps it off.
				if (deps.pinSet()) {
					await switchOff(auth.userId)

					return
				}

				try {
					await register(auth)
				} catch (error) {
					noteElevated(error)

					throw error
				}
			}),
		sessionChanged: blob =>
			background("session push", async () => {
				const auth = deps.supported() ? fileProviderAuth(blob, platform) : null

				if (auth === null) {
					return
				}

				const signedIn = sessionUser !== auth.userId

				sessionUser = auth.userId

				if (deps.windows !== undefined) {
					lastUser = auth.userId
				}

				if (registered !== null && registered !== auth.userId) {
					await switchOff(registered)
				}

				if (signedIn) {
					await wantHeldRoot(auth.userId)
				}

				if (!deps.pinSet() && (await deps.store.enabled(auth.userId))) {
					await register(auth)
				}
			}),
		signedOut: userId =>
			background("sign-out", async () => {
				// Windows: a user main does not know (the native host never learned it) is the vault's last one, as this run
				// may have registered nothing for it while the system still holds its root.
				const user = userId ?? registered ?? (deps.windows === undefined ? null : lastUser)

				lastUser = null
				sessionUser = null

				if (!deps.supported() || user === null || (registered !== user && !(await deps.store.enabled(user)))) {
					return
				}

				startOver()
				await switchOff(user)
			}),
		pinChanged: () =>
			background("app lock", async () => {
				if (!deps.supported()) {
					return
				}

				const user = (await presentAuth())?.userId ?? registered

				if (user !== null && (registered === user || (await deps.store.enabled(user)))) {
					startOver()
					await switchOff(user)
					info("file provider: switched off by the app lock")
				}
			}),
		abandon: () =>
			result("abandon", async () => {
				const windows = deps.windows

				if (windows === undefined || !deps.supported()) {
					throw codedError("file provider unsupported")
				}

				if (windows.helperMissing()) {
					throw new CloudFilesError("extensionMissing", "local")
				}

				// Only the signed-in user's own root: another account's changes are never given up for them, as they were
				// never told whose it is; that root goes once its own user signs in again or a try removes it.
				const auth = await presentAuth()

				if (auth === null) {
					throw codedError("no session")
				}

				const { userId } = auth

				startOver()

				// A refusal leaves the root held, and its retry armed.
				const abandoned = await windows.abandon(userId)

				release(userId)

				if (registered === userId) {
					registered = null
				}

				// The root is gone whatever the switch's write does; a switch left on registers a new one at the next launch.
				await deps.store.setEnabled(userId, false).catch((error: unknown) => {
					warn(`file provider: switch not written off after the held root went: ${errorCode(error)}`)
				})
				info("file provider: held root removed anyway")

				return abandoned
			})
	}
}
