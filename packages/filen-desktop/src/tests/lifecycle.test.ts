import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import {
	acquireInstanceLock,
	appIdentity,
	closeAction,
	createSigtermGuard,
	createSquirrelRearm,
	rearmOnSquirrelAnswers,
	SQUIRREL_ANSWERS,
	SQUIRREL_REARM_DELAY_MS,
	idleDestroyDue,
	keepsRendererAlive,
	RELAUNCH_LOCK_RETRY_MS,
	RELAUNCH_LOCK_WAIT_MS,
	rendererGoneAction,
	reopenUrl,
	startsHidden
} from "../main/lifecycle.ts"
import { SHUTDOWN_TIMEOUT_MS } from "../main/native/supervisor.ts"

describe("closeAction", () => {
	it.each([
		["darwin", false, false, "hide"],
		["darwin", false, true, "hide"],
		["win32", false, false, "quit"],
		["linux", false, false, "quit"],
		["win32", false, true, "hide"],
		["linux", false, true, "hide"],
		["darwin", true, false, "close"],
		["win32", true, true, "close"]
	] as const)("%s quitting=%s tray=%s → %s", (platform, quitting, minimizeToTray, expected) => {
		expect(closeAction(platform, quitting, minimizeToTray)).toBe(expected)
	})
})

describe("keepsRendererAlive", () => {
	it("lets an idle page go", () => {
		expect(keepsRendererAlive({ unloadHolds: 0, audioPlaying: false })).toBe(false)
	})

	it.each([
		{ unloadHolds: 2, audioPlaying: false },
		{ unloadHolds: 0, audioPlaying: true }
	])("keeps %o", state => {
		expect(keepsRendererAlive(state)).toBe(true)
	})
})

describe("startsHidden", () => {
	it("starts with a window by default", () => {
		expect(startsHidden(["/app/Filen"], false, false)).toBe(false)
	})

	it("starts hidden from the login item, the macOS login launch or the pref", () => {
		expect(startsHidden(["/app/Filen", "--hidden"], false, false)).toBe(true)
		expect(startsHidden(["/app/Filen"], false, true)).toBe(true)
		expect(startsHidden(["/app/Filen"], true, false)).toBe(true)
	})
})

describe("appIdentity", () => {
	it("keeps the packaged release's name and directory", () => {
		expect(appIdentity(true, "release")).toEqual({ name: "Filen", userData: "@filen/desktop" })
	})

	it("gives the packaged test build its own, so it never shares the release's data or safeStorage entry", () => {
		expect(appIdentity(true, "test")).toEqual({ name: "Filen Test", userData: "@filen/desktop-test" })
	})

	it("gives unpackaged runs their own, so their safeStorage entry is separate", () => {
		expect(appIdentity(false, "release")).toEqual({ name: "Filen Dev", userData: "@filen/desktop-dev" })
		expect(appIdentity(false, "test")).toEqual({ name: "Filen Dev", userData: "@filen/desktop-dev" })
	})
})

describe("acquireInstanceLock", () => {
	// A lock freed after `freeAfter` ms on a fake clock that only sleeping advances.
	function context(relaunched: boolean, freeAfter: number) {
		let now = 0
		const sleeps: number[] = []

		return {
			sleeps,
			context: {
				request: () => now >= freeAfter,
				relaunched,
				now: () => now,
				sleep: (ms: number) => {
					sleeps.push(ms)
					now += ms
				}
			}
		}
	}

	it("takes a free lock at once", () => {
		const { context: free, sleeps } = context(true, 0)

		expect(acquireInstanceLock(free)).toEqual({ held: true, attempts: 1, waitedMs: 0 })
		expect(sleeps).toEqual([])
	})

	it("gives up at once when not relaunched by the updater (a second launch)", () => {
		const { context: held, sleeps } = context(false, 1000)

		expect(acquireInstanceLock(held)).toEqual({ held: false, attempts: 1, waitedMs: 0 })
		expect(sleeps).toEqual([])
	})

	it("waits for the quitting instance when relaunched by the updater", () => {
		const { context: quitting, sleeps } = context(true, 1500)

		expect(acquireInstanceLock(quitting)).toEqual({ held: true, attempts: 7, waitedMs: 1500 })
		expect(sleeps.every(ms => ms === RELAUNCH_LOCK_RETRY_MS)).toBe(true)
	})

	it("outwaits the quitting instance's native-host stops", () => {
		// A queued stop, then quit's own, each up to the shutdown timeout, then the teardown and the exit.
		expect(RELAUNCH_LOCK_WAIT_MS).toBeGreaterThan(2 * SHUTDOWN_TIMEOUT_MS)
	})

	it("gives up once the wait is over", () => {
		const { context: stuck } = context(true, Number.POSITIVE_INFINITY)
		const result = acquireInstanceLock(stuck)

		expect(result.held).toBe(false)
		expect(result.waitedMs).toBe(RELAUNCH_LOCK_WAIT_MS)
		expect(result.attempts).toBe(RELAUNCH_LOCK_WAIT_MS / RELAUNCH_LOCK_RETRY_MS + 1)
	})
})

