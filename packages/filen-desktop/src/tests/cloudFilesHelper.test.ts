import { afterEach, describe, expect, it, vi } from "vitest"
import { stringifyEnvelope } from "@filen/shared/session"
import { fileProviderAuth } from "../main/fileProvider/authFile.ts"
import { CloudFilesError, cloudFilesErrorCode } from "../main/fileProvider/cloudFiles/errors.ts"
import {
	cloudFilesHelperEnvironment,
	type CloudFilesHelperDeps,
	createCloudFilesHelper,
	createLineSplitter,
	HELLO_TIMEOUT_MS,
	KILL_WAIT_MS,
	OP_TIMEOUT_MS,
	spawnHelperProcess,
	UNREGISTER_TIMEOUT_MS
} from "../main/fileProvider/cloudFiles/helper.ts"
import type { CloudFilesEvent } from "../main/fileProvider/cloudFiles/protocol.ts"
import { SHUTDOWN_TIMEOUT_MS } from "../main/native/supervisor.ts"
import {
	defaultResponder,
	defaultValue,
	FakeHelperProcess,
	type FakeOutput,
	KILLED_EXIT_CODES,
	type Responder,
	settle
} from "./cloudFilesFakes.ts"

const FAKE_TIMERS: { toFake: ("setTimeout" | "clearTimeout" | "Date")[] } = { toFake: ["setTimeout", "clearTimeout", "Date"] }

function setup(
	options: {
		responder?: Responder
		hello?: boolean | string
		keepAlive?: boolean
		spawn?: (file: string, args: string[]) => FakeHelperProcess
		replay?: CloudFilesHelperDeps["replay"]
		output?: FakeOutput
		killExit?: number | null
	} = {}
) {
	const procs: FakeHelperProcess[] = []
	const infos: string[] = []
	const warns: string[] = []
	const events: CloudFilesEvent[] = []
	const spawned: { file: string; args: string[] }[] = []
	const state = { keepAlive: options.keepAlive ?? false, replays: 0, online: true, max: 3, runningChanges: 0 }
	const helper = createCloudFilesHelper({
		command: () => ({ file: "C:\\app\\filen-cloud-files.exe", args: ["--state-dir", "C:\\state"] }),
		spawn: (file, args) => {
			spawned.push({ file, args })

			const proc =
				options.spawn?.(file, args) ??
				new FakeHelperProcess(options.responder ?? defaultResponder, {
					hello: options.hello,
					output: options.output,
					killExit: options.killExit
				})

			procs.push(proc)

			return proc
		},
		keepAlive: () => state.keepAlive,
		replay: async call => {
			state.replays++
			await options.replay?.(call)
		},
		onEvent: event => events.push(event),
		log: { info: message => infos.push(message), warn: message => warns.push(message) },
		now: () => Date.now(),
		networkOnline: () => state.online,
		maxConcurrentFiles: () => state.max,
		runningChanged: () => {
			state.runningChanges++
		}
	})

	return { helper, procs, infos, warns, events, spawned, state }
}

function rejection(promise: Promise<unknown>): Promise<CloudFilesError> {
	return promise.then(
		() => {
			throw new Error("resolved")
		},
		(error: unknown) => {
			if (!(error instanceof CloudFilesError)) {
				throw error
			}

			return error
		}
	)
}

afterEach(() => {
	vi.useRealTimers()
})

describe("createLineSplitter", () => {
	function split(chunks: string[], max = 8) {
		const lines: string[] = []
		const overflows: string[] = []
		const splitter = createLineSplitter(
			max,
			line => lines.push(line.toString("utf8")),
			head => overflows.push(head.toString("utf8"))
		)

		for (const chunk of chunks) {
			splitter.push(Buffer.from(chunk, "utf8"))
		}

		return { lines, overflows, splitter }
	}

	it("strips CRLF, skips empty lines and joins split chunks", () => {
		expect(split(["ab", "c\r\n\n", "d\nef", "\r", "\n"]).lines).toEqual(["abc", "d", "ef"])
	})

	it("takes a line exactly at the cap and discards one past it up to its newline", () => {
		const { lines, overflows } = split(["12345678\n123456789\nok\n"])

		expect(lines).toEqual(["12345678", "ok"])
		expect(overflows).toEqual(["12345678"])
	})

	it("discards an over-long line split across chunks once", () => {
		const { lines, overflows } = split(["1234", "56789", "abcdef", "\nnext\n"])

		expect(overflows).toHaveLength(1)
		expect(lines).toEqual(["next"])
	})

	it("flushes a last line without a newline", () => {
		const { lines, splitter } = split(["tail"])

		splitter.flush()
		expect(lines).toEqual(["tail"])
	})
})

