import { PassThrough } from "node:stream"
import type { HelperProcessLike } from "../main/fileProvider/cloudFiles/helper.ts"

export const HELLO = { t: "hello", protocol: 1, version: "0.1.0", build: 26100 }

export type FakeRequest = { t: string; id: number } & Record<string, unknown>

// What a scripted helper answers a request with: a reply's value, an error, nothing (a stall), or raw lines; with `exit`,
// it exits right after writing them, or exits without answering.
export type FakeAnswer =
	| { value: unknown; exit?: number | null }
	| { error: { code: string; message: string }; exit?: number | null }
	| { lines: string[]; exit?: number | null }
	| { stall: true }
	| { exit: number | null }

// How a fake's stdout reaches main: a chunk per line; each line in two chunks, cut inside its first multi-byte character
// when it has one (else in its middle); or every line written in one turn of the event loop in a single chunk.
export type FakeOutput = "lines" | "split" | "coalesced"

// The exit code Node reports for a helper main killed: null (with the signal) for its own kill() on Windows as on POSIX;
// 1, TerminateProcess's code, for one something else on Windows terminated (Task Manager, a logoff).
export const KILLED_EXIT_CODES: readonly (number | null)[] = [null, 1]

export type Responder = (request: FakeRequest, process: FakeHelperProcess) => FakeAnswer

// The value each request gets by default, as the helper's golden replies spell them.
export function defaultValue(request: FakeRequest): unknown {
	switch (request.t) {
		case "register":
			return { state: "registered", resumed: false }
		case "setAuth":
			return { state: "serving", adopted: false }
		case "clearAuth":
			return { cleared: true }
		case "unregister":
			return {
				unregistered: true,
				deletedHydrated: 0,
				kept: [],
				keptCount: 0,
				keptIn: null,
				rootRemoved: true,
				keyDeleted: true,
				dataDeleted: true
			}
		case "listRoots":
			return { roots: [] }
		case "getState":
			return { state: "idle", userId: null, root: null, watching: false, pendingUploads: null }
		default:
			return {}
	}
}

export const defaultResponder: Responder = request => ({ value: defaultValue(request) })

// An in-process helper on PassThrough streams: it writes `hello` (unless told not to) and answers each request line with
// `responder`. A shutdown request or the end of stdin exits it with 0, a kill with `killExit` (null by default). Its exit
// is told once what it wrote was read, as child_process's close tells it.
export class FakeHelperProcess implements HelperProcessLike {
	readonly stdin = new PassThrough()
	readonly stdout = new PassThrough()
	readonly stderr = new PassThrough()
	readonly requests: FakeRequest[] = []
	// Raw request lines, as written.
	readonly rawLines: string[] = []
	kills = 0
	exited: number | null | undefined = undefined
	private readonly exitListeners: ((code: number | null) => void)[] = []
	private readonly errorListeners: ((error: Error) => void)[] = []
	private buffer = ""
	private readonly output: FakeOutput
	private readonly killExit: number | null
	// Chunks not written yet, in order, and whether a turn writing them is scheduled.
	private readonly pending: Buffer[] = []
	private flushing = false
	// What an exit asked for before they were all written runs once they are.
	private drained: (() => void) | null = null

	responder: Responder

