import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { stringifyEnvelope } from "@filen/shared/session"
import type { SessionRead } from "../shared/channels.ts"
import { fileProviderAuth, WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES } from "../main/fileProvider/authFile.ts"
import {
	type CloudFilesAddonDeps,
	createCloudFilesAddon,
	NOTICE_BATCH_MS,
	NOTICE_GAP_MS,
	PENDING_UPLOADS_WAIT_MS,
	reservedCloudFilesRoots,
	sweepAtLaunch
} from "../main/fileProvider/cloudFiles/addon.ts"
import { CloudFilesError, cloudFilesErrorCode } from "../main/fileProvider/cloudFiles/errors.ts"
import { spawnHelperProcess } from "../main/fileProvider/cloudFiles/helper.ts"
import { CALL_TIMEOUT_MS } from "../main/native/rpc.ts"
import { createFileProviderStore, type FileProviderSwitch } from "../main/fileProvider/store.ts"
import { defaultResponder, defaultValue, FakeHelperProcess, type FakeRequest, type Responder, settle } from "./cloudFilesFakes.ts"
import { memoryFile } from "./fileFakes.ts"

const ROOT = "C:\\Users\\u\\Filen"
const BASE = "C:\\Users\\u\\AppData\\Local\\@filen\\desktop\\cloud-files"
const STATE = `${BASE}\\state`
const FAKE_HELPER = fileURLToPath(new URL("fakeCloudFilesHelper.ts", import.meta.url))
const ICON = { path: "C:\\Program Files\\Filen\\Filen.exe", index: 0 }
const BRANDING = { displayName: "Filen", iconPath: ICON.path, iconIndex: 0 }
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

interface Fs {
	mtime: number | null
	dirs: string[]
	removed: string[]
}

function setup(
	options: {
		responder?: Responder
		conflict?: (userId: string) => boolean
		command?: () => { file: string; args: string[] }
		real?: boolean
		branding?: CloudFilesAddonDeps["branding"]
		explorerCommands?: CloudFilesAddonDeps["explorerCommands"]
		network?: { online: boolean }
	} = {}
) {
	const procs: FakeHelperProcess[] = []
	const infos: string[] = []
	const warns: string[] = []
	const waiting: { line: string; resolve(): void }[] = []
	const info = (message: string): void => {
		infos.push(message)

		for (const waiter of waiting.filter(entry => entry.line === message)) {
			waiting.splice(waiting.indexOf(waiter), 1)
			waiter.resolve()
		}
	}
	// Settles once `line` is logged (at once if it was).
	const logged = (line: string): Promise<void> =>
		infos.includes(line)
			? Promise.resolve()
			: new Promise(resolve => {
					waiting.push({ line, resolve })
				})
	const kept: { count: number; path: string }[] = []
	const notices: { conflicts: number; kept: number }[] = []
	const fs: Fs = { mtime: null, dirs: [], removed: [] }
	const swept = memoryFile()
	const deps: CloudFilesAddonDeps = {
		helper: {
			command: options.command ?? (() => ({ file: "filen-cloud-files.exe", args: ["--state-dir", STATE] })),
			spawn: (file, args) => {
				if (options.real === true) {
					return spawnHelperProcess(file, args, process.env)
				}

				const proc = new FakeHelperProcess(options.responder ?? defaultResponder)

				procs.push(proc)

				return proc
			},
			log: { info, warn: message => warns.push(message) },
			now: () => Date.now(),
			helloTimeoutMs: 20_000,
			maxConcurrentFiles: () => 3,
			networkOnline: () => options.network?.online ?? true,
			runningChanged: () => undefined
		},
		root: ROOT,
		branding: options.branding ?? { displayName: "Filen", icon: ICON },
		...(options.explorerCommands !== undefined ? { explorerCommands: options.explorerCommands } : {}),
		base: BASE,
		stateDir: STATE,
		dataDir: userId => `${BASE}\\${userId}`,
		rootConflict: userId => Promise.resolve(options.conflict?.(userId) ?? false),
		onKept: report => kept.push(report),
		onNoticed: notice => notices.push(notice),
		fs: {
			mtimeMs: () => Promise.resolve(fs.mtime),
			listDirs: () => Promise.resolve(fs.dirs),
			removeDir: dir => {
				fs.removed.push(dir)

				return Promise.resolve()
			}
		},
		swept,
		log: { info, warn: message => warns.push(message) }
	}

	return { addon: createCloudFilesAddon(deps), procs, infos, warns, kept, notices, fs, swept, logged }
}

function requests(procs: FakeHelperProcess[]): string[] {
	return procs.flatMap(proc =>
		proc.requests.map(request => `${request.t}${typeof request["userId"] === "string" ? ` ${request["userId"]}` : ""}`)
	)
}

// Answers listRoots with `roots` (each registered and serving).
function withRoots(...users: string[]): Responder {
	return (request, proc) =>
		request.t === "listRoots"
			? { value: { roots: users.map(userId => ({ userId, root: `C:\\Users\\${userId}\\Filen`, registered: true, serving: false })) } }
			: defaultResponder(request, proc)
}

