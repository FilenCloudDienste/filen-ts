import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopSyncHostState } from "@filen/shared/desktop"
import { BACKOFF_BASE_MS, backoffDelay, BACKOFF_CAP_MS, createCrashHistory, CRASH_WINDOW_MS } from "../main/native/backoff.ts"
import { CALL_TIMEOUT_MS, PREPARE_TIMEOUT_MS } from "../main/native/rpc.ts"
import {
	createNativeSupervisor,
	IDLE_STOP_MS,
	notificationsDemand,
	SESSION_DEBOUNCE_MS,
	SESSION_RECHECK_MS,
	KILL_WAIT_MS,
	SHUTDOWN_TIMEOUT_MS,
	type NativeSupervisorDeps,
	type UtilityProcessLike
} from "../main/native/supervisor.ts"
import type { SessionRead } from "../shared/channels.ts"
import type { FromNative, ToNative } from "../shared/nativeProtocol.ts"
import { FILES_AT_ONCE, NATIVE_SPEED, SPEED } from "./nativeFakes.ts"

const ROOT = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b"

const SESSION_OF = (userId: string, apiKey = "api-key") =>
	JSON.stringify({
		email: "user@example.com",
		userId: `$bigint:${userId}n`,
		rootUuid: ROOT,
		authInfo: "auth-info",
		privateKey: "private-key",
		apiKey,
		authVersion: 2
	})

class FakeNative extends EventEmitter implements UtilityProcessLike {
	readonly stdout = new PassThrough()
	readonly stderr = null
	readonly sent: ToNative[] = []
	// Answers a shutdown with `stopped`, as the real host does.
	cooperative = true
	// A killed process that has not exited yet: the test emits its exit.
	lingers = false
	killed = false

	postMessage(message: ToNative): void {
		this.sent.push(message)

		if (message.t === "shutdown" && this.cooperative) {
			queueMicrotask(() => this.emit("message", { t: "stopped" }))
		}
	}

	kill(): boolean {
		if (this.killed) {
			return false
		}

		this.killed = true

		if (!this.lingers) {
			queueMicrotask(() => this.emit("exit", 0))
		}

		return true
	}

	reply(message: FromNative | Record<string, unknown>): void {
		this.emit("message", message)
	}

	crash(code = 1): void {
		this.killed = true
		this.emit("exit", code)
	}

	calls(): Extract<ToNative, { t: "call" }>[] {
		return this.sent.filter(message => message.t === "call")
	}
}

function harness(read: SessionRead = { status: "present", blob: SESSION_OF("1") }) {
	const forks: FakeNative[] = []
	const states: DesktopSyncHostState[] = []
	const vault = {
		read,
		get: vi.fn(() => Promise.resolve(vault.read)),
		clear: vi.fn(() => {
			vault.read = { status: "absent" }

			return Promise.resolve()
		})
	}
	const deps = {
		fork: () => {
			const native = new FakeNative()

			forks.push(native)

			return native
		},
		cleared: vi.fn<NativeSupervisorDeps["cleared"]>(() => Promise.resolve()),
		forkReady: vi.fn<NativeSupervisorDeps["forkReady"]>(() => Promise.resolve()),
		vault,
		addonPath: () => "/app/native/sdk-rs.node",
		macAddonPath: () => "/app/native/filen-mac.node",
		dirFor: (userId: string) => Promise.resolve(`/data/sync-engine/${userId}`),
		offlineDirFor: vi.fn<NativeSupervisorDeps["offlineDirFor"]>((userId: string) => Promise.resolve(`/data/offline/${userId}`)),
		openCopiesDir: "/data/open-copies",
		holdRemotes: () => Promise.resolve(["7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f"]),
		demand: vi.fn<NativeSupervisorDeps["demand"]>(() => Promise.resolve(true)),
		speed: vi.fn<NativeSupervisorDeps["speed"]>(() => Promise.resolve(NATIVE_SPEED)),
		log: { info: vi.fn(), warn: vi.fn() },
		onMessage: vi.fn<NativeSupervisorDeps["onMessage"]>(),
		onHostReset: vi.fn<NativeSupervisorDeps["onHostReset"]>(),
		onState: (state: DesktopSyncHostState) => {
			states.push(state)
		},
		onRevoked: vi.fn()
	} satisfies NativeSupervisorDeps

	return { supervisor: createNativeSupervisor(deps), forks, states, vault, deps, last: () => forks.at(-1) as FakeNative }
}

async function settle(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)
}