describe("createCloudFilesHelper", () => {
	it("spawns lazily with the command, then answers a request", async () => {
		const { helper, procs, spawned } = setup()

		expect(helper.running()).toBe(false)
		await expect(helper.call({ t: "listRoots" })).resolves.toEqual({ roots: [] })
		expect(spawned).toEqual([{ file: "C:\\app\\filen-cloud-files.exe", args: ["--state-dir", "C:\\state"] }])
		// The hello's network state and files-at-once cap take the first ids.
		expect(procs[0]?.network).toEqual([{ t: "network", id: 1, online: true }])
		expect(procs[0]?.maxConcurrentFiles).toEqual([{ t: "maxConcurrentFiles", id: 2, max: 3 }])
		expect(procs[0]?.requests).toEqual([{ t: "listRoots", id: 3 }])
		expect(helper.running()).toBe(true)
	})

	it("numbers requests after the hello's network state and cap, and sends one at a time", async () => {
		let release: (() => void) | null = null
		const { helper, procs } = setup({
			responder: (request, proc) => {
				if (request.t === "unregister") {
					release = () => {
						proc.writeEvent({
							t: "reply",
							id: request.id,
							ok: true,
							value: {
								unregistered: true,
								deletedHydrated: 0,
								kept: [],
								keptCount: 0,
								keptIn: null,
								rootRemoved: true,
								keyDeleted: true,
								dataDeleted: true
							}
						})
					}

					return { stall: true }
				}

				return defaultResponder(request, proc)
			}
		})
		const unregister = helper.call({ t: "unregister", userId: "42", deleteHydrated: true })
		const state = helper.call({ t: "getState" })

		await settle()
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["unregister"])
		release!()
		await expect(unregister).resolves.toMatchObject({ unregistered: true })
		await expect(state).resolves.toMatchObject({ state: "idle" })
		expect(procs[0]?.requests.map(request => request.id)).toEqual([3, 4])
	})

	it("rejects an error reply with its code and the helper's message, redacted", async () => {
		const { helper } = setup({
			responder: () => ({ error: { code: "rootInUse", message: "the root is another user's" } })
		})
		const error = await rejection(helper.call({ t: "register", root: "C:\\Users\\u\\Filen", userId: "42", dataDir: "C:\\d\\42" }))

		expect(error.code).toBe("rootInUse")
		expect(error.kind).toBe("reply")
		expect(error.message).toBe("FilenCloudFiles rootInUse: the root is another user's")
		expect(cloudFilesErrorCode(error)).toBe("rootInUse")
	})

	it("accepts an error code it does not know and maps it to unknown", async () => {
		const { helper } = setup({ responder: () => ({ error: { code: "dataDirNotEmpty", message: "m" } }) })
		const error = await rejection(helper.call({ t: "register", root: "C:\\r", userId: "42", dataDir: "C:\\d" }))

		expect(error.code).toBe("dataDirNotEmpty")
		expect(cloudFilesErrorCode(error)).toBe("unknown")
	})

	it("hands events to onEvent", async () => {
		const { helper, procs, events } = setup()

		await helper.call({ t: "getState" })
		procs[0]?.writeEvent({ t: "pendingUploads", count: 3 })
		procs[0]?.writeEvent({ t: "authRevoked", userId: "42" })
		await settle()
		expect(events).toEqual([
			{ t: "pendingUploads", count: 3 },
			{ t: "authRevoked", userId: "42" }
		])
	})

	it("kills a helper writing a malformed line and logs no value of it", async () => {
		const { helper, procs, warns } = setup({
			responder: () => ({ lines: ['{"t":"reply","id":1,"ok":true,"value":{"roots":[]},"secret":"s3cr3t-marker"}'] })
		})
		const error = await rejection(helper.call({ t: "listRoots" }))

		expect(error.code).toBe("helperUnavailable")
		expect(procs[0]?.kills).toBe(1)
		expect(warns.join("\n")).toContain("malformed reply line")
		expect(warns.join("\n")).not.toContain("s3cr3t-marker")
	})

	it("kills a helper whose reply value is not the op's", async () => {
		const { helper, procs, warns } = setup({ responder: () => ({ value: { cleared: true } }) })

		expect((await rejection(helper.call({ t: "listRoots" }))).code).toBe("helperUnavailable")
		expect(procs[0]?.kills).toBe(1)
		expect(warns).toContain("cloud-files: malformed listRoots reply; stopping the helper")
	})

	it("kills a helper writing invalid UTF-8 or an over-long line", async () => {
		const bad = setup({ responder: (_request, proc) => (proc.stdout.write(Buffer.from([0xff, 0xfe, 0x0a])), { stall: true }) })

		expect((await rejection(bad.helper.call({ t: "getState" }))).code).toBe("helperUnavailable")
		expect(bad.warns.join("\n")).toContain("line not UTF-8")

		const long = setup({
			responder: (_request, proc) => (proc.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 2, 0x61)), { stall: true })
		})

		expect((await rejection(long.helper.call({ t: "getState" }))).code).toBe("helperUnavailable")
		expect(long.warns.join("\n")).toContain("line over the length limit")
	})

	it("drops a reply nothing waits for", async () => {
		const { helper, procs, warns } = setup()

		await helper.call({ t: "getState" })
		procs[0]?.writeEvent({ t: "reply", id: 99, ok: true, value: {} })
		await settle()
		expect(warns).toContain("cloud-files: reply 99 came for no waiting request; dropped")
		expect(procs[0]?.kills).toBe(0)
	})

	it("refuses a hello of another protocol version for good", async () => {
		const { helper, procs } = setup({ hello: JSON.stringify({ t: "hello", protocol: 2, build: null }) })
		const error = await rejection(helper.call({ t: "getState" }))

		expect(error.code).toBe("protocolMismatch")
		expect(cloudFilesErrorCode(error)).toBe("extensionMissing")
		await settle()
		expect((await rejection(helper.call({ t: "getState" }))).code).toBe("protocolMismatch")
		expect(procs).toHaveLength(1)
	})

	it.each([
		["usage", 2, "extensionMissing"],
		["elevated", 10, "elevated"],
		["unsupported", 11, "unsupported"],
		["stateDirInvalid", 13, "helperUnavailable"],
		["notWindows", 14, "extensionMissing"],
		["runtimeFailed", 15, "helperUnavailable"]
	])("maps the fatal %s (exit %i) and stops starting it", async (code, exit, mapped) => {
		for (const withLine of [true, false]) {
			const { helper, procs } = setup({
				spawn: () => {
					const proc = new FakeHelperProcess(defaultResponder, { hello: false })

					if (withLine) {
						proc.writeEvent({ t: "fatal", code, message: "refused" })
					}

					setImmediate(() => {
						proc.exit(exit)
					})

					return proc
				}
			})
			const error = await rejection(helper.call({ t: "getState" }))

			expect(error).toMatchObject({ code, kind: "fatal" })
			expect(cloudFilesErrorCode(error)).toBe(mapped)
			expect((await rejection(helper.call({ t: "getState" }))).code).toBe(code)
			expect(procs).toHaveLength(1)
		}
	})

	it("starts again after alreadyRunning, as another instance's helper may be leaving", async () => {
		let first = true
		const { helper, procs } = setup({
			spawn: () => {
				if (!first) {
					return new FakeHelperProcess()
				}

				first = false

				const proc = new FakeHelperProcess(defaultResponder, { hello: false })

				proc.writeEvent({ t: "fatal", code: "alreadyRunning", message: "m" })
				setImmediate(() => {
					proc.exit(12)
				})

				return proc
			}
		})

		expect(cloudFilesErrorCode(await rejection(helper.call({ t: "getState" })))).toBe("helperUnavailable")
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(2)
	})

	it("maps a missing executable to extensionMissing and another spawn error to helperUnavailable", async () => {
		for (const [code, mapped] of [
			["ENOENT", "extensionMissing"],
			["EPERM", "helperUnavailable"],
			["UNKNOWN", "helperUnavailable"]
		] as const) {
			const { helper } = setup({
				spawn: () => {
					const proc = new FakeHelperProcess(defaultResponder, { hello: false })

					setImmediate(() => {
						proc.fail(Object.assign(new Error("spawn failed"), { code }))
					})

					return proc
				}
			})

			expect(cloudFilesErrorCode(await rejection(helper.call({ t: "getState" })))).toBe(mapped)
		}
	})

	it("gives up on a hello that does not come and counts it as a crash", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs } = setup({ hello: false })
		const call = rejection(helper.call({ t: "getState" }))

		await vi.advanceTimersByTimeAsync(HELLO_TIMEOUT_MS)
		expect((await call).code).toBe("helperUnavailable")
		expect(procs[0]?.kills).toBe(1)
	})

	it("times a request out, kills the helper and starts the next one fresh, counting the kill as a crash", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		let stall = true
		const { helper, procs, state, warns } = setup({
			responder: (request, proc) => (stall && request.t === "getState" ? { stall: true } : defaultResponder(request, proc))
		})
		const call = rejection(helper.call({ t: "getState" }))

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState - 1)
		expect(procs[0]?.kills).toBe(0)
		await vi.advanceTimersByTimeAsync(1)

		const error = await call

		expect(error.code).toBe("timeout")
		expect(cloudFilesErrorCode(error)).toBe("timeout")
		await settle()
		stall = false
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(2)
		expect(state.replays).toBe(1)
		expect(warns.filter(line => line.includes("exited unexpectedly"))).toEqual([])

		// A helper that hangs on every start: the fifth timeout in ten minutes is a crash loop, until retry().
		for (let round = 0; round < 4; round++) {
			stall = true

			const again = rejection(helper.call({ t: "getState" }))

			await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState)
			expect((await again).code).toBe("timeout")
			await settle()
		}

		expect(warns).toContain("cloud-files: the helper keeps crashing; not restarting")
		expect((await rejection(helper.call({ t: "getState" }))).code).toBe("helperUnavailable")
		expect(procs).toHaveLength(5)
		stall = false
		helper.retry()
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(6)
	})

	it("restarts a helper killed for a timeout after the backoff while a root is registered", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		let stall = true
		const { helper, procs, state } = setup({
			keepAlive: true,
			responder: (request, proc) => (stall && request.t === "getState" ? { stall: true } : defaultResponder(request, proc))
		})
		const call = rejection(helper.call({ t: "getState" }))

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState)
		expect((await call).code).toBe("timeout")
		stall = false
		await settle()
		await vi.advanceTimersByTimeAsync(999)
		expect(procs).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1)
		await settle()
		expect(procs).toHaveLength(2)
		expect(state.replays).toBe(1)
	})

	it("tries a replay that failed again before the next request, which goes ahead either way", async () => {
		const failures = { left: 2 }
		const { helper, procs, state, warns } = setup({
			replay: () => {
				if (failures.left > 0) {
					failures.left--

					return Promise.reject(new CloudFilesError("rootInUse", "reply"))
				}

				return Promise.resolve()
			}
		})

		await helper.call({ t: "getState" })
		procs[0]?.exit(1)
		await settle()
		await expect(helper.call({ t: "clearAuth", userId: "42" })).resolves.toEqual({ cleared: true })
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(state.replays).toBe(3)
		expect(warns.filter(line => line.startsWith("cloud-files: replay failed: rootInUse"))).toHaveLength(2)
		expect(procs).toHaveLength(2)
	})

	it("times unregister out only after its own bound, and starts a queued request's timer only once it is written", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		let finish: (() => void) | null = null
		const { helper, procs } = setup({
			responder: (request, proc) => {
				if (request.t === "unregister") {
					finish = () => {
						proc.writeEvent({
							t: "reply",
							id: request.id,
							ok: true,
							value: { ...(defaultResponder(request, proc) as { value: object }).value }
						})
					}

					return { stall: true }
				}

				return defaultResponder(request, proc)
			}
		})
		const unregister = helper.call({ t: "unregister", userId: "42", deleteHydrated: true })
		const state = helper.call({ t: "getState" })

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState * 10)
		expect(procs[0]?.kills).toBe(0)
		finish!()
		await expect(unregister).resolves.toMatchObject({ unregistered: true })
		await expect(state).resolves.toMatchObject({ state: "idle" })

		const stuck = rejection(helper.call({ t: "unregister", userId: "42", deleteHydrated: true }))

		await vi.advanceTimersByTimeAsync(UNREGISTER_TIMEOUT_MS - 1)
		expect(procs[0]?.kills).toBe(0)
		await vi.advanceTimersByTimeAsync(1)
		expect((await stuck).code).toBe("timeout")
		expect(procs[0]?.kills).toBe(1)
	})

	it("restarts a crashed helper while kept alive, replays first, then stops after five crashes in ten minutes", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs, state, warns } = setup({ keepAlive: true })

		await helper.call({ t: "getState" })

		for (let crash = 1; crash <= 4; crash++) {
			procs[procs.length - 1]?.exit(1)
			await settle()
			await vi.advanceTimersByTimeAsync(1000 * 2 ** (crash - 1))
			await settle()
			expect(procs).toHaveLength(crash + 1)
			expect(state.replays).toBe(crash)
		}

		procs[procs.length - 1]?.exit(1)
		await settle()
		await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
		expect(procs).toHaveLength(5)
		expect(warns).toContain("cloud-files: the helper keeps crashing; not restarting")
		expect((await rejection(helper.call({ t: "getState" }))).code).toBe("helperUnavailable")

		helper.retry()
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(6)
	})

	it("does not restart a crashed helper with nothing registered; the next call starts it", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs, state } = setup()

		await helper.call({ t: "getState" })
		procs[0]?.exit(1)
		await settle()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(procs).toHaveLength(1)
		await helper.call({ t: "getState" })
		expect(procs).toHaveLength(2)
		expect(state.replays).toBe(1)
	})

	it("fails the request in flight when the helper exits", async () => {
		const { helper, procs } = setup({ responder: () => ({ stall: true }) })
		const call = rejection(helper.call({ t: "getState" }))

		await settle()
		procs[0]?.exit(3)
		expect((await call).code).toBe("helperUnavailable")
	})

	it("stops an idle helper with shutdown and the end of its input, and starts it again later without a replay", async () => {
		const { helper, procs, state } = setup()

		await helper.call({ t: "getState" })
		await helper.idle()
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["getState", "shutdown"])
		expect(procs[0]?.exited).toBe(0)
		expect(helper.running()).toBe(false)
		await helper.call({ t: "getState" })
		expect(state.replays).toBe(0)
	})

	it("quits with shutdown and the end of stdin, killing after the shutdown timeout", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs } = setup({ responder: () => ({ stall: true }) })
		const pending = rejection(helper.call({ t: "unregister", userId: "42", deleteHydrated: true }))

		await settle()

		// A helper that ignores both.
		procs[0]?.stdin.removeAllListeners("end")

		const stopping = helper.stop()

		await settle()
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["unregister", "shutdown"])
		expect(procs[0]?.kills).toBe(0)
		await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS)
		await settle()
		await stopping
		expect(procs[0]?.kills).toBe(1)
		expect((await pending).code).toBe("helperUnavailable")
		expect((await rejection(helper.call({ t: "getState" }))).code).toBe("helperUnavailable")
	})

	it("takes the answer to its quitting shutdown without a warning", async () => {
		const { helper, procs, warns } = setup()

		await helper.call({ t: "getState" })
		// Exits after answering the shutdown, not at the end of its input.
		procs[0]?.stdin.removeAllListeners("end")
		await helper.stop()
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["getState", "shutdown"])
		expect(procs[0]?.exited).toBe(0)
		expect(warns).toEqual([])
	})

	it("logs stderr redacted and cut, never on stdout's path", async () => {
		const { helper, procs, infos } = setup()

		await helper.call({ t: "getState" })
		procs[0]?.stderr.write(`apiKey=abcdef0123456789abcdef0123456789abcdef01\n${"x".repeat(20_000)}\n`)
		await settle()
		expect(infos).toContain("cloud-files: apiKey=[redacted]")
		expect(infos.find(line => line.endsWith("…"))).toHaveLength("cloud-files: ".length + 16 * 1024 + 1)
	})

	it("refuses an AuthFile over 1 MiB before writing it", async () => {
		const { helper, procs } = setup()
		const error = await rejection(helper.call({ t: "setAuth", userId: "42", json: "x".repeat(1024 * 1024 + 1) }))

		expect(error.code).toBe("payloadTooLarge")
		expect(cloudFilesErrorCode(error)).toBe("unknown")
		expect(procs[0]?.requests).toEqual([])
	})

	it("never logs or throws a session's secrets", async () => {
		const markers = {
			email: "marker-email@example.invalid",
			apiKey: "MARKERapikey0001",
			privateKey: "MARKERprivatekey0002",
			authInfo: "MARKERmaster0003|MARKERmaster0004"
		}
		const auth = fileProviderAuth(
			stringifyEnvelope({
				email: markers.email,
				userId: 42n,
				rootUuid: "f11e0000-0000-0000-0000-000000000001",
				authInfo: markers.authInfo,
				privateKey: markers.privateKey,
				apiKey: markers.apiKey,
				authVersion: 2
			}),
			"win32"
		)!
		const secrets = [markers.email, markers.apiKey, markers.privateKey, "MARKERmaster0003", "MARKERmaster0004"]
		const outcomes: unknown[] = []

		vi.useFakeTimers(FAKE_TIMERS)

		let mode: "error" | "stall" | "ok" = "error"
		const { helper, infos, warns, procs } = setup({
			responder: (request, proc) => {
				if (request.t !== "setAuth") {
					return defaultResponder(request, proc)
				}

				if (mode === "error") {
					return { error: { code: "sessionRejected", message: "the cache did not sign in" } }
				}

				return mode === "stall" ? { stall: true } : defaultResponder(request, proc)
			}
		})

		outcomes.push(await rejection(helper.call({ t: "setAuth", userId: auth.userId, json: auth.json })))
		mode = "stall"

		const stalled = rejection(helper.call({ t: "setAuth", userId: auth.userId, json: auth.json }))

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.setAuth)
		outcomes.push(await stalled)
		mode = "ok"
		await settle()
		outcomes.push(await helper.call({ t: "setAuth", userId: auth.userId, json: auth.json }))

		const seen = [
			...infos,
			...warns,
			...outcomes.map(outcome => (outcome instanceof Error ? `${outcome.message} ${outcome.stack}` : JSON.stringify(outcome)))
		].join("\n")

		for (const secret of secrets) {
			expect(seen).not.toContain(secret)
		}

		// It did reach the helper, on stdin only.
		expect(procs[0]?.rawLines.join("\n")).toContain(markers.apiKey)
	})

	it("starts a fresh helper for the call queued behind one that timed out, never writing it to the killed one", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs } = setup({
			responder: (request, proc) =>
				proc === procs[0] && request.t === "getState" ? { stall: true } : defaultResponder(request, proc)
		})
		const first = rejection(helper.call({ t: "getState" }))
		const queued = helper.call({ t: "listRoots" })

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState)
		expect((await first).code).toBe("timeout")
		await expect(queued).resolves.toEqual({ roots: [] })
		expect(procs).toHaveLength(2)
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["getState"])
		expect(procs[1]?.requests.map(request => request.t)).toEqual(["listRoots"])
	})

	it("stops waiting for a killed helper that does not exit", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess(() => ({ stall: true }))

				// Survives its kill, as a process TerminateProcess could not end would.
				proc.kill = () => {
					proc.kills++
				}
				proc.stdin.removeAllListeners("end")

				return proc
			}
		})
		const pending = rejection(helper.call({ t: "getState" }, null))
		let stopped = false

		await settle()

		const stopping = helper.stop().then(() => {
			stopped = true
		})

		await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS)
		expect(procs[0]?.kills).toBe(1)
		expect(stopped).toBe(false)
		await vi.advanceTimersByTimeAsync(KILL_WAIT_MS)
		await stopping
		expect(warns).toContain("cloud-files: the helper did not exit after its kill; given up on")
		expect((await pending).code).toBe("helperUnavailable")
	})

	it("does not count a shutdown that timed out while stopping an idle helper as a crash", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs } = setup({
			responder: (request, proc) => (request.t === "shutdown" ? { stall: true } : defaultResponder(request, proc))
		})

		for (let round = 0; round < 5; round++) {
			await helper.call({ t: "getState" })
			procs[procs.length - 1]?.stdin.removeAllListeners("end")

			const idle = helper.idle()

			await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.shutdown)
			await idle
		}

		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(6)
	})

	it("does not count alreadyRunning refusals toward the crash loop", async () => {
		let refusals = 5
		const { helper, procs } = setup({
			spawn: () => {
				if (refusals === 0) {
					return new FakeHelperProcess()
				}

				refusals--

				const proc = new FakeHelperProcess(defaultResponder, { hello: false })

				proc.writeEvent({ t: "fatal", code: "alreadyRunning", message: "m" })
				setImmediate(() => {
					proc.exit(12)
				})

				return proc
			}
		})

		for (let round = 0; round < 5; round++) {
			expect(cloudFilesErrorCode(await rejection(helper.call({ t: "getState" })))).toBe("helperUnavailable")
		}

		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(6)
	})
})