// A helper's index of roots as the real one keeps it: a register for a user while another user's root is still in the
// index is refused with alreadyRegistered (supervisor.rs `register`), and the unregister of a user in `refusing` is refused
// with unsyncedChanges, which keeps that root. Everything else gets its default value.
function indexedResponder(index: { roots: Set<string>; refusing: Set<string> }): Responder {
	return (request, proc) => {
		const userId = typeof request["userId"] === "string" ? request["userId"] : ""

		switch (request.t) {
			case "listRoots":
				return {
					value: {
						roots: [...index.roots].map(user => ({
							userId: user,
							root: "C:\\Users\\u\\Filen",
							registered: true,
							serving: false
						}))
					}
				}
			case "register":
				if ([...index.roots].some(user => user !== userId)) {
					return { error: { code: "alreadyRegistered", message: "another root, user or data directory is registered" } }
				}

				index.roots.add(userId)

				return defaultResponder(request, proc)
			case "unregister":
				if (index.refusing.has(userId)) {
					return { error: { code: "unsyncedChanges", message: "changed files are not all on disk" } }
				}

				index.roots.delete(userId)

				return defaultResponder(request, proc)
			default:
				return defaultResponder(request, proc)
		}
	}
}

describe("createCloudFilesAddon", () => {
	it("removes the domain before the session is cleared", () => {
		expect(setup().addon.teardownOrder).toBe("removeDomainFirst")
	})

	it("registers the root for the identifier's user with its data directory, its name and its icon", async () => {
		const { addon, procs } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "user@example.com" })

		expect(procs[0]?.requests).toEqual([
			// Id 1 is the hello's network state.
			{ t: "listRoots", id: 3 },
			{ t: "register", id: 4, root: ROOT, userId: "42", dataDir: `${BASE}\\42`, ...BRANDING }
		])
	})

	it("names no icon when there is none, so the helper shows its own", async () => {
		const { addon, procs } = setup({ branding: { displayName: "Filen", icon: null } })

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })

		expect(procs[0]?.requests[1]).toEqual({
			t: "register",
			id: 4,
			root: ROOT,
			userId: "42",
			dataDir: `${BASE}\\42`,
			displayName: "Filen"
		})
	})

	it("names File Explorer's commands in a register only when there are some, asking for them each time", async () => {
		let labels: { appPath: string; share?: string } | null = null
		const asked: number[] = []
		const { addon, procs } = setup({
			explorerCommands: () => {
				asked.push(asked.length)

				return labels
			}
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(procs[0]?.requests[1]).not.toHaveProperty("explorerCommands")

		labels = { appPath: ICON.path, share: "Freigeben" }
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(procs[0]?.requests[3]).toEqual({
			t: "register",
			id: 6,
			root: ROOT,
			userId: "42",
			dataDir: `${BASE}\\42`,
			...BRANDING,
			explorerCommands: { appPath: ICON.path, share: "Freigeben" }
		})
		expect(asked).toHaveLength(2)
	})

	it("names no File Explorer commands without the dependency", async () => {
		const { addon, procs } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(procs[0]?.requests[1]).not.toHaveProperty("explorerCommands")
	})

	it("tells a root served without File Explorer's entries until a reply says they were written", async () => {
		const answers: { register: boolean | undefined; setAuth: boolean | undefined } = { register: false, setAuth: undefined }
		const { addon, warns } = setup({
			responder: (request, proc) => {
				if (request.t === "register") {
					return {
						value: { state: "serving", resumed: true, ...(answers.register !== undefined ? { branded: answers.register } : {}) }
					}
				}

				if (request.t === "setAuth") {
					return {
						value: { state: "serving", adopted: false, ...(answers.setAuth !== undefined ? { branded: answers.setAuth } : {}) }
					}
				}

				return defaultResponder(request, proc)
			}
		})

		expect(addon.unbranded()).toBe(false)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(addon.unbranded()).toBe(true)
		expect(warns).toEqual(["cloud-files: File Explorer's entries for the root were not written; it shows without status icons"])

		// A setAuth that did not start serving the root says nothing of it.
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		expect(addon.unbranded()).toBe(true)

		answers.setAuth = true
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		expect(addon.unbranded()).toBe(false)

		answers.setAuth = false
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		expect(addon.unbranded()).toBe(true)

		// A new register starts over: one not serving yet says nothing until its setAuth does.
		answers.register = undefined
		answers.setAuth = undefined
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(addon.unbranded()).toBe(false)

		answers.register = false
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(addon.unbranded()).toBe(true)
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		expect(addon.unbranded()).toBe(false)
	})

	it("refuses an identifier that is not one of Filen's drives", async () => {
		const { addon, procs } = setup()

		for (const identifier of ["io.filen.drive.042", "io.filen.drive.18446744073709551616", "io.filen.drive.", "other.42"]) {
			await expect(addon.addDomain({ identifier, displayName: "" })).rejects.toMatchObject({ code: "invalidArgument" })
		}

		expect(procs).toHaveLength(0)
	})

	it("refuses a root overlapping a sync pair or the network drive before starting the helper", async () => {
		const { addon, procs } = setup({ conflict: userId => userId === "42" })
		const error: unknown = await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" }).catch((e: unknown) => e)

		expect(error).toBeInstanceOf(CloudFilesError)
		expect(error).toMatchObject({ code: "rootOverlap", kind: "local" })
		expect(procs).toHaveLength(0)
	})

	it("unregisters another user's root and data the index does not name before registering", async () => {
		const { addon, procs, fs } = setup({ responder: withRoots("7", "42") })

		fs.dirs = ["7", "42", "99", "state", "notes"]
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })

		expect(requests(procs)).toEqual(["listRoots", "unregister 7", "register 42"])
		expect(procs[0]?.requests[1]).toMatchObject({ deleteHydrated: true })
		expect(fs.removed).toEqual([`${BASE}\\99`])
	})

	it("is refused as rootInUse while another user's root cannot be unregistered, and names that user until it goes", async () => {
		const index = { roots: new Set(["7"]), refusing: new Set(["7"]) }
		const { addon, procs, warns } = setup({ responder: indexedResponder(index) })
		const error: unknown = await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" }).catch((e: unknown) => e)

		// fileProviderErrorCode maps the helper's alreadyRegistered to rootInUse.
		expect(error).toBeInstanceOf(CloudFilesError)
		expect(error).toMatchObject({ code: "alreadyRegistered", kind: "reply" })
		expect(requests(procs)).toEqual(["listRoots", "unregister 7", "register 42"])
		expect(warns).toContain("cloud-files: another user's root not unregistered: unsyncedChanges")
		expect(addon.unsettledRoots()).toEqual([
			{ userId: "7", error: expect.objectContaining({ code: "unsyncedChanges", kind: "reply" }) }
		])

		index.refusing.clear()
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(requests(procs).slice(3)).toEqual(["listRoots", "unregister 7", "register 42"])
		expect(addon.unsettledRoots()).toEqual([])
	})

	it("names a root the sweep could not unregister until an unregister of it goes", async () => {
		const index = { roots: new Set(["7"]), refusing: new Set(["7"]) }
		const { addon, fs } = setup({ responder: indexedResponder(index) })

		fs.mtime = 1
		await addon.sweep(null)
		expect(addon.unsettledRoots()).toEqual([
			{ userId: "7", error: expect.objectContaining({ code: "unsyncedChanges", kind: "reply" }) }
		])

		index.refusing.clear()
		await addon.removeDomain({ identifier: "io.filen.drive.7" })
		expect(addon.unsettledRoots()).toEqual([])
	})

	it("pushes and clears the session, and stops the helper once nothing is registered", async () => {
		const { addon, procs } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(addon.registered()).toBe("42")
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		expect(addon.active()).toBe(true)
		await addon.clearAuth({ identifier: "io.filen.drive.42" })

		expect(requests(procs)).toEqual(["listRoots", "register 42", "setAuth 42", "unregister 42", "clearAuth 42", "shutdown"])
		expect(addon.active()).toBe(false)
		expect(addon.registered()).toBeNull()
	})

	it("sends the helper the session as built, its thumbnail memory budget included", async () => {
		const { addon, procs } = setup()
		const json = fileProviderAuth(blob(42n), "win32")?.json ?? ""

		expect(JSON.parse(json)).toMatchObject({ thumbnailMemBudget: WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES })

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json })

		const sent = procs[0]?.requests.find((request: FakeRequest) => request.t === "setAuth")

		expect(sent).toMatchObject({ json })
	})

	it("keeps the helper for a clear owed right after a registration", async () => {
		const { addon, procs } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.clearAuth({ identifier: "io.filen.drive.42" })

		expect(requests(procs)).toEqual(["listRoots", "register 42", "clearAuth 42"])
		expect(addon.active()).toBe(true)
	})

	it("reports what unregister kept", async () => {
		const { addon, kept, infos } = setup({
			responder: (request, proc) =>
				request.t === "unregister"
					? {
							value: {
								...(defaultValue(request) as object),
								kept: [{ path: "a.txt", reason: "modified" }],
								keptCount: 1,
								keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-13)",
								rootRemoved: false
							}
						}
					: defaultResponder(request, proc)
		})

		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		expect(kept).toEqual([{ count: 1, path: "C:\\Users\\u\\Filen (not synced 2026-11-13)" }])
		expect(infos).toContain("cloud-files: kept 1 items in C:\\Users\\u\\Filen (not synced 2026-11-13)")
	})

	it("tells each report of what was kept once, also one a restarted helper reports again", async () => {
		const earlier = { id: "00000000000000ab", kept: [], keptCount: 3, keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-13)" }
		let crashed = false
		const { addon, procs, kept } = setup({
			responder: (request, proc) => {
				if (request.t === "unregister" && !crashed) {
					// Killed in the unregister, after the root went aside.
					crashed = true
					setImmediate(() => {
						proc.exit(1)
					})

					return { stall: true }
				}

				if (request.t === "register" && crashed) {
					return { value: { state: "registered", resumed: false, keptEarlier: [earlier] } }
				}

				if (request.t === "unregister") {
					// Reported again: the helper went away before main's next request.
					return {
						value: {
							...(defaultValue(request) as object),
							kept: [{ path: "b.txt", reason: "notUploaded" }],
							keptCount: 1,
							keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-13) 2",
							rootRemoved: false,
							keptId: "00000000000000cd",
							keptEarlier: [earlier]
						}
					}
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.removeDomain({ identifier: "io.filen.drive.42" })).rejects.toBeInstanceOf(CloudFilesError)
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(procs[1]?.requests.map((request: FakeRequest) => request.t)).toEqual(["register"])
		expect(kept).toEqual([{ count: 3, path: earlier.keptIn }])
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		expect(kept).toEqual([
			{ count: 3, path: earlier.keptIn },
			{ count: 1, path: "C:\\Users\\u\\Filen (not synced 2026-11-13) 2" }
		])
	})

	it("tells what an earlier unregister kept when a register reports it", async () => {
		const { addon, kept } = setup({
			responder: (request, proc) =>
				request.t === "register"
					? {
							value: {
								state: "registered",
								resumed: false,
								keptEarlier: [
									{
										id: "0000000000000001",
										kept: [],
										keptCount: 2,
										keptIn: "C:\\Users\\u\\Filen (not synced 2026-11-13)"
									},
									{ id: "0000000000000002", kept: [], keptCount: 1, keptIn: null }
								]
							}
						}
					: defaultResponder(request, proc)
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		// One nowhere the helper knows of points beside the root.
		expect(kept).toEqual([
			{ count: 2, path: "C:\\Users\\u\\Filen (not synced 2026-11-13)" },
			{ count: 1, path: "C:\\Users\\u" }
		])
	})

	it("tells what the roots listed kept, once, as a register refused carries none", async () => {
		const earlier = { id: "00000000000000ab", kept: [], keptCount: 3, keptIn: ROOT }
		const { addon, kept } = setup({
			responder: (request, proc) =>
				request.t === "listRoots"
					? { value: { roots: [{ userId: "42", root: ROOT, registered: false, serving: false, keptEarlier: [earlier] }] } }
					: request.t === "register"
						? { error: { code: "rootNotEmpty", message: "m" } }
						: defaultResponder(request, proc)
		})

		await expect(addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })).rejects.toMatchObject({
			code: "rootNotEmpty"
		})
		await addon.listDomains()
		expect(kept).toEqual([{ count: 3, path: ROOT }])
	})

	it("throws a refused unregister with its code", async () => {
		const { addon } = setup({ responder: () => ({ error: { code: "unsyncedChanges", message: "m" } }) })

		await expect(addon.removeDomain({ identifier: "io.filen.drive.42" })).rejects.toMatchObject({
			code: "unsyncedChanges",
			kind: "reply"
		})
	})

	// The codes supervisor.rs `register` refuses with, and what each means to the user.
	it.each([
		["dataDirInvalid", "unknown"],
		["alreadyRegistered", "rootInUse"],
		["rootInvalid", "rootInvalid"],
		["notNtfs", "notNtfs"],
		["rootInUse", "rootInUse"],
		["rootNotEmpty", "rootNotEmpty"],
		["dataDirNotEmpty", "unknown"]
	])("rejects a register the helper refuses with %s, and holds no root for it", async (refusal, meaning) => {
		const { addon, procs } = setup({
			responder: (request, proc) =>
				request.t === "register" ? { error: { code: refusal, message: "refused" } } : defaultResponder(request, proc)
		})
		const error: unknown = await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" }).catch((e: unknown) => e)

		expect(error).toBeInstanceOf(CloudFilesError)
		expect(error).toMatchObject({ code: refusal, kind: "reply" })
		expect(cloudFilesErrorCode(error as CloudFilesError)).toBe(meaning)
		expect(addon.registered()).toBeNull()
		await expect(addon.identify(`${ROOT}\\a.txt`)).rejects.toMatchObject({ code: "notRegistered", kind: "local" })
		// Nothing is left for the helper to do.
		expect(requests(procs)).toEqual(["listRoots", "register 42", "shutdown"])
		expect(addon.active()).toBe(false)
	})

	it("counts a register the helper never answers as a crash each time, never stopping that helper as an idle one", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { addon, procs } = setup({
			responder: (request, proc) => (request.t === "register" ? { stall: true } : defaultResponder(request, proc))
		})

		for (let tries = 0; tries < 5; tries++) {
			const refused = expect(addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })).rejects.toMatchObject({
				code: "timeout",
				kind: "local"
			})

			await settle()
			await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS)
			await refused
			await settle()
		}

		expect(requests(procs)).toEqual(Array.from({ length: 5 }, () => ["listRoots", "register 42"]).flat())
		// The crash loop: no helper is started again.
		await expect(addon.listDomains()).rejects.toMatchObject({ code: "helperUnavailable" })
		expect(procs).toHaveLength(5)
	})

	// supervisor.rs answers a request that panicked `internal`, then stops by itself with 1.
	it("counts a helper that panics on each listing as a crash each time, never stopping it as an idle one", async () => {
		const { addon, procs } = setup({
			responder: (request, proc) => {
				if (request.t !== "listRoots") {
					return defaultResponder(request, proc)
				}

				setImmediate(() => {
					proc.exit(1)
				})

				return { error: { code: "internal", message: "the request failed inside the helper, which stops" } }
			}
		})

		for (let tries = 0; tries < 5; tries++) {
			await expect(addon.listDomains()).rejects.toMatchObject({ code: "internal", kind: "reply" })
			await settle()
		}

		expect(requests(procs)).toEqual(Array.from({ length: 5 }, () => "listRoots"))
		// The crash loop: no helper is started again.
		await expect(addon.listDomains()).rejects.toMatchObject({ code: "helperUnavailable" })
		expect(procs).toHaveLength(5)
	})

	it("stops a helper started to list the roots when nothing is registered or held", async () => {
		const { addon, procs } = setup({ responder: withRoots("42") })

		await expect(addon.listDomains()).resolves.toHaveLength(1)
		expect(requests(procs)).toEqual(["listRoots", "shutdown"])
		expect(addon.active()).toBe(false)
	})

	it("keeps the helper a listing found holding a root", async () => {
		const { addon, procs } = setup({
			responder: (request, proc) =>
				request.t === "listRoots"
					? { value: { roots: [{ userId: "42", root: ROOT, registered: true, serving: true, held: true }] } }
					: defaultResponder(request, proc)
		})

		// Served, but only for its uploads.
		await expect(addon.listDomains()).resolves.toEqual([{ identifier: "io.filen.drive.42", displayName: ROOT, userEnabled: true }])
		expect(requests(procs)).toEqual(["listRoots"])
		expect(addon.active()).toBe(true)
	})

	// The codes supervisor.rs `set_auth` and the sign-in it waits for refuse with, and what each means to the user.
	it.each([
		["payloadInvalid", "noSession"],
		["ownerMismatch", "noSession"],
		["notRegistered", "helperUnavailable"],
		["sessionRejected", "signInFailed"],
		["credentialStore", "credentialStore"],
		["shuttingDown", "helperUnavailable"]
	])("rejects a session the helper refuses with %s, and a restarted helper's replay goes on without it", async (refusal, meaning) => {
		let crashed = false
		const { addon, procs, warns } = setup({
			responder: (request, proc) => {
				if (request.t === "setAuth") {
					return { error: { code: refusal, message: "refused" } }
				}

				if (request.t === "getState" && !crashed) {
					crashed = true

					return { exit: 1 }
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })

		const error: unknown = await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" }).catch((e: unknown) => e)

		expect(error).toMatchObject({ code: refusal, kind: "reply" })
		expect(cloudFilesErrorCode(error as CloudFilesError)).toBe(meaning)
		expect(addon.registered()).toBe("42")

		await expect(addon.pendingUploads()).resolves.toBeNull()
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(procs[1]?.requests.map((request: FakeRequest) => request.t)).toEqual(["register", "setAuth"])
		expect(warns).toContain(`cloud-files: session not pushed again: ${refusal}`)
		await expect(addon.listDomains()).resolves.toEqual([])
		expect(procs).toHaveLength(2)
	})

	it("lists registered roots as switched on, and the one the helper serves as serving", async () => {
		const { addon } = setup({
			responder: (request, proc) =>
				request.t === "listRoots"
					? {
							value: {
								roots: [
									{ userId: "42", root: ROOT, registered: true, serving: true },
									{ userId: "43", root: "E:\\Filen", registered: true, serving: false },
									{ userId: "7", root: "D:\\Filen", registered: false, serving: false }
								]
							}
						}
					: defaultResponder(request, proc)
		})

		// Not before a register in this run succeeded for it.
		await expect(addon.listDomains()).resolves.toMatchObject([
			expect.not.objectContaining({ serving: true }),
			expect.not.objectContaining({ serving: true })
		])
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.listDomains()).resolves.toEqual([
			{ identifier: "io.filen.drive.42", displayName: ROOT, userEnabled: true, serving: true },
			{ identifier: "io.filen.drive.43", displayName: "E:\\Filen", userEnabled: true }
		])
	})

	it("answers pending uploads from the helper's state, never below its last event, else 0", async () => {
		let asked = 0
		const { addon, procs } = setup({
			responder: (request, proc) => {
				if (request.t !== "getState") {
					return defaultResponder(request, proc)
				}

				asked += 1

				return { value: { state: "serving", userId: "42", root: ROOT, watching: true, pendingUploads: 4 } }
			}
		})

		await expect(addon.pendingUploads()).resolves.toBe(0)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.pendingUploads()).resolves.toBe(4)
		// Held: only the events count, never a getState.
		expect(addon.heldPendingUploads()).toBe(0)
		// An event counts only what the helper was told of: the state, which follows a walk, is asked all the same.
		procs[0]?.writeEvent({ t: "pendingUploads", count: 1 })
		await settle()
		await expect(addon.pendingUploads()).resolves.toBe(4)
		procs[0]?.writeEvent({ t: "pendingUploads", count: 9 })
		await settle()
		await expect(addon.pendingUploads()).resolves.toBe(9)
		expect(addon.heldPendingUploads()).toBe(9)
		expect(asked).toBe(3)
	})

	it("answers null while the helper cannot count yet, or holds a root it does not serve, as some may be pending", async () => {
		let state: "registered" | "serving" | "idle" = "serving"
		const { addon } = setup({
			responder: (request, proc) =>
				request.t === "getState"
					? {
							value: {
								state,
								userId: state === "idle" ? null : "42",
								root: state === "idle" ? null : ROOT,
								watching: false,
								pendingUploads: null
							}
						}
					: defaultResponder(request, proc)
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.pendingUploads()).resolves.toBeNull()
		state = "registered"
		await expect(addon.pendingUploads()).resolves.toBeNull()
		state = "idle"
		await expect(addon.pendingUploads()).resolves.toBe(0)
	})

	it("answers null when the helper does not say in time, as some may be pending", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { addon } = setup({
			responder: (request, proc) => (request.t === "getState" ? { stall: true } : defaultResponder(request, proc))
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })

		const pending = addon.pendingUploads()

		await vi.advanceTimersByTimeAsync(PENDING_UPLOADS_WAIT_MS)
		await expect(pending).resolves.toBeNull()
	})

	it("asks a helper that went away while a root is registered, rather than answering 0", async () => {
		const { addon, procs } = setup({
			responder: (request, proc) =>
				request.t === "getState"
					? { value: { state: "serving", userId: "42", root: ROOT, watching: true, pendingUploads: 3 } }
					: defaultResponder(request, proc)
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		procs[0]?.exit(1)
		await settle()
		await expect(addon.pendingUploads()).resolves.toBe(3)
		expect(procs).toHaveLength(2)
	})

	it("logs conflicts and names not synced by kind, reason and count, never by path or name", async () => {
		const { addon, procs, infos } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		procs[0]?.writeEvent({ t: "conflict", path: "private\\a.txt", keptAs: "private\\a (conflict).txt", kind: "editVsEdit" })
		procs[0]?.writeEvent({
			t: "skippedNames",
			entries: [
				{ path: "private\\bad.", name: "bad.", reason: "invalidName" },
				{ dirUuid: "00000000-0000-0000-0000-000000000100", name: "private-name", reason: "undecryptable" },
				{ path: "private\\worse.", name: "worse.", reason: "invalidName" }
			],
			dropped: 2
		})
		procs[0]?.writeEvent({ t: "activity", entries: [{ kind: "uploaded", path: "private\\c.txt" }] })
		await settle()
		expect(infos).toContain("cloud-files: conflict editVsEdit, both kept")
		expect(infos).toContain("cloud-files: not synced: invalidName 2, undecryptable 1 and 2 more")
		expect(infos.join("\n")).not.toMatch(/private|bad\.|worse\./)
	})

	it("tells conflict copies and kept items in one notice per burst, at most one a minute", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { addon, procs, notices } = setup()
		const conflict = { t: "conflict", path: "a.txt", keptAs: "a (conflict).txt", kind: "editVsEdit" }

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		procs[0]?.writeEvent(conflict)
		procs[0]?.writeEvent({
			t: "activity",
			entries: [
				{ kind: "keptLocal", path: "b.txt" },
				{ kind: "uploaded", path: "c.txt" },
				{ kind: "dirKept", path: "d" }
			]
		})
		procs[0]?.writeEvent({ t: "conflict", path: "e.txt", keptAs: "e (conflict).txt", kind: "createVsExisting" })
		await settle()
		expect(notices).toEqual([])
		await vi.advanceTimersByTimeAsync(NOTICE_BATCH_MS)
		expect(notices).toEqual([{ conflicts: 2, kept: 2 }])

		procs[0]?.writeEvent(conflict)
		await settle()
		await vi.advanceTimersByTimeAsync(NOTICE_BATCH_MS)
		expect(notices).toHaveLength(1)
		procs[0]?.writeEvent(conflict)
		await settle()
		await vi.advanceTimersByTimeAsync(NOTICE_GAP_MS - NOTICE_BATCH_MS)
		expect(notices).toEqual([
			{ conflicts: 2, kept: 2 },
			{ conflicts: 2, kept: 0 }
		])

		// Activity holding nothing kept tells nothing.
		procs[0]?.writeEvent({ t: "activity", entries: [{ kind: "uploaded", path: "c.txt" }] })
		await settle()
		await vi.advanceTimersByTimeAsync(NOTICE_GAP_MS)
		expect(notices).toHaveLength(2)
	})

	it("never sweeps the root this run registered", async () => {
		const { addon, procs, fs } = setup({ responder: withRoots("42", "7") })

		fs.mtime = 1000
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.sweep(null)
		expect(requests(procs)).toEqual(["listRoots", "unregister 7", "register 42", "listRoots", "unregister 7"])
	})

	it("sweeps leftover roots and data at launch, then records it so the next launch starts no helper", async () => {
		const { addon, procs, fs, swept } = setup({ responder: withRoots("7", "8") })

		fs.mtime = 1000
		fs.dirs = ["7", "8", "9", "state"]
		await addon.sweep(null)

		expect(requests(procs)).toEqual(["listRoots", "unregister 7", "unregister 8", "shutdown"])
		expect(fs.removed).toEqual([`${BASE}\\9`])
		expect(swept.data?.toString()).toBe("1000")

		await addon.sweep(null)
		expect(procs).toHaveLength(1)
	})

	it("does not record a sweep that left something, and keeps the user who has it on", async () => {
		const { addon, procs, fs, swept } = setup({
			responder: (request, proc) =>
				request.t === "unregister" ? { error: { code: "unsyncedChanges", message: "m" } } : withRoots("7", "42")(request, proc)
		})

		fs.mtime = 1000
		await addon.sweep("42")
		// Asked to hold the leftover root should it stay, which it did: its helper runs on, as it uploads what it holds.
		expect(requests(procs)).toEqual(["listRoots", "unregister 7"])
		expect(procs[0]?.requests[1]).toMatchObject({ hold: true, deleteHydrated: true })
		expect(addon.heldRoots()).toEqual(["7"])
		expect(addon.active()).toBe(true)
		expect(swept.data).toBeNull()
	})

	it("starts no helper to sweep without an index", async () => {
		const { addon, procs } = setup()

		await addon.sweep(null)
		expect(procs).toHaveLength(0)
	})

	it("replays the registration and the last session on a restarted helper", async () => {
		let crashed = false
		const { addon, procs } = setup({
			responder: (request, proc) => {
				if (request.t === "getState" && !crashed) {
					crashed = true
					setImmediate(() => {
						proc.exit(1)
					})

					return { stall: true }
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: '{"marker":1}' })
		// The helper going away answers nothing, so some may be pending.
		await expect(addon.pendingUploads()).resolves.toBeNull()
		await settle()
		// The backoff's first delay.
		await vi.advanceTimersByTimeAsync(999)
		expect(procs).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1)
		await settle()

		expect(procs).toHaveLength(2)
		expect(procs[1]?.requests.map((request: FakeRequest) => request.t)).toEqual(["register", "setAuth"])
		expect(procs[1]?.requests[0]).toMatchObject({ t: "register", root: ROOT, userId: "42", dataDir: `${BASE}\\42`, ...BRANDING })
		expect(procs[1]?.requests[1]).toMatchObject({ json: '{"marker":1}' })
	})

	it("replays again on the helper after one that exited during the replay's setAuth", async () => {
		const { addon, procs } = setup({
			responder: (request, proc) => (request.t === "setAuth" && proc === procs[1] ? { exit: 1 } : defaultResponder(request, proc))
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		procs[0]?.exit(1)
		await settle()

		// The backoff's first two delays.
		for (const delay of [1000, 2000]) {
			await vi.advanceTimersByTimeAsync(delay)
			await settle()
		}

		expect(procs).toHaveLength(3)
		expect(requests(procs.slice(1))).toEqual(["register 42", "setAuth 42", "register 42", "setAuth 42"])
	})

	it("names File Explorer's commands again in a restarted helper's replay", async () => {
		let crashed = false
		const commands = { appPath: ICON.path, menu: "Filen", versions: "Versionen" }
		const { addon, procs } = setup({
			explorerCommands: () => commands,
			responder: (request, proc) => {
				if (request.t === "getState" && !crashed) {
					crashed = true
					setImmediate(() => {
						proc.exit(1)
					})

					return { stall: true }
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.pendingUploads()).resolves.toBeNull()
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(procs).toHaveLength(2)
		expect(procs[0]?.requests[1]).toMatchObject({ t: "register", explorerCommands: commands })
		expect(procs[1]?.requests[0]).toMatchObject({ t: "register", explorerCommands: commands })
	})

	it("tells what a restarted helper's replay says of File Explorer's entries", async () => {
		let crashed = false
		const { addon, procs } = setup({
			responder: (request, proc) => {
				if (request.t === "getState" && !crashed) {
					crashed = true
					setImmediate(() => {
						proc.exit(1)
					})

					return { stall: true }
				}

				if (request.t === "setAuth") {
					return { value: { state: "serving", adopted: false, branded: !crashed } }
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		expect(addon.unbranded()).toBe(false)
		await addon.pendingUploads()
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(procs[1]?.requests.map((request: FakeRequest) => request.t)).toEqual(["register", "setAuth"])
		expect(procs[1]?.requests[0]).toMatchObject(BRANDING)
		expect(addon.unbranded()).toBe(true)
	})

	it("forgets the pending count of a helper that went away", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { addon, procs } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		procs[0]?.writeEvent({ t: "pendingUploads", count: 9 })
		await settle()
		await expect(addon.pendingUploads()).resolves.toBe(9)
		expect(addon.heldPendingUploads()).toBe(9)
		procs[0]?.exit(1)
		await settle()
		// Down and not started again yet (the crash's backoff): nothing uploads, so nothing is held as busy.
		expect(procs).toHaveLength(1)
		expect(addon.heldPendingUploads()).toBe(0)
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(procs).toHaveLength(2)
		expect(addon.heldPendingUploads()).toBe(0)
		// The new helper's answer: idle, so nothing pending.
		await expect(addon.pendingUploads()).resolves.toBe(0)
	})

	it("replays only the registration when the helper resumed a sealed session", async () => {
		let crashed = false
		const { addon, procs } = setup({
			responder: (request, proc) => {
				if (request.t === "getState" && !crashed) {
					crashed = true
					setImmediate(() => {
						proc.exit(1)
					})

					return { stall: true }
				}

				if (request.t === "register" && crashed) {
					return { value: { state: "serving", resumed: true } }
				}

				return defaultResponder(request, proc)
			}
		})

		vi.useFakeTimers(FAKE_TIMERS)
		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		await addon.pendingUploads()
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(procs[1]?.requests.map((request: FakeRequest) => request.t)).toEqual(["register"])
	})
})

describe("sweepAtLaunch", () => {
	function sweepWith(session: SessionRead, record: () => Promise<Buffer | null>) {
		const swept: (string | null)[] = []
		const warns: string[] = []
		const store = createFileProviderStore(
			() => ({ ...memoryFile(), read: record }),
			message => warns.push(message),
			{ rereadUnreadable: true }
		)
		const run = () =>
			sweepAtLaunch({
				vault: { get: () => Promise.resolve(session) },
				store,
				sweep: keepUser => {
					swept.push(keepUser)

					return Promise.resolve()
				}
			})

		return { run, swept, warns }
	}

	const signedIn: SessionRead = { status: "present", blob: blob(42n) }
	const on = () => Promise.resolve(Buffer.from(JSON.stringify({ version: 1, enabled: true })))

	it("sweeps without a session, or for a user who has it off", async () => {
		for (const [session, record] of [
			[{ status: "absent" }, on],
			[signedIn, () => Promise.resolve(null)]
		] as const) {
			const { run, swept } = sweepWith(session, record)

			await expect(run()).resolves.toBe(true)
			expect(swept).toEqual([null])
		}
	})

	it("never sweeps with an unreadable vault or for a user who has it on", async () => {
		for (const [session, record] of [
			[{ status: "unreadable" }, () => Promise.resolve(null)],
			[signedIn, on]
		] as const) {
			const { run, swept } = sweepWith(session, record)

			await expect(run()).resolves.toBe(false)
			expect(swept).toEqual([])
		}
	})

	it("never sweeps the user's own root when the switch cannot be read, and reads it again next time", async () => {
		let reads = 0
		const { run, swept, warns } = sweepWith(signedIn, () => {
			reads++

			return reads === 1 ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : on()
		})

		await expect(run()).resolves.toBe(false)
		await expect(run()).resolves.toBe(false)
		expect(swept).toEqual([])
		expect(reads).toBe(2)
		expect(warns).toEqual(["file provider: store unreadable: EBUSY"])
	})
})

describe("reservedCloudFilesRoots", () => {
	it("reserves the root while this run registered it, or while the user's switch is on or unreadable", async () => {
		const reserved = (registered: string | null, status: FileProviderSwitch) =>
			reservedCloudFilesRoots({ root: ROOT, registered, status: () => Promise.resolve(status) })

		await expect(reserved("42", "off")).resolves.toEqual([ROOT])
		// Before the launch's register, or with a helper that never registered in this run: Windows still holds the root.
		await expect(reserved(null, "on")).resolves.toEqual([ROOT])
		await expect(reserved(null, "unreadable")).resolves.toEqual([ROOT])
		await expect(reserved(null, "off")).resolves.toEqual([])
	})
})

describe("createCloudFilesAddon over real pipes", () => {
	const node = process.execPath

	// What the stand-in helper says it received, in order: what main wrote on the pipe.
	function received(infos: string[]): string[] {
		return infos.filter(line => line.startsWith("cloud-files: request ")).map(line => line.slice("cloud-files: request ".length))
	}

	it("registers, pushes, unregisters and shuts the helper down", async () => {
		const { addon, kept, infos } = setup({ real: true, command: () => ({ file: node, args: [FAKE_HELPER] }) })

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
		await expect(addon.listDomains()).resolves.toEqual([
			{ identifier: "io.filen.drive.42", displayName: ROOT, userEnabled: true, serving: true }
		])
		await expect(addon.pendingUploads()).resolves.toBe(2)
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		await addon.clearAuth({ identifier: "io.filen.drive.42" })

		expect(kept).toEqual([{ count: 1, path: "C:\\Users\\u\\Filen (not synced)" }])
		// Once nothing is registered, the clear is the last request before the shutdown.
		expect(received(infos)).toEqual([
			"listRoots",
			"register",
			"setAuth",
			"listRoots",
			"getState",
			"unregister",
			"clearAuth",
			"shutdown"
		])
		expect(infos).toContain("cloud-files: helper stopped")
		expect(addon.active()).toBe(false)
	}, 30_000)

	it.each([
		["the registration and the session", [], "registered again (registered)", ["register", "setAuth"]],
		["only the registration when it resumed its sealed session", ["--resume"], "registered again (serving, resumed)", ["register"]]
	])(
		"starts a crashed helper again after the backoff and replays %s",
		async (_what, flags, line, replayed) => {
			vi.useFakeTimers(FAKE_TIMERS)

			let spawns = 0
			const { addon, infos, logged } = setup({
				real: true,
				command: () => {
					spawns++

					return { file: node, args: spawns === 1 ? [FAKE_HELPER, "--crash-after", "3"] : [FAKE_HELPER, ...flags] }
				}
			})

			await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
			await addon.pushAuth({ identifier: "io.filen.drive.42", json: "{}" })
			await expect(addon.listDomains()).rejects.toMatchObject({ code: "helperUnavailable" })

			// The crashed helper's stderr is all read once its exit was told.
			const before = received(infos).length

			expect(received(infos)).toEqual(["listRoots", "register", "setAuth"])

			// The backoff's first second.
			await vi.advanceTimersByTimeAsync(999)
			expect(spawns).toBe(1)
			await vi.advanceTimersByTimeAsync(1)
			expect(spawns).toBe(2)
			await logged(`cloud-files: ${line}`)

			if (replayed.includes("setAuth")) {
				await logged("cloud-files: session pushed again")
			}

			await expect(addon.listDomains()).resolves.toHaveLength(1)
			await addon.stop()
			expect(addon.active()).toBe(false)
			// Its stderr is all read once it exited.
			expect(received(infos).slice(before)).toEqual([...replayed, "listRoots", "shutdown"])
			expect(infos.includes("cloud-files: session pushed again")).toBe(replayed.includes("setAuth"))
		},
		30_000
	)

	it("stops a helper by the end of its input", async () => {
		const { addon, warns } = setup({ real: true, command: () => ({ file: node, args: [FAKE_HELPER] }) })

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		expect(addon.active()).toBe(true)
		await addon.stop()
		expect(addon.active()).toBe(false)
		expect(warns.filter(line => line.includes("exited unexpectedly") || line.includes("killed"))).toEqual([])
	}, 30_000)
})

describe("networkChanged", () => {
	it("tells a running helper, starts none, and tells a later one after its hello", async () => {
		const network = { online: true }
		const { addon, procs } = setup({ network })

		network.online = false
		addon.networkChanged()
		await settle()
		expect(procs).toHaveLength(0)

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		network.online = true
		addon.networkChanged()
		await settle()
		expect(procs[0]?.network.map(request => request["online"])).toEqual([false, true])
	})
})

describe("identify", () => {
	const FILE = {
		kind: "file",
		uuid: "00000000-0000-0000-0000-000000000303",
		stableUuid: "00000000-0000-0000-0000-000000000302",
		parents: ["00000000-0000-0000-0000-000000000201"]
	}

	it("refuses before a register in this run, without starting a helper", async () => {
		const { addon, procs } = setup()
		const error: unknown = await addon.identify(`${ROOT}\\a.txt`).catch((e: unknown) => e)

		expect(error).toBeInstanceOf(CloudFilesError)
		expect(error).toMatchObject({ code: "notRegistered", kind: "local" })
		expect(procs).toHaveLength(0)
	})

	it("asks the helper for the path and hands its item back", async () => {
		const { addon, procs } = setup({
			responder: (request, proc) => (request.t === "identify" ? { value: FILE } : defaultResponder(request, proc))
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.identify(`${ROOT}\\a\\b.txt`)).resolves.toEqual(FILE)
		expect(procs[0]?.requests.at(-1)).toEqual({ t: "identify", id: 5, path: `${ROOT}\\a\\b.txt` })
	})

	it("rejects with the helper's code", async () => {
		const { addon } = setup({
			responder: (request, proc) =>
				request.t === "identify"
					? { error: { code: "notSynced", message: "the item is not synced with the drive" } }
					: defaultResponder(request, proc)
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.identify(`${ROOT}\\new.txt`)).rejects.toMatchObject({ code: "notSynced", kind: "reply" })
	})

	it("refuses a reply that is not an item", async () => {
		const { addon } = setup({
			responder: (request, proc) =>
				request.t === "identify" ? { value: { ...FILE, kind: "directory" } } : defaultResponder(request, proc)
		})

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await expect(addon.identify(`${ROOT}\\a\\b.txt`)).rejects.toBeInstanceOf(CloudFilesError)
	})

	it("refuses again once the root was removed", async () => {
		const { addon } = setup()

		await addon.addDomain({ identifier: "io.filen.drive.42", displayName: "" })
		await addon.removeDomain({ identifier: "io.filen.drive.42" })
		await expect(addon.identify(`${ROOT}\\a.txt`)).rejects.toMatchObject({ code: "notRegistered", kind: "local" })
	})
})
