import { randomBytes } from "node:crypto"
import type { Readable, Writable } from "node:stream"

// Long-lived Windows PowerShell hosts for the e2e harness. Starting powershell.exe takes 10-20 s on windows-11-arm
// (about 1 s on x64), so a call goes to a host that is already running instead: the script travels base64-encoded on
// one stdin line, runs as a .ps1 file in the host's console session (so `exit` ends the script, not the host, and a
// native command's stderr reaches the host's stderr as it did a powershell.exe of its own), and its result comes back
// as one stdout line behind the host's random token. Add-Type types stay loaded between calls.
//
// One call per host at a time: a call while every host is busy (a dialog wait beside a process poll) starts another.
// A call that outlives its timeout ends the host's whole tree, and a host that exits is replaced on the next call.

export interface PsResult {
	status: number | null
	stdout: string
	stderr: string
	timedOut: boolean
}

// What the pool needs of a powershell.exe child (ChildProcess fits; the tests pass a fake).
export interface HostProcess {
	readonly pid?: number | undefined
	readonly stdin: Writable
	readonly stdout: Readable
	readonly stderr: Readable
	once(event: "exit", listener: (code: number | null) => void): unknown
	once(event: "error", listener: (error: Error) => void): unknown
	kill(): boolean
}

export interface PsHostOptions {
	// Starts a host running hostScript(token).
	spawn: (token: string) => HostProcess
	// Ends the host and everything it started (a call's timeout).
	killTree: (host: HostProcess) => void
	log?: (line: string) => void
	now?: () => number
	// Idle hosts kept for the next calls; one more than this is ended once its call is done.
	maxIdle?: number
	// After a timeout's kill, how long the call waits for the host's exit before it returns anyway.
	killGraceMs?: number
}

interface Call {
	readonly id: number
	readonly label: string
	readonly started: number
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
export function hostScript(token: string): string {
	return `$ProgressPreference = 'SilentlyContinue'
$token = '${token}'
$file = Join-Path ([IO.Path]::GetTempPath()) "filen-e2e-ps-$PID.ps1"
$bom = New-Object System.Text.UTF8Encoding $true
$utf8 = New-Object System.Text.UTF8Encoding $false
$out = [Console]::Out
function Frame([string]$text) { $out.WriteLine("$token $text"); $out.Flush() }
function Encode([string]$text) { [Convert]::ToBase64String($utf8.GetBytes($text)) }
Frame 'ready'
for (;;) {
	$line = [Console]::In.ReadLine()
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

export class PsHosts {
	private readonly hosts = new Set<Host>()
	private readonly stats = new Map<string, Stat>()
	private readonly startups: number[] = []
	private nextId = 0
	private readonly log: (line: string) => void
	private readonly now: () => number
	private readonly maxIdle: number
	private readonly killGraceMs: number
	private readonly options: PsHostOptions

	constructor(options: PsHostOptions) {
		this.options = options
		this.log = options.log ?? (line => console.log(line))
		this.now = options.now ?? Date.now
		this.maxIdle = options.maxIdle ?? 2
		this.killGraceMs = options.killGraceMs ?? 2000
	}

	// Runs `script` (already wrapped: wrapPowerShell) on an idle host, or a new one; never rejects.
	run(script: string, timeoutMs: number, label: string): Promise<PsResult> {
		return new Promise<PsResult>(resolve => {
			const call: Call = {
				id: ++this.nextId,
				label,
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
			call.timer = setTimeout(() => this.timeout(host, call), timeoutMs)
			host.process.stdin.write(`${String(call.id)} ${Buffer.from(script, "utf8").toString("base64")}\n`)
		})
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

	private start(): Host {
		const token = randomBytes(12).toString("hex")
		const child = this.options.spawn(token)
		const host: Host = { process: child, token, spawned: this.now(), buffer: "", call: null, alive: true }

		this.hosts.add(host)
		// The harness may exit with a host idle: nothing here keeps its event loop alive (a call's timer does).
		for (const handle of [child, child.stdin, child.stdout, child.stderr] as unknown[]) {
			;(handle as { unref?: () => void }).unref?.()
		}
		child.stdin.on("error", () => {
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
			this.startups.push(this.now() - host.spawned)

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
		host.alive = false

		try {
			this.options.killTree(host.process)
		} catch (error) {
			this.log(`PowerShell host kill: ${error instanceof Error ? error.message : String(error)}`)
		}

		// A process the kill missed can keep the pipes open; the call returns shortly after the timeout regardless.
		setTimeout(() => {
			if (host.call === call) {
				host.call = null
				this.hosts.delete(host)
				this.finish(host, call, { status: null, stdout: call.stray, stderr: call.stderr })
			}
		}, this.killGraceMs)
	}

	private ended(host: Host, code: number | null, error: string | null): void {
		host.alive = false
		this.hosts.delete(host)

		const call = host.call

		if (call === null) {
			return
		}

		host.call = null
		this.finish(host, call, {
			status: call.timedOut ? null : code,
			stdout: call.stray,
			stderr: `${call.stderr}${call.timedOut ? "" : `\nthe PowerShell host ended during the call (${error ?? `exit ${String(code)}`})`}`.trim()
		})
	}

	private retire(host: Host): void {
		host.alive = false
		this.hosts.delete(host)
		host.process.stdin.end()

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