function ready(native: FakeNative): void {
	native.reply({ t: "ready", pairs: [], reset: false })
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

const LABELS = {
	undecryptableChat: "Encrypted conversation",
	soloFallback: "Just you",
	undecryptableMessage: "Message could not be decrypted",
	contactRequestTitle: "New contact request"
}

describe("notificationsDemand", () => {
	it("wants the host while chat or contact notifications are on and the app is unlocked", () => {
		expect(notificationsDemand({ chatNotifications: true, contactNotifications: false }, false)).toBe(true)
		expect(notificationsDemand({ chatNotifications: false, contactNotifications: true }, false)).toBe(true)
		expect(notificationsDemand({ chatNotifications: false, contactNotifications: false }, false)).toBe(false)
		expect(notificationsDemand({ chatNotifications: true, contactNotifications: true }, true)).toBe(false)
	})
})

describe("backoff", () => {
	it("doubles from one second up to the cap", () => {
		expect(backoffDelay(0)).toBe(BACKOFF_BASE_MS)
		expect(backoffDelay(3)).toBe(8 * BACKOFF_BASE_MS)
		expect(backoffDelay(30)).toBe(BACKOFF_CAP_MS)
	})

	it("forgets crashes older than the window", () => {
		const history = createCrashHistory()

		for (let i = 0; i < 4; i++) {
			history.crashed(i)
		}

		expect(history.crashed(4 + CRASH_WINDOW_MS)).toBe(BACKOFF_BASE_MS)
	})
})

describe("createNativeSupervisor", () => {
	it("starts only with session and demand", async () => {
		const { supervisor, forks, deps, vault, states, last } = harness({ status: "absent" })

		supervisor.ensure("test")
		await settle()
		expect(forks).toHaveLength(0)

		vault.read = { status: "present", blob: SESSION_OF("1") }
		deps.demand.mockResolvedValue(false)
		supervisor.ensure("test")
		await settle()
		expect(forks).toHaveLength(0)
		expect(supervisor.state()).toEqual({ state: "off" })

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("test")
		await settle()
		expect(forks).toHaveLength(1)
		expect(last().sent[0]).toEqual({
			t: "init",
			addonPath: "/app/native/sdk-rs.node",
			dir: "/data/sync-engine/1",
			session: SESSION_OF("1"),
			logLevel: "Info",
			holdRemotes: ["7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f"],
			macAddonPath: "/app/native/filen-mac.node",
			speed: SPEED,
			filesAtOnce: FILES_AT_ONCE,
			offlineDir: "/data/offline/1",
			openCopiesDir: "/data/open-copies"
		})
		expect(supervisor.state()).toEqual({ state: "starting" })

		ready(last())
		expect(states.at(-1)).toEqual({ state: "running" })
		expect(deps.onMessage).toHaveBeenCalledWith({ t: "ready", pairs: [], reset: false }, "1")
	})

	it("init carries the user's offline directory", async () => {
		const { supervisor, forks, deps, vault, last } = harness()

		supervisor.ensure("test")
		await settle()
		expect(deps.offlineDirFor).toHaveBeenCalledWith("1")
		expect(last().sent[0]).toMatchObject({ t: "init", offlineDir: "/data/offline/1" })

		ready(last())
		vault.read = { status: "present", blob: SESSION_OF("2") }
		supervisor.sessionChanged(SESSION_OF("2"))
		await settle(SESSION_DEBOUNCE_MS)
		expect(forks).toHaveLength(2)
		expect(last().sent[0]).toMatchObject({ t: "init", offlineDir: "/data/offline/2" })
	})

	it("an offline directory that cannot be created forks nothing and retries", async () => {
		const { supervisor, forks, deps, states } = harness()

		deps.offlineDirFor.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }))
		supervisor.ensure("test")
		await settle()

		expect(forks).toHaveLength(0)
		expect(deps.log.warn).toHaveBeenCalledWith("native: engine or offline directory, or pair store, unavailable: EACCES")
		expect(states.at(-1)).toEqual({ state: "restarting", retryAt: Date.now() + backoffDelay(0) })

		await settle(backoffDelay(0))
		expect(forks).toHaveLength(1)
		expect(forks[0]?.sent[0]).toMatchObject({ t: "init", offlineDir: "/data/offline/1" })
	})

	it("a start forks only once its environment is ready", async () => {
		const { supervisor, forks, deps } = harness()
		const env = Promise.withResolvers<void>()

		deps.forkReady.mockReturnValue(env.promise)
		supervisor.ensure("test")
		await settle()
		expect(forks).toHaveLength(0)
		expect(supervisor.state()).toEqual({ state: "off" })

		env.resolve()
		await settle()
		expect(forks).toHaveLength(1)
	})

	it("no host starts and no demand is read before an earlier sign-out's leftovers are deleted", async () => {
		const { supervisor, forks, deps } = harness()
		const cleared = Promise.withResolvers<void>()

		deps.cleared.mockReturnValue(cleared.promise)
		supervisor.ensure("launch")
		await settle()
		expect(deps.demand).not.toHaveBeenCalled()
		expect(deps.offlineDirFor).not.toHaveBeenCalled()
		expect(forks).toHaveLength(0)

		cleared.resolve()
		await settle()
		expect(forks).toHaveLength(1)
	})

	it("unreadable vault never starts or clears", async () => {
		const { supervisor, forks, vault } = harness({ status: "unreadable" })

		supervisor.ensure("launch")
		await settle()
		expect(supervisor.state()).toEqual({ state: "off" })

		supervisor.subscribe(true)
		await settle()
		expect(supervisor.state()).toEqual({ state: "failed", reason: "keychainLocked" })
		expect(forks).toHaveLength(0)
		expect(vault.clear).not.toHaveBeenCalled()

		vault.read = { status: "present", blob: SESSION_OF("1") }
		supervisor.ensure("focus")
		await settle()
		expect(forks).toHaveLength(1)
		expect(vault.clear).not.toHaveBeenCalled()
	})

	it("revoked clears vault and does not restart", async () => {
		const { supervisor, forks, vault, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().reply({ t: "authRevoked" })
		await settle(SESSION_RECHECK_MS)

		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(last().killed).toBe(true)
		expect(vault.clear).toHaveBeenCalledOnce()
		// With the user whose local data the sign-out deletes.
		expect(deps.onRevoked).toHaveBeenCalledExactlyOnceWith("1")
		expect(supervisor.state()).toEqual({ state: "off" })

		supervisor.ensure("focus")
		await settle(CRASH_WINDOW_MS)
		expect(forks).toHaveLength(1)
	})

	it("an unauthenticated reply revokes too", async () => {
		const { supervisor, vault, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const result = supervisor.call("requestPass", { pairId: "1" })

		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: false, error: { code: "unauthenticated" } })

		expect(await result).toEqual({ ok: false, error: { code: "unauthenticated" } })
		await settle(SESSION_RECHECK_MS)
		expect(vault.clear).toHaveBeenCalledOnce()
		expect(deps.onRevoked).toHaveBeenCalledOnce()
	})

	describe("a refused session", () => {
		const NEW = SESSION_OF("1", "new-key")

		async function running() {
			const all = harness()

			all.supervisor.ensure("launch")
			await settle()
			ready(all.last())
			await settle()

			return { ...all, first: all.last() }
		}

		function store({ vault, supervisor }: Awaited<ReturnType<typeof running>>, blob: string): void {
			vault.read = { status: "present", blob }
			supervisor.sessionChanged(blob)
		}

		it("the page replaced already is never cleared: the host restarts with the stored one", async () => {
			const all = await running()
			const { forks, vault, deps, first, last } = all

			store(all, NEW)
			await settle(SESSION_DEBOUNCE_MS / 2)
			first.reply({ t: "authRevoked" })
			await settle()

			expect(first.sent.at(-1)).toEqual({ t: "shutdown" })
			expect(forks).toHaveLength(2)
			expect(last().sent[0]).toMatchObject({ t: "init", session: NEW })

			// The debounced restart finds the host with the stored session.
			await settle(SESSION_DEBOUNCE_MS + SESSION_RECHECK_MS)
			expect(forks).toHaveLength(2)
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()
		})

		it("reported while its host is stopped for the new one leaves the new host alone", async () => {
			const all = await running()
			const { supervisor, forks, states, vault, deps, first, last } = all

			first.cooperative = false
			store(all, NEW)
			await settle(SESSION_DEBOUNCE_MS)
			expect(first.sent.at(-1)).toEqual({ t: "shutdown" })
			first.reply({ t: "authRevoked" })
			first.reply({ t: "stopped" })
			await settle()
			expect(forks).toHaveLength(2)
			ready(last())
			await settle(SESSION_RECHECK_MS)

			expect(last().sent.some(message => message.t === "shutdown")).toBe(false)
			expect(supervisor.state()).toEqual({ state: "running" })
			expect(states.some(state => state.state === "off")).toBe(false)
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()
		})

		it("the page replaces only after the refusal: no host starts with the refused one, the new one starts at once", async () => {
			const all = await running()
			const { supervisor, forks, vault, deps, first, last } = all

			first.reply({ t: "authRevoked" })
			await settle()
			expect(first.killed).toBe(true)

			supervisor.ensure("focus")

			const result = supervisor.call("listPairs", {})

			await settle(SESSION_RECHECK_MS - 1)
			expect(forks).toHaveLength(1)
			expect(supervisor.state()).toEqual({ state: "starting" })

			// The same session stored again does not end the wait.
			supervisor.sessionChanged(SESSION_OF("1"))
			await settle()
			expect(forks).toHaveLength(1)

			store(all, NEW)
			await settle()
			expect(forks).toHaveLength(2)
			expect(last().sent[0]).toMatchObject({ t: "init", session: NEW })
			ready(last())
			await settle()
			last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
			expect(await result).toEqual({ ok: true, value: [] })
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()
		})

		it("a second host that got it meanwhile is stopped too", async () => {
			const { supervisor, forks, vault, deps, first, last } = await running()

			first.cooperative = false
			supervisor.restart("test", () => true)
			await settle()
			first.reply({ t: "authRevoked" })
			first.reply({ t: "stopped" })
			await settle(SESSION_RECHECK_MS)

			expect(forks).toHaveLength(2)
			expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
			expect(vault.clear).toHaveBeenCalledOnce()
			expect(deps.onRevoked).toHaveBeenCalledExactlyOnceWith("1")
			expect(supervisor.state()).toEqual({ state: "off" })
		})

		it("an unreadable vault is no sign-out", async () => {
			const { supervisor, forks, vault, deps, first, last } = await running()

			first.reply({ t: "authRevoked" })
			await settle()
			vault.read = { status: "unreadable" }
			await settle(SESSION_RECHECK_MS)
			expect(supervisor.state()).toEqual({ state: "failed", reason: "keychainLocked" })
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()

			// Readable again, the still refused session signs out.
			vault.read = { status: "present", blob: SESSION_OF("1") }
			supervisor.ensure("focus")
			await settle()
			expect(forks).toHaveLength(2)
			last().reply({ t: "authRevoked" })
			await settle(SESSION_RECHECK_MS)
			expect(vault.clear).toHaveBeenCalledOnce()
			expect(deps.onRevoked).toHaveBeenCalledOnce()
		})

		it("an empty vault still ends as revoked", async () => {
			const { supervisor, vault, deps, first } = await running()

			vault.read = { status: "absent" }
			first.reply({ t: "authRevoked" })
			await settle()
			expect(deps.onRevoked).toHaveBeenCalledExactlyOnceWith("1")
			expect(supervisor.state()).toEqual({ state: "off" })
		})

		it("a sign-out during the wait goes on at once, and is the only one", async () => {
			const { supervisor, forks, vault, deps, first } = await running()

			first.reply({ t: "authRevoked" })
			await settle()
			supervisor.signingOut(true)
			await vault.clear()

			const called = supervisor.callMounts("clearCache", { stateDir: "/s", dir: "/c" }, "1")

			await settle()
			expect(await called).toEqual({ ok: false, error: { code: "hostUnavailable" } })
			await supervisor.signedOut()

			expect(vault.clear).toHaveBeenCalledOnce()
			expect(deps.onRevoked).not.toHaveBeenCalled()
			expect(forks).toHaveLength(1)
			expect(supervisor.state()).toEqual({ state: "off" })
		})

		it("a stop asked for while its host still stops skips the wait", async () => {
			const { supervisor, vault, deps, first } = await running()
			const onSignedOut = vi.fn()

			first.cooperative = false
			first.reply({ t: "authRevoked" })
			await settle()
			void supervisor.signedOut().then(onSignedOut)
			first.reply({ t: "stopped" })
			await settle()

			expect(onSignedOut).toHaveBeenCalledOnce()
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()
		})

		it("quitting during the wait clears nothing: the next launch's host is refused again", async () => {
			const { supervisor, forks, vault, deps, first } = await running()
			const onStopped = vi.fn()

			first.reply({ t: "authRevoked" })
			await settle()
			void supervisor.stop().then(onStopped)
			await settle()
			expect(onStopped).toHaveBeenCalledOnce()

			await settle(SESSION_RECHECK_MS)
			expect(vault.clear).not.toHaveBeenCalled()
			expect(deps.onRevoked).not.toHaveBeenCalled()
			expect(forks).toHaveLength(1)
		})
	})

	it("a call made while the host stops for another session waits for the next host", async () => {
		const { supervisor, forks, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const first = last()

		first.cooperative = false
		vault.read = { status: "present", blob: SESSION_OF("1", "new-key") }
		supervisor.sessionChanged(SESSION_OF("1", "new-key"))
		await settle(SESSION_DEBOUNCE_MS)
		expect(first.sent.at(-1)).toEqual({ t: "shutdown" })

		const result = supervisor.callTransfers("transfersCancel", { ids: [ROOT] })

		await settle()
		first.reply({ t: "stopped" })
		await settle()
		expect(forks).toHaveLength(2)
		ready(last())
		await settle()
		expect(first.calls()).toEqual([])
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: null })
		expect(await result).toEqual({ ok: true, value: null })
	})

	it("a call to a running host only never reaches one that stops", async () => {
		const { supervisor, forks, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const first = last()

		first.cooperative = false
		supervisor.restart("proxy", () => true)
		await settle()
		expect(first.sent.at(-1)).toEqual({ t: "shutdown" })

		const unavailable = { ok: false, error: { code: "hostUnavailable" } }

		expect(await supervisor.callTransfersIfRunning("transfersReleaseTurns", { ids: [ROOT] })).toEqual(unavailable)
		expect(await supervisor.callOfflineIfRunning("offlineMissing", { uuid: ROOT })).toEqual(unavailable)
		expect(first.calls()).toEqual([])

		first.reply({ t: "stopped" })
		await settle()
		ready(last())
		void supervisor.callTransfersIfRunning("transfersReleaseTurns", { ids: [ROOT] })
		expect(forks).toHaveLength(2)
		expect(last().calls()).toHaveLength(1)
	})

	it("a call made while an idle host stops gets a new one", async () => {
		const { supervisor, forks, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		deps.demand.mockResolvedValue(false)
		supervisor.ensure("idle")
		await settle()

		const first = last()

		first.cooperative = false
		await settle(IDLE_STOP_MS)
		expect(first.sent.at(-1)).toEqual({ t: "shutdown" })

		void supervisor.call("listPairs", {})
		first.reply({ t: "stopped" })
		await settle()
		expect(forks).toHaveLength(2)
		ready(last())
		await settle()
		expect(first.calls()).toEqual([])
		expect(last().calls()).toHaveLength(1)
	})

	it("a call made while the idle stop reads the demand keeps its host", async () => {
		const { supervisor, deps, last } = harness()
		const demand = Promise.withResolvers<boolean>()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		deps.demand.mockResolvedValue(false)
		supervisor.ensure("idle")
		await settle(IDLE_STOP_MS - 1)
		deps.demand.mockReturnValueOnce(demand.promise)
		await settle(1)

		const result = supervisor.call("listPairs", {})

		demand.resolve(false)
		await settle()
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
		expect(await result).toEqual({ ok: true, value: [] })
	})

	it("restart replaces a running host, never as a crash, and only while it is still due", async () => {
		const { supervisor, forks, states, last } = harness()

		supervisor.restart("proxy", () => true)
		await settle()
		expect(forks).toHaveLength(0)

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.restart("proxy", () => false)
		await settle()
		expect(forks).toHaveLength(1)

		supervisor.restart("proxy", () => true)
		await settle()
		expect(forks[0]?.sent.at(-1)).toEqual({ t: "shutdown" })
		expect(forks).toHaveLength(2)
		ready(last())
		expect(states.map(state => state.state)).toEqual(["starting", "running", "starting", "running"])

		// A sign-out still calls the host, and stops it itself.
		supervisor.signingOut(true)
		supervisor.restart("proxy", () => true)
		await settle()
		expect(forks).toHaveLength(2)
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)
	})

	it("a sign-out never waits for what the start waits for", async () => {
		const { supervisor, forks, vault, deps } = harness()
		const cleared = Promise.withResolvers<void>()
		const onSignedOut = vi.fn()

		deps.cleared.mockReturnValue(cleared.promise)
		supervisor.ensure("launch")

		const waiting = supervisor.call("listPairs", {})

		await settle()
		supervisor.signingOut(true)
		await vault.clear()
		expect(await waiting).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(await supervisor.callMounts("clearCache", { stateDir: "/s", dir: "/c" }, "1")).toEqual({
			ok: false,
			error: { code: "hostUnavailable" }
		})
		void supervisor.signedOut().then(onSignedOut)
		await settle()
		expect(onSignedOut).toHaveBeenCalledOnce()

		// The next session still waits for it.
		vault.read = { status: "present", blob: SESSION_OF("2") }
		supervisor.sessionChanged(SESSION_OF("2"))
		await settle(SESSION_DEBOUNCE_MS)
		expect(forks).toHaveLength(0)
		cleared.resolve()
		await settle()
		expect(forks).toHaveLength(1)
	})

	it("session.set for another user restarts with the new dir", async () => {
		const { supervisor, forks, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const first = last()

		vault.read = { status: "present", blob: SESSION_OF("2") }
		supervisor.sessionChanged(SESSION_OF("2"))
		supervisor.sessionChanged(SESSION_OF("2"))
		await settle(SESSION_DEBOUNCE_MS)

		expect(first.sent.at(-1)).toEqual({ t: "shutdown" })
		expect(first.killed).toBe(true)
		expect(forks).toHaveLength(2)
		expect(last().sent[0]).toMatchObject({ t: "init", dir: "/data/sync-engine/2", session: SESSION_OF("2") })
	})

	it("changed credentials re-seed; the same session does not", async () => {
		const { supervisor, forks, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		supervisor.sessionChanged(SESSION_OF("1"))
		await settle(SESSION_DEBOUNCE_MS)
		expect(forks).toHaveLength(1)

		vault.read = { status: "present", blob: SESSION_OF("1", "new-key") }
		supervisor.sessionChanged(SESSION_OF("1", "new-key"))
		await settle(SESSION_DEBOUNCE_MS)
		expect(forks).toHaveLength(2)
		expect(last().sent[0]).toMatchObject({ dir: "/data/sync-engine/1", session: SESSION_OF("1", "new-key") })
	})

	it("crash loop stops retrying", async () => {
		const { supervisor, forks, states, last } = harness()

		supervisor.ensure("launch")
		await settle()

		for (let crash = 0; crash < 4; crash++) {
			ready(last())
			last().crash()
			expect(states.at(-1)).toEqual({ state: "restarting", retryAt: Date.now() + backoffDelay(crash) })
			await settle(backoffDelay(crash))
			expect(forks).toHaveLength(crash + 2)
		}

		last().crash()
		expect(supervisor.state()).toEqual({ state: "failed", reason: "crashLoop" })
		await settle(CRASH_WINDOW_MS)
		supervisor.ensure("focus")
		await settle()
		expect(forks).toHaveLength(5)

		supervisor.retry()
		await settle()
		expect(forks).toHaveLength(6)
	})

	it("a malformed message kills and restarts the host", async () => {
		const { supervisor, forks, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().reply({ t: "overview", pairs: [{ id: 1 }] })
		await settle()

		expect(forks[0]?.killed).toBe(true)
		expect(supervisor.state()).toMatchObject({ state: "restarting" })
		await settle(BACKOFF_BASE_MS)
		expect(forks).toHaveLength(2)
	})

	it("a reply that does not match its call is malformed", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const result = supervisor.call("listPairs", {})

		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: "nope" })

		expect(await result).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(last().killed).toBe(true)
	})

	it("a mounts call takes the mounts errors; a sync code for it is malformed", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const refused = supervisor.callMounts("mountsStatus", {})

		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: false, error: { code: "fuseMissing" } })
		expect(await refused).toEqual({ ok: false, error: { code: "fuseMissing" } })

		const broken = supervisor.callMounts("driveLetters", {})

		await settle()
		last().reply({ t: "reply", id: last().calls()[1]?.id ?? -1, ok: false, error: { code: "pairNotFound" } })
		expect(await broken).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(last().killed).toBe(true)
	})

	it("a call starts the host and waits for it to be ready", async () => {
		const { supervisor, deps, last } = harness()

		deps.demand.mockResolvedValue(false)

		const result = supervisor.call("listPairs", {})

		await settle()
		ready(last())
		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
		expect(await result).toEqual({ ok: true, value: [] })

		// Nothing else needs it, so it stops a minute later.
		await settle(IDLE_STOP_MS)
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(supervisor.state()).toEqual({ state: "off" })
	})

	it("a call for one user never reaches another user's host", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		await settle()

		expect(await supervisor.call("listPairs", {}, "2")).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(last().calls()).toEqual([])
	})

	it("a fatal addon load fails without restarting", async () => {
		const { supervisor, forks, last } = harness()

		supervisor.ensure("launch")
		await settle()
		last().reply({ t: "fatal", reason: "addonLoad" })
		await settle(CRASH_WINDOW_MS)

		expect(supervisor.state()).toEqual({ state: "failed", reason: "addonMissing" })
		expect(forks).toHaveLength(1)
	})

	it("subscribing streams the overview once ready", async () => {
		const { supervisor, last } = harness()

		supervisor.subscribe(true)
		await settle()
		expect(last().sent).toHaveLength(1)
		ready(last())
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: true, mounts: false })
		supervisor.subscribe(false)
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: false, mounts: false })
	})

	it("the overview starts no host without work, and one started for work streams it", async () => {
		const { supervisor, forks, deps, last } = harness()

		deps.demand.mockResolvedValue(false)
		supervisor.subscribe(true)
		await settle(IDLE_STOP_MS)
		expect(forks).toHaveLength(0)
		expect(supervisor.state()).toEqual({ state: "off" })

		// The first pair.
		deps.demand.mockResolvedValue(true)
		supervisor.ensure("pair added")
		await settle()
		expect(forks).toHaveLength(1)
		ready(last())
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: true, mounts: false })
	})

	it("the overview keeps no host once its work is gone; the mounts stats do", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.subscribe(true)
		await settle()
		ready(last())
		await settle()

		// The last pair removed.
		deps.demand.mockResolvedValue(false)
		supervisor.ensure("pair removed")
		await settle(IDLE_STOP_MS)
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(supervisor.state()).toEqual({ state: "off" })

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("mounts enabled")
		await settle()
		ready(last())
		supervisor.subscribe(true, "mounts")
		deps.demand.mockResolvedValue(false)
		supervisor.ensure("test")
		await settle(IDLE_STOP_MS)
		expect(supervisor.state()).toEqual({ state: "running" })
	})

	it("a call with the overview shown stops its host once nothing else needs it", async () => {
		const { supervisor, deps, last } = harness()

		deps.demand.mockResolvedValue(false)
		supervisor.subscribe(true)

		const result = supervisor.call("listPairs", {})

		await settle()
		ready(last())
		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
		await result
		await settle(IDLE_STOP_MS)
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
	})

	it("a call given longer outlives the usual timeout, keeping its host", async () => {
		const { supervisor, deps, last } = harness()
		const onResult = vi.fn()

		deps.demand.mockResolvedValue(false)
		void supervisor
			.call(
				"addPair",
				{ localRoot: "/Users/u/Work", remoteRoot: "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f", mode: "twoWay" },
				undefined,
				PREPARE_TIMEOUT_MS
			)
			.then(onResult)
		await settle()
		ready(last())
		await settle(CALL_TIMEOUT_MS * 10)
		expect(onResult).not.toHaveBeenCalled()
		expect(supervisor.state()).toEqual({ state: "running" })

		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: { pairId: "1" } })
		await settle()
		expect(onResult).toHaveBeenCalledWith({ ok: true, value: { pairId: "1" } })
	})

	it("passes a socket reconnect to a ready host only, and never starts one for it", async () => {
		const { supervisor, forks, deps, last } = harness()
		const reconnects = () => last().sent.filter(message => message.t === "reconnectSocket")

		deps.demand.mockResolvedValue(false)
		supervisor.reconnectSocket()
		await settle()
		expect(forks).toHaveLength(0)

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("launch")
		await settle()
		supervisor.reconnectSocket()
		expect(reconnects()).toHaveLength(0)

		ready(last())
		supervisor.reconnectSocket()
		supervisor.reconnectSocket()
		expect(reconnects()).toHaveLength(2)

		last().reply({ t: "authRevoked" })
		await settle()
		supervisor.reconnectSocket()
		expect(reconnects()).toHaveLength(2)
	})

	it("sends a speed change to a running host, never starts one for it, and starts the next host with it", async () => {
		const { supervisor, forks, deps, last } = harness()
		const changed = {
			speed: { ...SPEED, transfers: { preset: "maximum" as const, customConcurrency: 48, uploadKbps: 500, downloadKbps: 0 } },
			filesAtOnce: { sync: 3, transfers: 0 }
		}
		const speeds = () => last().sent.filter(message => message.t === "speed")

		deps.demand.mockResolvedValue(false)
		supervisor.setSpeed(changed)
		await settle()
		expect(forks).toHaveLength(0)

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("launch")
		await settle()
		// Newer than the stored speed the start read.
		expect(last().sent[0]).toMatchObject({ t: "init", ...changed })

		const later = {
			speed: { ...changed.speed, sync: { preset: "batterySaver" as const, customConcurrency: 48, uploadKbps: 0, downloadKbps: 100 } },
			filesAtOnce: { sync: 10, transfers: 0 }
		}

		supervisor.setSpeed(later)
		expect(speeds()).toEqual([{ t: "speed", ...later }])
	})

	it("starts the host with the stored speed and files at once", async () => {
		const { supervisor, deps, last } = harness()
		const stored = {
			speed: { ...SPEED, sync: { preset: "performance" as const, customConcurrency: 48, uploadKbps: 16, downloadKbps: 32 } },
			filesAtOnce: { ...FILES_AT_ONCE, sync: 6 }
		}

		deps.speed.mockResolvedValue(stored)
		supervisor.ensure("launch")
		await settle()
		expect(last().sent[0]).toMatchObject({ t: "init", ...stored })
	})

	it("keeps the files at once last set across a host restart", async () => {
		const { supervisor, forks, last } = harness()
		const changed = { speed: SPEED, filesAtOnce: { sync: 1, transfers: 10 } }

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.setSpeed(changed)
		last().crash()
		await settle(backoffDelay(0))
		expect(forks).toHaveLength(2)
		expect(last().sent[0]).toMatchObject({ t: "init", filesAtOnce: { sync: 1, transfers: 10 } })
	})

	it("sends the notifications config after init and on change, never starting a host for it", async () => {
		const { supervisor, forks, deps, last } = harness()
		const config = { chat: true, contact: false, labels: LABELS }
		const notifications = () => last().sent.filter(message => message.t === "notifications")

		deps.demand.mockResolvedValue(false)
		supervisor.setNotifications(config)
		supervisor.notificationsStale()
		await settle()
		expect(forks).toHaveLength(0)

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("notifications on")
		await settle()
		expect(last().sent.slice(0, 2)).toMatchObject([{ t: "init" }, { t: "notifications", config }])

		// Unchanged: not sent again.
		supervisor.setNotifications({ ...config, labels: { ...LABELS } })
		supervisor.setNotifications({ ...config, chat: false })
		expect(notifications()).toEqual([
			{ t: "notifications", config },
			{ t: "notifications", config: { ...config, chat: false } }
		])

		supervisor.notificationsStale()
		expect(last().sent.at(-1)).toEqual({ t: "notificationsStale" })
	})

	it("sends the network state to a running host on change only", async () => {
		const { supervisor, last } = harness()
		const network = () => last().sent.filter(message => message.t === "network")

		// Online is what the host starts with: a start sends nothing for it.
		supervisor.ensure("launch")
		await settle()
		expect(network()).toEqual([])

		supervisor.setNetworkOnline(false)
		supervisor.setNetworkOnline(false)
		supervisor.setNetworkOnline(true)
		expect(network()).toEqual([
			{ t: "network", online: false },
			{ t: "network", online: true }
		])
	})

	it("starts a host offline right after its init when the network went before the start", async () => {
		const { supervisor, forks, deps, last } = harness()

		deps.demand.mockResolvedValue(false)
		supervisor.setNetworkOnline(false)
		await settle()
		expect(forks).toHaveLength(0)

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("launch")
		await settle()

		const sent = last().sent.map(message => message.t)

		expect(sent[0]).toBe("init")
		expect(last().sent.filter(message => message.t === "network")).toEqual([{ t: "network", online: false }])
	})

	it("passes the host's notifications on", async () => {
		const { supervisor, deps, last } = harness()
		const notification = { t: "notification", target: { kind: "chat", chat: "c" }, title: "Peer", body: "hi" } as const

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().reply(notification)
		expect(deps.onMessage).toHaveBeenCalledWith(notification, "1")
	})

	it("mounts stats are a topic of their own", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.subscribe(true, "mounts")
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: false, mounts: true })
		supervisor.subscribe(true)
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: true, mounts: true })
		supervisor.subscribe(false, "mounts")
		expect(last().sent.at(-1)).toEqual({ t: "subscribe", overview: true, mounts: false })
	})

	it("a sign-out's calls after the vault was cleared keep the host until signed out stops it", async () => {
		const { supervisor, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.signingOut(true)
		await vault.clear()

		const first = supervisor.callMounts("clearCache", { stateDir: "/s", dir: "/c" }, "1")

		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: null })
		expect(await first).toEqual({ ok: true, value: null })
		// The settled call's ensure ran: an empty vault alone no longer stops the host.
		await settle()
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)

		const cleared = supervisor.callMounts("clearCache", { stateDir: "/s", dir: "/c" }, "1")

		await settle()
		last().reply({ t: "reply", id: last().calls()[1]?.id ?? -1, ok: true, value: null })
		expect(await cleared).toEqual({ ok: true, value: null })

		await supervisor.signedOut()
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(supervisor.state()).toEqual({ state: "off" })
	})

	it("a sign-out whose vault clear failed releases the host to an empty vault again", async () => {
		const { supervisor, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.signingOut(true)
		await vault.clear()
		supervisor.ensure("held")
		await settle()
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)

		supervisor.signingOut(false)
		supervisor.ensure("released")
		await settle()
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(supervisor.state()).toEqual({ state: "off" })
	})

	it("the idle stop leaves the host to a running sign-out", async () => {
		const { supervisor, vault, deps, last } = harness()

		deps.demand.mockResolvedValue(false)

		const result = supervisor.call("listPairs", {})

		await settle()
		ready(last())
		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
		await result
		await settle()
		// The idle stop is armed; the sign-out begins before it fires.
		supervisor.signingOut(true)
		await vault.clear()
		await settle(IDLE_STOP_MS)
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)

		await supervisor.signedOut()
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
	})

	it("an idle stop held by a sign-out whose clear failed comes again once released", async () => {
		const { supervisor, deps, last } = harness()

		deps.demand.mockResolvedValue(false)

		const result = supervisor.call("listPairs", {})

		await settle()
		ready(last())
		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: [] })
		await result
		await settle()
		supervisor.signingOut(true)
		await settle(IDLE_STOP_MS)
		expect(last().sent.some(message => message.t === "shutdown")).toBe(false)

		supervisor.signingOut(false)
		await settle(IDLE_STOP_MS)
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
	})

	it("a sign-out's call with no host running answers unavailable and starts none", async () => {
		const { supervisor, vault, forks } = harness()

		supervisor.signingOut(true)
		await vault.clear()

		const cleared = supervisor.callMounts("clearCache", { stateDir: "/s", dir: "/c" }, "1")

		await settle()
		expect(await cleared).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(forks).toHaveLength(0)
	})

	it("an empty vault without a sign-out stops the host", async () => {
		const { supervisor, vault, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		await vault.clear()
		supervisor.ensure("vault cleared")
		await settle()

		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
	})

	it("signed out stops the host", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		supervisor.signedOut()
		await settle()

		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(last().killed).toBe(true)
		expect(supervisor.state()).toEqual({ state: "off" })
	})

	it("signed out settles only once the host exited, so its files can be deleted then", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().cooperative = false

		let settled = false

		void supervisor.signedOut().then(() => {
			settled = true
		})
		await settle(SHUTDOWN_TIMEOUT_MS - 1)
		expect(settled).toBe(false)
		expect(last().killed).toBe(false)

		await settle(1)
		expect(last().killed).toBe(true)
		expect(settled).toBe(true)
	})

	it("quit waits for stopped then kills", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().cooperative = false

		let stopped = false

		void supervisor.stop().then(() => {
			stopped = true
		})
		await settle()
		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(stopped).toBe(false)
		expect(last().killed).toBe(false)

		last().reply({ t: "stopped" })
		await settle()
		expect(stopped).toBe(true)
		expect(last().killed).toBe(true)
	})

	it("logs the exit of a host it stopped, never as a crash", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		await supervisor.stop()
		await settle()

		expect(deps.log.info).toHaveBeenCalledWith("native: exited (0)")
		expect(deps.log.warn).not.toHaveBeenCalled()
	})

	it("a host killed after the shutdown timeout is waited for until it exits, at most KILL_WAIT_MS", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().cooperative = false
		last().lingers = true

		let settled = false

		void supervisor.signedOut().then(() => {
			settled = true
		})
		await settle(SHUTDOWN_TIMEOUT_MS)
		expect(last().killed).toBe(true)
		expect(settled).toBe(false)

		last().emit("exit", null)
		await settle()
		expect(settled).toBe(true)

		// One that never exits is given up on after KILL_WAIT_MS.
		supervisor.ensure("again")
		await settle()
		ready(last())
		last().cooperative = false
		last().lingers = true
		settled = false
		void supervisor.signedOut().then(() => {
			settled = true
		})
		await settle(SHUTDOWN_TIMEOUT_MS + KILL_WAIT_MS - 1)
		expect(settled).toBe(false)
		await settle(1)
		expect(settled).toBe(true)
		expect(deps.log.warn).toHaveBeenCalledWith("native: the host did not exit after a kill")
	})

	it("quit kills a host that never stops", async () => {
		const { supervisor, forks, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().cooperative = false

		let stopped = false

		void supervisor.stop().then(() => {
			stopped = true
		})
		await settle(SHUTDOWN_TIMEOUT_MS - 1)
		expect(stopped).toBe(false)
		await settle(1)
		expect(stopped).toBe(true)
		expect(last().killed).toBe(true)

		supervisor.ensure("after quit")
		await settle(CRASH_WINDOW_MS)
		expect(forks).toHaveLength(1)
	})

	it("stays up while transfers run and stops once the last settles and ensure runs", async () => {
		const { supervisor, deps, last } = harness()
		let transfers = 1

		deps.demand.mockImplementation(() => Promise.resolve(transfers > 0))
		supervisor.ensure("launch")
		await settle()
		ready(last())
		await settle(IDLE_STOP_MS * 2)
		expect(supervisor.state()).toEqual({ state: "running" })

		transfers = 0
		supervisor.ensure("transfers settled")
		await settle(IDLE_STOP_MS)

		expect(last().sent.at(-1)).toEqual({ t: "shutdown" })
		expect(supervisor.state()).toEqual({ state: "off" })
	})

	it("forwards transfers messages to onMessage", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const message = { t: "transfers", events: [] } as const

		last().reply(message)

		expect(deps.onMessage).toHaveBeenLastCalledWith(message, "1")
	})

	it("a transfers call takes the transfers errors", async () => {
		const { supervisor, last } = harness()

		supervisor.ensure("launch")
		await settle()
		ready(last())

		const result = supervisor.callTransfers("transfersCancel", { ids: [ROOT] })

		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: false, error: { code: "invalidItem" } })

		expect(await result).toEqual({ ok: false, error: { code: "invalidItem" } })
	})

	it("callTransfersIfRunning never starts the host", async () => {
		const { supervisor, deps, forks, last } = harness()

		deps.demand.mockResolvedValue(false)

		expect(await supervisor.callTransfersIfRunning("transfersCancel", { ids: [ROOT] })).toEqual({
			ok: false,
			error: { code: "hostUnavailable" }
		})
		await settle()
		expect(forks).toEqual([])

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("launch")
		await settle()
		ready(last())

		const result = supervisor.callTransfersIfRunning("transfersCancel", { ids: [ROOT] })

		expect(await supervisor.callTransfersIfRunning("transfersCancel", { ids: [ROOT] }, "2")).toEqual({
			ok: false,
			error: { code: "hostUnavailable" }
		})
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: null })
		expect(await result).toEqual({ ok: true, value: null })
		expect(last().calls()).toHaveLength(1)
	})

	it("callOfflineIfRunning never starts a host", async () => {
		const { supervisor, deps, forks, last } = harness()

		deps.demand.mockResolvedValue(false)

		expect(await supervisor.callOfflineIfRunning("offlineMissing", { uuid: ROOT })).toEqual({
			ok: false,
			error: { code: "hostUnavailable" }
		})
		await settle()
		expect(forks).toEqual([])

		deps.demand.mockResolvedValue(true)
		supervisor.ensure("launch")
		await settle()
		ready(last())

		const result = supervisor.callOfflineIfRunning("offlineMissing", { uuid: ROOT })

		expect(await supervisor.callOfflineIfRunning("offlineMissing", { uuid: ROOT }, "2")).toEqual({
			ok: false,
			error: { code: "hostUnavailable" }
		})
		expect(last().calls()).toEqual([{ t: "call", id: last().calls()[0]?.id, op: "offlineMissing", args: { uuid: ROOT } }])
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: true, value: null })
		expect(await result).toEqual({ ok: true, value: null })
	})

	it("callOffline starts the host and takes the transfer errors", async () => {
		const { supervisor, deps, forks, last } = harness()

		deps.demand.mockResolvedValue(false)

		const result = supervisor.callOffline("offlineItems", {}, "1")

		await settle()
		expect(forks).toHaveLength(1)
		ready(last())
		await settle()
		last().reply({ t: "reply", id: last().calls()[0]?.id ?? -1, ok: false, error: { code: "localFull" } })

		expect(await result).toEqual({ ok: false, error: { code: "localFull" } })
	})

	it("offline messages a starting host posts before ready reach onMessage", async () => {
		const { supervisor, deps, last } = harness()
		const uuids = { files: [], directories: [], roots: [] }
		const message = {
			t: "offline",
			snapshot: true,
			final: true,
			rows: true,
			status: { items: 0, errors: 0, totalBytes: 0, syncing: false },
			added: uuids,
			removed: uuids
		} as const

		supervisor.ensure("launch")
		await settle()
		expect(supervisor.state()).toEqual({ state: "starting" })
		last().reply(message)

		expect(deps.onMessage).toHaveBeenLastCalledWith(message, "1")
	})

	it("a host that starts or exits resets what its rounds held, once per process", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		expect(deps.onHostReset.mock.calls).toEqual([["1"]])
		ready(last())
		last().crash()
		expect(deps.onHostReset.mock.calls).toEqual([["1"], ["1"]])
		await settle(BACKOFF_BASE_MS)
		expect(deps.onHostReset.mock.calls).toEqual([["1"], ["1"], ["1"]])

		// A stop resets at once; the exit that follows is the same process's.
		await supervisor.signedOut()
		await settle()
		expect(deps.onHostReset.mock.calls).toEqual([["1"], ["1"], ["1"], ["1"]])
	})

	it("generation increments on each running entry", async () => {
		const { supervisor, last } = harness()

		expect(supervisor.generation()).toBe(0)
		supervisor.ensure("launch")
		await settle()
		expect(supervisor.generation()).toBe(0)
		ready(last())
		expect(supervisor.generation()).toBe(1)
		ready(last())
		expect(supervisor.generation()).toBe(1)
		last().crash()
		await settle(BACKOFF_BASE_MS)
		ready(last())

		expect(supervisor.generation()).toBe(2)
	})

	it("the state that ends a run is reported while generation still names that run (transfers interrupt wiring)", async () => {
		const { supervisor, last, deps } = harness()
		const seen: [DesktopSyncHostState["state"], number][] = []
		const onState = deps.onState

		deps.onState = state => {
			onState(state)
			seen.push([state.state, supervisor.generation()])
		}
		supervisor.ensure("launch")
		await settle()
		ready(last())
		last().crash()
		await settle(BACKOFF_BASE_MS)
		ready(last())

		expect(seen.filter(([state]) => state === "running" || state === "restarting")).toEqual([
			["running", 1],
			["restarting", 1],
			["running", 2]
		])
	})

	it("writes the host's output redacted", async () => {
		const { supervisor, deps, last } = harness()

		supervisor.ensure("launch")
		await settle()
		last().stdout.write('opened {"apiKey":"abc123"}\n')
		await settle()

		expect(deps.log.info).toHaveBeenCalledWith('native: opened {"apiKey":[redacted]}')
	})
})
