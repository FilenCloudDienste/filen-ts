import { afterEach, describe, expect, it, vi } from "vitest"
import { stringifyEnvelope } from "@filen/shared/session"
import type { SessionRead } from "../shared/channels.ts"
import { abandonedOf, type CloudFilesAddon, createCloudFilesAddon, sweepAtLaunch } from "../main/fileProvider/cloudFiles/addon.ts"
import { createFileProviderService, HELD_SWITCH_OFF_RETRY_MS, heldRetryDelay } from "../main/fileProvider/service.ts"
import { createFileProviderStore } from "../main/fileProvider/store.ts"
import { FakeHelperProcess, HeldHelperModel, settle } from "./cloudFilesFakes.ts"
import { memoryFile } from "./fileFakes.ts"

// Held mode end to end: the file provider service over the Cloud Files addon over a helper that keeps its index as the
// real one does (HeldHelperModel), so what the page is told is checked against what the helper holds.

const BASE = "C:\\Users\\u\\AppData\\Local\\@filen\\desktop\\cloud-files"
const FAKE_TIMERS: { toFake: ("setTimeout" | "clearTimeout" | "Date")[] } = { toFake: ["setTimeout", "clearTimeout", "Date"] }

afterEach(() => {
	vi.useRealTimers()
})

function blob(userId: bigint): string {
	return stringifyEnvelope({
		email: "user@example.com",
		userId,
		rootUuid: "root-uuid",
		authInfo: "key1|key2",
		privateKey: "private",
		apiKey: "api-key",
		authVersion: 2
	})
}

const ON = Buffer.from(JSON.stringify({ version: 1, enabled: true }))

// One run of the app: its own addon, service and helper processes; the helper's index (`model`) and the switches
// (`files`) outlive it, as they do on disk.
function run(
	model: HeldHelperModel,
	options: { session?: SessionRead; files?: Map<string, ReturnType<typeof memoryFile>>; pin?: boolean } = {}
) {
	const procs: FakeHelperProcess[] = []
	const files = options.files ?? new Map<string, ReturnType<typeof memoryFile>>()
	const fileFor = (userId: string) => {
		let file = files.get(userId)

		if (file === undefined) {
			file = memoryFile()
			files.set(userId, file)
		}

		return file
	}
	const state = { session: options.session ?? ({ status: "present", blob: blob(7n) } as SessionRead), pin: options.pin ?? false }
	const told = { held: 0 }
	// The helper exits instead of answering the next request of each kind named here.
	const exitOn = new Set<string>()
	const warnings: string[] = []
	const kept: { count: number; path: string }[] = []
	const log = { info: () => undefined, warn: (message: string) => warnings.push(message) }
	const cloud: CloudFilesAddon = createCloudFilesAddon({
		helper: {
			command: () => ({ file: "filen-cloud-files.exe", args: [] }),
			spawn: () => {
				const proc = new FakeHelperProcess((request, process) =>
					exitOn.delete(request.t) ? { exit: 1 } : model.responder(request, process)
				)

				model.start(proc)
				procs.push(proc)

				return proc
			},
			log,
			now: () => Date.now(),
			helloTimeoutMs: 20_000,
			maxConcurrentFiles: () => 3,
			networkOnline: () => true,
			runningChanged: () => undefined
		},
		root: "C:\\Users\\u\\Filen",
		branding: { displayName: "Filen", icon: null },
		base: BASE,
		stateDir: `${BASE}\\state`,
		dataDir: userId => `${BASE}\\${userId}`,
		rootConflict: () => Promise.resolve(false),
		onKept: report => kept.push(report),
		onNoticed: () => undefined,
		fs: { mtimeMs: () => Promise.resolve(1), listDirs: () => Promise.resolve([]), removeDir: () => Promise.resolve() },
		swept: memoryFile(),
		log
	})
	const vault = { get: () => Promise.resolve(state.session) }
	const store = createFileProviderStore(fileFor, message => warnings.push(message), { rereadUnreadable: true })
	const service = createFileProviderService({
		supported: () => true,
		addon: () => cloud,
		vault,
		store,
		clearOwed: memoryFile(),
		removeOwed: memoryFile(),
		pinSet: () => state.pin,
		translocated: () => false,
		cloudStorage: { root: "", list: () => Promise.resolve([]) },
		openPath: () => Promise.resolve(""),
		openSettings: () => Promise.resolve(),
		windows: {
			startOver: () => {
				cloud.retry()
			},
			onSwitchOffHeld: () => {
				told.held++
			},
			unbranded: () => cloud.unbranded(),
			unsettledRoots: () => cloud.unsettledRoots(),
			heldRoots: () => cloud.heldRoots(),
			abandon: async userId => abandonedOf(await cloud.abandon(userId)),
			revealDirectory: () => Promise.resolve(null),
			helperMissing: () => false
		},
		log
	})
	// The launch as main runs it: the sweep, then the service's launch.
	const launch = async (): Promise<void> => {
		await sweepAtLaunch({ vault, store, sweep: keepUser => cloud.sweep(keepUser) })
		await service.launch()
	}

	return { cloud, service, procs, files, fileFor, state, told, exitOn, warnings, kept, launch }
}