describe("idleDestroyDue", () => {
	const hidden = { visible: false, current: true, unloadHolds: 0, audioPlaying: false }

	it("destroys a hidden window with an idle page", () => {
		expect(idleDestroyDue(hidden)).toBe(true)
	})

	it("keeps a visible window", () => {
		expect(idleDestroyDue({ ...hidden, visible: true })).toBe(false)
	})

	// The same question when the timer fires: the page may have taken up work or the window may be gone meanwhile.
	it.each([
		["shown again", { visible: true }],
		["started audio", { audioPlaying: true }],
		["holds an unload", { unloadHolds: 1 }],
		["was replaced", { current: false }]
	])("keeps the page at fire time when it %s", (_label, change) => {
		expect(idleDestroyDue(hidden)).toBe(true)
		expect(idleDestroyDue({ ...hidden, ...change })).toBe(false)
	})
})

describe("rendererGoneAction", () => {
	it("ignores a clean exit", () => {
		expect(rendererGoneAction("clean-exit", true, false)).toBe("ignore")
		expect(rendererGoneAction("clean-exit", false, true)).toBe("ignore")
	})

	it("reloads a visible window on its first crash", () => {
		expect(rendererGoneAction("crashed", true, false)).toBe("reload")
		expect(rendererGoneAction("oom", true, false)).toBe("reload")
	})

	it("destroys a window whose reload crashed too", () => {
		expect(rendererGoneAction("crashed", true, true)).toBe("destroy")
	})

	it("destroys a hidden window", () => {
		expect(rendererGoneAction("killed", false, false)).toBe("destroy")
	})
})

describe("reopenUrl", () => {
	const origin = "filen://app"

	it("reopens where the page last was", () => {
		expect(reopenUrl("filen://app/chats/abc", origin)).toBe("filen://app/chats/abc")
		expect(reopenUrl("filen://app/drive/x/y?view=grid", origin)).toBe("filen://app/drive/x/y?view=grid")
	})

	it("opens the root without a remembered page", () => {
		expect(reopenUrl(null, origin)).toBe("filen://app/")
	})

	it("never reopens a URL outside the app", () => {
		expect(reopenUrl("https://filen.io/", origin)).toBe("filen://app/")
		expect(reopenUrl("filen://appx/drive", origin)).toBe("filen://app/")
	})
})

describe("createSigtermGuard", () => {
	it("runs once, then leaves the next SIGTERM to the default action and never listens again", () => {
		const signals = new EventEmitter()
		const onSigterm = vi.fn()
		const guard = createSigtermGuard(signals, onSigterm)

		guard.arm()
		signals.emit("SIGTERM")
		expect(onSigterm).toHaveBeenCalledTimes(1)
		expect(signals.listenerCount("SIGTERM")).toBe(0)

		// Ready, or a dialog closing, after it ran.
		guard.arm()
		expect(signals.listenerCount("SIGTERM")).toBe(0)
	})

	it("replaces whatever listened, so arming again at ready leaves one listener", () => {
		const signals = new EventEmitter()
		const other = vi.fn()
		const guard = createSigtermGuard(signals, vi.fn())

		signals.on("SIGTERM", other)
		guard.arm()
		guard.arm()
		expect(signals.listenerCount("SIGTERM")).toBe(1)
		signals.emit("SIGTERM")
		expect(other).not.toHaveBeenCalled()
	})

	it("listens to nothing while a blocking dialog is open, and again once it closed", async () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())
		const closing = Promise.withResolvers<string>()

		guard.arm()

		const shown = guard.around(true, () => closing.promise)

		expect(signals.listenerCount("SIGTERM")).toBe(0)
		closing.resolve("ok")
		expect(await shown).toBe("ok")
		expect(signals.listenerCount("SIGTERM")).toBe(1)

		expect(
			guard.aroundSync(() => {
				expect(signals.listenerCount("SIGTERM")).toBe(0)

				return 1
			})
		).toBe(1)
		expect(signals.listenerCount("SIGTERM")).toBe(1)
	})

	it("keeps listening while a dialog that leaves main's JS running is open", async () => {
		const signals = new EventEmitter()
		const onSigterm = vi.fn()
		const guard = createSigtermGuard(signals, onSigterm)

		guard.arm()
		await guard.around(false, () => {
			signals.emit("SIGTERM")

			return Promise.resolve()
		})
		expect(onSigterm).toHaveBeenCalledTimes(1)
	})

	it("re-arms after a dialog that throws", () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())

		guard.arm()
		expect(() =>
			guard.aroundSync(() => {
				throw new Error("no display")
			})
		).toThrow("no display")
		expect(signals.listenerCount("SIGTERM")).toBe(1)
	})

	it("leaves nothing armed after a dialog when none was armed before it", () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())

		guard.aroundSync(() => undefined)
		expect(signals.listenerCount("SIGTERM")).toBe(0)
	})
})

