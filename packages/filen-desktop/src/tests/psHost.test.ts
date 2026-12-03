import { EventEmitter } from "node:events"
import { type Duplex, PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type HostChild, hostScript, type HostProcess, pipeHost, PsHosts } from "../../scripts/ci/psHost.ts"

// A powershell.exe host that answers each request line with `respond`'s frame (or nothing, to hang). Its stdin is
// NUL, as pipeHost starts it: at its end at once. It says `ready` at once, after `readyAfterMs`, or never (null), and
// reads no request before (the real host connects its pipe first).
class FakeHost extends EventEmitter implements HostProcess {
	readonly requests = new PassThrough()
	readonly stdin = new PassThrough()
	readonly stdout = new PassThrough()
	readonly stderr = new PassThrough()
	readonly scripts: string[] = []
	killed = false
	pid = 4242
	readonly token: string

	constructor(token: string, respond: (host: FakeHost, id: string, script: string) => void, readyAfterMs: number | null = 0) {
		super()
		this.token = token

		let buffer = ""

		this.stdin.end()
		this.requests.setEncoding("utf8").pause()

		if (readyAfterMs === null) {
			return
		}

		const ready = () => {
			this.stdout.write(`${token} ready\r\n`)
			this.requests.resume()
		}

		if (readyAfterMs === 0) {
			ready()
		} else {
			setTimeout(ready, readyAfterMs)
		}

		this.requests.on("data", (chunk: string) => {
			buffer += chunk

			for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
				const [id = "", body = ""] = buffer.slice(0, end).split(" ")

				buffer = buffer.slice(end + 1)

				const script = Buffer.from(body, "base64").toString("utf8")

				this.scripts.push(script)
				respond(this, id, script)
			}
		})
	}

	done(id: string, status: number, stdout: string, error = ""): void {
		const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64")

		this.stdout.write(`${this.token} done ${id} ${String(status)} ${b64(stdout)} ${b64(error)}\r\n`)
	}

	exit(code: number | null): void {
		this.emit("exit", code)
	}

	kill(): boolean {
		this.killed = true
		setImmediate(() => this.exit(null))

		return true
	}
}

function pool(
	respond: (host: FakeHost, id: string, script: string) => void,
	maxIdle = 2,
	start: { readyAfterMs?: number | null; startMs?: number } = {}
) {
	const hosts: FakeHost[] = []
	const killTree = vi.fn((host: HostProcess) => {
		host.kill()
	})
	const log = vi.fn()
	const ps = new PsHosts({
		spawn: token => {
			const host = new FakeHost(token, respond, start.readyAfterMs)

			hosts.push(host)

			return host
		},
		killTree,
		log,
		maxIdle,
		killGraceMs: 50,
		...(start.startMs === undefined ? {} : { startMs: start.startMs })
	})

	return { ps, hosts, killTree, log }
}

const echo = (host: FakeHost, id: string, script: string) => setImmediate(() => host.done(id, 0, `ran ${script}\r\n`))

afterEach(() => {
	vi.useRealTimers()
})

