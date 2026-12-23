import type { JsClient, JsRcloneDaemon, RcloneExit, RcloneStats } from "@filen/sdk-rs"
import type { DesktopMountsRole, DesktopMountsRoleState } from "@filen/shared/desktop"
import {
	driveLetterSchema,
	type FromNative,
	type MountsOp,
	type NativeMountsDesired,
	type NativeMountsError,
	type NativeMountsStatus,
	type NativeOpArgs,
	type NativeOpResult
} from "../../shared/nativeProtocol.ts"
import { serialQueue } from "../../shared/serial.ts"
import type { NativeSdk } from "../addon.ts"
import { cacheUsage } from "./cacheUsage.ts"
import { classifyMounts, MountsError, notMounted } from "./errors.ts"
import { DAEMON_STOP_GRACE_MS, drainCache, type LegacyContext, quiesceLegacy } from "./legacy.ts"
import { daemonKey, type RoleSpec, serveOptions, vfsTuning, type WantedRole, wantedRoles } from "./reconcile.ts"
import { createStatsPoller, EMPTY_STATS, IDLE_POLL_MS, mountsStats, sameMountPoint, SUBSCRIBED_POLL_MS, uploadsOf } from "./stats.ts"

// After rclone exits by itself the host starts it again: 1 s, doubling to 5 min; five exits within 10 min and the
// roles go into error until main applies again.
export const CRASH_BACKOFF_MS = 1000
export const CRASH_BACKOFF_MAX_MS = 5 * 60_000
export const CRASH_WINDOW_MS = 10 * 60_000
export const CRASH_LIMIT = 5

