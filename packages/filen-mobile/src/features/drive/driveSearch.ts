import { AppState } from "react-native"
import {
	type CacheStatusListener,
	type CacheStatusMessage,
	type CacheSearchConfig,
	type CacheSearchInterface,
	type CacheSearchWindowHandle,
	type CacheSearchSnapshot,
	type CacheSearchWindowListener,
	CacheStatusMessage_Tags,
	ResyncProgressMessage_Tags,
	CacheSearchItemType,
	ErrorKind,
	FilenSdkError
} from "@filen/sdk-rs"
import { SearchResyncGate, trimmedOrUndefined } from "@filen/shared"
import auth from "@/lib/auth"
import { normalizeFilePathForSdk } from "@/lib/paths"
import { SDK_CACHE_DIRECTORY, SDK_CACHE_PARENT_DIRECTORY, SDK_CACHE_DB_FILE, SDK_CACHE_VERSION } from "@/lib/storageRoots"
import { useDriveSearchStore } from "@/features/drive/store/useDriveSearch.store"
import logger from "@/lib/logger"
import { ensureDirectory } from "@/lib/fsUtils"

// One window loads the whole match set (up to this cap) so the local sort produces a
// correct GLOBAL order for the user's sort pref — the SDK window is hardcoded
// name-ascending, so re-sorting a partial window would be incoherent. The SDK window
// auto-refills its requested range as results stream in, so a single getRange tracks
// the converging set; no incremental grow. Beyond the cap the list truncates (the
// alphabetically-first `CEILING`) with a "refine search" hint.
//
// Capped at 1000 (not 5000): on Hermes a multi-thousand-row FlashList data array that is
// rebuilt + re-sorted on every streaming snapshot is expensive, and a mobile user never
// scrolls a thousand hits — the truncation footer nudges them to refine instead.
const CEILING = 1000

// Dedupe key for the account-root search (rootUuid === null).
const ROOT_KEY = "__account_root__"

// Returns `false` for a window it does not show, because its query has moved on.
type SnapshotHandler = (snapshot: CacheSearchSnapshot) => boolean

type OpenArgs = {
	rootUuid: string | null
	name: string
	onSnapshot: SnapshotHandler
	signal: AbortSignal
}

// The one config for both the initial open and an in-place refilter, so a refilter can never
// change match semantics vs the open.
function searchConfig(name: string): CacheSearchConfig {
	return {
		name: trimmedOrUndefined(name),
		itemType: CacheSearchItemType.All,
		recursive: true,
		caseSensitive: false
	}
}

// A per-open cancellation token, flipped by a newer open or by closeActive. Set
// SYNCHRONOUSLY at the very start of an open (before any await), so a close that
// arrives while the open is mid-network is always observed by the open's guards.
type OpenToken = { cancelled: boolean }

// A registered window that delivers nothing until `start`, which hands over its newest snapshot.
type PendingWindow = { handle: CacheSearchWindowHandle; start: () => void }

type Session = {
	search: CacheSearchInterface
	windowHandle: CacheSearchWindowHandle
	onSnapshot: SnapshotHandler
	// The names of the refilters the SDK has not answered yet. It runs them in order.
	unanswered: string[]
}

/**
 * Silent singleton owning the SDK cache lifecycle that backs the live, cache-backed
 * drive search. NO UI / toasts (UX lives in the hook + components).
 *
 * Exactly one search is live at a time (single source for the drive list). An open is
 * guarded by a cancellation token captured before any await; a newer open or a
 * closeActive() flips it, so an open that resolves after being superseded closes its
 * orphan instead of installing it (JS is single-threaded, so the token check + the
 * `active` assignment are atomic — no lock needed).
 */
export class DriveSearch {
	private configured = false
	private versionSwept = false
	private appStateSubscribed = false

