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
	// Raw request lines, as written; network and maxConcurrentFiles lines are only in `network` and `maxConcurrentFiles`.
	readonly rawLines: string[] = []
	// The network requests, which the helper's reader answers itself, never behind a request in hand: answered {}
	// unless `networkAnswer` says otherwise (an older helper's unknownMessage, say), and kept out of `requests`.
	readonly network: FakeRequest[] = []
	networkAnswer: FakeAnswer | null = null
	// The maxConcurrentFiles requests, answered by the reader like `network`.
	readonly maxConcurrentFiles: FakeRequest[] = []
	maxConcurrentFilesAnswer: FakeAnswer | null = null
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
		const request = JSON.parse(line) as FakeRequest

		if (request.t === "network" || request.t === "maxConcurrentFiles") {
			const network = request.t === "network"

			;(network ? this.network : this.maxConcurrentFiles).push(request)

			if (this.exited === undefined && this.kills === 0) {
				this.answer(request, (network ? this.networkAnswer : this.maxConcurrentFilesAnswer) ?? { value: {} })
			}

			return
		}

		this.rawLines.push(line)
		this.requests.push(request)

		// A killed process answers nothing more, though its exit is reported later.
		if (this.exited !== undefined || this.kills > 0) {
			return
		}

		this.answer(request, this.responder(request, this))
	}

	private answer(request: FakeRequest, answer: FakeAnswer): void {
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

// The helper's message for an unregister or abandon a file open in another program stopped, verbatim (filen-cloud-files'
// helper/unregister, Unguarded::message, after the "preparing the root failed: " its callers put first).
export function openInAnotherProgram(path: string): string {
	return `preparing the root failed: ${path} is open in another program; nothing was unregistered, and it may be tried again once that program closed it`
}

// One root of HeldHelperModel's index: `held` as unregister's hold left it, `sealed` while a session is sealed for it.
export interface ModelRoot {
	held: boolean
	sealed: boolean
}

// The helper's index and phase as supervisor.rs keeps them, as far as main can see them, for tests of held mode: the index
// outlives a process (a restarted helper reads it again), the phase does not. A register of another user while a root is
// held, or while another root is registered or served, is refused alreadyRegistered; a register of a root with a sealed
// session resumes it. An unregister with `hold` holds the root first; a root whose user is in `unfetchable` (changed
// files not all on disk, nothing can fetch them) answers unsyncedChanges and stays, served held when held; one whose
// root holds `openElsewhere` open answers os with the helper's message. Only a setAuth of the root's user lifts a hold
// (unless `signInFails`, offline); clearAuth stops serving and leaves it held. abandon refuses a root that is not held
// (notHeld) and saves `incomplete` copies. `old` is a helper that predates hold: an unregister with hold is invalidMessage,
// abandon unknownMessage. Every phase change writes a status event before the reply, as the helper does.
export class HeldHelperModel {
	readonly roots = new Map<string, ModelRoot>()
	phase: { userId: string; serving: boolean } | null = null
	readonly unfetchable = new Set<string>()
	openElsewhere: string | null = null
	signInFails = false
	old = false
	// How many changed files an abandon saves incomplete, how many clean ones not on disk the OS removes, and how many
	// clean downloaded ones a deleteHydrated deletes; `changedWhileSaving`: a file is written to while an abandon saves
	// it, which it answers as unregister/mod.rs does (unsyncedChanges, the root still held).
	incomplete = 1
	dropped = 0
	hydrated = 0
	changedWhileSaving = false

	private phaseName(): string {
		if (this.phase === null) {
			return "idle"
		}

		if (this.roots.get(this.phase.userId)?.held === true) {
			return "held"
		}

		return this.phase.serving ? "serving" : "registered"
	}

	private status(proc: FakeHelperProcess): void {
		proc.writeEvent({
			t: "status",
			state: this.phaseName(),
			userId: this.phase?.userId ?? null,
			root: this.phase === null ? null : "C:\\Users\\u\\Filen",
			watching: this.phase?.serving ?? false
		})
	}

	// A helper process started over this index: a held root with a sealed session is served held by itself.
	start(proc: FakeHelperProcess): void {
		this.phase = null

		for (const [userId, root] of this.roots) {
			if (root.held && root.sealed) {
				this.phase = { userId, serving: true }
				this.status(proc)

				return
			}
		}
	}

	private report(abandon: boolean, incomplete: number, deleteHydrated: boolean): object {
		return {
			unregistered: true,
			deletedHydrated: deleteHydrated ? this.hydrated : 0,
			kept: abandon
				? Array.from({ length: incomplete }, (_, index) => ({ path: `f${index}.txt.incomplete`, reason: "incomplete" }))
				: [],
			keptCount: abandon ? incomplete : 0,
			keptIn: abandon && incomplete > 0 ? "C:\\Users\\u\\Filen (not synced 2026-11-27)" : null,
			rootRemoved: !(abandon && incomplete > 0),
			keyDeleted: true,
			dataDeleted: true,
			...(abandon && incomplete > 0 ? { keptId: "00000000000000ab" } : {})
		}
	}

	private gone(userId: string, proc: FakeHelperProcess): void {
		this.roots.delete(userId)

		if (this.phase?.userId === userId) {
			this.phase = null
			this.status(proc)
		}
	}

	readonly responder: Responder = (request, proc) => {
		const userId = typeof request["userId"] === "string" ? request["userId"] : ""
		const root = this.roots.get(userId)

		switch (request.t) {
			case "register": {
				if ([...this.roots].some(([user, entry]) => entry.held && user !== userId)) {
					return {
						error: {
							code: "alreadyRegistered",
							message: "another user's root is held for changes not on the drive yet; unregister it first"
						}
					}
				}

				if (this.phase !== null) {
					return this.phase.userId === userId
						? { value: { state: this.phaseName(), resumed: false } }
						: {
								error: {
									code: "alreadyRegistered",
									message: "another root, user or data directory is registered; unregister it first"
								}
							}
				}

				const entry = root ?? { held: false, sealed: false }

				this.roots.set(userId, entry)
				this.phase = { userId, serving: entry.sealed && !this.signInFails }
				this.status(proc)

				return { value: { state: this.phaseName(), resumed: this.phase.serving } }
			}
			case "setAuth": {
				if (this.phase === null) {
					return { error: { code: "notRegistered", message: "no root is registered" } }
				}

				if (this.phase.userId !== userId) {
					return { error: { code: "ownerMismatch", message: "another user's root is registered" } }
				}

				if (this.signInFails) {
					return { error: { code: "sessionRejected", message: "the cache did not sign in" } }
				}

				// A root it served already takes the session over (adopted), as setAuth does in the Serving phase.
				const adopted = this.phase.serving

				this.roots.set(userId, { held: false, sealed: true })
				this.phase.serving = true
				this.status(proc)

				return { value: { state: "serving", adopted } }
			}
			case "clearAuth":
				if (root === undefined) {
					return { value: { cleared: false } }
				}

				root.sealed = false

				if (this.phase?.userId === userId && this.phase.serving) {
					this.phase.serving = false
					this.status(proc)
				}

				return { value: { cleared: true } }
			case "unregister": {
				if (request["hold"] !== undefined && this.old) {
					return { error: { code: "invalidMessage", message: "unknown field `hold`" } }
				}

				if (root === undefined) {
					return { value: { ...(defaultValue(request) as object), unregistered: false, rootRemoved: false } }
				}

				if (request["hold"] === true && !root.held) {
					root.held = true

					if (this.phase?.userId === userId) {
						this.status(proc)
					}
				}

				// Served (with its session) to fetch what it can, as serve_to_unregister does.
				if (this.phase === null && root.sealed && !this.signInFails) {
					this.phase = { userId, serving: true }
					this.status(proc)
				}

				if (this.openElsewhere !== null) {
					return { error: { code: "os", message: openInAnotherProgram(this.openElsewhere) } }
				}

				if (this.unfetchable.has(userId)) {
					return {
						error: {
							code: "unsyncedChanges",
							message: "1 changed file(s) are not all on disk and no session can fetch them, first a.txt"
						}
					}
				}

				this.gone(userId, proc)

				return { value: this.report(false, 0, request["deleteHydrated"] === true) }
			}
			case "abandon": {
				if (this.old) {
					return { error: { code: "unknownMessage", message: "no request named abandon" } }
				}

				if (root === undefined) {
					return { error: { code: "notRegistered", message: "the index knows no root of the user's" } }
				}

				if (!root.held) {
					return { error: { code: "notHeld", message: "the root is not held; an unregister with hold holds it" } }
				}

				if (this.openElsewhere !== null) {
					return { error: { code: "os", message: openInAnotherProgram(this.openElsewhere) } }
				}

				if (this.changedWhileSaving) {
					return {
						error: {
							code: "unsyncedChanges",
							message: "1 changed file(s) are not all on disk and no session can fetch them, first a.txt"
						}
					}
				}

				const incomplete = this.unfetchable.has(userId) ? this.incomplete : 0
				const pending = this.phase?.userId === userId && this.phase.serving ? 1 : null

				this.unfetchable.delete(userId)
				this.gone(userId, proc)

				return {
					value: {
						...this.report(true, incomplete, request["deleteHydrated"] === true),
						abandoned: {
							incomplete: Array.from({ length: incomplete }, (_, index) => ({
								path: `f${index}.txt.incomplete`,
								from: `f${index}.txt`,
								size: 4096,
								onDisk: 1024,
								modified: 10
							})),
							incompleteCount: incomplete,
							manifest: incomplete > 0 ? "Incomplete files.txt" : null,
							dropped: this.dropped,
							pendingOperations: pending
						}
					}
				}
			}
			case "listRoots":
				return {
					value: {
						roots: [...this.roots].map(([user, entry]) => ({
							userId: user,
							root: "C:\\Users\\u\\Filen",
							registered: true,
							serving: this.phase?.userId === user && this.phase.serving,
							...(entry.held ? { held: true } : {})
						}))
					}
				}
			case "getState":
				return {
					value: {
						state: this.phaseName(),
						userId: this.phase?.userId ?? null,
						root: this.phase === null ? null : "C:\\Users\\u\\Filen",
						watching: this.phase?.serving ?? false,
						pendingUploads: this.phase?.serving === true ? 0 : null
					}
				}
			case "identify":
				return this.phaseName() === "held"
					? { error: { code: "notServing", message: "the root is held" } }
					: defaultResponder(request, proc)
			default:
				return defaultResponder(request, proc)
		}
	}
}
