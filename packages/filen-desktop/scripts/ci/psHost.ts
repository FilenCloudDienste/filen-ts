import { randomBytes } from "node:crypto"
import { PassThrough, type Duplex, type Readable, type Writable } from "node:stream"

// Long-lived Windows PowerShell hosts for the e2e harness. Starting powershell.exe takes 10-20 s on windows-11-arm
// (about 1 s on x64), so a call goes to a host that is already running instead: the script travels base64-encoded on
// one line of a named pipe the host connects to (its stdin is NUL, so a native command that reads stdin gets an end at
// once, never the requests), runs as a .ps1 file in the host's console session (so `exit` ends the script, not the host, and a
// native command's stderr reaches the host's stderr as it did a powershell.exe of its own), and its result comes back
// as one stdout line behind the host's random token. Add-Type types stay loaded between calls.
//
// One call per host at a time: a call while every host is busy (a dialog wait beside a process poll) starts another.
// A host that exits is replaced on the next call.
//
// Start: a host has its own budget (startMs) from its spawn to its `ready` line, which takes 25-45 s cold on
// windows-11-arm. A call that finds every host busy waits for a new one; its request is sent, and its timeout starts,
// only once that host is ready, so the start never eats a call's timeout. A host not ready within the budget is ended
// as a timed-out call's is, and a call waiting on it fails with "PowerShell host did not start within …". prestart()
// starts one host ahead of the first call.
//
// Timeouts: a call that outlives its timeout ends the host's whole process tree (taskkill /T), as a powershell.exe of
// its own was ended. That tree holds everything the host started and is still running, children of earlier calls on
// the same host included, not only the timed-out script's: a script that starts something meant to outlive its call
// (Start-Process without -Wait) loses it at another call's timeout. The harness's scripts start nothing like that.

export interface PsResult {
	status: number | null
	stdout: string
	stderr: string
	timedOut: boolean
}

// What the pool needs of a powershell.exe child (pipeHost builds one; the tests pass a fake).
export interface HostProcess {
	readonly pid?: number | undefined
	// The request channel: never the host's stdin, which its children inherit.
	readonly requests: Writable
	readonly stdout: Readable
	readonly stderr: Readable
	once(event: "exit", listener: (code: number | null) => void): unknown
	once(event: "error", listener: (error: Error) => void): unknown
	kill(): boolean
}

export interface PsHostOptions {
	// Starts a host whose frames carry `token` (pipeHost).
	spawn: (token: string) => HostProcess
	// Ends the host and everything it started (a call's timeout).
	killTree: (host: HostProcess) => void
	log?: (line: string) => void
	now?: () => number
	// Idle hosts kept for the next calls; one more than this is ended once its call is done.
	maxIdle?: number
	// After a timeout's kill, how long the call waits for the host's exit before it returns anyway.
	killGraceMs?: number
	// From spawn to the host's `ready` line, apart from any call's timeout.
	startMs?: number
}

interface Call {
	readonly id: number
	readonly label: string
	readonly script: string
	readonly timeoutMs: number
	// When the request went to a ready host (until then, when the call was made).
	started: number
	readonly resolve: (result: PsResult) => void
	timer: NodeJS.Timeout | undefined
	stray: string
	stderr: string
	timedOut: boolean
}

interface Host {
	readonly process: HostProcess
	readonly token: string
	readonly spawned: number
	buffer: string
	call: Call | null
	alive: boolean
	ready: boolean
	// Set while the host has not said `ready`; at its end the host is ended.
	startTimer: NodeJS.Timeout | undefined
	// Why the host was ended before it was ready, for the call waiting on it.
	startFailure: string | null
}

interface Stat {
	count: number
	totalMs: number
	maxMs: number
	failed: number
	timedOut: number
}

// Labels listed in the summary, by total time.
const SUMMARY_ROWS = 30

const decoder = (text: string): string => Buffer.from(text, "base64").toString("utf8")

/**
 * The resident loop, for Windows PowerShell 5.1. Request: "<id> <base64 UTF-8 script>". Response:
 * "<token> done <id> <status> <base64 stdout> <base64 error>"; "<token> ready" once at the start. The script's status is
 * its `exit` code (callers' scripts end in `exit 0`), or 1 for an error that stopped it, with the error's text.
 */
