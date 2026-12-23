import { spawn } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { type, type Type } from "arktype"
import { errorCode } from "../../atomicFile.ts"
import { backoffDelay, createCrashHistory } from "../../native/backoff.ts"
import { CALL_TIMEOUT_MS } from "../../native/rpc.ts"
import { SHUTDOWN_TIMEOUT_MS } from "../../native/supervisor.ts"
import { redact } from "../../redact.ts"
import { serialQueue } from "../../../shared/serial.ts"
import { CloudFilesError, FATAL_EXIT_CODES, replyError } from "./errors.ts"
import {
	type CloudFilesAdvisoryRequest,
	type CloudFilesEvent,
	type CloudFilesOp,
	type CloudFilesOpValue,
	type CloudFilesRequest,
	MAX_AUTH_JSON_BYTES,
	MAX_IN_LINE_BYTES,
	MAX_OUT_LINE_BYTES,
	MAX_REQUEST_ID,
	NETWORK_VALUE_SCHEMA,
	OP_VALUE_SCHEMAS,
	parseHelperLine,
	requestLine
} from "./protocol.ts"

// What a hello may take after the spawn; the guest of a starved VM needs more, so it is a dependency.
export const HELLO_TIMEOUT_MS = 30_000

// The longest stderr line logged, in bytes; a longer one is cut.
export const MAX_STDERR_LINE_BYTES = 16 * 1024

// unregister walks the whole root and, for a served root, fetches what changed files lack: generous, but bounded, so a
// stuck one cannot hold a disable or a sign-out's teardown for good. Its kill loses nothing (the helper makes every kept
// item an ordinary one before Windows unregisters the root), and the index still names the root for the next try.
export const UNREGISTER_TIMEOUT_MS = 10 * 60_000

// How long each request may take once written (a call may pass its own, null for none). register waits for a resumed session (the helper bounds
// that at 30 s), setAuth for the sign-in (30 s there too).
export const OP_TIMEOUT_MS: Readonly<Record<CloudFilesOp, number>> = {
	register: CALL_TIMEOUT_MS,
	setAuth: CALL_TIMEOUT_MS,
	clearAuth: CALL_TIMEOUT_MS,
	unregister: UNREGISTER_TIMEOUT_MS,
	// An unregister that also copies what is on disk of each changed file it cannot fetch.
	abandon: UNREGISTER_TIMEOUT_MS,
	listRoots: 30_000,
	getState: 30_000,
	shutdown: SHUTDOWN_TIMEOUT_MS,
	// A placeholder's identity and the cache's chain of directories above it, never a download.
	identify: 10_000
}

// The helper process as main uses it; child_process's in production, a fake in tests.
export interface HelperProcessLike {
	readonly stdin: Writable
	readonly stdout: Readable
	readonly stderr: Readable
	kill(): void
	// Once the process exited and its stdout and stderr ended: everything it wrote was read.
	onExit(listener: (code: number | null) => void): void
	// A spawn that failed (ENOENT, EPERM); an exit may or may not follow.
	onError(listener: (error: Error) => void): void
}

export type HelperRequest<K extends CloudFilesOp> = Extract<CloudFilesRequest, { t: K }>

export type HelperCall = <K extends CloudFilesOp>(request: HelperRequest<K>, timeoutMs?: number | null) => Promise<CloudFilesOpValue[K]>

export interface CloudFilesHelperDeps {
	// The executable and its arguments; never a secret.
	command(): { file: string; args: string[] }
	spawn(file: string, args: string[]): HelperProcessLike
	// Whether a helper that went away is started again at once (after the backoff) rather than on the next call.
	keepAlive(): boolean
	// Runs first on a helper started after another one went away, before any queued request; `call` bypasses the queue.
	replay(call: HelperCall): Promise<void>
	onEvent(event: CloudFilesEvent): void
	log: { info(message: string): void; warn(message: string): void }
	now(): number
	helloTimeoutMs?: number
	// Whether the device has a network interface (main's one network state), sent after every hello.
	networkOnline(): boolean
	// The files-at-once cap of the helper's transfers (the Transfers card's; 0 = no cap), sent after every hello.
	maxConcurrentFiles(): number
	// The helper started or went away: running() changed.
	runningChanged(): void
}