	private active: Session | null = null
	private currentOpenToken: OpenToken | null = null
	private inflightOpen: Promise<void> | null = null
	private inflightRoot: string | null = null
	private inflightSignal: AbortSignal | null = null
	// The latest filter given to the installed search, re-issued as-is to re-read after a resync.
	private activeName = ""
	// Settles once the search holds `activeName`; `false` when it could not be applied.
	private refilter: Promise<boolean> = Promise.resolve(true)
	// The caller does not show the current window. The SDK never repeats an identical one, so the next
	// refilter has to read it again.
	private windowOwed = false
	// The latest name wanted from the open under way.
	private openingName = ""
	// Drives the store's `resyncing`: true from a root-covering Started until the results are final.
	private readonly resyncGate = new SearchResyncGate(converging => {
		useDriveSearchStore.getState().setResyncing(converging)
	})

	/**
	 * Root uuid of the currently-open (or opening) search, or `null`. Read by the
	 * status listener to root-scope `resyncing` and to detect deletion of the active root.
	 */
	protected activeRootUuid: string | null = null

	private readonly statusListener: CacheStatusListener = {
		onMessages: (messages: CacheStatusMessage[]) => {
			const store = useDriveSearchStore.getState()

			for (const message of messages) {
				switch (message.tag) {
					case CacheStatusMessage_Tags.ResyncProgress: {
						const progress = message.inner.progress

						if (progress.tag === ResyncProgressMessage_Tags.Started) {
							// Worker-global resync — only flag "still searching" when it covers the
							// active search root (an unrelated root's resync must not flip our UI).
							if (this.activeRootUuid !== null && progress.inner.roots.includes(this.activeRootUuid)) {
								this.resyncGate.started()
								store.bumpResyncProgress()
							}
						} else if (progress.tag === ResyncProgressMessage_Tags.Finished) {
							// `Finished` carries no roots; one worker-global resync at a time. The gate keeps
							// `resyncing` until the results are final. Delivery is best-effort — the hook's
							// stall ceiling is the backstop.
							this.resyncGate.finished(this.rereadActive())
						} else if (this.activeRootUuid !== null) {
							// Listing (~every 200ms during the network phase) / Applying — a LIVENESS
							// heartbeat. One worker-global resync at a time, so any progress while we have
							// an active search is ours (Listing may be on a sibling root we converge after).
							// The hook re-arms its watchdog + stall timers on this so a slow-but-progressing
							// search never false-fails. Not root-matched: keeping us alive through the whole
							// global resync is correct (our results converge when our root is listed).
							store.bumpResyncProgress()
						}

						break
					}

					case CacheStatusMessage_Tags.SyncRootsDeleted: {
						if (this.activeRootUuid !== null && message.inner.roots.includes(this.activeRootUuid)) {
							store.setRootDeleted(true)
						}

						break
					}

					case CacheStatusMessage_Tags.Errors: {
						// Non-fatal — the worker keeps running. Log only (silent infra).
						logger.error("drive-search", "cache worker reported errors", {
							count: message.inner.errors.length,
							first: String(message.inner.errors[0])
						})

						break
					}
				}
			}
		}
	}

	/**
	 * One-time cache configuration. Idempotent. Swallows `InvalidState` (a worker
	 * survived a prior session). Any other failure marks the cache unavailable so the
	 * hook degrades to "search unavailable" instead of a silent dead search. Also
	 * subscribes (once) to AppState so the search is closed on backgrounding — this
	 * releases the worker's socket listener so the shared WebSocket can close (the OS
	 * suspends backgrounded apps; holding the socket open risks termination).
	 */
	public async init(): Promise<void> {
		this.subscribeAppState()

		if (this.configured) {
			return
		}

		this.sweepOldVersions()

		ensureDirectory(SDK_CACHE_DIRECTORY)

		try {
			const { authedSdkClient } = await auth.getSdkClients()

			await authedSdkClient.configureCache(normalizeFilePathForSdk(SDK_CACHE_DB_FILE.uri), this.statusListener)

			this.configured = true
		} catch (error) {
			const inner = FilenSdkError.hasInner(error) ? FilenSdkError.getInner(error) : null

			if (inner?.kind() === ErrorKind.InvalidState) {
				// A cache worker is already live (re-login in the same JS process). The stored
				// config is retained — treat as configured and move on.
				this.configured = true

				return
			}

			logger.error("drive-search", "configureCache failed — search unavailable", { error: error })

			useDriveSearchStore.getState().setCacheUnavailable(true)
		}
	}

