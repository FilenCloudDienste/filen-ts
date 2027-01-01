import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync, statSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createNetServer, type AddressInfo } from "node:net"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as WebReadableStream } from "node:stream/web"
import { setTimeout as sleep } from "node:timers/promises"
import { hashFile } from "../feed.ts"
import { pipeHost, PsHosts } from "./psHost.ts"

// Shared plumbing for the desktop e2e scripts (scripts/ci/e2e.ts): commands, bounded waits, the loopback feed and
// reading versions out of installed apps. Node built-ins only, so a bare runner (or container) needs nothing else.

export class TestFailure extends Error {}

export function fail(message: string): never {
	throw new TestFailure(message)
}

// A waitFor that reached its deadline; what its probe throws stays that error.
export class WaitTimeout extends TestFailure {}

// The time from `from` to `to` (ms since the epoch, or any two marks on one clock), for a report.
export function seconds(from: number, to: number): string {
	return `${((to - from) / 1000).toFixed(1)} s`
}

// For a .catch after waitFor: a timeout stands for `value`, and anything else (the probe's own error) goes on.
export function onTimeout<T>(value: T): (error: unknown) => T {
	return error => {
		if (error instanceof WaitTimeout) {
			return value
		}

		throw error
	}
}

export function section(title: string): void {
	console.log(`\n== ${title}`)
}

export interface RunOptions {
	allowFailure?: boolean
	env?: NodeJS.ProcessEnv
	cwd?: string
	// Windows only: the arguments reach the program exactly as given (cmd.exe /s /c "..." command lines).
	verbatim?: boolean
	// Logged instead of the command line (an encoded script, say).
	display?: string
	// The command is killed after this long and the run fails by name. Only for commands that start nothing that
	// outlives them (a child's own children keep running): installers go through runBounded, which ends the tree.
	timeoutMs?: number
}

export interface RunResult {
	status: number | null
	stdout: string
	stderr: string
}

export function run(command: string, args: readonly string[], options: RunOptions = {}): RunResult {
	console.log(`$ ${options.display ?? `${command} ${args.join(" ")}`}`)

	const result = spawnSync(command, args, {
		encoding: "utf8",
		env: options.env ?? process.env,
		cwd: options.cwd ?? process.cwd(),
		windowsVerbatimArguments: options.verbatim ?? false,
		maxBuffer: 64 * 1024 * 1024,
		...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, killSignal: "SIGKILL" as const })
	})

	if (result.error) {
		fail(
			"code" in result.error && result.error.code === "ETIMEDOUT"
				? `${command} timed out after ${String(Math.round((options.timeoutMs ?? 0) / 1000))} s`
				: `${command}: ${result.error.message}`
		)
	}

	if (result.status !== 0 && options.allowFailure !== true) {
		fail(`${command} exited with ${String(result.status)}: ${`${result.stderr}\n${result.stdout}`.trim().slice(-4000)}`)
	}

	return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/**
 * Polls until the probe returns a value (anything but null/undefined) and returns it; fails at the deadline. Every
 * wait in the tests goes through here, so nothing depends on a fixed sleep being long enough.
 */
export async function waitFor<T>(
	what: string,
	timeoutMs: number,
	probe: () => T | null | undefined | Promise<T | null | undefined>,
	intervalMs = 2000
): Promise<T> {
	const deadline = Date.now() + timeoutMs

	for (;;) {
		const value = await probe()

		if (value !== null && value !== undefined) {
			return value
		}

		if (Date.now() >= deadline) {
			throw new WaitTimeout(`timed out after ${String(Math.round(timeoutMs / 1000))} s waiting for ${what}`)
		}

		await sleep(intervalMs)
	}
}

export interface BoundedResult extends RunResult {
	timedOut: boolean
}

export interface BoundedOptions {
	env?: NodeJS.ProcessEnv
	input?: string
	cwd?: string
	display?: string
	onStdout?: (chunk: Buffer) => void
	// Windows only: the arguments reach the program exactly as given (cmd.exe /s /c "..." command lines).
	verbatim?: boolean
	// At the timeout, before the kill: evidence of what the command was waiting on (bounded itself).
	onTimeout?: () => Promise<void>
}

/**
 * A command that must never hold up the harness (system tools that can block on a daemon or a prompt): after
 * `timeoutMs` its whole process group is killed, and the result says it timed out instead of the run hanging. With
 * `onStdout`, stdout goes to it as raw bytes (a file's content) and the result's stdout stays empty.
 */
