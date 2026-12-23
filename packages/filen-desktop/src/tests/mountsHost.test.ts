import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_TUNING, type FromNative, type NativeMountsDesired } from "../shared/nativeProtocol.ts"
import { createBinaryCheck, TEAM_REQUIREMENT } from "../native/mounts/binaryCheck.ts"
import { allocatedBytes, cacheUsage } from "../native/mounts/cacheUsage.ts"
import { classifyMounts } from "../native/mounts/errors.ts"
import { CRASH_BACKOFF_MS, CRASH_LIMIT, createMountsHost } from "../native/mounts/host.ts"
import { DRAIN_POLL_MS } from "../native/mounts/legacy.ts"
import { mountedAt } from "../native/mounts/mountedAt.ts"
import { IDLE_POLL_MS, SUBSCRIBED_POLL_MS } from "../native/mounts/stats.ts"
import { fakeRclone, fakeSdk, rcloneError, rcloneStats, sdkError } from "./nativeFakes.ts"

const BASIC = { kind: "basic", user: "filen-0a1b2c3d", password: "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0" } as const
const WEBDAV = { protocol: "webdav", host: "127.0.0.1", port: 1900, auth: BASIC, tls: null, readOnly: false } as const

const DESIRED: NativeMountsDesired = {
	binary: { path: "/app/rclone/rclone", sha256: null },
	stateDir: "/data/mounts/1/state",
	cacheDir: "/data/mounts/1/cache",
	logFile: "/data/logs/rclone.log",
	tuning: DEFAULT_TUNING,
	drive: { mountPoint: "/Users/u/Filen", readOnly: false },
	serves: [WEBDAV]
}

const NOTHING: NativeMountsDesired = { ...DESIRED, drive: null, serves: [] }

function harness(
	options: {
		platform?: NodeJS.Platform
		verified?: boolean
		verifyBinary?: () => Promise<boolean>
		mountedAt?: (dir: string) => Promise<boolean>
		post?: (message: FromNative) => void
	} = {}
) {
	const rclone = fakeRclone()
	const posted: FromNative[] = []
	const onAuthFailed = vi.fn()
	const warn = vi.fn()
	const host = createMountsHost({
		sdk: rclone.nativeSdk,
		client: rclone.client as never,
		platform: options.platform ?? "darwin",
		userAgent: "filen-desktop/4.0.0",
		verifyBinary: options.verifyBinary ?? (() => Promise.resolve(options.verified ?? true)),
		mountedAt: options.mountedAt ?? (() => Promise.resolve(false)),
		post: message => {
			options.post?.(message)
			posted.push(message)
		},
		now: Date.now,
		onAuthFailed,
		log: { info: () => undefined, warn }
	})
	const statuses = () => posted.flatMap(message => (message.t === "mounts" ? [message.status] : []))
	const stats = () => posted.filter(message => message.t === "mountsStats")

	return { ...rclone, host, posted, statuses, stats, onAuthFailed, warn, daemon: (at = -1) => rclone.daemons.at(at) }
}