	/**
	 * Open (or re-target) the single live search over `rootUuid`'s subtree (account
	 * root when `null`). Concurrent calls for the same root return the in-flight
	 * promise unless it was aborted (absorbs StrictMode double-mount). The caller's `onSnapshot` receives the
	 * initial window plus every live update; `signal` (a raw AbortSignal) cancels an
	 * in-flight create on close/clear. Rejects if `createSearch` fails (the hook treats
	 * a rejected open as terminal).
	 */
	public open(args: OpenArgs): Promise<void> {
		const key = args.rootUuid ?? ROOT_KEY

		if (this.inflightOpen !== null && this.inflightRoot === key && !this.inflightSignal?.aborted) {
			return this.inflightOpen
		}

		this.inflightRoot = key
		this.inflightSignal = args.signal

		const promise = this.doOpen(args).finally(() => {
			if (this.inflightOpen === promise) {
				this.inflightOpen = null
				this.inflightRoot = null
				this.inflightSignal = null
			}
		})

		this.inflightOpen = promise

		return promise
	}

	private async doOpen({ rootUuid, name, onSnapshot, signal }: OpenArgs): Promise<void> {
		// Supersede any prior in-flight open and arm our token — synchronously, before any
		// await, so a closeActive() racing this open always sees and flips the token.
		if (this.currentOpenToken) {
			this.currentOpenToken.cancelled = true
		}

		const token: OpenToken = { cancelled: false }

		this.currentOpenToken = token
		this.openingName = name.trim()

		// configureCache MUST have run before createSearch (the SDK throws otherwise). init()
		// is fired (un-awaited) at app setup, so in practice it's done by the time a user
		// searches — but on a cold start a fast search could outrun it. Idempotent: a no-op
		// once configured. Closing during this await flips the token, caught just below.
		if (!this.configured) {
			await this.init()
		}

		const { authedSdkClient } = await auth.getSdkClients()
		const resolvedRoot = rootUuid ?? authedSdkClient.root().uuid

		if (token.cancelled) {
			return
		}

		this.activeRootUuid = resolvedRoot

		let search: CacheSearchInterface
		let engineName = this.openingName

		try {
			search = await authedSdkClient.createSearch(resolvedRoot, searchConfig(engineName), { signal })
		} catch (error) {
			// Aborted (close/clear) or rejected — no Search handle to clean up. Clear the active
			// root (if still ours) so the status listener doesn't flag a search that never opened.
			if (this.currentOpenToken === token) {
				this.activeRootUuid = null
			}

			throw error
		}

		let window: PendingWindow | null = null

		try {
			// The name may change during every await here. A window read for an outdated one is dropped and
			// read again: a refilter alone delivers nothing when both names match the same items.
			while (window === null && !token.cancelled) {
				if (engineName !== this.openingName) {
					engineName = this.openingName

					await search.setConfig(searchConfig(engineName), { signal })

					continue
				}

				const opened = await this.openWindow(search, onSnapshot, { signal })

				if (token.cancelled || engineName === this.openingName) {
					window = opened
				} else {
					this.destroyWindow(opened.handle)
				}
			}
		} catch (error) {
			// Not awaited: the close waits for a running scan, and a reopen of this root would join this
			// open until it settles.
			void this.safeClose(search, null)

			if (this.currentOpenToken === token) {
				this.activeRootUuid = null
			}

			throw error
		}

		// Superseded → close the orphan, don't install.
		if (token.cancelled || window === null) {
			await this.safeClose(search, window?.handle ?? null)

			return
		}

		// Install (the check above and this assignment are synchronous — atomic in JS). Release any
		// session this open is REPLACING first: a transient iOS "inactive" (control center, a banner,
		// the app switcher) never reaches "background", so the hook's cleanup skips its close (only
		// closes when currentState === "active") and the singleton's background handler never fires —
		// leaving `this.active` installed. On return to "active" the hook re-opens, reaching here; the
		// old CacheSearch + window handle would otherwise leak (uniffi Arcs, no GC, listener still
		// streaming across FFI and holding the worker socket-listener refcount) for the process
		// lifetime. safeClose fire-and-forget: the old window's snapshots are already dropped by the
		// generation guard, so we don't block the reopen on its teardown.
		const previous = this.active

		this.active = { search, windowHandle: window.handle, onSnapshot, unanswered: [] }
		this.activeName = engineName
		this.refilter = Promise.resolve(true)

		if (previous) {
			void this.safeClose(previous.search, previous.windowHandle)
		}

		if (this.currentOpenToken === token) {
			this.currentOpenToken = null
		}

		window.start()
	}