export async function runBounded(
	command: string,
	args: readonly string[],
	timeoutMs: number,
	options: BoundedOptions = {}
): Promise<BoundedResult> {
	console.log(`$ ${options.display ?? `${command} ${args.join(" ")}`}`)

	const group = process.platform !== "win32"
	const child = spawn(command, args, {
		detached: group,
		stdio: "pipe",
		env: options.env ?? process.env,
		cwd: options.cwd ?? process.cwd(),
		windowsVerbatimArguments: options.verbatim ?? false
	})

	// Never logged: the input may be a secret (rclone obscure reads one). Without one, stdin is at its end at once.
	child.stdin.end(options.input)

	let stdout = ""
	let stderr = ""
	let timedOut = false

	const { onStdout } = options

	if (onStdout === undefined) {
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk
		})
	} else {
		child.stdout.on("data", onStdout)
	}
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk
	})

	let grace: NodeJS.Timeout | undefined
	let closed = false
	const status = await new Promise<number | null>(resolve => {
		const kill = () => {
			if (closed) {
				return
			}

			try {
				if (group && child.pid !== undefined) {
					process.kill(-child.pid, "SIGKILL")
				} else if (child.pid !== undefined) {
					// Windows has no process groups: the whole tree goes (PowerShell's own children, a dialog it waits on).
					const killed = spawnSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { encoding: "utf8", timeout: 30_000 })

					console.log(`taskkill /T /F /PID ${String(child.pid)}: ${killed.error?.message ?? `exit ${String(killed.status)}`}`)
					child.kill("SIGKILL")
				}
			} catch {
				// Already gone.
			}

			// A process outside the group can keep the pipes open after the kill (fileproviderctl hands its work to a
			// daemon), so the wait ends shortly after the timeout whether or not they close.
			grace = setTimeout(() => {
				child.stdout.destroy()
				child.stderr.destroy()
				resolve(null)
			}, 2000)
		}
		const timer = setTimeout(() => {
			timedOut = true

			const { onTimeout } = options

			if (onTimeout === undefined) {
				kill()
			} else {
				void onTimeout()
					.catch((error: unknown) => console.log(`on timeout: ${errorMessage(error)}`))
					.finally(kill)
			}
		}, timeoutMs)

		child.once("error", error => {
			clearTimeout(timer)
			closed = true
			stderr += error.message
			resolve(null)
		})
		child.once("close", code => {
			clearTimeout(timer)
			closed = true
			resolve(code)
		})
	})

	clearTimeout(grace)

	return { status, stdout, stderr, timedOut }
}

// Liveness over a window: the probe must hold on every check for the whole duration.
export async function holds(what: string, durationMs: number, probe: () => boolean | Promise<boolean>): Promise<void> {
	const until = Date.now() + durationMs

	while (Date.now() < until) {
		if (!(await probe())) {
			fail(`${what} stopped holding`)
		}

		await sleep(1000)
	}
}

export interface FeedRequest {
	path: string
	status: number
	bytes: number
	// The Range header, where the feed records it (scripts/ci/e2e/r2Feed.ts).
	range?: string
}

export interface FeedServer {
	url: string
	requests: FeedRequest[]
	// Lets every stalled response go on from where it stopped (one whose client went away stays ended).
	release(): void
	close(): Promise<void>
}

/**
 * What one request gets instead of the file (the update fault launch, scripts/ci/e2e/updateFaults.ts). Fractions are of
 * the body; the full Content-Length is always announced.
 *
 *   status   that status and no body
 *   body     these bytes instead of the file's (a manifest made up for the request, a truncated file)
 *   cutAt    the socket destroyed once this much is sent
 *   stallAt  nothing more sent once this much is, on a live socket, until release() or the client goes; then the
 *            socket is destroyed, so a stalled download never completes. Only stallAt 0 (headers only: the step gate)
 *            sends the whole body on release()
 *   flipAt   the byte there sent inverted
 */
export interface FeedFault {
	status?: number
	body?: Buffer
	cutAt?: number
	stallAt?: number
	flipAt?: number
}

// The fault for a request, by name and that name's request ordinal (1 for its first); null serves the file as it is.
// `range`: the request asks for a byte range (which the feed never serves).
export type FeedFaultPlan = (request: { name: string; ordinal: number; range: boolean }) => FeedFault | null