const states = (status: { roles: { role: string; state: string }[] }) =>
	Object.fromEntries(status.roles.map(role => [role.role, role.state]))

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("mountsHost", () => {
	it("daemon starts with the first role and stops with the last", async () => {
		const { host, client, daemon } = harness()

		expect(await host.ops.mountsApply({ desired: NOTHING })).toEqual({ roles: [], uploads: null })
		expect(client.startRcloneDaemon).not.toHaveBeenCalled()

		const running = await host.ops.mountsApply({ desired: DESIRED })

		expect(states(running)).toEqual({ drive: "running", webdav: "running" })
		expect(running.uploads).toEqual({ pending: 0, errored: 0 })
		expect(client.startRcloneDaemon).toHaveBeenCalledTimes(1)
		expect(client.startRcloneDaemon).toHaveBeenCalledWith({
			binaryPath: "/app/rclone/rclone",
			stateDir: DESIRED.stateDir,
			cacheDir: DESIRED.cacheDir,
			logFile: "/data/logs/rclone.log",
			userAgent: "filen-desktop/4.0.0",
			vfs: {
				cacheMaxSize: 32n * 1024n ** 3n,
				cacheMinFreeSpace: 16n * 1024n ** 3n,
				cacheMaxAgeSecs: 720n * 3600n,
				dirCacheTimeSecs: 15
			}
		})
		expect(daemon()?.daemon.mount).toHaveBeenCalledWith({ mountPoint: "/Users/u/Filen", readOnly: false })
		expect(daemon()?.daemon.startServe).toHaveBeenCalledWith({
			protocol: fakeSdk.ServeProtocol.Webdav,
			host: "127.0.0.1",
			port: 1900,
			auth: { tag: "Basic", inner: { user: BASIC.user, password: BASIC.password } },
			readOnly: false
		})

		// One role left: rclone keeps running, the other role stops.
		expect(states(await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } }))).toEqual({ webdav: "running" })
		expect(daemon()?.daemon.unmount).toHaveBeenCalledWith("/Users/u/Filen")
		expect(daemon()?.daemon.stop).not.toHaveBeenCalled()

		expect(await host.ops.mountsApply({ desired: NOTHING })).toEqual({ roles: [], uploads: null })
		expect(daemon()?.daemon.stop).toHaveBeenCalledTimes(1)
		expect(client.startRcloneDaemon).toHaveBeenCalledTimes(1)
	})

	it("apply is idempotent", async () => {
		const { host, client, daemon, statuses } = harness()

		const first = await host.ops.mountsApply({ desired: DESIRED })
		const posts = statuses().length
		const again = await host.ops.mountsApply({ desired: DESIRED })

		expect(again).toEqual(first)
		expect(client.startRcloneDaemon).toHaveBeenCalledTimes(1)
		expect(daemon()?.daemon.mount).toHaveBeenCalledTimes(1)
		expect(daemon()?.daemon.startServe).toHaveBeenCalledTimes(1)
		// Nothing changed, so nothing new is pushed.
		expect(statuses()).toHaveLength(posts)
	})

	it("pushes the transitions and serializes concurrent applies", async () => {
		const { host, statuses, daemon } = harness()

		await Promise.all([host.ops.mountsApply({ desired: DESIRED }), host.ops.mountsApply({ desired: DESIRED })])

		expect(daemon()?.daemon.mount).toHaveBeenCalledTimes(1)
		expect(statuses().map(states)).toEqual([
			{ drive: "starting", webdav: "starting" },
			{ drive: "running", webdav: "running" }
		])
		expect(statuses().at(-1)?.uploads).toEqual({ pending: 0, errored: 0 })
	})

	it("an errored role is retried on an unchanged apply", async () => {
		const { host, daemons } = harness()

		await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } })

		const running = daemons[0]

		running?.daemon.startServe.mockRejectedValueOnce(rcloneError({ tag: "PortInUse", inner: { port: 1900 } }))

		const refused = await host.ops.mountsApply({ desired: { ...DESIRED, serves: [{ ...WEBDAV, port: 1901 }] } })

		expect(refused.roles.find(role => role.role === "webdav")).toEqual({ role: "webdav", state: "error", error: { code: "portInUse" } })
		expect(refused.roles.find(role => role.role === "drive")?.state).toBe("running")

		const retried = await host.ops.mountsApply({ desired: { ...DESIRED, serves: [{ ...WEBDAV, port: 1901 }] } })

		expect(states(retried)).toEqual({ drive: "running", webdav: "running" })
		// The drive was not touched again.
		expect(running?.daemon.mount).toHaveBeenCalledTimes(1)
	})

	// The webdav role in error (its port taken), the drive running.
	async function failedServe(h: ReturnType<typeof harness>) {
		await h.host.ops.mountsApply({ desired: { ...DESIRED, drive: null } })

		const running = h.daemons[0]

		running?.daemon.startServe.mockRejectedValueOnce(rcloneError({ tag: "PortInUse", inner: { port: 1900 } }))
		await h.host.ops.mountsApply({ desired: { ...DESIRED, serves: [{ ...WEBDAV, port: 1901 }] } })

		return running
	}

	it("retryFailed re-applies the roles in error", async () => {
		const h = harness()
		const running = await failedServe(h)

		await h.host.retryFailed()

		const last = h.statuses().at(-1)

		expect(last === undefined ? undefined : states(last)).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.mount).toHaveBeenCalledTimes(1)
	})

	it("retryFailed does nothing while no role is in error", async () => {
		const h = harness()
		const running = await failedServe(h)

		await h.host.retryFailed()

		const serves = running?.daemon.startServe.mock.calls.length

		await h.host.retryFailed()
		expect(running?.daemon.startServe.mock.calls.length).toBe(serves)
	})

	it("retryFailed does nothing before the first apply", async () => {
		const { host, client } = harness()

		await expect(host.retryFailed()).resolves.toBeUndefined()
		expect(client.startRcloneDaemon).not.toHaveBeenCalled()
	})

	it("retryFailed does nothing after shutdown", async () => {
		const h = harness()

		await failedServe(h)
		await h.host.shutdown()

		const starts = h.daemons.length

		await expect(h.host.retryFailed()).resolves.toBeUndefined()
		expect(h.daemons).toHaveLength(starts)
	})

	it("a retry queued behind an apply that fixed the errors starts nothing", async () => {
		const h = harness()
		const running = await failedServe(h)
		const serves = running?.daemon.startServe.mock.calls.length ?? 0
		const fixed = h.host.ops.mountsApply({ desired: { ...DESIRED, serves: [{ ...WEBDAV, port: 1902 }] } })
		const retry = h.host.retryFailed()

		await Promise.all([fixed, retry])

		// The apply started webdav on its new port; the retry found nothing in error.
		expect(running?.daemon.startServe).toHaveBeenCalledTimes(serves + 1)
		expect(h.daemons).toHaveLength(1)
	})

	it("a failed retry is logged and still resolves", async () => {
		let failing = false
		const h = harness({
			post: () => {
				if (failing) {
					throw new Error("port closed")
				}
			}
		})

		await failedServe(h)
		failing = true

		await expect(h.host.retryFailed()).resolves.toBeUndefined()
		expect(h.warn).toHaveBeenCalledWith("mounts: retry after reconnect failed: port closed")
	})

	it("a shutdown during the retry is not logged as a failed retry", async () => {
		let verified: ((ok: boolean) => void) | undefined
		let calls = 0
		const h = harness({
			verifyBinary: () => {
				calls++

				return calls === 1 ? Promise.resolve(true) : new Promise<boolean>(resolve => (verified = resolve))
			}
		})

		h.client.startRcloneDaemon.mockRejectedValueOnce(rcloneError({ tag: "UnsupportedVersion", inner: { found: "1.60.0" } }))
		await h.host.ops.mountsApply({ desired: DESIRED })

		const retry = h.host.retryFailed()

		await vi.waitFor(() => {
			expect(verified).toBeDefined()
		})
		await h.host.shutdown()
		verified?.(true)

		await expect(retry).resolves.toBeUndefined()
		// The daemon it started after the shutdown was stopped again.
		expect(h.daemon()?.daemon.stop).toHaveBeenCalledTimes(1)
		expect(h.warn).not.toHaveBeenCalledWith(expect.stringContaining("retry after reconnect failed"))
	})

	it("tuning change restarts roles", async () => {
		const { host, daemons } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		const status = await host.ops.mountsApply({ desired: { ...DESIRED, tuning: { ...DEFAULT_TUNING, cacheMaxGiB: 64 } } })

		expect(daemons).toHaveLength(2)
		expect(daemons[0]?.daemon.stop).toHaveBeenCalledTimes(1)
		expect(daemons[1]?.daemon.mount).toHaveBeenCalledTimes(1)
		expect(daemons[1]?.daemon.startServe).toHaveBeenCalledTimes(1)
		expect(states(status)).toEqual({ drive: "running", webdav: "running" })
	})

	it("a changed serve restarts only that serve", async () => {
		const { host, daemon } = harness()

		await host.ops.mountsApply({ desired: DESIRED })
		await host.ops.mountsApply({ desired: { ...DESIRED, serves: [{ ...WEBDAV, readOnly: true }] } })

		expect(daemon()?.daemon.stopServe).toHaveBeenCalledWith("serve-1")
		expect(daemon()?.daemon.startServe).toHaveBeenCalledTimes(2)
		expect(daemon()?.daemon.unmount).not.toHaveBeenCalled()
	})

	it("a replaced certificate at the same paths restarts only its serve", async () => {
		const { host, daemon } = harness()
		const secured = (fingerprint: string): NativeMountsDesired => ({
			...DESIRED,
			serves: [{ ...WEBDAV, tls: { cert: "/tls/webdav.crt", key: "/tls/webdav.key", fingerprint } }]
		})

		await host.ops.mountsApply({ desired: secured("AA:BB") })
		await host.ops.mountsApply({ desired: secured("AA:BB") })
		expect(daemon()?.daemon.startServe).toHaveBeenCalledTimes(1)

		expect(states(await host.ops.mountsApply({ desired: secured("CC:DD") }))).toEqual({ drive: "running", webdav: "running" })
		expect(daemon()?.daemon.stopServe).toHaveBeenCalledTimes(1)
		expect(daemon()?.daemon.startServe).toHaveBeenCalledTimes(2)
		// The SDK takes the two paths only.
		expect(daemon()?.daemon.startServe).toHaveBeenLastCalledWith(
			expect.objectContaining({ tls: { certPath: "/tls/webdav.crt", keyPath: "/tls/webdav.key" } })
		)
		expect(daemon()?.daemon.mount).toHaveBeenCalledTimes(1)
	})

	it("a server rclone took off its list counts as stopped although its stop failed", async () => {
		const { host, daemon } = harness()
		const off = { ...DESIRED, serves: [] }

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		// rclone drops a server whose shutdown failed, and answers every later stop with "not found".
		const dropped = (id: string) => {
			if (running !== undefined) {
				running.state.served = running.state.served.filter(serve => serve.id !== id)
			}

			return Promise.reject(sdkError(fakeSdk.ErrorKind.Io, "use of closed network connection"))
		}

		running?.daemon.stopServe.mockImplementationOnce(dropped).mockImplementationOnce(dropped)

		const moved = { ...DESIRED, serves: [{ ...WEBDAV, port: 1901 }] }

		expect(states(await host.ops.mountsApply({ desired: moved }))).toEqual({ drive: "running", webdav: "running" })
		expect(states(await host.ops.mountsApply({ desired: off }))).toEqual({ drive: "running" })
		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.stopServe).toHaveBeenCalledTimes(2)
		expect(running?.daemon.startServe).toHaveBeenCalledTimes(3)
	})

	it("a server that did not stop, or may not have, stays in error and is stopped before it starts again", async () => {
		const { host, daemon } = harness()
		const off = { ...DESIRED, serves: [] }
		const failed = sdkError(fakeSdk.ErrorKind.Io, "rclone did not answer")
		const inError = { role: "webdav", state: "error", error: { code: "unknown", message: "rclone did not answer" } }

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		running?.daemon.stopServe.mockRejectedValueOnce(failed).mockRejectedValueOnce(failed)
		expect((await host.ops.mountsApply({ desired: off })).roles.find(role => role.role === "webdav")).toEqual(inError)

		running?.daemon.stats.mockRejectedValueOnce(failed)
		expect((await host.ops.mountsApply({ desired: off })).roles.find(role => role.role === "webdav")).toEqual(inError)

		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.stopServe).toHaveBeenCalledTimes(3)
		expect(running?.state.served).toHaveLength(1)
	})

	it("a drive that does not unmount stays listed in error and is stopped again on the next apply", async () => {
		const { host, daemon } = harness()

		await host.ops.mountsApply({ desired: DESIRED })
		daemon()?.daemon.unmount.mockRejectedValueOnce(sdkError(fakeSdk.ErrorKind.Io, "resource busy"))

		const busy = await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } })

		expect(busy.roles.find(role => role.role === "drive")).toEqual({
			role: "drive",
			state: "error",
			error: { code: "unknown", message: "resource busy" }
		})
		expect(states(await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } }))).toEqual({ webdav: "running" })
		expect(daemon()?.daemon.unmount).toHaveBeenCalledTimes(2)
	})

	it("a drive that did not unmount is unmounted before it is mounted again, and stays stoppable", async () => {
		const { host, daemon } = harness()
		const off = { ...DESIRED, drive: null }
		const busy = sdkError(fakeSdk.ErrorKind.Io, "resource busy")

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		running?.daemon.unmount.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
		await host.ops.mountsApply({ desired: off })

		// Wanted again while it still does not unmount: it is not mounted over the old one.
		expect((await host.ops.mountsApply({ desired: DESIRED })).roles.find(role => role.role === "drive")).toEqual({
			role: "drive",
			state: "error",
			error: { code: "unknown", message: "resource busy" }
		})
		expect(running?.daemon.mount).toHaveBeenCalledTimes(1)

		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.unmount).toHaveBeenCalledTimes(3)
		expect(running?.daemon.mount).toHaveBeenCalledTimes(2)

		expect(states(await host.ops.mountsApply({ desired: off }))).toEqual({ webdav: "running" })
		expect(running?.daemon.unmount).toHaveBeenCalledTimes(4)
		expect(running?.state.mounts).toEqual([])
	})

	it("a drive the SDK took off its list before its unmount failed is mounted again", async () => {
		const { host, daemon } = harness()
		const off = { ...DESIRED, drive: null }

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		// The drive is gone and off the list; only the pidfile was not written.
		running?.daemon.unmount.mockImplementationOnce((mountPoint: string) => {
			running.state.recorded.delete(mountPoint)
			running.state.mounts = []

			return Promise.reject(sdkError(fakeSdk.ErrorKind.Io, "no space left on device"))
		})

		expect(states(await host.ops.mountsApply({ desired: off }))).toEqual({ drive: "error", webdav: "running" })
		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.mount).toHaveBeenCalledTimes(2)
		expect(running?.state.mounts).toEqual(["/Users/u/Filen"])
	})

	it("crash backs off and re-applies", async () => {
		const { host, daemons, statuses } = harness()

		await host.ops.mountsApply({ desired: DESIRED })
		daemons[0]?.crash()
		await vi.advanceTimersByTimeAsync(0)

		expect(states(statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "starting", webdav: "starting" })
		expect(statuses().at(-1)?.uploads).toBeNull()
		expect(daemons).toHaveLength(1)

		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)

		expect(daemons).toHaveLength(2)
		expect(states(statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "running", webdav: "running" })

		// The second crash waits twice as long.
		daemons[1]?.crash()
		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)
		expect(daemons).toHaveLength(2)
		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)
		expect(daemons).toHaveLength(3)
	})

	it("crashing again and again puts the roles in error until main applies", async () => {
		const { host, daemons, statuses } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		for (let crash = 1; crash <= CRASH_LIMIT; crash++) {
			daemons.at(-1)?.crash()
			await vi.advanceTimersByTimeAsync(60_000)
		}

		expect(daemons).toHaveLength(CRASH_LIMIT)
		expect(
			statuses()
				.at(-1)
				?.roles.every(role => role.state === "error")
		).toBe(true)
		expect(
			statuses()
				.at(-1)
				?.roles.map(role => role.error)
		).toEqual([{ code: "daemonUnstable" }, { code: "daemonUnstable" }])

		await vi.advanceTimersByTimeAsync(10 * 60_000)
		expect(daemons).toHaveLength(CRASH_LIMIT)

		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(daemons).toHaveLength(CRASH_LIMIT + 1)
	})

	// The daemon of an applied DESIRED, crashed, with a stop that waits for `release`.
	async function crashedDaemon(h: ReturnType<typeof harness>) {
		await h.host.ops.mountsApply({ desired: DESIRED })

		const dead = h.daemons[0]
		let release: () => void = () => undefined

		dead?.daemon.stop.mockImplementationOnce(async () => {
			await new Promise<void>(resolve => {
				release = resolve
			})
			dead.state.stopped = true

			return { pendingUploads: 0, forced: false }
		})
		dead?.crash()
		await vi.advanceTimersByTimeAsync(0)
		expect(dead?.daemon.stop).toHaveBeenCalledTimes(1)

		return {
			release: () => {
				release()
			}
		}
	}

	it("an apply during the backoff waits until the crashed rclone is released", async () => {
		const h = harness()
		const dead = await crashedDaemon(h)
		const applied = h.host.ops.mountsApply({ desired: DESIRED })

		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)
		expect(h.client.startRcloneDaemon).toHaveBeenCalledTimes(1)
		expect(states(h.statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "starting", webdav: "starting" })

		dead.release()
		expect(states(await applied)).toEqual({ drive: "running", webdav: "running" })
		expect(h.daemons).toHaveLength(2)
	})

	it("clearCache after a crash waits until the crashed rclone is released", async () => {
		const h = harness()
		const dead = await crashedDaemon(h)

		await h.host.ops.mountsApply({ desired: NOTHING })

		const cleared = h.host.ops.clearCache({ stateDir: DESIRED.stateDir, dir: DESIRED.cacheDir })

		await vi.advanceTimersByTimeAsync(0)
		expect(h.sdk.rcloneClearCache).not.toHaveBeenCalled()

		dead.release()
		expect(await cleared).toBeNull()
	})

	it("a shutdown waits until the crashed rclone is released, and a waiting apply starts nothing", async () => {
		const h = harness()
		const dead = await crashedDaemon(h)
		const applied = h.host.ops.mountsApply({ desired: DESIRED })
		const rejected = expect(applied).rejects.toThrow()
		let down = false
		const shutdown = h.host.shutdown().then(() => {
			down = true
		})

		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)
		expect(down).toBe(false)

		dead.release()
		await shutdown
		await rejected
		expect(h.daemons).toHaveLength(1)
	})

	it("a crashed rclone that fails to stop is logged and does not hold back the restart", async () => {
		const h = harness()

		await h.host.ops.mountsApply({ desired: DESIRED })

		const dead = h.daemons[0]

		dead?.daemon.stop.mockImplementationOnce(() => {
			dead.state.stopped = true

			return Promise.reject(new Error("gone"))
		})
		dead?.crash()
		await vi.advanceTimersByTimeAsync(CRASH_BACKOFF_MS)

		expect(h.daemons).toHaveLength(2)
		expect(h.warn).toHaveBeenCalledWith("mounts: the crashed rclone was not released cleanly: gone")
	})

	it("no polling while idle and unsubscribed", async () => {
		const { host, daemon, stats } = harness()

		host.subscribe(true)
		await vi.advanceTimersByTimeAsync(10 * SUBSCRIBED_POLL_MS)
		// No rclone runs, so there is nothing to read.
		expect(stats()).toHaveLength(0)

		await host.ops.mountsApply({ desired: DESIRED })

		const reads = daemon()?.daemon.stats.mock.calls.length ?? 0

		await vi.advanceTimersByTimeAsync(3 * SUBSCRIBED_POLL_MS)
		expect(stats()).toHaveLength(3)

		host.subscribe(false)
		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
		// Unsubscribed: the slow cadence for the tray, and no stats pushed.
		expect(stats()).toHaveLength(3)
		expect(daemon()?.daemon.stats.mock.calls.length).toBeLessThanOrEqual(reads + 5)

		await host.ops.mountsApply({ desired: NOTHING })

		const stopped = daemon()?.daemon.stats.mock.calls.length

		await vi.advanceTimersByTimeAsync(10 * IDLE_POLL_MS)
		expect(daemon()?.daemon.stats.mock.calls.length).toBe(stopped)
	})

	it("posts upload transitions from the slow poll", async () => {
		const { host, daemon, statuses } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		if (running !== undefined) {
			running.state.stats = rcloneStats({ uploadsInProgress: 1, uploadsQueued: 2, erroredFiles: 1 })
		}

		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
		expect(statuses().at(-1)?.uploads).toEqual({ pending: 3, errored: 1 })
		expect((await host.ops.mountsStatus({})).uploads).toEqual({ pending: 3, errored: 1 })
	})

	it("lost drive reported", async () => {
		const { host, daemon, statuses } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		if (running !== undefined) {
			running.state.mounts = []
		}

		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
		expect(
			statuses()
				.at(-1)
				?.roles.find(role => role.role === "drive")
		).toEqual({
			role: "drive",
			state: "error",
			error: { code: "driveUnmounted" }
		})

		// The next apply mounts it again.
		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.mount).toHaveBeenCalledTimes(2)
	})

	it("retryFailed mounts a lost drive again; it can be switched off and on after that", async () => {
		const { host, daemon, statuses } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()
		const eject = async () => {
			if (running !== undefined) {
				running.state.mounts = []
			}

			await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
			expect(states(statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "error", webdav: "running" })
		}

		await eject()
		await host.retryFailed()
		expect(states(statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.unmount).toHaveBeenCalledTimes(1)

		await eject()
		expect(states(await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } }))).toEqual({ webdav: "running" })
		expect(states(await host.ops.mountsApply({ desired: DESIRED }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.daemon.mount).toHaveBeenCalledTimes(3)
	})

	it("a lost drive whose mount point something else took can be moved and switched off, and comes back once it is free", async () => {
		const { host, daemon, warn } = harness({ platform: "win32" })
		const at = (mountPoint: string) => ({ ...DESIRED, drive: { mountPoint, readOnly: false } })

		await host.ops.mountsApply({ desired: at("X:") })

		const running = daemon()

		if (running !== undefined) {
			running.state.mounts = []
			running.state.taken.add("X:")
		}

		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)

		// Neither touches what is at the mount point now.
		expect(states(await host.ops.mountsApply({ desired: at("Y:") }))).toEqual({ drive: "running", webdav: "running" })
		expect(states(await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } }))).toEqual({ webdav: "running" })
		expect(running?.daemon.unmount.mock.calls).toEqual([["Y:"]])

		expect((await host.ops.mountsApply({ desired: at("X:") })).roles.find(role => role.role === "drive")).toEqual({
			role: "drive",
			state: "error",
			error: { code: "mountPointInUse" }
		})
		expect(warn).toHaveBeenCalledWith("mounts: the lost drive was not released: X: was not unmounted within 5s")
		expect(states(await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } }))).toEqual({ webdav: "running" })

		running?.state.taken.clear()
		expect(states(await host.ops.mountsApply({ desired: at("X:") }))).toEqual({ drive: "running", webdav: "running" })
		expect(running?.state.mounts).toEqual(["X:"])
	})

	it("a lost drive leaves the SDK's list at once, so that a later stop forces off nothing mounted there since", async () => {
		const { host, daemon } = harness()

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		if (running !== undefined) {
			running.state.mounts = []
		}

		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
		expect(running?.daemon.unmount.mock.calls).toEqual([["/Users/u/Filen"]])
		expect(running?.state.recorded.size).toBe(0)
		expect(running?.daemon.mount).toHaveBeenCalledTimes(1)
	})

	it("a lost drive never forces off what is mounted in its place", async () => {
		let foreign = false
		const { host, daemon, statuses } = harness({ mountedAt: dir => Promise.resolve(foreign && dir === "/Users/u/Filen") })
		const drive = () =>
			statuses()
				.at(-1)
				?.roles.find(role => role.role === "drive")

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		if (running !== undefined) {
			running.state.mounts = []
		}

		// Mounted there before the loss was seen.
		foreign = true
		await vi.advanceTimersByTimeAsync(IDLE_POLL_MS)
		expect(running?.daemon.unmount).not.toHaveBeenCalled()
		await host.retryFailed()
		expect(running?.daemon.unmount).not.toHaveBeenCalled()
		expect(drive()).toEqual({ role: "drive", state: "error", error: { code: "mountPointInUse" } })

		foreign = false
		await host.retryFailed()
		expect(running?.daemon.unmount).toHaveBeenCalledTimes(1)
		expect(drive()?.state).toBe("running")
	})

	it("stats read before the drive was mounted do not report it lost", async () => {
		const { host, daemon, statuses } = harness()

		await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } })

		let answer: (stats: ReturnType<typeof rcloneStats>) => void = () => undefined

		daemon()?.daemon.stats.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))

		const early = host.ops.mountsStatus({})

		await host.ops.mountsApply({ desired: DESIRED })
		answer(rcloneStats())

		expect(states(await early)).toEqual({ drive: "running", webdav: "running" })
		expect(states(statuses().at(-1) ?? { roles: [] })).toEqual({ drive: "running", webdav: "running" })
	})

	it("auth failure revokes", async () => {
		const { host, daemon, onAuthFailed } = harness()

		await host.ops.mountsApply({ desired: { ...DESIRED, drive: null } })
		daemon()?.daemon.mount.mockRejectedValueOnce(sdkError(fakeSdk.ErrorKind.Unauthenticated))

		const status = await host.ops.mountsApply({ desired: DESIRED })

		expect(status.roles.find(role => role.role === "drive")).toEqual({
			role: "drive",
			state: "error",
			error: { code: "unauthenticated" }
		})
		expect(onAuthFailed).toHaveBeenCalledTimes(1)
	})

	it("a binary that fails its check starts no rclone", async () => {
		const { host, client } = harness({ verified: false })

		const status = await host.ops.mountsApply({ desired: DESIRED })

		expect(client.startRcloneDaemon).not.toHaveBeenCalled()
		expect(status.roles.map(role => role.error)).toEqual([{ code: "binaryInvalid" }, { code: "binaryInvalid" }])
	})

	it("a refused start puts every wanted role in error", async () => {
		const { host, client } = harness()

		client.startRcloneDaemon.mockRejectedValueOnce(rcloneError({ tag: "UnsupportedVersion", inner: { found: "1.60.0" } }))

		expect((await host.ops.mountsApply({ desired: DESIRED })).roles).toEqual([
			{ role: "drive", state: "error", error: { code: "binaryInvalid" } },
			{ role: "webdav", state: "error", error: { code: "binaryInvalid" } }
		])
	})

	it("mountsStats reads rclone only while it runs", async () => {
		const { host, daemon } = harness()

		expect(await host.ops.mountsStats({})).toEqual({ transfers: [], uploadsInProgress: 0, uploadsQueued: 0 })

		await host.ops.mountsApply({ desired: DESIRED })

		const running = daemon()

		if (running !== undefined) {
			running.state.stats = rcloneStats({
				uploadsQueued: 1,
				transfers: [
					{ name: "a.txt", bytes: 5n, size: 10n, speedBps: 2n },
					{ name: "b.txt", bytes: 1n, speedBps: 0n }
				]
			})
		}

		expect(await host.ops.mountsStats({})).toEqual({
			transfers: [
				{ name: "a.txt", bytes: 5, total: 10, speed: 2 },
				{ name: "b.txt", bytes: 1, total: 0, speed: 0 }
			],
			uploadsInProgress: 0,
			uploadsQueued: 1
		})
	})

	it("clearCache refuses with pending uploads and while rclone runs on it", async () => {
		const { host, sdk } = harness()

		sdk.rcloneClearCache.mockRejectedValueOnce(rcloneError({ tag: "UploadsPending", inner: { count: 2 } }))
		await expect(host.ops.clearCache({ stateDir: DESIRED.stateDir, dir: DESIRED.cacheDir })).rejects.toSatisfy(
			error => JSON.stringify(classifyMounts(fakeSdk, error)) === JSON.stringify({ code: "uploadsPending" })
		)

		// A crashed host's rclone is stopped first.
		expect(sdk.rcloneRecoverStale).toHaveBeenCalledWith(DESIRED.stateDir)
		expect(await host.ops.clearCache({ stateDir: DESIRED.stateDir, dir: DESIRED.cacheDir })).toBeNull()
		expect(sdk.rcloneClearCache).toHaveBeenLastCalledWith(DESIRED.stateDir, DESIRED.cacheDir)

		await host.ops.mountsApply({ desired: DESIRED })
		await expect(host.ops.clearCache({ stateDir: DESIRED.stateDir, dir: DESIRED.cacheDir })).rejects.toThrow()
		expect(sdk.rcloneClearCache).toHaveBeenCalledTimes(2)
	})

	it("driveLetters offers D-Z only", async () => {
		const { host, sdk } = harness()

		sdk.rcloneAvailableDriveLetters.mockResolvedValueOnce(["C", "D", "X", "ZZ"])
		expect(await host.ops.driveLetters({})).toEqual(["D", "X"])
	})

	it("quiesceLegacy stops the old rclone and unmounts its stale drive, with no rclone of its own", async () => {
		const { host, sdk, client } = harness()

		sdk.rcloneStopUnder.mockResolvedValueOnce(1)
		sdk.rcloneForceUnmount.mockResolvedValueOnce(true)

		expect(await host.ops.quiesceLegacy({ binDir: "/data/rclone/bin", mountPoints: ["/tmp/filen"] })).toEqual({
			stopped: 1,
			unmounted: ["/tmp/filen"]
		})
		// Nothing left: it answers the same way with nothing done.
		expect(await host.ops.quiesceLegacy({ binDir: "/data/rclone/bin", mountPoints: ["/tmp/filen"] })).toEqual({
			stopped: 0,
			unmounted: []
		})
		expect(sdk.rcloneStopUnder).toHaveBeenCalledWith("/data/rclone/bin", 10_000)
		expect(client.startRcloneDaemon).not.toHaveBeenCalled()
	})

	describe("drainCache", () => {
		const args = { binary: DESIRED.binary, stateDir: "/data/mounts/1/drain", dir: "/data/rclone-cache/webdav", timeoutMs: 60_000 }

		it("runs a temporary rclone until nothing is pending, stopping it before it answers", async () => {
			const { host, client, daemons, sdk, initial } = harness()

			initial.stats = rcloneStats({ uploadsQueued: 2 })

			const drained = host.ops.drainCache(args)

			await vi.waitFor(() => {
				expect(daemons[0]?.daemon.stats).toHaveBeenCalled()
			})

			const temporary = daemons[0]
			const serve = temporary?.daemon.startServe.mock.calls[0]?.[0] as { host: string; auth: { tag: string } } | undefined

			expect(client.startRcloneDaemon).toHaveBeenCalledWith(expect.objectContaining({ stateDir: args.stateDir, cacheDir: args.dir }))
			expect(serve?.host).toBe("127.0.0.1")
			expect(serve?.auth.tag).toBe("Basic")
			expect(temporary?.daemon.stop).not.toHaveBeenCalled()

			if (temporary !== undefined) {
				temporary.state.stats = rcloneStats()
			}

			await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS)

			expect(await drained).toEqual({ pending: 0, errored: 0 })
			expect(temporary?.daemon.stop).toHaveBeenCalledTimes(1)
			expect(sdk.rcloneClearCache).toHaveBeenCalledWith(args.stateDir, args.dir)
		})

		it("may run alongside the roles", async () => {
			const { host, daemons } = harness()

			await host.ops.mountsApply({ desired: DESIRED })
			expect(await host.ops.drainCache(args)).toEqual({ pending: 0, errored: 0 })
			expect(daemons).toHaveLength(2)
			expect(daemons[0]?.daemon.stop).not.toHaveBeenCalled()
		})

		it("keeps a cache whose files are dirty on disk although rclone reads none pending", async () => {
			const { host, sdk } = harness()

			sdk.rcloneClearCache.mockRejectedValueOnce(rcloneError({ tag: "UploadsPending", inner: { count: 3 } }))
			expect(await host.ops.drainCache(args)).toEqual({ pending: 3, errored: 0 })
		})

		it("answers with what is left at the timeout", async () => {
			const { host, daemons, sdk, initial } = harness()

			initial.stats = rcloneStats({ uploadsInProgress: 1, erroredFiles: 1 })

			const drained = host.ops.drainCache({ ...args, timeoutMs: 5000 })

			await vi.waitFor(() => {
				expect(daemons[0]?.daemon.stats).toHaveBeenCalled()
			})
			await vi.advanceTimersByTimeAsync(10_000)

			expect(await drained).toEqual({ pending: 1, errored: 1 })
			expect(daemons[0]?.daemon.stop).toHaveBeenCalledTimes(1)
			expect(sdk.rcloneClearCache).not.toHaveBeenCalled()
		})
	})

	it("shutdown stops rclone and starts nothing afterwards", async () => {
		const { host, daemon, client } = harness()

		await host.ops.mountsApply({ desired: DESIRED })
		await host.shutdown()

		expect(daemon()?.daemon.stop).toHaveBeenCalledTimes(1)
		await expect(host.ops.mountsApply({ desired: DESIRED })).rejects.toThrow()
		expect(client.startRcloneDaemon).toHaveBeenCalledTimes(1)
	})

	it("classifies the SDK's rclone refusals", () => {
		expect(classifyMounts(fakeSdk, rcloneError({ tag: "FuseMissing" }))).toEqual({ code: "fuseMissing" })
		expect(classifyMounts(fakeSdk, rcloneError({ tag: "ImplicitAddress" }))).toEqual({ code: "addressUnavailable" })
		expect(classifyMounts(fakeSdk, rcloneError({ tag: "MountPointNotEmpty" }))).toEqual({ code: "mountPointNotEmpty" })
		expect(classifyMounts(fakeSdk, rcloneError({ tag: "CacheInUse" }, "in use"))).toEqual({ code: "unknown", message: "in use" })
		expect(classifyMounts(fakeSdk, sdkError(fakeSdk.ErrorKind.Unauthenticated))).toBe("unauthenticated")
		expect(classifyMounts(fakeSdk, new Error("boom"))).toEqual({ code: "unknown", message: "boom" })
	})
})