describe("createCloudFilesHelper's network state", () => {
	it("tells a helper the state right after its hello, before the request", async () => {
		const { helper, procs, state } = setup()

		state.online = false
		await helper.call({ t: "getState" })

		expect(procs[0]?.network).toEqual([{ t: "network", id: 1, online: false }])
		expect(procs[0]?.requests).toEqual([{ t: "getState", id: 3 }])
	})

	it("never starts a helper for a change, and tells the one started later the state then", async () => {
		const { helper, procs, spawned, state } = setup()

		state.online = false
		helper.networkChanged()
		await settle()
		expect(spawned).toEqual([])
		expect(helper.running()).toBe(false)

		await helper.call({ t: "listRoots" })
		expect(procs[0]?.network.map(request => request["online"])).toEqual([false])
	})

	it("sends a change at once, outside the queue, and only a change", async () => {
		const { helper, procs, state, warns } = setup({
			responder: (request, proc) => (request.t === "getState" ? { stall: true } : defaultResponder(request, proc))
		})
		const stalled = helper.call({ t: "getState" }).catch(() => undefined)

		await settle()
		expect(procs[0]?.requests.map(request => request.t)).toEqual(["getState"])

		state.online = false
		helper.networkChanged()
		helper.networkChanged()
		state.online = true
		helper.networkChanged()
		helper.networkChanged()
		await settle()

		expect(procs[0]?.network.map(request => [request.id, request["online"]])).toEqual([
			[1, true],
			[4, false],
			[5, true]
		])
		// Their replies came while the getState waited: theirs, never its.
		expect(warns.filter(line => line.includes("no waiting request"))).toEqual([])

		const proc = procs[0]

		proc?.writeEvent({
			t: "reply",
			id: 3,
			ok: true,
			value: { state: "idle", userId: null, root: null, watching: false, pendingUploads: null }
		})
		await stalled
		expect(warns).toEqual([])
	})

	it("tells a restarted helper after its hello, whatever the one before was told", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const replayed: (number | undefined)[] = []
		const { helper, procs, state } = setup({
			keepAlive: true,
			replay: async call => {
				// The new helper was told before the replay's first request.
				replayed.push(procs.at(-1)?.network.length)
				await call({ t: "listRoots" })
			}
		})

		await helper.call({ t: "getState" })
		state.online = false
		helper.networkChanged()
		await settle()
		procs[0]?.exit(1)
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(procs).toHaveLength(2)
		expect(procs[0]?.network.map(request => request["online"])).toEqual([true, false])
		expect(procs[1]?.network.map(request => request["online"])).toEqual([false])
		expect(replayed).toEqual([1])
		expect(procs[1]?.requests.map(request => request.t)).toEqual(["listRoots"])
	})

	it("stops telling a helper that predates network, across its restarts", async () => {
		const { helper, procs, state, infos, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess()

				proc.networkAnswer = { error: { code: "unknownMessage", message: "no request named network" } }

				return proc
			}
		})

		await helper.call({ t: "getState" })
		state.online = false
		helper.networkChanged()
		await helper.idle()
		await helper.call({ t: "getState" })

		expect(procs).toHaveLength(2)
		expect(procs[0]?.network).toHaveLength(1)
		expect(procs[1]?.network).toEqual([])
		expect(infos).toContain("cloud-files: the helper predates network; not telling it the network state")
		expect(warns).toEqual([])
	})

	it("warns of a network refusal other than unknownMessage and keeps the helper", async () => {
		const { helper, procs, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess()

				proc.networkAnswer = { error: { code: "invalidMessage", message: "bad" } }

				return proc
			}
		})

		await helper.call({ t: "getState" })
		expect(warns).toEqual(["cloud-files: network refused: invalidMessage"])
		expect(procs[0]?.kills).toBe(0)
	})

	it("only warns of a network reply value that is not {}, keeping the helper and its request", async () => {
		const { helper, procs, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess()

				proc.networkAnswer = { value: { online: true } }

				return proc
			}
		})

		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		await settle()
		expect(warns).toEqual(["cloud-files: malformed network reply; ignored"])
		expect(procs[0]?.kills).toBe(0)
		expect(helper.running()).toBe(true)
	})

	it("tells a helper the files-at-once cap after its hello, before the request, and a change only", async () => {
		const { helper, procs, state } = setup()

		state.max = 6
		await helper.call({ t: "getState" })

		expect(procs[0]?.maxConcurrentFiles).toEqual([{ t: "maxConcurrentFiles", id: 2, max: 6 }])
		expect(procs[0]?.requests).toEqual([{ t: "getState", id: 3 }])

		helper.maxConcurrentFilesChanged()
		state.max = 0
		helper.maxConcurrentFilesChanged()
		helper.maxConcurrentFilesChanged()
		await settle()
		// A Custom value off the segments.
		state.max = 100
		helper.maxConcurrentFilesChanged()
		await settle()

		expect(procs[0]?.maxConcurrentFiles.map(request => request["max"])).toEqual([6, 0, 100])
	})

	it("never starts a helper for a cap change, and tells every restarted helper the cap again", async () => {
		vi.useFakeTimers(FAKE_TIMERS)

		const { helper, procs, spawned, state } = setup({ keepAlive: true })

		state.max = 10
		helper.maxConcurrentFilesChanged()
		await settle()
		expect(spawned).toEqual([])

		await helper.call({ t: "getState" })
		procs[0]?.exit(1)
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()

		expect(procs).toHaveLength(2)
		expect(procs[0]?.maxConcurrentFiles.map(request => request["max"])).toEqual([10])
		// The cap is process-wide in the helper and not kept: the same value goes again.
		expect(procs[1]?.maxConcurrentFiles.map(request => request["max"])).toEqual([10])
	})

	it("stops telling a helper that predates maxConcurrentFiles, still telling it the network state", async () => {
		const { helper, procs, state, infos, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess()

				proc.maxConcurrentFilesAnswer = { error: { code: "unknownMessage", message: "no request named maxConcurrentFiles" } }

				return proc
			}
		})

		await helper.call({ t: "getState" })
		state.max = 1
		helper.maxConcurrentFilesChanged()
		await helper.idle()
		state.online = false
		await helper.call({ t: "getState" })

		expect(procs).toHaveLength(2)
		expect(procs[0]?.maxConcurrentFiles).toHaveLength(1)
		expect(procs[1]?.maxConcurrentFiles).toEqual([])
		expect(procs[1]?.network.map(request => request["online"])).toEqual([false])
		expect(infos).toContain("cloud-files: the helper predates maxConcurrentFiles; not telling it the files-at-once cap")
		expect(warns).toEqual([])
	})

	it("warns of a maxConcurrentFiles refusal other than unknownMessage and keeps the helper", async () => {
		const { helper, procs, warns } = setup({
			spawn: () => {
				const proc = new FakeHelperProcess()

				proc.maxConcurrentFilesAnswer = { error: { code: "invalidMessage", message: "bad" } }

				return proc
			}
		})

		await helper.call({ t: "getState" })
		expect(warns).toEqual(["cloud-files: maxConcurrentFiles refused: invalidMessage"])
		expect(procs[0]?.kills).toBe(0)
	})

	it("tells main whenever a helper starts or goes away", async () => {
		const { helper, procs, state } = setup()

		await helper.call({ t: "getState" })
		expect(state.runningChanges).toBe(1)
		procs[0]?.exit(3)
		await settle()
		expect(state.runningChanges).toBe(2)
		expect(helper.running()).toBe(false)
	})
})