// Writes bytes [start, end) of the file or buffer to the response with backpressure, inverting the byte at `flip`.
// False once the client is gone.
async function sendPart(
	response: ServerResponse,
	record: FeedRequest,
	source: string | Buffer,
	start: number,
	end: number,
	flip: number | null
): Promise<boolean> {
	if (start >= end) {
		return !response.destroyed
	}

	const chunks: AsyncIterable<Buffer> | Buffer[] =
		typeof source === "string" ? createReadStream(source, { start, end: end - 1 }) : [source.subarray(start, end)]
	let position = start

	for await (const raw of chunks) {
		if (response.destroyed) {
			return false
		}

		let chunk = raw

		if (flip !== null && flip >= position && flip < position + chunk.length) {
			chunk = Buffer.from(chunk)
			chunk[flip - position] = (chunk[flip - position] ?? 0) ^ 0xff
		}

		position += chunk.length
		record.bytes += chunk.length

		if (!response.write(chunk)) {
			await new Promise<void>(resolve => {
				const done = () => {
					response.off("drain", done)
					response.off("close", done)
					resolve()
				}

				response.once("drain", done)
				response.once("close", done)
			})
		}
	}

	return !response.destroyed
}

/**
 * The update feed on the loopback interface: only the named files in `dir`, whole files only (no Range, so the
 * updater takes its full-download path and every request is one complete transfer that can be asserted on). With
 * `plan`, a request may get a fault instead (FeedFault). With `unref`, neither it nor its connections keep the
 * process alive.
 */
export async function serveFeed(
	dir: string,
	names: readonly string[],
	plan?: FeedFaultPlan,
	{ unref = false }: { unref?: boolean } = {}
): Promise<FeedServer> {
	const allowed = new Set(names)
	const requests: FeedRequest[] = []
	const ordinals = new Map<string, number>()
	const stalled = new Set<() => void>()

	const faulted = async (
		request: IncomingMessage,
		response: ServerResponse,
		record: FeedRequest,
		file: string,
		fault: FeedFault
	): Promise<void> => {
		if (fault.status !== undefined) {
			record.status = fault.status
			response.writeHead(fault.status).end()

			return
		}

		const source = fault.body ?? file
		const size = fault.body?.length ?? statSync(file).size
		const at = (fraction: number) => Math.min(size, Math.max(0, Math.floor(size * fraction)))
		const stop = fault.cutAt ?? fault.stallAt
		const first = stop === undefined ? size : at(stop)
		const flip = fault.flipAt === undefined ? null : Math.min(at(fault.flipAt), size - 1)

		record.status = 200
		response.writeHead(200, {
			"Content-Length": size,
			"Content-Type": record.path.endsWith(".yml") ? "text/yaml" : "application/octet-stream",
			"Accept-Ranges": "none",
			"Cache-Control": "no-store"
		})
		response.flushHeaders()

		if (request.method === "HEAD") {
			response.end()

			return
		}

		if (!(await sendPart(response, record, source, 0, first, flip))) {
			return
		}

		if (fault.cutAt !== undefined) {
			response.socket?.destroy()

			return
		}

		if (fault.stallAt !== undefined) {
			await new Promise<void>(resolve => {
				const go = () => {
					stalled.delete(go)
					response.off("close", go)
					resolve()
				}

				stalled.add(go)
				response.once("close", go)
			})

			// The rest of a half-sent file would let the client finish a valid download long after its fault.
			if (fault.stallAt > 0) {
				response.destroy()

				return
			}
		}

		if (await sendPart(response, record, source, first, size, flip)) {
			response.end()
		}
	}

	const server = createServer((request, response) => {
		const name = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname.replace(/^\/+/, ""))
		const file = path.join(dir, name)
		const record: FeedRequest = { path: name, status: 404, bytes: 0 }

		requests.push(record)

		if (request.method !== "GET" && request.method !== "HEAD") {
			record.status = 405
			response.writeHead(405).end()

			return
		}

		if (!allowed.has(name) || !existsSync(file)) {
			response.writeHead(404).end()

			return
		}

		const ordinal = (ordinals.get(name) ?? 0) + 1

		ordinals.set(name, ordinal)

		const fault = plan?.({ name, ordinal, range: request.headers.range !== undefined }) ?? null

		if (fault !== null) {
			faulted(request, response, record, file, fault).catch(() => {
				response.destroy()
			})

			return
		}

		const size = statSync(file).size

		record.status = 200
		response.writeHead(200, {
			"Content-Length": size,
			"Content-Type": name.endsWith(".yml") ? "text/yaml" : "application/octet-stream",
			"Accept-Ranges": "none",
			"Cache-Control": "no-store"
		})

		if (request.method === "HEAD") {
			response.end()

			return
		}

		const stream = createReadStream(file)

		stream.on("data", chunk => {
			record.bytes += chunk.length
		})
		stream.pipe(response)
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})

	if (unref) {
		server.unref()
		server.on("connection", socket => {
			socket.unref()
		})
	}

	const { port } = server.address() as AddressInfo

	return {
		url: `http://127.0.0.1:${String(port)}/`,
		requests,
		release: () => {
			for (const go of [...stalled]) {
				go()
			}
		},
		close: () =>
			new Promise<void>(resolve => {
				server.closeAllConnections()
				server.close(() => resolve())
			})
	}
}