	constructor(
		responder: Responder = defaultResponder,
		options: { hello?: boolean | string | undefined; output?: FakeOutput | undefined; killExit?: number | null | undefined } = {}
	) {
		this.responder = responder
		this.output = options.output ?? "lines"
		this.killExit = options.killExit ?? null
		this.stdin.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString("utf8")

			let newline = this.buffer.indexOf("\n")

			while (newline !== -1) {
				const line = this.buffer.slice(0, newline)

				this.buffer = this.buffer.slice(newline + 1)
				this.receive(line)
				newline = this.buffer.indexOf("\n")
			}
		})
		this.stdin.on("end", () => {
			this.exit(0)
		})

		const hello = options.hello ?? true

		if (hello !== false) {
			this.writeLine(typeof hello === "string" ? hello : JSON.stringify(HELLO))
		}
	}

	private receive(line: string): void {
		this.rawLines.push(line)

		const request = JSON.parse(line) as FakeRequest

		this.requests.push(request)

		// A killed process answers nothing more, though its exit is reported later.
		if (this.exited !== undefined || this.kills > 0) {
			return
		}

		const answer = this.responder(request, this)

		if ("value" in answer) {
			this.writeLine(JSON.stringify({ t: "reply", id: request.id, ok: true, value: answer.value }))
		} else if ("error" in answer) {
			this.writeLine(JSON.stringify({ t: "reply", id: request.id, ok: false, error: answer.error }))
		} else if ("lines" in answer) {
			for (const raw of answer.lines) {
				this.writeLine(raw)
			}
		}

		if ("exit" in answer && answer.exit !== undefined) {
			this.exit(answer.exit)
		}

		if (request.t === "shutdown" && !("stall" in answer)) {
			setImmediate(() => {
				this.exit(0)
			})
		}
	}

	writeLine(line: string): void {
		const bytes = Buffer.from(`${line}\n`, "utf8")

		if (this.output === "lines") {
			if (!this.stdout.writableEnded) {
				this.stdout.write(bytes)
			}

			return
		}

		if (this.output === "split") {
			// Inside the first multi-byte character, so only the whole line decodes.
			const multi = bytes.findIndex(byte => byte >= 0x80)
			const cut = multi === -1 ? Math.max(1, Math.floor(bytes.length / 2)) : multi + 1

			this.pending.push(bytes.subarray(0, cut), bytes.subarray(cut))
		} else {
			const last = this.pending.at(-1)

			if (this.flushing && last !== undefined) {
				this.pending[this.pending.length - 1] = Buffer.concat([last, bytes])
			} else {
				this.pending.push(bytes)
			}
		}

		this.schedule()
	}

	// Writes the pending chunks one per turn of the event loop, so each reaches main as a chunk of its own.
	private schedule(): void {
		if (this.flushing) {
			return
		}

		this.flushing = true
		setImmediate(() => {
			this.flushing = false

			const chunk = this.pending.shift()

			if (chunk !== undefined && !this.stdout.writableEnded) {
				this.stdout.write(chunk)
			}

			if (this.pending.length > 0) {
				this.schedule()
			} else {
				this.drained?.()
			}
		})
	}

	writeEvent(event: object): void {
		this.writeLine(JSON.stringify(event))
	}

	kill(): void {
		this.kills++
		setImmediate(() => {
			this.exit(this.killExit)
		})
	}

	// Exits once what it wrote went out; the listeners hear of it once main read that, as with close.
	exit(code: number | null): void {
		if (this.exited !== undefined) {
			return
		}

		this.exited = code

		const finish = (): void => {
			this.drained = null
			this.stdout.end()
			this.stderr.end()

			let open = 2
			const closed = (): void => {
				open--

				if (open === 0) {
					for (const listener of this.exitListeners) {
						listener(code)
					}
				}
			}

			this.stdout.once("end", closed)
			this.stderr.once("end", closed)
			// Nothing reads a stream main never took up; it ends all the same.
			this.stdout.resume()
			this.stderr.resume()
		}

		if (this.pending.length > 0 || this.flushing) {
			this.drained = finish
		} else {
			finish()
		}
	}

	fail(error: Error): void {
		for (const listener of this.errorListeners) {
			listener(error)
		}
	}

	onExit(listener: (code: number | null) => void): void {
		this.exitListeners.push(listener)
	}

	onError(listener: (error: Error) => void): void {
		this.errorListeners.push(listener)
	}
}

// Lets stream events and promise chains run (PassThrough delivers data on the next tick).
export async function settle(rounds = 5): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await new Promise<void>(resolve => {
			setImmediate(resolve)
		})
	}
}