// Every request each helper process got, as `<t> <userId>` and ` hold` when it asked to hold.
function requests(procs: FakeHelperProcess[]): string[] {
	return procs.flatMap(proc =>
		proc.requests.map(
			request =>
				`${request.t}${typeof request["userId"] === "string" ? ` ${request["userId"]}` : ""}${request["hold"] === true ? " hold" : ""}`
		)
	)
}

// What an enable asks: the roots, the register and the session, then the roots again for the state it answers.
const ENABLED = ["listRoots", "register 7", "setAuth 7", "listRoots"]

const ENDS = ["signedOut", "pinChanged", "accountChange"] as const

// What the state says of the root the helper holds after `how` ended 7's use of it: `rootHeld` only while 7 is the
// vault's user (an app lock), as it tells of the signed-in user's own root.
function ownHeld(how: (typeof ENDS)[number]): { rootHeld?: true } {
	return how === "pinChanged" ? { rootHeld: true } : {}
}

// Ends 7's use of the root the way `end` does; an account change signs 8 in, who has it off.
async function end(app: ReturnType<typeof run>, how: (typeof ENDS)[number]): Promise<void> {
	if (how === "signedOut") {
		app.state.session = { status: "absent" }
		await app.service.signedOut("7")
	} else if (how === "pinChanged") {
		app.state.pin = true
		await app.service.pinChanged()
	} else {
		app.state.session = { status: "present", blob: blob(8n) }
		await app.service.sessionChanged(blob(8n))
	}
}