describe("binaryCheck", () => {
	it("holds rclone to the team signature only where the app carries it (macOS)", async () => {
		const signed = new Set(["/Applications/Filen.app/Contents/Frameworks/Filen Helper.app/Contents/MacOS/Filen Helper"])
		const run = vi.fn((_file: string, args: readonly string[]) => Promise.resolve(signed.has(args.at(-1) ?? "")))
		const check = createBinaryCheck({ platform: "darwin", execPath: [...signed][0] ?? "", run, log: () => undefined })

		expect(await check("/Applications/Filen.app/Contents/Resources/rclone/rclone")).toBe(false)
		expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
			"--verify",
			"--strict",
			"-R",
			TEAM_REQUIREMENT,
			"/Applications/Filen.app/Contents/Resources/rclone/rclone"
		])

		signed.add("/Applications/Filen.app/Contents/Resources/rclone/rclone")
		// Checked once per host run.
		expect(await check("/Applications/Filen.app/Contents/Resources/rclone/rclone")).toBe(false)
		expect(run).toHaveBeenCalledTimes(2)
	})

	it("an unsigned app (development) does not check rclone; other platforms are checked elsewhere", async () => {
		const run = vi.fn(() => Promise.resolve(false))

		expect(await createBinaryCheck({ platform: "darwin", execPath: "/usr/local/bin/node", run, log: () => undefined })("/r")).toBe(true)
		expect(await createBinaryCheck({ platform: "linux", execPath: "/x", run, log: () => undefined })("/r")).toBe(true)
		expect(await createBinaryCheck({ platform: "win32", execPath: "/x", run, log: () => undefined })("/r")).toBe(true)
		expect(run).toHaveBeenCalledTimes(1)
	})
})

