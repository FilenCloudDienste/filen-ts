import { createInterface } from "node:readline"
import { type } from "arktype"
import type { DesktopSyncHostState } from "@filen/shared/desktop"
import { parseSessionBlob } from "@filen/shared/session"
import type { SessionRead } from "../../shared/channels.ts"
import {
	type FromNative,
	fromNativeSchema,
	type MountsOp,
	type NativeNotificationsConfig,
	type NativeOp,
	type NativeOpArgs,
	type NativeSpeed,
	type OfflineOp,
	type SyncOp,
	type ToNative,
	type TransfersOp
} from "../../shared/nativeProtocol.ts"
import { errorCode } from "../atomicFile.ts"
import { redact } from "../redact.ts"
import { serialQueue } from "../../shared/serial.ts"
import { createCrashHistory } from "./backoff.ts"
import {
	CALL_TIMEOUT_MS,
	createRpc,
	type NativeMountsResult,
	type NativeOfflineResult,
	type NativeResult,
	type NativeRpc,
	type NativeTransfersResult
} from "./rpc.ts"

// A host nothing needs any more stops after this long, so a page closed and reopened keeps it.
export const IDLE_STOP_MS = 60_000
// What a stop gives the host to close the engine before it is killed; also what quitting waits at most.
export const SHUTDOWN_TIMEOUT_MS = 25_000

// How long a host killed after SHUTDOWN_TIMEOUT_MS is waited for, so what follows (a sign-out's wipe of its store) never
// runs beside a process still writing.
export const KILL_WAIT_MS = 2_000
// A sign-in writes the session more than once in a row; the host restarts once for all of them.
export const SESSION_DEBOUNCE_MS = 1000
// The server refuses the old key from the moment a password change commits; the page stores the new session only after
// its answer and one more request. So long a refused session may still be replaced before it counts as revoked.
export const SESSION_RECHECK_MS = 3000

// The part of Electron's UtilityProcess the supervisor uses; tests pass a fake.
export interface UtilityProcessLike {
	readonly stdout: NodeJS.ReadableStream | null
	readonly stderr: NodeJS.ReadableStream | null
	postMessage(message: ToNative): void
	kill(): boolean
	on(event: "message", listener: (message: unknown) => void): unknown
	on(event: "exit", listener: (code: number) => void): unknown
}

export interface SyncUser {
	userId: string
}

// What the host reports that the supervisor passes on.
export type NativeEvent = Extract<
	FromNative,
	{
		t:
			| "ready"
			| "overview"
			| "aggregate"
			| "activity"
			| "passEnded"
			| "prepareProgress"
			| "mounts"
			| "mountsStats"
			| "transfers"
			| "offline"
			| "notification"
	}
>

// What a page listens to: the sync runtime, or the mounts stats.
export type NativeTopic = "overview" | "mounts"

export interface NativeSupervisorDeps {
	// Settles once what an earlier sign-out left is deleted and the staging files of an earlier run are swept: no user's
	// data is read and no host starts before. The sweep can hang on a dead share, so a sign-out or a quit cuts the wait.
	cleared(): Promise<void>
	fork(): UtilityProcessLike
	// Settles once what `fork` passes on is complete; a start waits for it.
	forkReady(): Promise<void>
	vault: { get(): Promise<SessionRead>; clear(): Promise<void> }
	// null: no addon for this build.
	addonPath(): string | null
	// filen-mac.node; null off macOS or when the build has none (downloads are then not quarantined).
	macAddonPath(): string | null
	// The user's engine directory, created owner-only.
	dirFor(userId: string): Promise<string>
	// The user's offline store directory, created owner-only.
	offlineDirFor(userId: string): Promise<string>
	// The open-copies root (every user's; main confines each copy to a session directory of it).
	openCopiesDir: string
	// The remote roots of the user's pairs main holds back, paused before the host starts any watch.
	holdRemotes(userId: string): Promise<string[]>
	// The user has work for the host: sync pairs or mounts, or old ones waiting to be imported.
	demand(userId: string): Promise<boolean>
	// The stored speed and files-at-once caps of the host's clients, read for each start.
	speed(): Promise<NativeSpeed>
	log: { info(message: string): void; warn(message: string): void }
	onMessage(message: NativeEvent, userId: string): void
	// A host process of `userId` started or ended: whatever it sent of a round of offline messages is void (a round
	// never spans processes). Once per start and once per end.
	onHostReset(userId: string): void
	onState(state: DesktopSyncHostState): void
	// The server rejected the session of `userId` and the vault held no newer one; it is cleared already and the host has
	// exited.
	onRevoked(userId: string): void
}