export interface CloudFilesHelper {
	// Starts the helper when it is not running. Rejects with a CloudFilesError.
	call: HelperCall
	running(): boolean
	// Stops an idle helper in order (shutdown, then the end of its input); a later call starts it again.
	idle(): Promise<void>
	// For quitting: stops the helper for good, killing it after SHUTDOWN_TIMEOUT_MS. Every call after rejects.
	stop(): Promise<void>
	// Starts over after a crash loop or a refusal to start.
	retry(): void
	// The network state changed: a running helper is told at once, outside the queue of requests; one not running is
	// never started for it, and is told after its hello.
	networkChanged(): void
	// The files-at-once cap may have changed: told like the network state, only when it differs from what it has.
	maxConcurrentFilesChanged(): void
}

// How long a killed helper may take to exit before main stops waiting for it: TerminateProcess ends a process at once,
// so one still there has not been killed and is left to Windows.
export const KILL_WAIT_MS = 5000

// The switch a development run names the helper's log filter with (tracing's RUST_LOG syntax), as the helper's DEBUG
// lines can carry paths and names; never taken by a packaged app.
export const CLOUD_FILES_LOG_ENV = "FILEN_DESKTOP_CLOUD_FILES_LOG"

// The helper's environment: main's, without RUST_LOG (in any case, as Windows names compare), which would raise the
// helper's log level; in development CLOUD_FILES_LOG_ENV sets it instead.
export function cloudFilesHelperEnvironment(env: NodeJS.ProcessEnv, options: { packaged: boolean }): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {}

	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() !== "RUST_LOG") {
			result[key] = value
		}
	}

	const filter = env[CLOUD_FILES_LOG_ENV]

	if (!options.packaged && filter !== undefined && filter.length > 0) {
		result["RUST_LOG"] = filter
	}

	return result
}

// child_process's spawn, as main runs the helper: piped stdio, no console window, `env` (cloudFilesHelperEnvironment).
// The helper inherits main's token, so it runs elevated only when the app does, which it then refuses.
export function spawnHelperProcess(file: string, args: string[], env: NodeJS.ProcessEnv): HelperProcessLike {
	const proc = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env })

	return {
		stdin: proc.stdin,
		stdout: proc.stdout,
		stderr: proc.stderr,
		kill: () => {
			proc.kill()
		},
		// close, not exit: Node may tell the exit before the last of the process's output was read, which would lose a reply
		// it wrote just before it exited.
		onExit: listener => {
			proc.once("close", code => {
				listener(code)
			})
		},
		onError: listener => {
			proc.once("error", listener)
		}
	}
}

// Splits a byte stream into lines at "\n", a trailing "\r" stripped, empty lines skipped. A line over `maxBytes` goes to
// `overflow` (its first `maxBytes` bytes) and the rest of it, up to its newline, is discarded.
export function createLineSplitter(
	maxBytes: number,
	onLine: (line: Buffer) => void,
	overflow: (head: Buffer) => void
): { push(chunk: Buffer): void; flush(): void } {
	let parts: Buffer[] = []
	let size = 0
	let discarding = false

	function finish(): void {
		if (discarding) {
			discarding = false

			return
		}

		let line = Buffer.concat(parts, size)

		parts = []
		size = 0

		if (line.length > 0 && line[line.length - 1] === 0x0d) {
			line = line.subarray(0, line.length - 1)
		}

		if (line.length > maxBytes) {
			overflow(line.subarray(0, maxBytes))
		} else if (line.length > 0) {
			onLine(line)
		}
	}

	return {
		push: chunk => {
			let start = 0

			while (start <= chunk.length) {
				const newline = chunk.indexOf(0x0a, start)
				const end = newline === -1 ? chunk.length : newline

				if (!discarding && end > start) {
					// One byte past the cap for a "\r" before the newline.
					if (size + (end - start) > maxBytes + 1) {
						overflow(Buffer.concat([...parts, chunk.subarray(start, end)]).subarray(0, maxBytes))
						parts = []
						size = 0
						discarding = true
					} else {
						parts.push(chunk.subarray(start, end))
						size += end - start
					}
				}

				if (newline === -1) {
					return
				}

				finish()
				start = newline + 1
			}
		},
		flush: () => {
			if (size > 0 || discarding) {
				finish()
			}
		}
	}
}