// The `version` of the package.json packed into an app.asar (the asar header is a JSON index after two pickled sizes).
export function asarVersion(asarPath: string): string {
	const fd = openSync(asarPath, "r")

	try {
		const head = Buffer.alloc(16)

		readSync(fd, head, 0, 16, 0)

		const headerSize = head.readUInt32LE(4)
		const jsonSize = head.readUInt32LE(12)
		const json = Buffer.alloc(jsonSize)

		readSync(fd, json, 0, jsonSize, 16)

		const header = JSON.parse(json.toString("utf8")) as { files?: Record<string, { size?: number; offset?: string }> }
		const entry = header.files?.["package.json"]

		if (entry?.size === undefined || entry.offset === undefined) {
			fail(`${asarPath} has no package.json`)
		}

		const data = Buffer.alloc(entry.size)

		readSync(fd, data, 0, entry.size, 8 + headerSize + Number(entry.offset))

		const { version } = JSON.parse(data.toString("utf8")) as { version?: unknown }

		if (typeof version !== "string") {
			fail(`${asarPath}: package.json has no version`)
		}

		return version
	} finally {
		closeSync(fd)
	}
}

// Downloads a public file once and checks it against a pinned sha512; a cached copy is reused only if it matches.
export async function downloadPinned(url: string, destination: string, sha512: string): Promise<void> {
	if ((await hashFile(destination))?.sha512 === sha512) {
		console.log(`${destination}: cached copy matches`)

		return
	}

	await mkdir(path.dirname(destination), { recursive: true })
	console.log(`downloading ${url}`)

	const response = await fetch(url)

	if (!response.ok || !response.body) {
		fail(`${url}: HTTP ${String(response.status)}`)
	}

	await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), createWriteStream(destination))

	const actual = await hashFile(destination)

	if (actual?.sha512 !== sha512) {
		fail(`${url}: sha512 does not match the pinned release value`)
	}
}

/**
 * Windows PowerShell (5.1) with the script passed as -EncodedCommand (base64 UTF-16LE), which no quoting layer between
 * Node and powershell.exe can alter.
 *
 * - Every error stops the script and exits 1 ($ErrorActionPreference Stop); a probe that may miss passes
 *   -ErrorAction SilentlyContinue itself. Otherwise it ends in `exit 0`: with -Command the exit code is the status ($?)
 *   of the last statement, which a missed probe made 1.
 * - PSModulePath is dropped: the CI steps run in PowerShell 7, whose module path makes 5.1 fail to load its own
 *   Microsoft.PowerShell.Security (Get-AuthenticodeSignature), an error that otherwise leaves stdout empty.
 */
export function encodePowerShell(script: string): string {
	return Buffer.from(wrapPowerShell(script), "utf16le").toString("base64")
}

// The preamble and ending every harness script runs with (encodePowerShell), in its own process or a host's.
export function wrapPowerShell(script: string): string {
	return `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${script}\nexit 0\n`
}

export function powershellArgs(script: string): string[] {
	return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShell(script)]
}

export function powershellEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"))
}

// A query's bound: one that never returns would otherwise hold up its chain until the chain's own budget.
const POWERSHELL_TIMEOUT_MS = 2 * 60 * 1000

// A host's start (spawn to `ready`), apart from every call's timeout: 25-45 s cold on windows-11-arm, under 1 s on x64.
const POWERSHELL_HOST_START_MS = process.arch === "arm64" ? 3 * 60 * 1000 : 90 * 1000