export interface NativeSupervisor {
	// Starts or stops the host as the session and demand now say; `reason` is logged.
	ensure(reason: string): void
	// The vault holds `blob` now: another user or changed credentials restart the host with it.
	sessionChanged(blob: string): void
	// A sign-out is about to clear the vault (true), or its clear failed (false): until signedOut(), an empty vault
	// keeps a running host, which the sign-out still calls before it stops it.
	signingOut(on: boolean): void
	// Stops the host; settles once it exited (the sign-out deletes the user's engine data then).
	signedOut(): Promise<void>
	// Starts the host when needed and waits for it to be ready. With `userId`, only that user's host answers (work
	// begun for one user never reaches the next one's engine). `timeoutMs` for the calls that wait long (checking a new
	// pair's directory).
	call<K extends SyncOp>(op: K, args: NativeOpArgs<K>, userId?: string, timeoutMs?: number): Promise<NativeResult<K>>
	// The same for rclone. `timeoutMs` for the calls that wait long (draining an old cache).
	callMounts<K extends MountsOp>(op: K, args: NativeOpArgs<K>, userId?: string, timeoutMs?: number): Promise<NativeMountsResult<K>>
	// The same for drive transfers; `timeoutMs` null for none (rpc.ts).
	callTransfers<K extends TransfersOp>(
		op: K,
		args: NativeOpArgs<K>,
		userId?: string,
		timeoutMs?: number | null
	): Promise<NativeTransfersResult<K>>
	// A transfers call to a host that is ready and not stopping (cancel, pause, release): never starts, waits for or keeps one.
	callTransfersIfRunning<K extends TransfersOp>(op: K, args: NativeOpArgs<K>, userId?: string): Promise<NativeTransfersResult<K>>
	// The same for the offline store.
	callOffline<K extends OfflineOp>(op: K, args: NativeOpArgs<K>, userId?: string, timeoutMs?: number): Promise<NativeOfflineResult<K>>
	// An offline call to a host that is ready and not stopping: never starts, waits for or keeps one.
	callOfflineIfRunning<K extends OfflineOp>(op: K, args: NativeOpArgs<K>, userId?: string): Promise<NativeOfflineResult<K>>
	// Counts the host's entries into `running`: what a running host acked belongs to the generation it ran in.
	generation(): number
	// A page shows the overview (or the mounts stats): a ready host streams it. Only the mounts stats keep a host up;
	// the overview never starts one.
	subscribe(on: boolean, topic?: NativeTopic): void
	// The network may be back (a wake from sleep, the page going online): a running host's socket cuts a reconnect
	// backoff short. Never starts a host.
	reconnectSocket(): void
	// Whether the device has a network interface (the page's, or net.isOnline() with no window): a running host's
	// transfers wait for it instead of spending their retries, a later start is told when offline. Never starts a host.
	setNetworkOnline(online: boolean): void
	// The user changed the clients' speed or files at once: a running host applies it at once, a later start is built
	// with it. Never starts a host.
	setSpeed(speed: NativeSpeed): void
	// Which chat and contact notifications the host raises, in what words: a running host applies it at once, a later
	// start right after init. Never starts a host (demand does, through notificationsDemand).
	setNotifications(config: NativeNotificationsConfig): void
	// The chats or blocked contacts may have changed (the window was focused): a running host reads them again before
	// its next notification. Never starts a host.
	notificationsStale(): void
	// Replaces a running host with one of a new environment, if `due` still holds once earlier starts and stops are done.
	// Never starts a host where none runs.
	restart(reason: string, due: () => boolean): void
	// After a failure: start again from a clean slate.
	retry(): void
	// The signed-in user, from the vault; null when signed out or unreadable.
	user(): Promise<SyncUser | null>
	state(): DesktopSyncHostState
	// A host process exists.
	active(): boolean
	// For quitting: stops the host for good, killing it after SHUTDOWN_TIMEOUT_MS.
	stop(): Promise<void>
}