interface Child {
	proc: HelperProcessLike
	// Its hello came.
	ready: boolean
	// Main ended it (a timeout, a shutdown, a stop): its exit is no crash, but for a timeout's.
	expected: boolean
	// Main killed it for a request it did not answer in time.
	timedOut: boolean
	// Main killed it: it answers nothing more, though its exit may come later.
	killed: boolean
	// Main stopped it for having nothing to do: nothing is lost with it.
	idle: boolean
	done: boolean
	// The code of the fatal line it wrote, if any.
	fatal: string | null
	// The network state and files-at-once cap last sent to it, null before the first.
	networkSent: boolean | null
	maxConcurrentFilesSent: number | null
	// Its network and maxConcurrentFiles requests not answered yet, by id: their replies are no request's in `inFlight`.
	advisoryIds: Map<number, CloudFilesAdvisoryRequest["t"]>
	hello: { resolve(): void; reject(error: CloudFilesError): void; timer: NodeJS.Timeout } | null
	exited: Promise<void>
	markExited(): void
}

interface InFlight {
	id: number
	op: CloudFilesOp
	child: Child
	resolve(value: unknown): void
	reject(error: CloudFilesError): void
	timer: NodeJS.Timeout | undefined
}

// What each advisory request tells the helper, for the log.
const ADVISORY_WHAT: Record<CloudFilesAdvisoryRequest["t"], string> = {
	network: "the network state",
	maxConcurrentFiles: "the files-at-once cap"
}

function unavailable(): CloudFilesError {
	return new CloudFilesError("helperUnavailable", "local")
}