describe("PsHosts", () => {
	it("frames a script to one host and decodes its output, reusing the host", async () => {
		const { ps, hosts } = pool(echo)

		const first = await ps.run("Get-Process -Name 'Filen' # ü", 5000, "processes")
		const second = await ps.run("'two'", 5000, "two")

		expect(first).toEqual({ status: 0, stdout: "ran Get-Process -Name 'Filen' # ü\r\n", stderr: "", timedOut: false })
		expect(second.stdout).toBe("ran 'two'\r\n")
		expect(hosts).toHaveLength(1)
		expect(hosts[0]?.scripts).toEqual(["Get-Process -Name 'Filen' # ü", "'two'"])
	})

	it("passes the status and error text, and keeps output the script wrote itself and its stderr", async () => {
		const { ps } = pool((host, id) => {
			host.stderr.write("native stderr\n")
			host.stdout.write("Write-Host line\r\nno newline then ")
			setImmediate(() => host.done(id, 1, "partial\r\n", "boom\r\nAt line:3 char:1"))
		})

		const result = await ps.run("throw 'boom'", 5000, "fails")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("Write-Host line\nno newline then \npartial\r\n")
		expect(result.stderr).toBe("native stderr\nboom\r\nAt line:3 char:1")
	})

	it("gives a native command that reads stdin an immediate end, never the request channel", async () => {
		const { ps } = pool((host, id, script) => {
			if (script !== "more < CON") {
				setImmediate(() => host.done(id, 0, "next"))

				return
			}

			// What the native command reads: the host process's own stdin, to its end.
			let read = ""

			host.stdin.setEncoding("utf8").on("data", (chunk: string) => {
				read += chunk
			})
			host.stdin.once("end", () => host.done(id, 0, `read ${JSON.stringify(read)}`))
			host.stdin.resume()
		})

		await expect(ps.run("more < CON", 2000, "reads stdin")).resolves.toEqual({
			status: 0,
			stdout: 'read ""',
			stderr: "",
			timedOut: false
		})
		await expect(ps.run("after", 2000, "after")).resolves.toMatchObject({ status: 0, stdout: "next" })
	})

	it("ignores a frame with another token", async () => {
		const { ps } = pool((host, id) => {
			host.stdout.write(`deadbeef done ${id} 0 eA== \n`)
			setImmediate(() => host.done(id, 0, "real"))
		})

		const result = await ps.run("x", 5000, "x")

		expect(result.stdout).toBe(`deadbeef done 1 0 eA== \nreal`)
	})

	it("starts another host for a call while the first is busy", async () => {
		const { ps, hosts } = pool((host, id, script) => {
			setTimeout(() => host.done(id, 0, script), script === "slow" ? 50 : 1)
		})

		const [slow, fast] = await Promise.all([ps.run("slow", 5000, "slow"), ps.run("fast", 5000, "fast")])

		expect([slow.stdout, fast.stdout]).toEqual(["slow", "fast"])
		expect(hosts).toHaveLength(2)
	})

	it("ends a host beyond maxIdle once its call is done", async () => {
		const { ps, hosts } = pool((host, id, script) => {
			setTimeout(() => host.done(id, 0, script), script === "slow" ? 30 : 1)
		}, 1)

		await Promise.all([ps.run("slow", 5000, "a"), ps.run("fast", 5000, "b")])

		expect(hosts.filter(host => host.killed)).toHaveLength(1)
	})

	it("kills the host's tree at the timeout, reports it, and the next call starts a new host", async () => {
		const { ps, hosts, killTree } = pool((host, id, script) => {
			if (script !== "hang") {
				setImmediate(() => host.done(id, 0, "after"))
			}
		})

		const hung = await ps.run("hang", 20, "hang")

		expect(hung).toEqual({ status: null, stdout: "", stderr: "", timedOut: true })
		expect(killTree).toHaveBeenCalledWith(hosts[0])

		const next = await ps.run("next", 5000, "next")

		expect(next).toEqual({ status: 0, stdout: "after", stderr: "", timedOut: false })
		expect(hosts).toHaveLength(2)
	})

	it("starts a call's timeout only once its host is ready, the start having its own budget", async () => {
		// The host takes longer to start than the call may run, but less than its start budget.
		const { ps, hosts, killTree } = pool(echo, 2, { readyAfterMs: 150, startMs: 2000 })

		const result = await ps.run("first", 50, "first")

		expect(result).toEqual({ status: 0, stdout: "ran first\r\n", stderr: "", timedOut: false })
		expect(killTree).not.toHaveBeenCalled()
		expect(hosts).toHaveLength(1)
		expect(ps.summary()).toMatch(/1 host start\(s\) \(0\.[1-9] s\)/)
	})

	it("fails a call whose host never becomes ready with the start error, not as timed out", async () => {
		const { ps, hosts, killTree, log } = pool(echo, 2, { readyAfterMs: null, startMs: 60 })

		const result = await ps.run("never", 5000, "never")

		expect(result.status).toBeNull()
		expect(result.timedOut).toBe(false)
		expect(result.stderr).toMatch(/^PowerShell host did not start within 0\.1 s/)
		expect(killTree).toHaveBeenCalledWith(hosts[0])
		expect(log).toHaveBeenCalledWith(expect.stringMatching(/^PowerShell host did not start within/))
		expect(hosts[0]?.scripts).toEqual([])
	})

	it("prestart starts a host the first call then uses", async () => {
		const { ps, hosts } = pool(echo, 2, { readyAfterMs: 30 })

		ps.prestart()
		ps.prestart()
		expect(hosts).toHaveLength(1)

		await expect(ps.run("one", 5000, "one")).resolves.toMatchObject({ status: 0, stdout: "ran one\r\n" })
		expect(hosts).toHaveLength(1)
	})

	it("ends a prestarted host that never becomes ready, and the next call starts another", async () => {
		let spawned = 0
		const killTree = vi.fn((host: HostProcess) => {
			host.kill()
		})
		const log = vi.fn()
		const ps = new PsHosts({
			spawn: token => new FakeHost(token, echo, spawned++ === 0 ? null : 0),
			killTree,
			log,
			killGraceMs: 10,
			startMs: 20
		})

		ps.prestart()
		await new Promise(resolve => setTimeout(resolve, 60))
		expect(killTree).toHaveBeenCalledTimes(1)
		await expect(ps.run("two", 5000, "two")).resolves.toMatchObject({ status: 0, stdout: "ran two\r\n" })
		expect(spawned).toBe(2)
	})

	it("returns at the grace period when the killed host never exits", async () => {
		// A killTree that does nothing leaves the host running.
		const quiet = new PsHosts({
			spawn: token => new FakeHost(token, () => undefined),
			killTree: () => undefined,
			log: () => undefined,
			killGraceMs: 10
		})

		await expect(quiet.run("hang", 10, "hang")).resolves.toMatchObject({ status: null, timedOut: true })
	})

	it("settles a call whose host dies and replaces the host", async () => {
		let calls = 0
		const { ps, hosts } = pool((host, id) => {
			calls++

			if (calls === 1) {
				host.stderr.write("crashed\n")
				setImmediate(() => host.exit(3))
			} else {
				setImmediate(() => host.done(id, 0, "ok"))
			}
		})

		const died = await ps.run("[Environment]::Exit(3)", 5000, "dies")

		expect(died.status).toBe(3)
		expect(died.timedOut).toBe(false)
		expect(died.stderr).toBe("crashed\n\nthe PowerShell host ended during the call (exit 3)")
		await expect(ps.run("again", 5000, "again")).resolves.toMatchObject({ status: 0, stdout: "ok" })
		expect(hosts).toHaveLength(2)
	})

	it("replaces a host that exited while idle", async () => {
		const { ps, hosts } = pool(echo)

		await ps.run("one", 5000, "one")
		hosts[0]?.exit(0)
		await ps.run("two", 5000, "two")

		expect(hosts).toHaveLength(2)
	})

	it("reports a host that cannot start", async () => {
		const ps = new PsHosts({
			spawn: () => {
				throw new Error("spawn powershell.exe ENOENT")
			},
			killTree: () => undefined,
			log: () => undefined
		})

		await expect(ps.run("x", 1000, "x")).resolves.toEqual({
			status: null,
			stdout: "",
			stderr: "spawn powershell.exe ENOENT",
			timedOut: false
		})
	})

	it("summarizes calls per label and host starts; close ends every host", async () => {
		const { ps, hosts } = pool(echo)

		expect(ps.summary()).toBeNull()
		await ps.run("a", 5000, "Filen.exe processes")
		await ps.run("b", 5000, "Filen.exe processes")
		await ps.run("c", 5000, "registry")

		const summary = ps.summary() ?? ""

		expect(summary).toMatch(/^PowerShell hosts: 3 call\(s\) in \d+\.\d s; 1 host start\(s\) \(\d+\.\d s\)/)
		expect(summary).toContain("  Filen.exe processes: 2 call(s)")
		expect(summary).toContain("  registry: 1 call(s)")
		ps.close()
		expect(hosts[0]?.killed).toBe(true)
	})
})