describe("createCloudFilesHelper with the helper's real output and exits", () => {
	it.each(KILLED_EXIT_CODES)("takes a helper killed before its hello, exiting %s, as gone and starts the next one", async killExit => {
		vi.useFakeTimers(FAKE_TIMERS)

		let silent = true
		const { helper, procs, warns } = setup({
			spawn: () => new FakeHelperProcess(defaultResponder, { hello: !silent, killExit })
		})
		const call = rejection(helper.call({ t: "getState" }))

		await vi.advanceTimersByTimeAsync(HELLO_TIMEOUT_MS)

		const error = await call

		// Not a refusal to start: exit 1 is no fatal code of the helper's.
		expect(error).toMatchObject({ code: "helperUnavailable", kind: "local" })
		expect(procs[0]?.exited).toBe(killExit)
		expect(warns).toContain(`cloud-files: the helper exited unexpectedly (${killExit ?? "signal"})`)
		silent = false
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(2)
	})

	it.each(KILLED_EXIT_CODES)("restarts a helper killed for a timeout, exiting %s, after the backoff", async killExit => {
		vi.useFakeTimers(FAKE_TIMERS)

		let stall = true
		const { helper, procs, warns } = setup({
			keepAlive: true,
			killExit,
			responder: (request, proc) => (stall && request.t === "getState" ? { stall: true } : defaultResponder(request, proc))
		})
		const call = rejection(helper.call({ t: "getState" }))

		await vi.advanceTimersByTimeAsync(OP_TIMEOUT_MS.getState)
		expect((await call).code).toBe("timeout")
		stall = false
		await settle()
		expect(procs[0]?.exited).toBe(killExit)
		expect(warns.filter(line => line.includes("exited unexpectedly"))).toEqual([])
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(procs).toHaveLength(2)
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
	})

	it.each(["split", "coalesced"] as const)("reads lines whatever chunks they come in (%s)", async output => {
		const message = "der Ordner „Filen“ ist nicht leer"
		const { helper, events } = setup({
			output,
			responder: (request, proc) => {
				if (request.t === "register") {
					return { error: { code: "rootNotEmpty", message } }
				}

				if (request.t === "setAuth") {
					// An event and the reply, written together.
					proc.writeEvent({ t: "pendingUploads", count: 2 })

					return { value: defaultValue(request) }
				}

				return defaultResponder(request, proc)
			}
		})

		const refused = await rejection(helper.call({ t: "register", root: "C:\\r", userId: "42", dataDir: "C:\\d" }))

		expect(refused).toMatchObject({ code: "rootNotEmpty", kind: "reply" })
		expect(refused.message).toBe(`FilenCloudFiles rootNotEmpty: ${message}`)
		await expect(helper.call({ t: "setAuth", userId: "42", json: "{}" })).resolves.toEqual({ state: "serving", adopted: false })
		expect(events).toEqual([{ t: "pendingUploads", count: 2 }])
		await expect(helper.call({ t: "listRoots" })).resolves.toEqual({ roots: [] })
	})

	it("takes the reply of a helper that exits right after writing it, then starts the next one", async () => {
		const { helper, procs } = setup({
			output: "split",
			responder: (request, proc) =>
				request.t === "unregister" && proc === procs[0]
					? { value: defaultValue(request), exit: 1 }
					: defaultResponder(request, proc)
		})

		await expect(helper.call({ t: "unregister", userId: "42", deleteHydrated: true })).resolves.toMatchObject({ unregistered: true })
		await settle()
		expect(procs[0]?.exited).toBe(1)
		expect(helper.running()).toBe(false)
		await expect(helper.call({ t: "getState" })).resolves.toMatchObject({ state: "idle" })
		expect(procs).toHaveLength(2)
	})
})