// The helper process and the requests to it. It answers in order and blocks on each request, so one request is on the
// wire at a time and each timer starts when its line is written. Every line it writes is checked; a malformed one is a
// broken helper, killed, and its exit counts as a crash, as does a helper killed for a request it did not answer in
// time. A helper that crashes while a user's root is registered is
// started again after the native host's backoff (1 s doubling to 5 min), and the fifth crash in 10 minutes stops that
// until retry(). Nothing of a request (a session among them) is logged.
export function createCloudFilesHelper(deps: CloudFilesHelperDeps): CloudFilesHelper {
	const serial = serialQueue()
	const crashes = createCrashHistory()
	const { info, warn } = deps.log
	const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS
	let child: Child | null = null
	let inFlight: InFlight | null = null
	let nextId = 1
	// Why starting is refused until retry(): a crash loop or a refusal to start.
	let stuck: CloudFilesError | null = null
	let stopped = false
	// A helper went away other than idle: the next one gets the replay.
	let lost = false
	let restartTimer: NodeJS.Timeout | undefined
	// The id of stop()'s shutdown.
	let quitId: number | null = null
	// The alreadyRunning refusals since the last hello.
	let busyRefusals = 0
	// The advisory messages a helper answered unknownMessage: it predates them, so none is sent again.
	const advisoryUnknown = new Set<CloudFilesAdvisoryRequest["t"]>()

	function takeId(): number {
		const id = nextId

		nextId = nextId >= MAX_REQUEST_ID ? 1 : nextId + 1

		return id
	}

	// Whether `target` may be told something outside the queue: it said hello, is not going away and knows `t`.
	function advisable(target: Child, t: CloudFilesAdvisoryRequest["t"]): boolean {
		return !advisoryUnknown.has(t) && !stopped && target.ready && !target.done && !target.killed
	}

	// Writes an advisory request; never waits for or times its reply.
	function sendAdvisory(target: Child, request: CloudFilesAdvisoryRequest): void {
		const id = takeId()

		target.advisoryIds.set(id, request.t)
		target.proc.stdin.write(`${requestLine(id, request)}\n`)
	}

	// Tells `target` the network state unless it already has it.
	function sendNetwork(target: Child): void {
		const online = deps.networkOnline()

		if (target.networkSent !== online && advisable(target, "network")) {
			target.networkSent = online
			sendAdvisory(target, { t: "network", online })
		}
	}

	// Tells `target` the files-at-once cap unless it already has it.
	function sendMaxConcurrentFiles(target: Child): void {
		const max = deps.maxConcurrentFiles()

		if (target.maxConcurrentFilesSent !== max && advisable(target, "maxConcurrentFiles")) {
			target.maxConcurrentFilesSent = max
			sendAdvisory(target, { t: "maxConcurrentFiles", max })
		}
	}

	function settleAdvisory(
		t: CloudFilesAdvisoryRequest["t"],
		outcome: { ok: true; value: unknown } | { ok: false; code: string; message: string }
	): void {
		if (outcome.ok) {
			// Advisory: an odd value is no reason to stop a helper serving the root or the request in hand.
			if (NETWORK_VALUE_SCHEMA(outcome.value) instanceof type.errors) {
				warn(`cloud-files: malformed ${t} reply; ignored`)
			}

			return
		}

		if (outcome.code === "unknownMessage") {
			if (!advisoryUnknown.has(t)) {
				advisoryUnknown.add(t)
				info(`cloud-files: the helper predates ${t}; not telling it ${ADVISORY_WHAT[t]}`)
			}

			return
		}

		warn(`cloud-files: ${t} refused: ${outcome.code}`)
	}

	function kill(target: Child, expected: boolean): void {
		target.expected ||= expected
		target.killed = true

		try {
			target.proc.kill()
		} catch (error) {
			warn(`cloud-files: kill failed: ${errorCode(error)}`)
		}
	}

	// Broken output: whatever waits fails, the helper is killed and its exit counts as a crash.
	function broken(target: Child, what: string): void {
		warn(`cloud-files: ${what}; stopping the helper`)

		if (inFlight?.child === target) {
			const waiting = inFlight

			inFlight = null
			clearTimeout(waiting.timer)
			waiting.reject(unavailable())
		}

		if (target.hello !== null) {
			clearTimeout(target.hello.timer)
			target.hello.reject(unavailable())
			target.hello = null
		}

		kill(target, false)
	}

	function settle(target: Child, id: number, outcome: { ok: true; value: unknown } | { ok: false; code: string; message: string }): void {
		const advisory = target.advisoryIds.get(id)

		if (advisory !== undefined) {
			target.advisoryIds.delete(id)
			settleAdvisory(advisory, outcome)

			return
		}

		if (inFlight?.child !== target || inFlight.id !== id) {
			// The answer to stop()'s shutdown, which nothing waits for.
			if (id !== quitId) {
				warn(`cloud-files: reply ${id} came for no waiting request; dropped`)
			}

			return
		}

		const waiting = inFlight

		inFlight = null
		clearTimeout(waiting.timer)

		if (!outcome.ok) {
			waiting.reject(replyError(outcome.code, outcome.message))

			return
		}

		const schema: Type<unknown> = OP_VALUE_SCHEMAS[waiting.op]
		const value = schema(outcome.value)

		if (value instanceof type.errors) {
			waiting.reject(unavailable())
			broken(target, `malformed ${waiting.op} reply`)

			return
		}

		waiting.resolve(value)
	}

	function onLine(target: Child, bytes: Buffer): void {
		if (target.done) {
			return
		}

		let text: string

		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
		} catch {
			broken(target, "line not UTF-8")

			return
		}

		const parsed = parseHelperLine(text)

		if (parsed.kind === "mismatch") {
			warn(`cloud-files: the helper speaks protocol ${parsed.protocol}; reinstall Filen`)
			stuck = new CloudFilesError("protocolMismatch", "local")

			if (target.hello !== null) {
				clearTimeout(target.hello.timer)
				target.hello.reject(stuck)
				target.hello = null
			}

			kill(target, true)

			return
		}

		if (parsed.kind === "invalid") {
			// Without arktype's summary, which can quote the line's values.
			broken(target, `malformed ${parsed.t ?? "unknown"} line`)

			return
		}

		const message = parsed.message

		switch (message.t) {
			case "hello":
				if (target.hello === null) {
					broken(target, "unexpected hello")

					return
				}

				target.ready = true
				busyRefusals = 0
				clearTimeout(target.hello.timer)
				target.hello.resolve()
				target.hello = null
				info(`cloud-files: helper started (Cloud Files build ${message.build ?? "unknown"})`)
				// Before anything the hello's waiter sends (the replay among it): the state as it is now.
				sendNetwork(target)
				sendMaxConcurrentFiles(target)

				return
			case "fatal":
				target.fatal = message.code
				warn(`cloud-files: the helper refused to start: ${message.code} (${redact(message.message)})`)

				return
			case "reply":
				if (!target.ready) {
					broken(target, "reply before hello")

					return
				}

				settle(target, message.id, message.ok ? { ok: true, value: message.value } : { ok: false, ...message.error })

				return
			default:
				if (!target.ready) {
					broken(target, `${message.t} before hello`)

					return
				}

				deps.onEvent(message)
		}
	}

	function scheduleRestart(delay: number): void {
		clearTimeout(restartTimer)
		restartTimer = setTimeout(() => {
			restartTimer = undefined

			if (!stopped && child === null && deps.keepAlive()) {
				serial(ensureStarted).catch((error: unknown) => {
					warn(`cloud-files: restart failed: ${error instanceof CloudFilesError ? error.code : errorCode(error)}`)
				})
			}
		}, delay)
	}

	// The helper ended (an exit, or a spawn that failed): settles whatever waited on it, then decides about a restart.
	function gone(target: Child, cause: { spawnError: Error } | { exitCode: number | null }): void {
		if (target.done) {
			return
		}

		target.done = true
		target.markExited()

		if (child === target) {
			child = null
			deps.runningChanged()
		}

		const fatal =
			"spawnError" in cause
				? null
				: (target.fatal ?? (target.ready || cause.exitCode === null ? null : (FATAL_EXIT_CODES.get(cause.exitCode) ?? null)))
		const error =
			"spawnError" in cause
				? new CloudFilesError(errorCode(cause.spawnError) === "ENOENT" ? "extensionMissing" : "helperUnavailable", "local")
				: fatal !== null
					? new CloudFilesError(fatal, "fatal")
					: unavailable()

		if (inFlight?.child === target) {
			const waiting = inFlight

			inFlight = null
			clearTimeout(waiting.timer)
			waiting.reject(unavailable())
		}

		if (target.hello !== null) {
			clearTimeout(target.hello.timer)
			target.hello.reject(error)
			target.hello = null
		}

		if (!target.idle) {
			lost = true
		}

		if ("spawnError" in cause) {
			warn(`cloud-files: the helper did not start: ${errorCode(cause.spawnError)}`)
		} else if (!target.expected) {
			warn(`cloud-files: the helper exited unexpectedly (${cause.exitCode ?? "signal"})`)
		}

		if (stopped) {
			return
		}

		// A shutdown or a stop. A helper killed for not answering in time counts as a crash, so one that hangs on every
		// start (on the replay's register) ends in the crash loop rather than in restarts for good; one stopped for having
		// nothing to do does not, as nothing is lost with it.
		if (target.expected && (!target.timedOut || target.idle)) {
			return
		}

		// A refusal to start is final but for alreadyRunning: another instance's helper may be on its way out. So is a
		// missing executable.
		if ((fatal !== null && fatal !== "alreadyRunning") || error.code === "extensionMissing") {
			stuck = error

			return
		}

		// Not a crash, so what the user asks for meanwhile never ends in the crash loop: the next call starts it again, and
		// while kept alive a backoff of its own does, which only a hello starts over.
		if (fatal === "alreadyRunning") {
			const delay = backoffDelay(busyRefusals)

			busyRefusals++

			if (deps.keepAlive()) {
				scheduleRestart(delay)
			}

			return
		}

		const delay = crashes.crashed(deps.now())

		if (delay === null) {
			warn("cloud-files: the helper keeps crashing; not restarting")
			stuck = unavailable()

			return
		}

		if (deps.keepAlive()) {
			scheduleRestart(delay)
		}
	}

	function start(): Promise<void> {
		const { file, args } = deps.command()
		let proc: HelperProcessLike

		try {
			proc = deps.spawn(file, args)
		} catch (error) {
			warn(`cloud-files: the helper did not start: ${errorCode(error)}`)

			return Promise.reject(new CloudFilesError(errorCode(error) === "ENOENT" ? "extensionMissing" : "helperUnavailable", "local"))
		}

		let markExited = (): void => undefined
		const target: Child = {
			proc,
			ready: false,
			expected: false,
			timedOut: false,
			killed: false,
			idle: false,
			done: false,
			fatal: null,
			networkSent: null,
			maxConcurrentFilesSent: null,
			advisoryIds: new Map(),
			hello: null,
			exited: new Promise(resolve => {
				markExited = resolve
			}),
			markExited: () => {
				markExited()
			}
		}

		child = target
		deps.runningChanged()

		const stdout = createLineSplitter(
			MAX_OUT_LINE_BYTES,
			line => {
				onLine(target, line)
			},
			() => {
				if (!target.done) {
					broken(target, "line over the length limit")
				}
			}
		)
		const stderr = createLineSplitter(
			MAX_STDERR_LINE_BYTES,
			line => {
				info(`cloud-files: ${redact(line.toString("utf8"))}`)
			},
			head => {
				info(`cloud-files: ${redact(head.toString("utf8"))}…`)
			}
		)

		proc.stdout.on("data", (chunk: Buffer) => {
			stdout.push(chunk)
		})
		proc.stderr.on("data", (chunk: Buffer) => {
			stderr.push(chunk)
		})
		proc.stderr.on("end", () => {
			stderr.flush()
		})
		// A write to a helper that went away fails with EPIPE; its exit tells the rest.
		proc.stdin.on("error", () => undefined)
		proc.onError(error => {
			gone(target, { spawnError: error })
		})
		proc.onExit(code => {
			gone(target, { exitCode: code })
		})

		return new Promise((resolve, reject) => {
			if (target.done) {
				reject(unavailable())

				return
			}

			target.hello = {
				resolve,
				reject,
				timer: setTimeout(() => {
					if (target.hello !== null) {
						const waiting = target.hello

						target.hello = null
						warn("cloud-files: no hello from the helper in time")
						waiting.reject(unavailable())
						kill(target, false)
					}
				}, helloTimeoutMs)
			}
		})
	}

	function exchange<K extends CloudFilesOp>(request: HelperRequest<K>, timeoutMs?: number | null): Promise<CloudFilesOpValue[K]> {
		const target = child

		if (target === null || !target.ready || target.done) {
			return Promise.reject(unavailable())
		}

		if (request.t === "setAuth" && Buffer.byteLength((request as HelperRequest<"setAuth">).json, "utf8") > MAX_AUTH_JSON_BYTES) {
			return Promise.reject(new CloudFilesError("payloadTooLarge", "local"))
		}

		const id = takeId()
		const line = requestLine(id, request)

		if (Buffer.byteLength(line, "utf8") > MAX_IN_LINE_BYTES) {
			return Promise.reject(new CloudFilesError("payloadTooLarge", "local"))
		}

		const bound = timeoutMs === undefined ? OP_TIMEOUT_MS[request.t] : timeoutMs

		return new Promise<CloudFilesOpValue[K]>((resolve, reject) => {
			inFlight = {
				id,
				op: request.t,
				child: target,
				resolve: value => {
					resolve(value as CloudFilesOpValue[K])
				},
				reject,
				timer:
					bound === null
						? undefined
						: setTimeout(() => {
								if (inFlight?.id === id && inFlight.child === target) {
									inFlight = null
									warn(`cloud-files: ${request.t} timed out; stopping the helper`)
									reject(new CloudFilesError("timeout", "local"))
									target.timedOut = true
									kill(target, true)
								}
							}, bound)
			}
			target.proc.stdin.write(`${line}\n`)
		})
	}

	async function ensureStarted(): Promise<void> {
		if (stopped) {
			throw unavailable()
		}

		// One killed (a request it did not answer in time, broken output) is on its way out: the next one starts once it
		// went, and nothing is written to it meanwhile.
		if (child?.killed === true && !child.done) {
			await awaitKilled(child)
		}

		if (child === null || !child.ready || child.done) {
			if (stuck !== null) {
				throw stuck
			}

			clearTimeout(restartTimer)
			restartTimer = undefined
			await start()
		}

		// A replay that failed is tried again before the next request, which goes ahead either way: an unregister or a
		// clearAuth must not wait on a register that keeps failing. Cleared before it runs: a helper that goes away during a
		// replay that resolves all the same (a setAuth unanswered) sets it again.
		if (lost) {
			lost = false

			try {
				await deps.replay(exchange)
			} catch (error) {
				lost = true
				warn(
					`cloud-files: replay failed: ${error instanceof CloudFilesError ? error.code : errorCode(error)}; tried again next request`
				)
			}
		}
	}

	// True once `target` exited within `ms`.
	async function exitedWithin(target: Child, ms: number): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined

		await Promise.race([
			target.exited,
			new Promise<void>(resolve => {
				timer = setTimeout(resolve, ms)
			})
		])
		clearTimeout(timer)

		return target.done
	}

	// Waits up to KILL_WAIT_MS for a killed `target` to exit; one that does not is given up on as gone.
	async function awaitKilled(target: Child): Promise<void> {
		if (!(await exitedWithin(target, KILL_WAIT_MS))) {
			warn("cloud-files: the helper did not exit after its kill; given up on")
			gone(target, { exitCode: null })
		}
	}

	// Waits for `target` to exit, killing it after SHUTDOWN_TIMEOUT_MS.
	async function awaitExit(target: Child): Promise<void> {
		if (!(await exitedWithin(target, SHUTDOWN_TIMEOUT_MS))) {
			warn("cloud-files: the helper did not stop in time; killed")
			kill(target, true)
			await awaitKilled(target)
		}
	}

	return {
		call: (request, timeoutMs) =>
			serial(async () => {
				await ensureStarted()

				return exchange(request, timeoutMs)
			}),
		running: () => child !== null && !child.done,
		idle: () =>
			serial(async () => {
				const target = child

				if (target === null || target.done) {
					return
				}

				target.idle = true
				target.expected = true

				try {
					await exchange({ t: "shutdown" })
				} catch (error) {
					warn(`cloud-files: shutdown failed: ${error instanceof CloudFilesError ? error.code : errorCode(error)}`)
				}

				target.proc.stdin.end()
				await awaitExit(target)
				info("cloud-files: helper stopped")
			}),
		stop: async () => {
			stopped = true
			clearTimeout(restartTimer)
			restartTimer = undefined

			const target = child

			if (target === null || target.done) {
				return
			}

			target.expected = true
			target.idle = true

			if (target.ready) {
				const id = takeId()

				quitId = id
				target.proc.stdin.write(`${requestLine(id, { t: "shutdown" })}\n`)
			}

			// The end of its input stops it too, after the request in hand.
			target.proc.stdin.end()
			await awaitExit(target)
		},
		retry: () => {
			stuck = null
			busyRefusals = 0
			crashes.reset()
		},
		networkChanged: () => {
			if (child !== null) {
				sendNetwork(child)
			}
		},
		maxConcurrentFilesChanged: () => {
			if (child !== null) {
				sendMaxConcurrentFiles(child)
			}
		}
	}
}