describe("SigtermGuard.rearm", () => {
	it("arms again, but never after the listener ran", () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())

		guard.arm()
		expect(guard.rearm()).toBe(true)
		expect(signals.listenerCount("SIGTERM")).toBe(1)
		signals.emit("SIGTERM")
		expect(guard.rearm()).toBe(false)
		expect(signals.listenerCount("SIGTERM")).toBe(0)
	})

	it("leaves the listener off while a blocking dialog holds it, and the dialog's end arms it", async () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())
		const closing = Promise.withResolvers<null>()

		guard.arm()

		const shown = guard.around(true, () => closing.promise)

		expect(guard.rearm()).toBe(false)
		expect(signals.listenerCount("SIGTERM")).toBe(0)
		closing.resolve(null)
		await shown
		expect(signals.listenerCount("SIGTERM")).toBe(1)
	})

	it("arms once the last of overlapping blocking dialogs closed, whichever closes first", async () => {
		const signals = new EventEmitter()
		const guard = createSigtermGuard(signals, vi.fn())
		const first = Promise.withResolvers<null>()
		const second = Promise.withResolvers<null>()

		guard.arm()

		const one = guard.around(true, () => first.promise)
		const two = guard.around(true, () => second.promise)

		first.resolve(null)
		await one
		expect(signals.listenerCount("SIGTERM")).toBe(0)
		second.resolve(null)
		await two
		expect(signals.listenerCount("SIGTERM")).toBe(1)
	})
})

describe("createSquirrelRearm", () => {
	function harness() {
		const guard = { rearm: vi.fn(() => true) }
		const log = vi.fn()
		const timers: { run: () => void; ms: number; cancelled: boolean }[] = []
		const rearm = createSquirrelRearm(
			guard,
			(run, ms) => {
				const timer = { run, ms, cancelled: false }

				timers.push(timer)

				return () => {
					timer.cancelled = true
				}
			},
			log
		)

		return { guard, log, timers, rearm }
	}

	it("arms at once and again once Squirrel's transaction has surely ended, logging the second", () => {
		const { guard, log, timers, rearm } = harness()

		rearm("update-downloaded")
		expect(guard.rearm).toHaveBeenCalledTimes(1)
		expect(timers[0]?.ms).toBe(SQUIRREL_REARM_DELAY_MS)

		timers[0]?.run()
		expect(guard.rearm).toHaveBeenCalledTimes(2)
		expect(log).toHaveBeenCalledWith("quit: SIGTERM listener armed again after Squirrel's update-downloaded")
	})

	it("keeps one pending second arm, moved to the latest answer", () => {
		const { timers, rearm } = harness()

		rearm("error")
		rearm("error")
		expect(timers).toHaveLength(2)
		expect(timers[0]?.cancelled).toBe(true)
		expect(timers[1]?.cancelled).toBe(false)
	})

	it("logs nothing when the second arm did not arm (the listener ran, or a dialog holds it)", () => {
		const { guard, log, timers, rearm } = harness()

		rearm("update-not-available")
		guard.rearm.mockReturnValue(false)
		timers[0]?.run()
		expect(log).not.toHaveBeenCalled()
	})
})

describe("rearmOnSquirrelAnswers", () => {
	it("arms again on every answer that ends a transaction, not on checking-for-update", () => {
		const squirrel = new EventEmitter()
		const rearm = vi.fn()

		rearmOnSquirrelAnswers(squirrel, rearm)

		for (const event of SQUIRREL_ANSWERS) {
			squirrel.emit(event)
		}

		squirrel.emit("checking-for-update")
		expect(rearm.mock.calls.map(([event]) => event)).toEqual([...SQUIRREL_ANSWERS])
	})
})