describe("spawnHelperProcess", () => {
	it("tells the exit only once everything the process wrote was read", async () => {
		const size = 4 * 1024 * 1024
		const proc = spawnHelperProcess(
			process.execPath,
			["-e", `process.stdout.write("x".repeat(${size}), () => { process.stderr.write("bye\\n", () => process.exit(3)) })`],
			process.env
		)
		let stdout = 0
		let stderr = ""

		proc.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.length
		})
		proc.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8")
		})

		const exit = await new Promise<{ code: number | null; stdout: number; stderr: string }>(resolve => {
			proc.onExit(code => {
				resolve({ code, stdout, stderr })
			})
		})

		expect(exit).toEqual({ code: 3, stdout: size, stderr: "bye\n" })
	}, 30_000)
})

describe("cloudFilesHelperEnvironment", () => {
	it("passes the app's environment without a log filter for the helper", () => {
		expect(
			cloudFilesHelperEnvironment({ PATH: "C:\\Windows", RUST_LOG: "trace", rust_log: "debug", Other: "x" }, { packaged: true })
		).toEqual({ PATH: "C:\\Windows", Other: "x" })
	})

	it("takes the helper's log filter from FILEN_DESKTOP_CLOUD_FILES_LOG in development only", () => {
		const env = { PATH: "p", RUST_LOG: "trace", FILEN_DESKTOP_CLOUD_FILES_LOG: "filen_cloud_files=debug" }

		expect(cloudFilesHelperEnvironment(env, { packaged: false })).toEqual({
			PATH: "p",
			FILEN_DESKTOP_CLOUD_FILES_LOG: "filen_cloud_files=debug",
			RUST_LOG: "filen_cloud_files=debug"
		})
		expect(cloudFilesHelperEnvironment(env, { packaged: true })).toEqual({
			PATH: "p",
			FILEN_DESKTOP_CLOUD_FILES_LOG: "filen_cloud_files=debug"
		})
		expect(cloudFilesHelperEnvironment({ PATH: "p", RUST_LOG: "trace" }, { packaged: false })).toEqual({ PATH: "p" })
	})
})