describe("a Cloud Files root held by the helper", () => {
	it.each(ENDS)("%s with changed files nothing can fetch ends held, the session kept in the helper, and the page told", async how => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, how)

		expect(requests(app.procs)).toEqual([...ENABLED, "unregister 7 hold"])
		// Held, still served with 7's session for its uploads: never cleared.
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
		expect(model.phase).toEqual({ userId: "7", serving: true })
		expect(app.cloud.heldRoots()).toEqual(["7"])
		expect(app.told.held).toBe(1)
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, held: true, ...ownHeld(how) })
		expect("rootHeld" in (await app.service.state())).toBe(how === "pinChanged")

		// Tried again with the hold, never clearing the session, until the changes could be fetched.
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
		expect(requests(app.procs).slice(5)).toEqual(["unregister 7 hold"])
		model.unfetchable.delete("7")
		await vi.advanceTimersByTimeAsync(heldRetryDelay(1))
		expect(requests(app.procs).slice(6)).toEqual(["unregister 7 hold", "clearAuth 7", "shutdown"])
		expect(model.roots.size).toBe(0)
		expect(app.cloud.heldRoots()).toEqual([])
		await expect(app.service.state()).resolves.not.toHaveProperty("held")
	})

	it.each(ENDS)("%s that fails for another reason clears the session at once, holds the root and tries again", async how => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.openElsewhere = "a.txt"
		await end(app, how)

		expect(requests(app.procs)).toEqual([...ENABLED, "unregister 7 hold", "clearAuth 7"])
		expect(model.roots.get("7")).toEqual({ held: true, sealed: false })
		expect(model.phase).toEqual({ userId: "7", serving: false })
		expect(app.told.held).toBe(1)
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, held: true, ...ownHeld(how) })
		expect("rootHeld" in (await app.service.state())).toBe(how === "pinChanged")

		model.openElsewhere = null
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
		expect(requests(app.procs).slice(6)).toEqual(["unregister 7 hold", "clearAuth 7", "shutdown"])
		expect(model.roots.size).toBe(0)
		await expect(app.service.state()).resolves.not.toHaveProperty("rootHeld")
	})

	it("refuses a disable with changed files nothing can fetch without holding the root, which stays served", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")

		await expect(app.service.disable()).resolves.toEqual({ ok: false, error: { code: "unsyncedChanges" } })
		expect(requests(app.procs).at(-1)).toBe("unregister 7")
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
		await expect(app.service.state()).resolves.not.toHaveProperty("held")
	})

	it("tells a disable refused for a file open in another program as fileInUse, and tries it again", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.openElsewhere = "d\\a.txt"

		await expect(app.service.disable()).resolves.toEqual({ ok: false, error: { code: "fileInUse" } })
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, held: true })

		model.openElsewhere = null
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
		expect(model.roots.size).toBe(0)
	})

	it("lifts the hold when the same user signs in again, and the page shows it served", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")
		app.state.session = { status: "present", blob: blob(7n) }
		await app.service.sessionChanged(blob(7n))

		expect(requests(app.procs).slice(5)).toEqual(["listRoots", "register 7", "setAuth 7"])
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
		expect(app.cloud.heldRoots()).toEqual([])
		await expect(app.service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: true,
			translocated: false
		})

		// Nothing tries to remove it any more.
		const asked = requests(app.procs).length

		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS * 4)
		expect(requests(app.procs)).toHaveLength(asked)
	})

	it("keeps it held when the same user signs in again but the session cannot sign in, still telling the page", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")
		model.signInFails = true
		app.state.session = { status: "present", blob: blob(7n) }
		await app.service.sessionChanged(blob(7n))

		expect(model.roots.get("7")?.held).toBe(true)
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, held: true, rootHeld: true, failure: "signInFailed" })
	})

	it("refuses another user's register while the root is held, then registers them once it went", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")
		await app.fileFor("8").write(ON)
		app.state.session = { status: "present", blob: blob(8n) }
		await app.service.sessionChanged(blob(8n))

		await expect(app.service.enable()).resolves.toEqual({ ok: false, error: { code: "rootInUse" } })
		expect(requests(app.procs)).not.toContain("register 8")
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, held: true, failure: "rootInUse" })

		// A register that reached the helper is refused there too.
		await expect(app.cloud.addDomain({ identifier: "io.filen.drive.8", displayName: "" })).rejects.toMatchObject({
			code: "alreadyRegistered"
		})

		model.unfetchable.delete("7")
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX())
		expect(model.roots.has("7")).toBe(false)
		expect(model.phase).toEqual({ userId: "8", serving: true })
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
		await expect(app.service.state()).resolves.not.toHaveProperty("held")
	})

	it("keeps it held across a helper restart, which serves it held again and never pushes the signed-out session", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")
		app.procs[0]?.exit(1)
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(app.procs).toHaveLength(2)
		expect(requests(app.procs.slice(1))).toEqual(["register 7"])
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
		expect(app.cloud.heldRoots()).toEqual(["7"])
		await expect(app.service.state()).resolves.toMatchObject({ held: true })
	})

	it("finds the root held at the next launch, keeps it held and tries it again, with the helper running for its uploads", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const first = run(model)

		await first.service.enable()
		model.unfetchable.add("7")
		await end(first, "signedOut")
		await first.cloud.stop()

		// The app starts again signed out; the helper's index still holds 7's root.
		const app = run(model, { session: { status: "absent" }, files: first.files })

		await app.launch()
		expect(requests(app.procs)).toEqual(["listRoots", "unregister 7 hold"])
		expect(app.cloud.heldRoots()).toEqual(["7"])
		expect(app.cloud.active()).toBe(true)
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, held: true })

		model.unfetchable.delete("7")
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
		expect(model.roots.size).toBe(0)
		await expect(app.service.state()).resolves.not.toHaveProperty("held")
	})

	it("leaves the switch off when the held root's user is signed in at the next launch, until they switch it on", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const first = run(model)

		await first.service.enable()
		model.unfetchable.add("7")
		await end(first, "pinChanged")
		await first.cloud.stop()

		// The PIN removed since: 7 is signed in at the launch, which is no sign-in, and their switch reads off.
		const app = run(model, { files: first.files })

		await app.launch()
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, held: true, rootHeld: true })

		// Nor does a new session of theirs switch it on.
		await app.service.sessionChanged(blob(7n))
		await expect(app.service.state()).resolves.toMatchObject({ enabled: false, rootHeld: true })

		// Switching it on lifts the hold, and nothing tries to remove it any more.
		await expect(app.service.enable()).resolves.toMatchObject({ ok: true })
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
		await expect(app.service.state()).resolves.not.toHaveProperty("held")

		const asked = requests(app.procs).length

		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS * 4)
		expect(requests(app.procs)).toHaveLength(asked)
	})

	it("clears the session of a root held for changed files once a later try fails for another reason", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })

		model.openElsewhere = "a.txt"
		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
		expect(requests(app.procs).slice(ENABLED.length + 1)).toEqual(["unregister 7 hold", "clearAuth 7"])
		expect(model.roots.get("7")).toEqual({ held: true, sealed: false })
		expect(model.phase).toEqual({ userId: "7", serving: false })

		// Tried again without it, never clearing it twice.
		model.openElsewhere = null
		model.unfetchable.delete("7")
		await vi.advanceTimersByTimeAsync(heldRetryDelay(1))
		expect(requests(app.procs).slice(ENABLED.length + 3)).toEqual(["unregister 7 hold", "clearAuth 7", "shutdown"])
		expect(model.roots.size).toBe(0)
	})

	it("clears at once the session of a root the next launch's sweep could not unregister for another reason than changed files", async () => {
		const model = new HeldHelperModel()
		const first = run(model)

		await first.service.enable()
		model.unfetchable.add("7")
		await end(first, "signedOut")
		await first.cloud.stop()

		// The app starts again signed out, and the sweep's unregister finds a file open in another program.
		model.unfetchable.delete("7")
		model.openElsewhere = "a.txt"

		const app = run(model, { session: { status: "absent" }, files: first.files })

		await app.launch()
		expect(requests(app.procs)).toEqual(["listRoots", "unregister 7 hold", "clearAuth 7"])
		expect(model.roots.get("7")).toEqual({ held: true, sealed: false })
		await expect(app.service.state()).resolves.toMatchObject({ held: true })
	})

	it("unregisters without holding through a helper that predates hold, which keeps the root served as it did", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		model.old = true
		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "signedOut")

		expect(requests(app.procs).slice(ENABLED.length)).toEqual(["unregister 7 hold", "unregister 7"])
		expect(app.warnings).toContain("cloud-files: the helper predates holding a root; unregistering without")
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
		expect(app.cloud.heldRoots()).toEqual([])
		await expect(app.service.state()).resolves.toMatchObject({ held: true })
		await expect(app.service.state()).resolves.not.toHaveProperty("rootHeld")
	})
})