// Whether the user has work for the host: true once any source says so, and the later ones are not read.
export async function anyDemand(sources: readonly (() => boolean | Promise<boolean>)[]): Promise<boolean> {
	for (const source of sources) {
		if (await source()) {
			return true
		}
	}

	return false
}

// A demand reason of its own: the signed-in user wants chat or contact notifications, which the host's socket raises,
// and the app is unlocked (a locked app shows none).
export function notificationsDemand(prefs: { chatNotifications: boolean; contactNotifications: boolean }, locked: boolean): boolean {
	return !locked && (prefs.chatNotifications || prefs.contactNotifications)
}

interface Child {
	proc: UtilityProcessLike
	blob: string
	userId: string
	rpc: NativeRpc
	ready: boolean
	// The exit was asked for (a stop, a fatal the host reported), so it is no crash.
	expected: boolean
	revoked: boolean
	// Settles on `stopped` or exit.
	done: Promise<void>
	finish(): void
}

const UNAVAILABLE = { ok: false, error: { code: "hostUnavailable" } } as const

export function createNativeSupervisor(deps: NativeSupervisorDeps): NativeSupervisor {
	// Starts, stops and restarts run one at a time.
	const serial = serialQueue()
	const crashes = createCrashHistory()
	let state: DesktopSyncHostState = { state: "off" }
	let generation = 0
	let current: Child | null = null
	const topics: Record<NativeTopic, boolean> = { overview: false, mounts: false }
	// A page topic that keeps the host up: the mounts stats, asked for only while a role runs. The overview is none:
	// main's store answers it, and the pairs or an import that give the host work keep it through `demand`.
	let subscribed = false
	let inFlight = 0
	let quitting = false
	// From signingOut() until signedOut(): the vault is empty, yet the sign-out still calls the host (rclone's uploads
	// and cache) before it stops it itself. Held exactly as long as the sign-out runs, whose steps before the stop
	// (the file provider's teardown, unbounded on macOS) never end the sign-out early: one that hangs leaves the wipe
	// undone whether or not the host runs, and a quit stops the host regardless (stop() ignores this).
	let signingOut = false
	// deps.cleared() settled.
	let cleared = false
	// Ends the wait of the queue's current operation, for a sign-out or a quit queued behind it.
	let cutWait: (() => void) | null = null
	// The session whose replacement a refusal waits for.
	let refused: string | null = null
	// A failure only retry() or another user clears (the keychain one clears itself once the vault reads).
	let stuck = false
	let lastUserId: string | null = null
	let parsed: { blob: string; user: SyncUser | null } | null = null
	let retryTimer: NodeJS.Timeout | undefined
	let idleTimer: NodeJS.Timeout | undefined
	let sessionTimer: NodeJS.Timeout | undefined
	// The last speed set, newer than a stored one a start read before it.
	let latestSpeed: NativeSpeed | null = null
	// The last notifications config set; none sent while null.
	let notifications: NativeNotificationsConfig | null = null
	// The last network state set; the host starts online.
	let networkOnline = true
	const readyWaiters = new Set<(ready: boolean) => void>()

	function setState(next: DesktopSyncHostState): void {
		if (JSON.stringify(next) === JSON.stringify(state)) {
			return
		}

		if (next.state === "running" && state.state !== "running") {
			generation++
		}

		state = next
		deps.onState(next)

		if (next.state !== "starting" && next.state !== "restarting") {
			for (const waiter of readyWaiters) {
				waiter(next.state === "running")
			}

			readyWaiters.clear()
		}
	}

	function userOf(blob: string): SyncUser | null {
		if (parsed?.blob !== blob) {
			const session = parseSessionBlob(blob)

			parsed = { blob, user: session === null ? null : { userId: session.userId.toString() } }
		}

		return parsed.user
	}

	function readVault(): Promise<SessionRead> {
		return deps.vault.get().catch((): SessionRead => ({ status: "unreadable" }))
	}

	function ensure(reason: string): void {
		void serial(() => evaluate(reason))
	}

	// Waits for `wait` inside the queue, at most until cutWait().
	async function cuttable(wait: Promise<void>): Promise<void> {
		const cut = Promise.withResolvers<void>()

		cutWait = cut.resolve

		try {
			await Promise.race([wait, cut.promise])
		} finally {
			cutWait = null
		}
	}

	function clearIdle(): void {
		clearTimeout(idleTimer)
		idleTimer = undefined
	}

	function scheduleIdleStop(): void {
		idleTimer ??= setTimeout(() => {
			idleTimer = undefined
			void serial(async () => {
				const child = current
				// A sign-out's calls need it until signedOut() stops it.
				const needed = () => current !== child || quitting || signingOut || subscribed || inFlight > 0

				// Again after the demand was read: a call may have come meanwhile.
				if (child === null || needed() || (await deps.demand(child.userId)) || needed()) {
					return
				}

				deps.log.info("native: no sync work; stopping")
				await stopChild(child)
				setState({ state: "off" })
			})
		}, IDLE_STOP_MS)
	}

	function send(child: Child, message: ToNative): void {
		try {
			child.proc.postMessage(message)
		} catch {
			// Gone already; its exit is handled.
		}
	}

	// Whether the child reported stopped or exited within `ms`.
	async function settles(child: Child, ms: number): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined

		try {
			return await Promise.race([
				child.done.then(() => true),
				new Promise<boolean>(resolve => {
					timer = setTimeout(() => resolve(false), ms)
				})
			])
		} finally {
			clearTimeout(timer)
		}
	}

	async function stopChild(child: Child): Promise<void> {
		child.expected = true
		send(child, { t: "shutdown" })

		const stopped = await settles(child, SHUTDOWN_TIMEOUT_MS)

		child.proc.kill()

		// Stopped, it holds nothing open; else the kill's exit is awaited (`done` settles on it).
		if (!stopped && !(await settles(child, KILL_WAIT_MS))) {
			deps.log.warn("native: the host did not exit after a kill")
		}

		child.rpc.failAll()

		if (current === child) {
			current = null
			clearIdle()
			deps.onHostReset(child.userId)
		}
	}

	async function evaluate(reason: string): Promise<void> {
		if (!cleared && !signingOut && !quitting) {
			await cuttable(
				deps.cleared().then(() => {
					cleared = true
				})
			)
		}

		// No host exists before `cleared`: a sign-out has none to call or stop.
		if (quitting || !cleared) {
			return
		}

		const read = await readVault()

		if (read.status === "unreadable") {
			// Never a sign-out: nothing is cleared. Reported once sync was asked for; retried on the next ensure.
			if (current === null && (topics.overview || topics.mounts || inFlight > 0 || state.state !== "off")) {
				setState({ state: "failed", reason: "keychainLocked" })
			}

			return
		}

		const blob = read.status === "present" ? read.blob : null
		const user = blob === null ? null : userOf(blob)

		if (blob === null || user === null) {
			// The sign-out's own calls settling must not stop the host they still need.
			if (signingOut && current !== null) {
				return
			}

			clearTimeout(retryTimer)
			retryTimer = undefined

			if (current !== null) {
				await stopChild(current)
			}

			setState({ state: "off" })

			return
		}

		if (user.userId !== lastUserId) {
			lastUserId = user.userId
			stuck = false
			crashes.reset()
		}

		// Re-seeding is a restart: the host builds its one client from the session it was started with.
		if (current !== null && current.blob !== blob) {
			deps.log.info("native: session changed; restarting")
			await stopChild(current)
		}

		const wanted = subscribed || inFlight > 0 || (await deps.demand(user.userId))

		if (current !== null) {
			if (wanted) {
				clearIdle()
			} else {
				scheduleIdleStop()
			}

			return
		}

		if (!wanted) {
			clearTimeout(retryTimer)
			retryTimer = undefined

			if (!stuck) {
				setState({ state: "off" })
			}

			return
		}

		if (stuck || retryTimer !== undefined) {
			return
		}

		await start(user, blob, reason)
	}

	async function start(user: SyncUser, blob: string, reason: string): Promise<void> {
		const addonPath = deps.addonPath()

		if (addonPath === null) {
			deps.log.warn("native: no sync addon in this build")
			stuck = true
			setState({ state: "failed", reason: "addonMissing" })

			return
		}

		let dirs: [string, string]
		let holdRemotes: string[]
		let storedSpeed: NativeSpeed

		try {
			dirs = await Promise.all([deps.dirFor(user.userId), deps.offlineDirFor(user.userId)])
			holdRemotes = await deps.holdRemotes(user.userId)
			await deps.forkReady()
			storedSpeed = await deps.speed()
		} catch (error) {
			deps.log.warn(`native: engine or offline directory, or pair store, unavailable: ${errorCode(error)}`)
			crashed(null)

			return
		}

		const [dir, offlineDir] = dirs

		deps.log.info(`native: starting (${reason})`)
		setState({ state: "starting" })

		let proc: UtilityProcessLike

		try {
			proc = deps.fork()
		} catch (error) {
			deps.log.warn(`native: fork failed: ${errorCode(error)}`)
			crashed(null)

			return
		}

		const { promise: done, resolve: finish } = Promise.withResolvers<void>()
		const child: Child = {
			proc,
			blob,
			userId: user.userId,
			rpc: createRpc(call => send(child, call)),
			ready: false,
			expected: false,
			revoked: false,
			done,
			finish
		}

		current = child
		deps.onHostReset(child.userId)
		pipeLines(proc.stdout, deps.log.info)
		pipeLines(proc.stderr, deps.log.warn)
		proc.on("message", message => {
			onMessage(child, message)
		})
		proc.on("exit", code => {
			onExit(child, code)
		})
		send(child, {
			t: "init",
			addonPath,
			dir,
			session: blob,
			logLevel: "Info",
			holdRemotes,
			macAddonPath: deps.macAddonPath(),
			...(latestSpeed ?? storedSpeed),
			offlineDir,
			openCopiesDir: deps.openCopiesDir
		})

		if (notifications !== null) {
			send(child, { t: "notifications", config: notifications })
		}

		if (!networkOnline) {
			send(child, { t: "network", online: false })
		}
	}

	function pipeLines(stream: NodeJS.ReadableStream | null, write: (message: string) => void): void {
		if (stream !== null) {
			createInterface({ input: stream, crlfDelay: Infinity }).on("line", line => {
				write(`native: ${redact(line)}`)
			})
		}
	}

	// Records a crash and schedules the restart, or gives up on a crash loop.
	function crashed(child: Child | null): void {
		if (child !== null) {
			deps.log.warn("native: exited unexpectedly")
		}

		const delay = crashes.crashed(Date.now())

		if (delay === null) {
			deps.log.warn("native: crashing repeatedly; not restarting")
			stuck = true
			setState({ state: "failed", reason: "crashLoop" })

			return
		}

		setState({ state: "restarting", retryAt: Date.now() + delay })
		retryTimer = setTimeout(() => {
			retryTimer = undefined
			ensure("restart")
		}, delay)
	}

	// Broken output means a broken host: kill it, the exit counts as a crash.
	function broken(child: Child, what: string): void {
		deps.log.warn(`native: ${what}; restarting`)
		child.proc.kill()
	}

	function revoked(child: Child): void {
		if (child.revoked) {
			return
		}

		child.revoked = true
		deps.log.warn("native: the server rejected the session")
		void serial(() => refusedSession(child))
	}

	// The key of `child` is refused: its session was revoked, or replaced (a password change in the page), and then the
	// vault holds the new one, or will shortly.
	async function refusedSession(child: Child): Promise<void> {
		// The host itself, or one started with the same session since; never one that has the new session.
		if (current?.blob === child.blob) {
			await stopChild(current)
			setState({ state: "starting" })
		}

		let read = await readVault()

		// Inside the queue, so no host starts with the refused session meanwhile.
		if (read.status === "present" && read.blob === child.blob) {
			await replacementOf(child.blob)

			// The sign-out ends the session itself. After a quit the next launch's host is refused again.
			if (signingOut || quitting) {
				setState({ state: "off" })

				return
			}

			read = await readVault()
		}

		// Unreadable is no sign-out here either: what the vault holds is not known to be the refused session. If it is, the
		// next host is refused again.
		if (read.status === "unreadable" || (read.status === "present" && read.blob !== child.blob)) {
			await evaluate("session replaced")

			return
		}

		deps.log.warn("native: the session was revoked; signing out")

		try {
			await deps.vault.clear()
		} catch (error) {
			deps.log.warn(`native: session removal failed: ${errorCode(error)}`)
		}

		setState({ state: "off" })
		deps.onRevoked(child.userId)
	}

	// Settles once another session than `blob` is stored, a sign-out or a quit begins, or after SESSION_RECHECK_MS.
	async function replacementOf(blob: string): Promise<void> {
		if (signingOut || quitting) {
			return
		}

		let timer: NodeJS.Timeout | undefined

		refused = blob

		try {
			await cuttable(
				new Promise(resolve => {
					timer = setTimeout(resolve, SESSION_RECHECK_MS)
				})
			)
		} finally {
			clearTimeout(timer)
			refused = null
		}
	}

	function onMessage(child: Child, raw: unknown): void {
		const message = fromNativeSchema(raw)

		if (message instanceof type.errors) {
			broken(child, "malformed message")

			return
		}

		if (message.t === "stopped") {
			child.finish()

			return
		}

		if (child !== current || child.revoked) {
			return
		}

		switch (message.t) {
			case "reply":
				if (!child.rpc.settle(message)) {
					broken(child, "malformed reply")
				} else if (!message.ok && message.error.code === "unauthenticated") {
					revoked(child)
				}

				return
			case "authRevoked":
				revoked(child)

				return
			case "fatal":
				deps.log.warn(`native: fatal (${message.reason})`)

				if (message.reason === "addonLoad" || message.reason === "baselineInUse") {
					child.expected = true
					stuck = true
					setState({ state: "failed", reason: message.reason === "addonLoad" ? "addonMissing" : "baselineInUse" })
				}

				child.proc.kill()

				return
			case "ready":
				child.ready = true
				deps.log.info(`native: ready (${message.pairs.length} pairs${message.reset ? ", baseline reset" : ""})`)
				setState({ state: "running" })

				if (topics.overview || topics.mounts) {
					send(child, { t: "subscribe", ...topics })
				}

				deps.onMessage(message, child.userId)
				ensure("ready")

				return
			default:
				deps.onMessage(message, child.userId)
		}
	}

	function onExit(child: Child, code: number): void {
		child.finish()
		child.rpc.failAll()

		const asked = child.expected || quitting

		if (asked) {
			deps.log.info(`native: exited (${String(code)})`)
		}

		if (child !== current) {
			return
		}

		current = null
		clearIdle()
		deps.onHostReset(child.userId)

		if (asked) {
			return
		}

		deps.log.warn(`native: exit code ${code}`)
		crashed(child)
	}

	// A host being stopped takes no more calls.
	function ready(): boolean {
		return current?.ready === true && !current.expected
	}

	// Starts the host when needed and waits for it to be ready, then calls through its rpc.
	async function invoke<R>(
		op: NativeOp,
		userId: string | undefined,
		through: (rpc: NativeRpc) => Promise<R>
	): Promise<R | typeof UNAVAILABLE> {
		inFlight++

		try {
			if (!ready()) {
				await serial(() => evaluate(`call ${op}`))

				const pending = state.state === "starting" || state.state === "restarting"

				if (!ready() && !(pending && (await waitReady()))) {
					return UNAVAILABLE
				}
			}

			const child = current

			return child !== null && ready() && (userId === undefined || child.userId === userId) ? await through(child.rpc) : UNAVAILABLE
		} finally {
			inFlight--

			if (inFlight === 0 && !subscribed) {
				ensure("call settled")
			}
		}
	}

	// Calls a host that is ready now and not being stopped, for `userId` when given; never starts, waits for or keeps one.
	function ifRunning<R>(userId: string | undefined, through: (rpc: NativeRpc) => Promise<R>): Promise<R | typeof UNAVAILABLE> {
		const child = current

		return child !== null && ready() && !child.revoked && (userId === undefined || child.userId === userId)
			? through(child.rpc)
			: Promise.resolve(UNAVAILABLE)
	}

	function waitReady(): Promise<boolean> {
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				readyWaiters.delete(settle)
				resolve(false)
			}, CALL_TIMEOUT_MS)
			const settle = (ready: boolean) => {
				clearTimeout(timer)
				resolve(ready)
			}

			readyWaiters.add(settle)
		})
	}

	return {
		ensure,
		sessionChanged: blob => {
			clearTimeout(sessionTimer)
			sessionTimer = undefined

			if (refused !== null && refused !== blob) {
				cutWait?.()
			}

			if (current?.blob !== blob) {
				sessionTimer = setTimeout(() => {
					sessionTimer = undefined
					ensure("session")
				}, SESSION_DEBOUNCE_MS)
			}
		},
		signingOut: on => {
			signingOut = on

			if (on) {
				cutWait?.()
			}

			// An idle stop that fired during the hold left the host up: decided again.
			if (!on) {
				ensure("sign-out released")
			}
		},
		signedOut: () => {
			clearTimeout(sessionTimer)
			sessionTimer = undefined
			// Whatever is queued before the stop waits for nothing.
			signingOut = true
			cutWait?.()

			return serial(async () => {
				signingOut = false
				clearTimeout(retryTimer)
				retryTimer = undefined

				if (current !== null) {
					deps.log.info("native: signed out; stopping")
					await stopChild(current)
				}

				stuck = false
				lastUserId = null
				crashes.reset()
				setState({ state: "off" })
			})
		},
		call: (op, args, userId, timeoutMs) => invoke(op, userId, rpc => rpc.call(op, args, timeoutMs)),
		callMounts: (op, args, userId, timeoutMs) => invoke(op, userId, rpc => rpc.callMounts(op, args, timeoutMs)),
		callTransfers: (op, args, userId, timeoutMs) => invoke(op, userId, rpc => rpc.callTransfers(op, args, timeoutMs)),
		callTransfersIfRunning: (op, args, userId) => ifRunning(userId, rpc => rpc.callTransfers(op, args)),
		callOffline: (op, args, userId, timeoutMs) => invoke(op, userId, rpc => rpc.callOffline(op, args, timeoutMs)),
		callOfflineIfRunning: (op, args, userId) => ifRunning(userId, rpc => rpc.callOffline(op, args)),
		generation: () => generation,
		subscribe: (on, topic = "overview") => {
			if (on === topics[topic]) {
				return
			}

			topics[topic] = on
			subscribed = topics.mounts

			if (current?.ready === true) {
				send(current, { t: "subscribe", ...topics })
			}

			ensure(on ? `subscribed (${topic})` : `unsubscribed (${topic})`)
		},
		reconnectSocket: () => {
			if (current?.ready === true && !current.revoked) {
				send(current, { t: "reconnectSocket" })
			}
		},
		setNetworkOnline: online => {
			if (online === networkOnline) {
				return
			}

			networkOnline = online

			if (current !== null) {
				send(current, { t: "network", online })
			}
		},
		setSpeed: speed => {
			latestSpeed = speed

			// The host applies it whenever its clients exist; init, sent first, builds them.
			if (current !== null) {
				send(current, { t: "speed", ...speed })
			}
		},
		setNotifications: config => {
			if (JSON.stringify(config) === JSON.stringify(notifications)) {
				return
			}

			notifications = config

			if (current !== null) {
				send(current, { t: "notifications", config })
			}
		},
		notificationsStale: () => {
			if (current !== null && !current.revoked) {
				send(current, { t: "notificationsStale" })
			}
		},
		restart: (reason, due) => {
			void serial(async () => {
				if (current === null || quitting || signingOut || !due()) {
					return
				}

				deps.log.info(`native: restarting (${reason})`)
				await stopChild(current)
				await evaluate(reason)
			})
		},
		retry: () => {
			stuck = false
			crashes.reset()
			clearTimeout(retryTimer)
			retryTimer = undefined
			ensure("retry")
		},
		user: async () => {
			const read = await readVault()

			return read.status === "present" ? userOf(read.blob) : null
		},
		state: () => state,
		active: () => current !== null,
		stop: () => {
			quitting = true
			clearTimeout(sessionTimer)
			clearTimeout(retryTimer)
			clearIdle()
			cutWait?.()

			return serial(async () => {
				if (current !== null) {
					await stopChild(current)
				}
			})
		}
	}
}