describe("mountedAt", () => {
	it.skipIf(process.platform === "win32")("tells a mount from a plain or missing directory", async () => {
		vi.useRealTimers()

		const dir = await mkdtemp(path.join(tmpdir(), "filen-mounted-at-"))

		try {
			expect(await mountedAt("/dev")).toBe(true)
			expect(await mountedAt(dir)).toBe(false)
			expect(await mountedAt(path.join(dir, "missing"))).toBe(false)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})

describe("cacheUsage", () => {
	it("sums the files below the cache and reads its volume's free space", async () => {
		vi.useRealTimers()

		const dir = await mkdtemp(path.join(tmpdir(), "filen-cache-usage-"))

		try {
			await mkdir(path.join(dir, "vfs", "Filen", "a"), { recursive: true })
			await writeFile(path.join(dir, "vfs", "Filen", "a", "one"), Buffer.alloc(100))
			await writeFile(path.join(dir, "two"), Buffer.alloc(23))

			const usage = await cacheUsage(dir)

			expect(usage.usedBytes).toBe(123)
			expect(usage.freeBytes).toBeGreaterThan(0)
			expect((await cacheUsage(path.join(dir, "missing", "cache"))).usedBytes).toBe(0)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("counts a sparse file's allocated blocks, not its length", () => {
		expect(allocatedBytes({ size: 40 * 1024 ** 3, blocks: 2048 })).toBe(2048 * 512)
		expect(allocatedBytes({ size: 100, blocks: 8 })).toBe(100)
	})

	it("falls back to the length when no blocks are reported", () => {
		expect(allocatedBytes({ size: 4096, blocks: 0 })).toBe(4096)
	})
})