	// Snapshots landing before `start` wait: the newest one is newer than the initial one.
	private async openWindow(
		search: CacheSearchInterface,
		onSnapshot: SnapshotHandler,
		asyncOptions?: { signal: AbortSignal }
	): Promise<PendingWindow> {
		let started = false
		let waiting: CacheSearchSnapshot | null = null

		const deliver = (snapshot: CacheSearchSnapshot): void => {
			// Until every refilter for another name is answered, this may belong to that name. Refilters for the
			// same name (reads after a resync) all find its own rows.
			const outdated = this.active !== null && this.active.unanswered.some(name => name !== this.activeName)

			this.windowOwed = outdated || onSnapshot(snapshot) === false
			// After the delivery, so a settle never lands ahead of the results it settles.
			this.resyncGate.snapshot(snapshot.total)
		}

		const listener: CacheSearchWindowListener = {
			onSnapshot: snapshot => {
				if (started) {
					deliver(snapshot)
				} else {
					waiting = snapshot
				}
			}
		}

		const { snapshot: initial, handle } = await search.getRange(0n, BigInt(CEILING), listener, asyncOptions)

		return {
			handle: handle as CacheSearchWindowHandle,
			start: () => {
				const first = waiting ?? initial

				started = true
				waiting = null

				deliver(first)
			}
		}
	}

	// A same-config refilter re-reads at once instead of after the window's debounce.
	private rereadActive(): (() => Promise<bigint>) | null {
		const session = this.active

		if (!session) {
			return null
		}

		const name = this.activeName

		return async () => {
			await this.issueRefilter(session, name)

			return session.search.total()
		}
	}

	private async issueRefilter(session: Session, name: string): Promise<void> {
		session.unanswered.push(name)

		try {
			await session.search.setConfig(searchConfig(name))
		} finally {
			session.unanswered.splice(session.unanswered.indexOf(name), 1)
		}
	}

	/**
	 * Re-filter the live search in place (engine-local; no network, no recreate). An open under
	 * way takes the name over, and this waits for it. Returns `false` when there is NO search to
	 * refilter (e.g. it was closed on backgrounding and not yet reopened, or the open failed) —
	 * the caller treats that as "reopen needed" so a keystroke can never silently vanish into a
	 * closed search.
	 */
	public async setName(name: string): Promise<boolean> {
		const wanted = name.trim()
		const waited = this.inflightOpen !== null

		if (this.inflightOpen !== null) {
			this.openingName = wanted

			try {
				await this.inflightOpen
			} catch {
				return false
			}

			// A later name replaced this one while it waited.
			if (this.openingName !== wanted) {
				return true
			}
		}

		const session = this.active

		if (!session) {
			return false
		}

		// The same name again shares its refilter, which may still be running. A window the open under way
		// just read is owed to a later name.
		if (wanted !== this.activeName || (this.windowOwed && !waited)) {
			this.activeName = wanted
			this.refilter = this.applyName(session, wanted)
		}

		return this.refilter
	}