describe("a Cloud Files root served again after a failure", () => {
	it("drops a listing's failure once the restarted helper serves the root", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		app.exitOn.add("listRoots")
		await expect(app.service.state()).resolves.toMatchObject({ userEnabled: null, failure: "helperUnavailable" })

		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(app.procs).toHaveLength(2)
		expect(model.phase).toEqual({ userId: "7", serving: true })
		await expect(app.service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: true,
			translocated: false
		})
	})

	it("drops a launch's failed session push once the restarted helper's replay serves the root", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const model = new HeldHelperModel()
		const app = run(model)

		app.exitOn.add("setAuth")
		await app.fileFor("7").write(ON)
		await app.launch()
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(requests(app.procs)).toEqual(["listRoots", "register 7", "setAuth 7", "register 7", "setAuth 7"])
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
		await expect(app.service.state()).resolves.not.toHaveProperty("failure")
	})

	it("keeps the failure while the root is registered but its session does not sign in", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		model.signInFails = true
		await expect(app.service.enable()).resolves.toEqual({ ok: false, error: { code: "signInFailed" } })
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true, failure: "signInFailed" })
		await expect(app.service.state()).resolves.toMatchObject({ failure: "signInFailed" })
	})

	it("neither stops a helper serving a root only since a refused disable, nor drops the launch's failed register for it", async () => {
		const model = new HeldHelperModel()

		// An earlier run registered it, its session still sealed.
		model.roots.set("7", { held: false, sealed: true })
		model.unfetchable.add("7")

		const app = run(model)

		app.exitOn.add("register")
		await app.fileFor("7").write(ON)
		await app.launch()
		await settle()
		await expect(app.service.state()).resolves.toMatchObject({ enabled: true, failure: "helperUnavailable" })

		// Served to fetch what the unregister needs, and still served once it is refused.
		await expect(app.service.disable()).resolves.toEqual({ ok: false, error: { code: "unsyncedChanges" } })
		expect(model.phase).toEqual({ userId: "7", serving: true })

		const proc = app.procs.at(-1)

		// Nothing registers it again on another helper, so the failure stands.
		for (let reads = 0; reads < 2; reads++) {
			await expect(app.service.state()).resolves.toMatchObject({ enabled: true, failure: "helperUnavailable" })
		}

		expect(proc?.requests.map(request => request.t)).toEqual(["unregister", "listRoots", "listRoots"])
		expect(app.cloud.active()).toBe(true)

		// Switched off for good once its changes could be fetched, the helper has nothing left to do.
		model.unfetchable.delete("7")
		await expect(app.service.disable()).resolves.toMatchObject({ ok: true })
		await app.service.state()
		expect(app.cloud.active()).toBe(false)
	})
})