export function hostScript(token: string, pipe: string): string {
	return `$ProgressPreference = 'SilentlyContinue'
$token = '${token}'
$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipe}', [System.IO.Pipes.PipeDirection]::In)
$pipe.Connect(60000)
$file = Join-Path ([IO.Path]::GetTempPath()) "filen-e2e-ps-$PID.ps1"
$bom = New-Object System.Text.UTF8Encoding $true
$utf8 = New-Object System.Text.UTF8Encoding $false
$out = [Console]::Out
$requests = New-Object System.IO.StreamReader($pipe, $utf8)
function Frame([string]$text) { $out.WriteLine("$token $text"); $out.Flush() }
function Encode([string]$text) { [Convert]::ToBase64String($utf8.GetBytes($text)) }
Frame 'ready'
for (;;) {
	$line = $requests.ReadLine()
	if ($null -eq $line) { break }
	$id, $body = $line.Split(' ', 2)
	$status = 0
	$errors = ''
	$items = New-Object System.Collections.Generic.List[object]
	try {
		[IO.File]::WriteAllText($file, $utf8.GetString([Convert]::FromBase64String($body)), $bom)
		$global:LASTEXITCODE = 0
		& $file | ForEach-Object { $items.Add($_) }
		$status = [int]$global:LASTEXITCODE
	} catch {
		$status = 1
		$errors = $_ | Out-String -Width 4096
	}
	$output = if ($items.Count -eq 0) { '' } else { $items | Out-String -Width 4096 }
	Frame "done $id $status $(Encode $output) $(Encode $errors)"
}
Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
`
}

// The child pipeHost starts: a powershell.exe running `script` with stdin NUL and stdout and stderr piped.
export type HostChild = Omit<HostProcess, "requests">

// What pipeHost needs of a net.Server listening on the request pipe (net.createServer fits).
export interface PipeServer {
	listen(path: string): unknown
	close(): unknown
	unref(): unknown
	on(event: "error", listener: (error: Error) => void): unknown
}

/**
 * A host whose requests go over the named pipe `name` (at `path`, \\.\pipe\<name> on Windows): the server takes the
 * host's one connection, and what is written before it connects waits in `requests`.
 */
export function pipeHost(
	token: string,
	name: string,
	path: string,
	start: (script: string) => HostChild,
	createServer: (onConnection: (socket: Duplex) => void) => PipeServer
): HostProcess {
	const requests = new PassThrough()
	const server = createServer(socket => {
		server.close()
		socket.on("error", () => {
			// The host is gone; its exit settles the call.
		})
		;(socket as { unref?: () => void }).unref?.()
		requests.pipe(socket)
	})

	server.on("error", () => {
		// The host then cannot connect and exits; its exit settles the call.
	})
	server.unref()
	server.listen(path)

	const child = start(hostScript(token, name))

	child.once("exit", () => {
		server.close()
		requests.destroy()
	})

	return Object.assign(child, { requests })
}

export class PsHosts {
	private readonly hosts = new Set<Host>()
	private readonly stats = new Map<string, Stat>()
	private readonly startups: number[] = []
	private nextId = 0
	private readonly log: (line: string) => void
	private readonly now: () => number
	private readonly maxIdle: number
	private readonly killGraceMs: number
	private readonly startMs: number
	private readonly options: PsHostOptions

	constructor(options: PsHostOptions) {
		this.options = options
		this.log = options.log ?? (line => console.log(line))
		this.now = options.now ?? Date.now
		this.maxIdle = options.maxIdle ?? 2
		this.killGraceMs = options.killGraceMs ?? 2000
		this.startMs = options.startMs ?? 3 * 60 * 1000
	}