export type MountsOpHandlers = { [K in MountsOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

export interface MountsHostDeps {
	sdk: NativeSdk
	client: Pick<JsClient, "startRcloneDaemon">
	platform: NodeJS.Platform
	userAgent: string
	verifyBinary(path: string): Promise<boolean>
	// Whether a working mount is at a directory (macOS and Linux).
	mountedAt(dir: string): Promise<boolean>
	post(message: Extract<FromNative, { t: "mounts" | "mountsStats" }>): void
	now(): number
	// The server no longer takes the session.
	onAuthFailed(): void
	log: { info(message: string): void; warn(message: string): void }
}

export interface MountsHost {
	ops: MountsOpHandlers
	// A page shows the stats: they are read and posted at 1 Hz.
	subscribe(on: boolean): void
	// The server is reachable again: the roles in error are re-applied to the last desired state. Never rejects.
	retryFailed(): Promise<void>
	// Stops every rclone this host runs (no drain: the cache keeps what is not uploaded); nothing starts afterwards.
	shutdown(): Promise<void>
}

interface RoleRun {
	role: DesktopMountsRole
	key: string
	spec: RoleSpec
	state: DesktopMountsRoleState
	error: NativeMountsError | null
	// What rclone reported once the role ran: the serve's id, the drive's mount point. Kept in error while rclone may
	// still have it: a stop that failed.
	serveId: string | null
	mounted: string | null
}

interface DaemonRun {
	daemon: JsRcloneDaemon
	key: string
	stateDir: string
	cacheDir: string
	// Stopped on purpose: its exit is no crash.
	stopping: boolean
	// Mount points of drives unmounted outside the app. The SDK still lists them and refuses to mount there again until
	// it is asked to unmount them.
	lost: Set<string>
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

// The mounts half of the native host: one rclone for every role, reconciled to the last desired state main sent.
export function createMountsHost(deps: MountsHostDeps): MountsHost {
	const { sdk, log } = deps
	const queue = serialQueue()
	const roles = new Map<DesktopMountsRole, RoleRun>()
	const drains = new Set<Promise<unknown>>()
	const abort = new AbortController()
	let daemon: DaemonRun | null = null
	// What the daemon's caches hold; null while no rclone runs.
	let uploads: NativeMountsStatus["uploads"] = null
	let desired: NativeMountsDesired | null = null
	let subscribed = false
	let closed = false
	let lastPosted: string | null = null
	let crashes: number[] = []
	let retryTimer: NodeJS.Timeout | null = null
	// The stop of the last rclone that exited by itself; never rejects.
	let released: Promise<void> = Promise.resolve()
	const legacy: LegacyContext = { sdk, client: deps.client, userAgent: deps.userAgent, verifyBinary: deps.verifyBinary, log }

	const poller = createStatsPoller(
		() => (closed || daemon === null ? null : subscribed ? SUBSCRIBED_POLL_MS : IDLE_POLL_MS),
		async () => {
			const run = daemon

			if (run === null) {
				return
			}

			try {
				const stats = await readStats(run)

				if (stats !== null && subscribed && !closed) {
					deps.post({ t: "mountsStats", stats: mountsStats(stats) })
				}
			} catch {
				// rclone is stopping or gone; its exit reports itself.
			}
		}
	)

	function status(): NativeMountsStatus {
		return { roles: [...roles.values()].map(({ role, state, error }) => ({ role, state, error })), uploads }
	}

	// Posts the status when it differs from the last one posted.
	function publish(): void {
		const next = status()
		const json = JSON.stringify(next)

		if (json !== lastPosted && !closed) {
			lastPosted = json
			deps.post({ t: "mounts", status: next })
		}
	}

	function fail(error: unknown): NativeMountsError {
		const failure = classifyMounts(sdk, error)

		if (failure === "unauthenticated") {
			deps.onAuthFailed()

			return { code: "unauthenticated" }
		}

		return failure
	}

	// The SDK's own words for a failed call, which its error's `message` does not hold.
	function reason(error: unknown): string {
		const failure = classifyMounts(sdk, error)

		return failure === "unauthenticated" ? failure : (failure.message ?? failure.code)
	}

	// Reads the stats and takes from them the uploads, and a drive that went from under rclone (unmounted by the user or
	// the OS). Null when `run` was stopped or crashed meanwhile.
	async function readStats(run: DaemonRun): Promise<RcloneStats | null> {
		const listed = roles.get("drive")
		// Only stats asked for once the drive ran tell that it is gone.
		const drive = listed?.state === "running" ? listed : null
		const stats = await run.daemon.stats()

		if (daemon !== run) {
			return null
		}

		uploads = uploadsOf(stats)

		const mounted = drive?.mounted ?? null

		if (drive?.state === "running" && mounted !== null && !stats.mounts.some(point => sameMountPoint(point, mounted, deps.platform))) {
			log.warn("mounts: the drive was unmounted outside the app")
			run.lost.add(mounted)
			drive.mounted = null
			drive.state = "error"
			drive.error = { code: "driveUnmounted" }
			releaseSoon(run, mounted)
		}

		publish()

		return stats
	}

	async function refreshUploads(): Promise<void> {
		const run = daemon

		if (run === null) {
			return
		}

		try {
			await readStats(run)
		} catch (error) {
			log.warn(`mounts: rclone's stats unavailable: ${describe(error)}`)
		}
	}

	// The SDK holds an exited rclone's cache, and leaves its mounts, until it is stopped: no other one starts on the
	// cache before that.
	async function release(run: DaemonRun): Promise<void> {
		run.stopping = true

		try {
			await run.daemon.stop({ graceMs: DAEMON_STOP_GRACE_MS })
		} catch (error) {
			log.warn(`mounts: the crashed rclone was not released cleanly: ${reason(error)}`)
		}
	}

	function crashed(run: DaemonRun, exit: RcloneExit): void {
		if (daemon !== run || run.stopping || exit.tag === "Stopped") {
			return
		}

		daemon = null
		uploads = null
		released = release(run)
		log.warn(`mounts: rclone exited by itself (code ${String(exit.inner.code ?? "none")}): ${exit.inner.stderrTail}`)

		const at = deps.now()

		crashes = [...crashes.filter(time => at - time < CRASH_WINDOW_MS), at]

		const gaveUp = crashes.length >= CRASH_LIMIT

		for (const role of roles.values()) {
			role.serveId = null
			role.mounted = null
			role.state = gaveUp ? "error" : "starting"
			role.error = gaveUp ? { code: "daemonUnstable" } : null
		}

		publish()
		poller.refresh()

		if (!gaveUp && !closed) {
			const delay = Math.min(CRASH_BACKOFF_MS * 2 ** (crashes.length - 1), CRASH_BACKOFF_MAX_MS)

			retryTimer = setTimeout(() => {
				retryTimer = null

				const again = desired

				if (again !== null) {
					void queue(() => reconcile(again)).catch((error: unknown) => {
						log.warn(`mounts: rclone not restarted: ${describe(error)}`)
					})
				}
			}, delay)
		}
	}

	async function startDaemon(target: NativeMountsDesired): Promise<DaemonRun> {
		if (!(await deps.verifyBinary(target.binary.path))) {
			throw new MountsError({ code: "binaryInvalid" })
		}

		const handle = await deps.client.startRcloneDaemon({
			binaryPath: target.binary.path,
			stateDir: target.stateDir,
			cacheDir: target.cacheDir,
			userAgent: deps.userAgent,
			vfs: vfsTuning(target.tuning),
			...(target.binary.sha256 === null ? {} : { binarySha256: target.binary.sha256 }),
			...(target.logFile === null ? {} : { logFile: target.logFile })
		})
		const run: DaemonRun = {
			daemon: handle,
			key: daemonKey(target),
			stateDir: target.stateDir,
			cacheDir: target.cacheDir,
			stopping: false,
			lost: new Set()
		}

		void handle.exited().then(exit => {
			crashed(run, exit)
		})
		log.info(`mounts: rclone started (pid ${String(handle.pid())})`)

		return run
	}

	async function stopDaemon(): Promise<void> {
		const run = daemon

		if (run === null) {
			return
		}

		run.stopping = true

		const started = deps.now()

		log.info("mounts: stopping rclone")

		for (const role of roles.values()) {
			if (role.state === "running") {
				role.state = "stopping"
			}
		}

		publish()

		try {
			const report = await run.daemon.stop({ graceMs: DAEMON_STOP_GRACE_MS })

			log.info(
				`mounts: rclone stopped in ${String(deps.now() - started)} ms (${String(report.pendingUploads)} uploads kept${report.forced ? ", killed" : ""})`
			)
		} catch (error) {
			log.warn(`mounts: rclone did not stop cleanly: ${describe(error)}`)
		}

		if (daemon === run) {
			daemon = null
		}

		// Every role went with rclone.
		uploads = null
		roles.clear()
		poller.refresh()
	}

	async function unmount(run: DaemonRun, mountPoint: string): Promise<void> {
		try {
			await run.daemon.unmount(mountPoint)
		} catch (error) {
			if (!notMounted(sdk, error)) {
				throw error
			}
		}
	}

	// rclone takes a server off its list also when stopping it failed, and refuses every later stop of it: only one it
	// still lists, or may list, did not stop.
	async function stopServe(run: DaemonRun, id: string): Promise<void> {
		try {
			await run.daemon.stopServe(id)
		} catch (error) {
			const stats = await run.daemon.stats().catch(() => null)

			if (stats === null || stats.serves.some(serve => serve.id === id)) {
				throw error
			}

			log.warn(`mounts: a server did not stop cleanly: ${reason(error)}`)
		}
	}

	// A role that keeps running when its stop failed (a busy drive) stays listed, in error, and is stopped again by the
	// next apply.
	async function stopRole(run: DaemonRun, role: RoleRun): Promise<void> {
		const started = deps.now()

		try {
			if (role.mounted !== null) {
				await unmount(run, role.mounted)
			} else if (role.serveId !== null) {
				await stopServe(run, role.serveId)
			}

			roles.delete(role.role)
			log.info(`mounts: ${role.role} stopped in ${String(deps.now() - started)} ms`)
		} catch (error) {
			role.state = "error"
			role.error = fail(error)
		}
	}

	// Has the SDK take a lost drive off its list, so that it mounts there again. On Windows this fails while something
	// else uses the letter, and the mount itself is then refused with the reason. Elsewhere the SDK forces off whatever is
	// mounted there, so it is not asked while something else is.
	async function releaseLost(run: DaemonRun, mountPoint: string): Promise<void> {
		if (!run.lost.has(mountPoint)) {
			return
		}

		if (deps.platform !== "win32" && (await deps.mountedAt(mountPoint))) {
			throw new MountsError({ code: "mountPointInUse" })
		}

		try {
			await unmount(run, mountPoint)
			run.lost.delete(mountPoint)
		} catch (error) {
			log.warn(`mounts: the lost drive was not released: ${reason(error)}`)
		}
	}

	// The SDK forces off whatever is at a mount point on its list once rclone stops or its host dies, so a lost drive
	// comes off it while its directory is still free. On Windows nothing is forced off then.
	function releaseSoon(run: DaemonRun, mountPoint: string): void {
		if (deps.platform === "win32") {
			return
		}

		queue(async () => {
			if (daemon === run && !run.stopping) {
				await releaseLost(run, mountPoint)
			}
		}).catch((error: unknown) => {
			log.warn(`mounts: the lost drive was not released: ${reason(error)}`)
		})
	}

	async function startRole(run: DaemonRun, role: RoleRun): Promise<void> {
		try {
			if (role.spec.kind === "drive") {
				await releaseLost(run, role.spec.options.mountPoint)
				role.mounted = (await run.daemon.mount(role.spec.options)).mountPoint
			} else {
				role.serveId = (await run.daemon.startServe(serveOptions(sdk, role.spec.serve))).id
			}

			role.state = "running"
			role.error = null
		} catch (error) {
			role.state = "error"
			role.error = fail(error)
		}
	}

	function holdsInstance(role: RoleRun): boolean {
		return role.mounted !== null || role.serveId !== null
	}

	// Stops what is no longer wanted or changed, then starts what is wanted and not running: new roles, and roles in
	// error (an unchanged apply retries them, stopping first what rclone still has of them). rclone starts with the
	// first wanted role and stops with the last.
	async function reconcile(target: NativeMountsDesired): Promise<NativeMountsStatus> {
		if (closed) {
			throw new MountsError({ code: "hostUnavailable" })
		}

		desired = target

		const wanted = wantedRoles(target)

		if (daemon !== null && (wanted.size === 0 || daemon.key !== daemonKey(target))) {
			await stopDaemon()
		}

		const current = daemon
		const leaving = [...roles.values()].filter(
			role => wanted.get(role.role)?.key !== role.key || (role.state === "error" && holdsInstance(role))
		)

		if (leaving.length > 0) {
			for (const role of leaving) {
				role.state = "stopping"
			}

			publish()

			await Promise.all(
				leaving.map(role => {
					if (current === null) {
						roles.delete(role.role)

						return Promise.resolve()
					}

					return stopRole(current, role)
				})
			)
		}

		// A role whose old instance did not stop waits for it.
		const starting = [...wanted.values()]
			.filter((role: WantedRole) => {
				const listed = roles.get(role.role)

				return listed === undefined || (listed.key === role.key && listed.state !== "running" && !holdsInstance(listed))
			})
			.map((role): RoleRun => ({ ...role, state: "starting", error: null, serveId: null, mounted: null }))

		if (starting.length === 0) {
			publish()

			return status()
		}

		for (const role of starting) {
			roles.set(role.role, role)
		}

		publish()

		let run = daemon

		if (run === null) {
			await released

			if (closed) {
				throw new MountsError({ code: "hostUnavailable" })
			}

			try {
				run = await startDaemon(target)
			} catch (error) {
				const failure = fail(error)

				log.warn(`mounts: rclone not started: ${failure.code}${failure.message === undefined ? "" : `: ${failure.message}`}`)

				for (const role of starting) {
					role.state = "error"
					role.error = failure
				}

				publish()

				return status()
			}

			if (closed) {
				run.stopping = true
				await run.daemon.stop({ graceMs: DAEMON_STOP_GRACE_MS }).catch(() => undefined)

				throw new MountsError({ code: "hostUnavailable" })
			}

			daemon = run
		}

		const started = run

		await Promise.all(starting.map(role => startRole(started, role)))

		for (const role of starting) {
			if (role.error !== null) {
				log.warn(
					`mounts: ${role.role} not started: ${role.error.code}${role.error.message === undefined ? "" : `: ${role.error.message}`}`
				)
			}
		}

		await refreshUploads()
		poller.refresh()
		publish()

		return status()
	}

	function track<T>(job: Promise<T>): Promise<T> {
		drains.add(job)

		return job.finally(() => drains.delete(job))
	}

	// main's apply and a retry once the server is reachable again: a restart backoff gives way to it, and the crash
	// count starts over.
	function applyAfresh(target: NativeMountsDesired): Promise<NativeMountsStatus> {
		crashes = []

		if (retryTimer !== null) {
			clearTimeout(retryTimer)
			retryTimer = null
		}

		return reconcile(target)
	}

	const ops: MountsOpHandlers = {
		mountsApply: ({ desired: target }) => queue(() => applyAfresh(target)),
		mountsStatus: async () => {
			await refreshUploads()

			return status()
		},
		mountsStats: async () => {
			const run = daemon

			return run === null ? EMPTY_STATS : mountsStats(await run.daemon.stats())
		},
		driveLetters: async () => (await sdk.rcloneAvailableDriveLetters()).filter(letter => driveLetterSchema.allows(letter)),
		cacheUsage: ({ dir }) => cacheUsage(dir),
		// rclone refuses while a daemon runs on the cache or a file in it is not uploaded yet. One a crashed host left
		// running on `stateDir` is stopped first.
		clearCache: ({ stateDir, dir }) =>
			queue(async () => {
				if (daemon !== null && (daemon.stateDir === stateDir || daemon.cacheDir === dir)) {
					throw new MountsError({ code: "unknown", message: "The cache is in use." })
				}

				await released
				await sdk.rcloneRecoverStale(stateDir)
				await sdk.rcloneClearCache(stateDir, dir)

				return null
			}),
		quiesceLegacy: args => quiesceLegacy(legacy, args),
		drainCache: args => {
			if (closed) {
				return Promise.reject(new MountsError({ code: "hostUnavailable" }))
			}

			return track(drainCache(legacy, args, abort.signal, deps.now))
		}
	}

	return {
		ops,
		subscribe: on => {
			subscribed = on
			poller.refresh()
		},
		// Decided inside the queued job, where it cannot go stale; a host shutting down does nothing, silently.
		retryFailed: async () => {
			try {
				await queue(async () => {
					const target = desired

					if (closed || target === null || ![...roles.values()].some(role => role.state === "error")) {
						return
					}

					await applyAfresh(target)
				})
			} catch (error) {
				// A shutdown during the retry is its own reason.
				if (!closed) {
					log.warn(`mounts: retry after reconnect failed: ${describe(error)}`)
				}
			}
		},
		shutdown: async () => {
			if (closed) {
				return
			}

			closed = true
			abort.abort()
			poller.stop()

			if (retryTimer !== null) {
				clearTimeout(retryTimer)
				retryTimer = null
			}

			await Promise.all([stopDaemon(), released, ...[...drains].map(job => job.catch(() => undefined))])
		}
	}
}