describe("removing a held Cloud Files root anyway", () => {
	// 7 set an app lock with changed files nothing can fetch: the root held, 7's session in the helper, 7 still signed in.
	async function held(model = new HeldHelperModel()) {
		const app = run(model)

		await app.service.enable()
		model.unfetchable.add("7")
		await end(app, "pinChanged")

		return { app, model, asked: requests(app.procs).length }
	}

	it("removes it, telling where what was on this PC is and what was saved incomplete, and stops the retries", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { app, model, asked } = await held()

		model.dropped = 2
		model.hydrated = 3
		await expect(app.service.abandon()).resolves.toEqual({
			ok: true,
			value: {
				keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-27)",
				kept: 1,
				incomplete: 1,
				manifest: "C:\\Users\\u\\Filen (not synced 2026-11-27)\\Incomplete files.txt",
				dropped: 2,
				pendingOperations: 1
			}
		})
		// Asked with the same deleteHydrated as an unregister, for the root the helper lists held.
		expect(requests(app.procs).slice(asked)).toEqual(["listRoots", "abandon 7", "shutdown"])
		expect(app.procs[0]?.requests.find(request => request.t === "abandon")).toMatchObject({ deleteHydrated: true })
		expect(model.roots.size).toBe(0)
		expect(app.kept).toEqual([{ count: 1, path: "C:\\Users\\u\\Filen (not synced 2026-11-27)" }])
		await expect(app.service.state()).resolves.not.toHaveProperty("held")

		await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX())
		expect(requests(app.procs).filter(request => request.startsWith("unregister"))).toHaveLength(1)
	})

	it("never removes another account's root for the user signed in, who is told it is held", async () => {
		const { app, model } = await held()

		// The PIN removed, and another account signs in that has it on.
		app.state.pin = false
		await app.fileFor("8").write(ON)
		app.state.session = { status: "present", blob: blob(8n) }
		await app.service.sessionChanged(blob(8n))
		await expect(app.service.state()).resolves.toMatchObject({ held: true, failure: "rootInUse" })
		await expect(app.service.state()).resolves.not.toHaveProperty("rootHeld")

		await expect(app.service.abandon()).resolves.toEqual({ ok: false, error: { code: "notHeld" } })
		expect(requests(app.procs)).not.toContain("abandon 7")
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
	})

	it("tells a file changed while it was being saved as a removal to try again, leaving it held", async () => {
		const { app, model } = await held()

		model.changedWhileSaving = true
		await expect(app.service.abandon()).resolves.toEqual({
			ok: false,
			error: { code: "unknown", message: "FilenCloudFiles changedWhileSaved" }
		})
		expect(app.warnings).toContain("cloud-files: a file changed while the abandon saved it")
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
		await expect(app.service.state()).resolves.toMatchObject({ held: true, rootHeld: true })

		model.changedWhileSaving = false
		await expect(app.service.abandon()).resolves.toMatchObject({ ok: true })
	})

	it("refuses when the helper holds nothing, sending no abandon", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		await app.service.enable()
		await expect(app.service.abandon()).resolves.toEqual({ ok: false, error: { code: "notHeld" } })
		expect(requests(app.procs)).not.toContain("abandon 7")
		expect(model.roots.get("7")).toEqual({ held: false, sealed: true })
	})

	it("leaves it held when a program holds a file in it open, then goes once it closed it", async () => {
		const { app, model } = await held()

		model.openElsewhere = "d\\a.txt"
		await expect(app.service.abandon()).resolves.toEqual({ ok: false, error: { code: "fileInUse" } })
		expect(model.roots.get("7")).toEqual({ held: true, sealed: true })
		await expect(app.service.state()).resolves.toMatchObject({ held: true, rootHeld: true })

		model.openElsewhere = null
		await expect(app.service.abandon()).resolves.toMatchObject({ ok: true })
		expect(model.roots.size).toBe(0)
	})

	it("tells a helper that predates abandon apart, leaving the root as it is", async () => {
		const model = new HeldHelperModel()
		const app = run(model)

		model.roots.set("7", { held: true, sealed: false })
		model.old = true
		await expect(app.service.abandon()).resolves.toEqual({ ok: false, error: { code: "extensionMissing" } })
		expect(app.warnings).toContain("cloud-files: the helper predates abandon")
		expect(model.roots.get("7")).toEqual({ held: true, sealed: false })
	})
})

describe("abandonedOf", () => {
	it("leaves what it does not know unknown when the abandon only finished an earlier one", () => {
		// No `abandoned`: the earlier abandon's copies are among the kept items (or an earlier report's), capped lists both.
		expect(
			abandonedOf({
				unregistered: true,
				deletedHydrated: 0,
				kept: [{ path: "f.txt.incomplete", reason: "incomplete" }],
				keptCount: 1,
				keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-27)",
				rootRemoved: false,
				keyDeleted: true,
				dataDeleted: true
			})
		).toEqual({
			keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-27)",
			kept: 1,
			incomplete: null,
			manifest: null,
			dropped: 0,
			pendingOperations: null
		})
	})
})

// The longest a held try waits.
function HELD_SWITCH_OFF_RETRY_MAX(): number {
	return heldRetryDelay(16)
}