let hosts: PsHosts | null = null

// The harness's PowerShell hosts (psHost.ts), started on first use; at exit they end and their timings are logged.
function psHosts(): PsHosts {
	if (hosts === null) {
		const pool = new PsHosts({
			spawn: token =>
				pipeHost(
					token,
					`filen-e2e-ps-${token}`,
					`\\\\.\\pipe\\filen-e2e-ps-${token}`,
					script =>
						spawn(
							"powershell.exe",
							[
								"-NoLogo",
								"-NoProfile",
								"-NonInteractive",
								"-ExecutionPolicy",
								"Bypass",
								"-EncodedCommand",
								Buffer.from(script, "utf16le").toString("base64")
							],
							// stdin NUL: what the host's scripts run inherits it, and requests come over the pipe.
							{ stdio: ["ignore", "pipe", "pipe"], env: powershellEnv(), windowsHide: true }
						),
					// Half-open: a read-only client may end its own side at once (.NET does on Unix).
					onConnection => createNetServer({ allowHalfOpen: true }, onConnection)
				),
			killTree: host => {
				if (host.pid !== undefined) {
					const killed = spawnSync("taskkill.exe", ["/T", "/F", "/PID", String(host.pid)], { encoding: "utf8", timeout: 30_000 })

					console.log(`taskkill /T /F /PID ${String(host.pid)}: ${killed.error?.message ?? `exit ${String(killed.status)}`}`)
				}

				host.kill()
			},
			startMs: POWERSHELL_HOST_START_MS
		})

		process.once("exit", () => {
			const summary = pool.summary()

			if (summary !== null) {
				console.log(`\n${summary}`)
			}

			pool.close()
		})
		hosts = pool
	}

	return hosts
}

// On Windows, starts the first PowerShell host now, so its cold start overlaps the harness's setup.
export function prestartPowerShell(): void {
	if (process.platform === "win32") {
		psHosts().prestart()
	}
}

// A query's stdout, trimmed; fails by `what` on an error or the timeout. Its stderr, if any, is logged.
export async function powershellText(what: string, script: string, timeoutMs = POWERSHELL_TIMEOUT_MS): Promise<string> {
	const result = await powershellBounded(script, timeoutMs, what)

	if (result.timedOut || result.status !== 0) {
		// A null status without a timeout: the host never ran it (its stderr says why).
		fail(
			`${what}: ${result.timedOut ? "timed out " : result.status === null ? "" : `exit ${String(result.status)} `}${result.stderr.trim().slice(-2000)}`
		)
	}

	if (result.stderr !== "") {
		console.log(`${what}: PowerShell stderr: ${result.stderr.slice(-2000)}`)
	}

	return result.stdout.trim()
}

// A virtual X display for the Electron window on a headless Linux runner; it outlives the app's relaunch.
export async function startXvfb(): Promise<ChildProcess | null> {
	if (process.env["DISPLAY"]) {
		return null
	}

	const display = ":99"
	const xvfb = spawn("Xvfb", [display, "-screen", "0", "1920x1200x24", "-nolisten", "tcp"], { stdio: "ignore" })

	xvfb.on("error", error => {
		console.error(`Xvfb: ${error.message}`)
	})
	process.env["DISPLAY"] = display

	await waitFor("the Xvfb display", 30_000, () => (existsSync("/tmp/.X11-unix/X99") ? true : null), 500)

	return xvfb
}

// A TCP port free on the loopback interface right now, for a debugging switch of an app about to start.
export async function freePort(): Promise<number> {
	const server = createServer()

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})

	const { port } = server.address() as AddressInfo

	await new Promise<void>(resolve => server.close(() => resolve()))

	return port
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

// A PowerShell script on one of the harness's resident hosts (psHost.ts), bounded: at `timeoutMs` the host's whole
// tree ends (a dialog it waits on among it) and the result says it timed out. Its stderr comes back as readable text
// (powershellErrorText). `label` names the call in the timing summary (default: the script's first line).
export async function powershellBounded(script: string, timeoutMs: number, label?: string): Promise<BoundedResult> {
	const first = script.trim().split("\n")[0] ?? ""

	console.log(`$ powershell (host) ${label === undefined ? "" : `[${label}] `}${first.slice(0, 200)} …`)

	const result = await psHosts().run(wrapPowerShell(script), timeoutMs, label ?? first.slice(0, 60))

	return { ...result, stderr: powershellErrorText(result.stderr) }
}