describe("hostScript", () => {
	it("embeds the token and runs each request as a .ps1 file in the host's session", () => {
		const script = hostScript("abc123", "filen-e2e-ps-abc123")

		expect(script).toContain("$token = 'abc123'")
		expect(script).toContain("NamedPipeClientStream('.', 'filen-e2e-ps-abc123'")
		expect(script).toContain("$requests.ReadLine()")
		expect(script).not.toContain("[Console]::In")
		expect(script).toContain("& $file | ForEach-Object")
	})
})

describe("pipeHost", () => {
	it("sends requests over the pipe, those written before the host connects too, and closes the server", async () => {
		let connect: ((socket: Duplex) => void) | undefined
		const server = { listen: vi.fn(), close: vi.fn(), unref: vi.fn(), on: vi.fn() }
		const child = Object.assign(new EventEmitter(), {
			pid: 1,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			kill: () => true
		}) as unknown as HostChild
		let started = ""
		const host = pipeHost(
			"t0k",
			"filen-e2e-ps-t0k",
			"\\\\.\\pipe\\filen-e2e-ps-t0k",
			script => {
				started = script
				return child
			},
			onConnection => {
				connect = onConnection
				return server
			}
		)

		expect(server.listen).toHaveBeenCalledWith("\\\\.\\pipe\\filen-e2e-ps-t0k")
		expect(started).toContain("'filen-e2e-ps-t0k'")
		host.requests.write("1 early\n")

		const socket = new PassThrough()
		let received = ""

		socket.setEncoding("utf8").on("data", (chunk: string) => {
			received += chunk
		})
		connect?.(socket)
		host.requests.write("2 late\n")
		await new Promise(resolve => setImmediate(resolve))

		expect(received).toBe("1 early\n2 late\n")
		expect(server.close).toHaveBeenCalledTimes(1)
		;(child as unknown as EventEmitter).emit("exit", 0)
		expect(server.close).toHaveBeenCalledTimes(2)
		expect(host.requests.destroyed).toBe(true)
	})
})