	private async applyName(session: Session, name: string): Promise<boolean> {
		// While the SDK applies a resync it acknowledges a refilter without running it.
		if (this.resyncGate.converging) {
			this.windowOwed = true
		}

		try {
			await this.issueRefilter(session, name)

			if (this.windowOwed) {
				await this.replaceWindow(session, name)
			}

			return true
		} catch (error) {
			logger.warn("drive-search", "refilter failed, will reopen", { error: error })

			return false
		}
	}

	// A new window always delivers its first snapshot, also one identical to the last.
	private async replaceWindow(session: Session, name: string): Promise<void> {
		if (this.active !== session || this.activeName !== name) {
			return
		}

		const window = await this.openWindow(session.search, session.onSnapshot)

		// Closed, or refiltered again: that refilter reads its own window.
		if (this.active !== session || this.activeName !== name) {
			this.destroyWindow(window.handle)

			return
		}

		this.destroyWindow(session.windowHandle)
		session.windowHandle = window.handle
		window.start()
	}

	/**
	 * Close the live search and reset status. Cancels any in-flight open (so it
	 * orphan-closes instead of installing) and clears the in-flight latch (so a
	 * post-close reopen starts fresh, never deduping onto a doomed promise). Idempotent.
	 */
	public async closeActive(): Promise<void> {
		if (this.currentOpenToken) {
			this.currentOpenToken.cancelled = true
			this.currentOpenToken = null
		}

		const current = this.active

		this.active = null
		this.activeRootUuid = null
		this.inflightOpen = null
		this.inflightRoot = null
		this.inflightSignal = null
		this.resyncGate.reset()

		if (current) {
			await this.safeClose(current.search, current.windowHandle)
		}

		const store = useDriveSearchStore.getState()

		store.setResyncing(false)
		store.setRootDeleted(false)
	}

	/**
	 * Logout teardown: close the live search (releasing the worker's socket listener
	 * while the client is still alive), then delete the cache DB (decrypted names at
	 * rest). MUST run before the authed client is destroyed.
	 */
	public async teardownOnLogout(): Promise<void> {
		await this.closeActive()

		this.configured = false
		this.versionSwept = false

		try {
			if (SDK_CACHE_DIRECTORY.exists) {
				SDK_CACHE_DIRECTORY.delete()
			}
		} catch (error) {
			logger.warn("drive-search", "failed to delete cache on logout", { error: error })
		}
	}

	private async safeClose(search: CacheSearchInterface, windowHandle: CacheSearchWindowHandle | null): Promise<void> {
		try {
			await search.close()
		} catch (error) {
			logger.warn("drive-search", "error closing search handle", { error: error })
		}

		if (windowHandle) {
			this.destroyWindow(windowHandle)
		}
	}

	private destroyWindow(windowHandle: CacheSearchWindowHandle): void {
		try {
			windowHandle.uniffiDestroy()
		} catch (error) {
			logger.warn("drive-search", "error destroying window handle", { error: error })
		}
	}

	private subscribeAppState(): void {
		if (this.appStateSubscribed) {
			return
		}

		this.appStateSubscribed = true

		AppState.addEventListener("change", state => {
			if (state === "background") {
				void this.closeActive()
			}
		})
	}

	// Delete any non-current `sdkCache/v*` sibling so a version bump invalidates old
	// (decrypted-name) data. Runs once per process. Mirrors offline.ts's sweep.
	private sweepOldVersions(): void {
		if (this.versionSwept || !SDK_CACHE_PARENT_DIRECTORY.exists) {
			return
		}

		this.versionSwept = true

		for (const entry of SDK_CACHE_PARENT_DIRECTORY.list()) {
			if (entry.name !== `v${SDK_CACHE_VERSION}`) {
				try {
					entry.delete()
				} catch (error) {
					logger.warn("drive-search", "failed to sweep stale cache version", { error: error, name: entry.name })
				}
			}
		}
	}
}

const driveSearch = new DriveSearch()

export default driveSearch