// Every process on the machine (pid, parent, start, image path; no command lines, which can carry a secret) and, on
// Windows, the services caught starting or stopping: the evidence of what a timed-out command was waiting on.
export async function processTable(): Promise<string> {
	const result =
		process.platform === "win32"
			? await powershellBounded(
					'Get-CimInstance Win32_Process | Sort-Object ProcessId | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CreationDate)`t$($_.Name)`t$($_.ExecutablePath)" }\n' +
						"Get-Service | Where-Object { $_.Status -notin 'Running', 'Stopped' } | ForEach-Object { \"service $($_.Name) $($_.Status)\" }",
					60_000
				)
			: await runBounded("ps", ["-eo", "pid,ppid,lstart,comm"], 60_000)

	return result.status === 0
		? result.stdout.trim()
		: `the process table: ${result.timedOut ? "timed out" : `exit ${String(result.status)}`} ${result.stderr.trim().slice(-1000)}`
}

// A Windows process for processTree: start in UTC (ISO 8601; null for the idle process), CPU as kernel plus user seconds.
export interface ProcessRow {
	pid: number
	ppid: number
	created: string | null
	cpu: number
	name: string
	cmd: string
}

// By hand, not arktype: the lanes that install nothing (rpm, the plain dmg) load this file too.
function isProcessRow(value: unknown): value is ProcessRow {
	if (typeof value !== "object" || value === null) {
		return false
	}

	const row = value as Record<string, unknown>

	return (
		typeof row["pid"] === "number" &&
		typeof row["ppid"] === "number" &&
		(typeof row["created"] === "string" || row["created"] === null) &&
		typeof row["cpu"] === "number" &&
		typeof row["name"] === "string" &&
		typeof row["cmd"] === "string"
	)
}

// A process processTree starts from: its pid and, when known, its start as processRows gives it.
export interface TreeRoot {
	pid: number
	created: string | null
}

// Every Windows process with its command line, read once for processTree, which prints those of the processes it was
// asked about only. A string says why there are none.
export async function processRows(): Promise<ProcessRow[] | string> {
	const result = await powershellBounded(
		"$rows = @(Get-CimInstance Win32_Process | ForEach-Object {\n" +
			"\t[pscustomobject]@{\n" +
			"\t\tpid = [int]$_.ProcessId\n" +
			"\t\tppid = [int]$_.ParentProcessId\n" +
			"\t\tcreated = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null })\n" +
			"\t\tcpu = [math]::Round(([double]$_.KernelModeTime + [double]$_.UserModeTime) / 1e7, 2)\n" +
			"\t\tname = [string]$_.Name\n" +
			"\t\tcmd = [string]$_.CommandLine\n" +
			"\t}\n" +
			"})\n" +
			"ConvertTo-Json -InputObject $rows -Compress",
		60_000,
		"process rows"
	)

	if (result.status !== 0) {
		return `the process rows: ${result.timedOut ? "timed out" : `exit ${String(result.status)}`} ${result.stderr.trim().slice(-1000)}`
	}

	try {
		const rows: unknown = JSON.parse(result.stdout)

		return Array.isArray(rows) && rows.every(isProcessRow) ? rows : "the process rows: not a list of processes"
	} catch (error) {
		return `the process rows: ${errorMessage(error)}`
	}
}

// The process that started `row`: the one its parent pid names, unless that started later than it (Windows reuses the
// pid of a parent that ended).
function parentOf(row: ProcessRow, byPid: ReadonlyMap<number, ProcessRow>): ProcessRow | null {
	const parent = byPid.get(row.ppid)

	if (parent === undefined || parent.pid === row.pid) {
		return null
	}

	return parent.created !== null && row.created !== null && Date.parse(parent.created) > Date.parse(row.created) ? null : parent
}