	// Runs `script` (already wrapped: wrapPowerShell) on an idle host, or a new one; never rejects.
	run(script: string, timeoutMs: number, label: string): Promise<PsResult> {
		return new Promise<PsResult>(resolve => {
			const call: Call = {
				id: ++this.nextId,
				label,
				script,
				timeoutMs,
				started: this.now(),
				resolve,
				timer: undefined,
				stray: "",
				stderr: "",
				timedOut: false
			}
			let host: Host

			try {
				host = this.idle() ?? this.start()
			} catch (error) {
				this.finish(null, call, { status: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) })

				return
			}

			host.call = call

			if (host.ready) {
				this.send(host, call)
			} else {
				// The start budget now holds up a call: it keeps the event loop alive as the call's timer will.
				;(host.startTimer as { ref?: () => void } | undefined)?.ref?.()
			}
		})
	}

	// Starts a host for the first call unless one is already running or starting; a failed spawn is logged.
	prestart(): void {
		if (this.idle() !== null) {
			return
		}

		try {
			this.start()
		} catch (error) {
			this.log(`PowerShell host could not start: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	// Ends every host (the harness is exiting).
	close(): void {
		for (const host of this.hosts) {
			this.retire(host)
		}
	}

	// Per-label timings and host starts, or null when nothing ran.
	summary(): string | null {
		if (this.stats.size === 0) {
			return null
		}

		const all = [...this.stats.values()]
		const total = all.reduce((sum, stat) => sum + stat.totalMs, 0)
		const calls = all.reduce((sum, stat) => sum + stat.count, 0)
		const ranked = [...this.stats.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs)
		const lines = ranked
			.slice(0, SUMMARY_ROWS)
			.map(
				([label, stat]) =>
					`  ${label}: ${String(stat.count)} call(s), ${secondsOf(stat.totalMs)} total, ${secondsOf(stat.totalMs / stat.count)} mean, ${secondsOf(stat.maxMs)} max` +
					`${stat.failed > 0 ? `, ${String(stat.failed)} failed` : ""}${stat.timedOut > 0 ? `, ${String(stat.timedOut)} timed out` : ""}`
			)

		return [
			`PowerShell hosts: ${String(calls)} call(s) in ${secondsOf(total)}; ${String(this.startups.length)} host start(s) (${this.startups.map(secondsOf).join(", ") || "none ready"})`,
			...lines,
			...(ranked.length > SUMMARY_ROWS ? [`  … ${String(ranked.length - SUMMARY_ROWS)} more label(s)`] : [])
		].join("\n")
	}

	private idle(): Host | null {
		for (const host of this.hosts) {
			if (host.alive && host.call === null) {
				return host
			}
		}

		return null
	}

	// The request goes out, and the call's timeout starts, only on a ready host.
	private send(host: Host, call: Call): void {
		call.started = this.now()
		call.timer = setTimeout(() => this.timeout(host, call), call.timeoutMs)
		host.process.requests.write(`${String(call.id)} ${Buffer.from(call.script, "utf8").toString("base64")}\n`)
	}

	private start(): Host {
		const token = randomBytes(12).toString("hex")
		const child = this.options.spawn(token)
		const host: Host = {
			process: child,
			token,
			spawned: this.now(),
			buffer: "",
			call: null,
			alive: true,
			ready: false,
			startTimer: undefined,
			startFailure: null
		}

		host.startTimer = setTimeout(() => this.startTimeout(host), this.startMs)
		// Ref'd only while a call waits on the start (run).
		;(host.startTimer as { unref?: () => void }).unref?.()
		this.hosts.add(host)
		// The harness may exit with a host idle: nothing here keeps its event loop alive (a call's timer does).
		for (const handle of [child, child.stdout, child.stderr] as unknown[]) {
			;(handle as { unref?: () => void }).unref?.()
		}
		child.requests.on("error", () => {
			// The host is gone; its exit settles the call.
		})
		child.stdout.setEncoding("utf8")
		child.stdout.on("data", (chunk: string) => this.stdout(host, chunk))
		child.stderr.setEncoding("utf8")
		child.stderr.on("data", (chunk: string) => {
			if (host.call === null) {
				this.log(`PowerShell host stderr between calls: ${chunk.trim().slice(-2000)}`)
			} else {
				host.call.stderr += chunk
			}
		})
		child.once("error", error => this.ended(host, null, error.message))
		child.once("exit", code => this.ended(host, code, null))

		return host
	}

	private stdout(host: Host, chunk: string): void {
		host.buffer += chunk

		for (let end = host.buffer.indexOf("\n"); end !== -1; end = host.buffer.indexOf("\n")) {
			const line = host.buffer.slice(0, end).replace(/\r$/, "")

			host.buffer = host.buffer.slice(end + 1)
			this.line(host, line)
		}
	}

	private line(host: Host, line: string): void {
		const at = line.indexOf(`${host.token} `)
		// Output the script wrote to the console itself (Write-Host) belongs to the call.
		const stray = at === -1 ? line : line.slice(0, at)

		if (stray !== "") {
			if (host.call === null) {
				this.log(`PowerShell host output between calls: ${stray}`)
			} else {
				host.call.stray += `${stray}\n`
			}
		}

		if (at === -1) {
			return
		}

		const [kind, id, status, stdout, error] = line.slice(at + host.token.length + 1).split(" ")

		if (kind === "ready") {
			if (host.ready || !host.alive) {
				return
			}

			clearTimeout(host.startTimer)
			host.startTimer = undefined
			host.ready = true
			this.startups.push(this.now() - host.spawned)

			if (host.call !== null) {
				this.send(host, host.call)
			}

			return
		}

		const call = host.call

		if (kind !== "done" || call === null || id !== String(call.id)) {
			this.log(`PowerShell host: unexpected frame ${line.slice(at + host.token.length + 1, at + host.token.length + 80)}`)

			return
		}

		host.call = null
		this.finish(host, call, {
			status: Number(status),
			stdout: call.stray + decoder(stdout ?? ""),
			stderr: `${call.stderr}${decoder(error ?? "")}`
		})

		if (this.idleCount() > this.maxIdle) {
			this.retire(host)
		}
	}

	private idleCount(): number {
		return [...this.hosts].filter(host => host.alive && host.call === null).length
	}

	private timeout(host: Host, call: Call): void {
		call.timedOut = true
		call.timer = undefined
		this.kill(host, call, () => ({ status: null, stdout: call.stray, stderr: call.stderr }))
	}

	// A host not ready within the start budget: ended, and a call waiting on it fails with that, not as timed out.
	private startTimeout(host: Host): void {
		host.startTimer = undefined

		if (host.ready || !host.alive) {
			return
		}

		const failure = `PowerShell host did not start within ${secondsOf(this.startMs)} (no ready line; pid ${String(host.process.pid ?? "unknown")})`

		host.startFailure = failure
		this.log(failure)

		const call = host.call

		this.kill(host, call, () => ({ status: null, stdout: call?.stray ?? "", stderr: `${call?.stderr ?? ""}\n${failure}`.trim() }))
	}

	// Ends the host's tree; `call`, if any, returns at the host's exit or shortly after regardless.
	private kill(host: Host, call: Call | null, result: () => Omit<PsResult, "timedOut">): void {
		host.alive = false

		try {
			this.options.killTree(host.process)
		} catch (error) {
			this.log(`PowerShell host kill: ${error instanceof Error ? error.message : String(error)}`)
		}

		if (call === null) {
			this.hosts.delete(host)

			return
		}

		// A process the kill missed can keep the pipes open; the call returns shortly after the kill regardless.
		setTimeout(() => {
			if (host.call === call) {
				host.call = null
				this.hosts.delete(host)
				this.finish(host, call, result())
			}
		}, this.killGraceMs)
	}

	private ended(host: Host, code: number | null, error: string | null): void {
		host.alive = false
		clearTimeout(host.startTimer)
		host.startTimer = undefined
		this.hosts.delete(host)

		const call = host.call

		if (call === null) {
			return
		}

		host.call = null

		const why = error ?? `exit ${String(code)}`
		const note =
			host.startFailure !== null
				? `\n${host.startFailure}`
				: call.timedOut
					? ""
					: host.ready
						? `\nthe PowerShell host ended during the call (${why})`
						: `\nthe PowerShell host ended before it was ready (${why})`

		this.finish(host, call, {
			status: call.timedOut || host.startFailure !== null ? null : code,
			stdout: call.stray,
			stderr: `${call.stderr}${note}`.trim()
		})
	}

	private retire(host: Host): void {
		clearTimeout(host.startTimer)
		host.startTimer = undefined
		host.alive = false
		this.hosts.delete(host)
		host.process.requests.end()

		try {
			host.process.kill()
		} catch {
			// Already gone.
		}
	}

	private finish(host: Host | null, call: Call, result: Omit<PsResult, "timedOut">): void {
		clearTimeout(call.timer)

		const ms = this.now() - call.started
		const stat = this.stats.get(call.label) ?? { count: 0, totalMs: 0, maxMs: 0, failed: 0, timedOut: 0 }

		stat.count++
		stat.totalMs += ms
		stat.maxMs = Math.max(stat.maxMs, ms)
		stat.failed += result.status === 0 ? 0 : 1
		stat.timedOut += call.timedOut ? 1 : 0
		this.stats.set(call.label, stat)

		if (host === null && result.status === null) {
			this.log(`PowerShell host could not start: ${result.stderr}`)
		}

		call.resolve({ ...result, timedOut: call.timedOut })
	}
}

function secondsOf(ms: number): string {
	return `${(ms / 1000).toFixed(1)} s`
}