// The installers an update left running: started from the updater's cache, or the old version's uninstaller an
// installer runs on `installDir` (from its temp directory, named by the `_?=` it ends with). Each holds the install.
export function leftoverInstallers(rows: readonly ProcessRow[], installDir: string, updaterCache: string): number[] {
	const cached = `${updaterCache}\\`.toLowerCase()
	const uninstalls = `_?=${installDir}`.toLowerCase()

	return rows
		.filter(row => {
			const cmd = row.cmd.trim().toLowerCase()

			return cmd.replace(/^"/, "").startsWith(cached) || cmd.endsWith(uninstalls)
		})
		.map(row => row.pid)
}

// The old version's uninstaller an installer runs (electron-builder copies it there under this name).
const OLD_UNINSTALLER = "old-uninstaller.exe"

// The old version's uninstaller waiting on its "is the app running" check, a PowerShell that lists Win32_Process, for
// `afterMs` or longer; null when none does.
export function stuckUninstallerCheck(rows: readonly ProcessRow[], afterMs: number, now: number): ProcessRow | null {
	const byPid = new Map(rows.map(row => [row.pid, row]))

	return (
		rows.find(
			row =>
				row.name.toLowerCase() === "powershell.exe" &&
				row.cmd.includes("Win32_Process") &&
				row.created !== null &&
				now - Date.parse(row.created) >= afterMs &&
				parentOf(row, byPid)?.name.toLowerCase() === OLD_UNINSTALLER
		) ?? null
	)
}

// What a command line prints at most.
const TREE_COMMAND_CHARS = 2000

// The processes below `roots` and the roots themselves, each under its parent, as "pid parent start cpu name: command
// line". Command lines only for those (another process's can carry a secret). A child is one whose parent pid names a
// process that started no later than it: Windows reuses the pid of a parent that ended. A root below another root is
// listed under it only. A root no row names, or one whose pid another process now has (its start differs), is listed
// as gone.
export function processTree(rows: readonly ProcessRow[], roots: readonly TreeRoot[]): string {
	const byPid = new Map(rows.map(row => [row.pid, row]))
	const children = new Map<number, ProcessRow[]>()

	for (const row of rows) {
		const parent = parentOf(row, byPid)

		if (parent !== null) {
			children.set(parent.pid, [...(children.get(parent.pid) ?? []), row])
		}
	}

	const rowOf = (root: TreeRoot): ProcessRow | undefined => {
		const row = byPid.get(root.pid)

		return row !== undefined && (root.created === null || row.created === root.created) ? row : undefined
	}
	const rootSet = new Set(roots.filter(root => rowOf(root) !== undefined).map(root => root.pid))
	const belowRoot = (row: ProcessRow): boolean => {
		const seen = new Set([row.pid])

		for (let parent = parentOf(row, byPid); parent !== null && !seen.has(parent.pid); parent = parentOf(parent, byPid)) {
			if (rootSet.has(parent.pid)) {
				return true
			}

			seen.add(parent.pid)
		}

		return false
	}
	const lines: string[] = []
	const listed = new Set<number>()
	const list = (row: ProcessRow, depth: number): void => {
		if (listed.has(row.pid)) {
			return
		}

		listed.add(row.pid)

		const command = row.cmd === "" ? "" : `: ${row.cmd.slice(0, TREE_COMMAND_CHARS)}`

		lines.push(
			`${"  ".repeat(depth)}${String(row.pid)} parent ${String(row.ppid)} started ${row.created ?? "?"} cpu ${row.cpu.toFixed(2)}s ${row.name}${command}`
		)

		for (const child of children.get(row.pid) ?? []) {
			list(child, depth + 1)
		}
	}

	for (const root of roots) {
		const row = rowOf(root)

		if (row === undefined) {
			lines.push(`${String(root.pid)}${root.created === null ? "" : ` started ${root.created}`} gone`)
		} else if (!belowRoot(row)) {
			list(row, 0)
		}
	}

	return lines.join("\n")
}

// PowerShell writes its error stream to a redirected stderr as CLIXML ("#< CLIXML" and <S S="Error"> records, line
// breaks as _x000D__x000A_); the text of those records, or the stderr as it is when it is no CLIXML.
export function powershellErrorText(stderr: string): string {
	if (!stderr.trimStart().startsWith("#< CLIXML")) {
		return stderr.trim()
	}

	const entities: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }
	if (!stderr.includes('<S S="Error">')) {
		// A host's stderr: the header, then a native command's own text.
		return stderr.trimStart().slice("#< CLIXML".length).trim()
	}

	return [...stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)]
		.map(match =>
			(match[1] ?? "")
				.replace(/_x([0-9A-Fa-f]{4})_/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)))
				.replace(/&(lt|gt|amp|quot|apos);/g, (_all, name: string) => entities[name] ?? "")
		)
		.join("")
		.trim()
}

// A PowerShell single-quoted literal of `value`.
export function psQuote(value: string): string {
	return `'${value.replaceAll("'", "''")}'`
}
