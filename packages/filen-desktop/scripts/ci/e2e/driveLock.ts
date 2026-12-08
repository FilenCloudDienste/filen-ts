import { randomUUID } from "node:crypto"
import { closeSync, openSync, readSync, statSync } from "node:fs"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as sleep } from "node:timers/promises"
import { type } from "arktype"
import { errorMessage, fail } from "../support.ts"

// The account's "drive-write" lock, held by the harness the way another client holds it: sdk-rs's sync engine (and its
// cache's relist) waits for it, so N's first pass after a launch stays waiting for the cloud's listing while the
// harness holds it. Raw POSTs to the gateway's v3/user/lock with the harness session's API key, the shape sdk-rs sends
// (filen-types api/v3/user/lock.rs: {uuid, type, resource}; the answer's data {acquired, released, refreshed}).
// Acquire polls every 2 s for up to 120 s (the server lets a lease lapse 60 s after its last refresh, so a lock left
// behind by a quit app is gone by then); a refresh every 15 s keeps it (sdk-rs's own interval); a hard cap releases
// it 150 s after the acquire whatever the caller does, so a check that stalls never holds the account's drive for long.
// Every request is bounded; the key is never logged (the chain masks it).
// The same API takes any resource name (filen-backend userLock.ts: one key per user and resource), so the harness also
// keeps a lock of its own on the account (P11_TURN, chains/offlineListing.ts) that no client of the product knows.

export const LOCK_URL = "https://gateway.filen.io/v3/user/lock"
export const DRIVE_WRITE = "drive-write"

const REQUEST_TIMEOUT_MS = 15_000

export interface DriveLockTiming {
	pollMs: number
	acquireMs: number
	refreshMs: number
	capMs: number
}

export const DRIVE_LOCK_TIMING: DriveLockTiming = { pollMs: 2000, acquireMs: 120_000, refreshMs: 15_000, capMs: 150_000 }
// How long the server keeps a lease nobody refreshes (sdk-rs LOCK_SERVER_TTL): a client that loses the network while it
// holds drive-write cannot release it, so every other client waits that long.
export const LOCK_SERVER_TTL_MS = 60_000
// The longest batch another client's sync pass holds drive-write for before it yields (sdk-rs PASS_LOCK_MAX_HOLD).
export const PASS_LOCK_MAX_HOLD_MS = 90_000
// The one bound on waiting for another client's drive-write, for every lock-aware wait: three chained passes' holds,
// a lease a lost network left for the server's TTL, and a margin. The lock has no queue, so a wait is a chain of
// holds bounded by time, not by a number of holders.
export const HEAVY_WAIT_MS = 3 * PASS_LOCK_MAX_HOLD_MS + LOCK_SERVER_TTL_MS + 30_000

export type LockType = "acquire" | "refresh" | "release"

export interface LockAnswer {
	acquired: boolean
	refreshed: boolean
	released: boolean
}

// One lock request: the server's answer, or a failure naming what went wrong (never the key).
export type LockPost = (body: { uuid: string; type: LockType; resource: string }) => Promise<LockAnswer>

// The API's envelope: {status, message, code, data}; data is the lock's answer when status is true.
const envelopeSchema = type({
	status: "boolean",
	"message?": "string",
	"code?": "string",
	"data?": { acquired: "boolean", refreshed: "boolean", released: "boolean" }
})

export function lockAnswerOf(httpStatus: number, json: unknown): LockAnswer {
	const answer = envelopeSchema(json)

	if (answer instanceof type.errors) {
		fail(`v3/user/lock answered HTTP ${String(httpStatus)} without its JSON`)
	}

	if (!answer.status || answer.data === undefined) {
		fail(`v3/user/lock answered HTTP ${String(httpStatus)}: ${answer.code ?? "no code"} (${answer.message ?? "no message"})`)
	}

	return answer.data
}

export function lockPost(apiKey: string): LockPost {
	return async body => {
		let response: Response

		try {
			response = await fetch(LOCK_URL, {
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			})
		} catch (error) {
			fail(`v3/user/lock (${body.type}) did not answer: ${errorMessage(error)}`)
		}

		return lockAnswerOf(response.status, await response.json().catch(() => null))
	}
}

export interface DriveLock {
	readonly uuid: string
	// Since the acquire, until the release (or now while held).
	heldMs(): number
	// Whether the cap released it before release() was called.
	capped(): boolean
	// Refreshes the server refused or that failed, as "<what> after <s>".
	refreshFailures(): readonly string[]
	// Idempotent; resolves with what happened (never throws).
	release(): Promise<string>
}

export async function acquireDriveLock(
	post: LockPost,
	timing: DriveLockTiming = DRIVE_LOCK_TIMING,
	resource: string = DRIVE_WRITE
): Promise<DriveLock> {
	const uuid = randomUUID()
	const body = (lockType: LockType) => ({ uuid, type: lockType, resource })
	const deadline = Date.now() + timing.acquireMs
	let lastRefusal = "refused"

	for (;;) {
		const answer = await post(body("acquire")).catch((error: unknown) => {
			lastRefusal = errorMessage(error)

			return null
		})

		if (answer?.acquired === true) {
			break
		}

		if (answer !== null) {
			lastRefusal = "held by another client"
		}

		if (Date.now() + timing.pollMs > deadline) {
			fail(`${resource} not acquired within ${String(timing.acquireMs / 1000)} s (last: ${lastRefusal})`)
		}

		await sleep(timing.pollMs)
	}

	const acquiredAt = Date.now()
	let releasedAt: number | null = null
	let byCap = false
	let releasing: Promise<string> | null = null
	const failures: string[] = []
	const since = () => `${((Date.now() - acquiredAt) / 1000).toFixed(1)} s`

	const refresher = setInterval(() => {
		void post(body("refresh"))
			.then(answer => {
				if (!answer.refreshed) {
					failures.push(`refused after ${since()}`)
				}
			})
			.catch((error: unknown) => {
				failures.push(`${errorMessage(error)} after ${since()}`)
			})
	}, timing.refreshMs)

	refresher.unref()

	const release = (): Promise<string> => {
		releasing ??= (async () => {
			clearInterval(refresher)
			clearTimeout(cap)
			releasedAt = Date.now()

			const held = `${((releasedAt - acquiredAt) / 1000).toFixed(1)} s`

			try {
				const answer = await post(body("release"))

				return answer.released ? `released after ${held}` : `release refused after ${held} (the lease had lapsed)`
			} catch (error) {
				return `release failed after ${held} (${errorMessage(error)}; the server lets it lapse within 60 s)`
			}
		})()

		return releasing
	}

	const cap = setTimeout(() => {
		byCap = true
		void release()
	}, timing.capMs)

	cap.unref()

	return {
		uuid,
		heldMs: () => (releasedAt ?? Date.now()) - acquiredAt,
		capped: () => byCap,
		refreshFailures: () => failures,
		release
	}
}

// Who holds drive-write now, for a timeout on a client that logs no lock lines (3.x): one acquire, released at once
// when it got it. Never throws.
export async function driveWriteProbe(post: LockPost): Promise<string> {
	const uuid = randomUUID()

	try {
		const answer = await post({ uuid, type: "acquire", resource: DRIVE_WRITE })

		if (!answer.acquired) {
			return "drive-write held by another client"
		}

		await post({ uuid, type: "release", resource: DRIVE_WRITE }).catch(() => undefined)

		return "drive-write free (taken by the probe and released at once)"
	} catch (error) {
		return `drive-write not probed: ${errorMessage(error)}`
	}
}

// What N's native host logged about drive-write (its lines in the chain's app output, or in main.log). Each line
// carries the host's own UTC timestamp, from the same clock as the harness's. A wait's polls go over the socket once
// sdk-rs has one for lock requests, which logs no request, so a grant is read from the acquire_lock span's close alone:
// one that waited on the network (an idle time in ms or s; a close in µs answered before any poll) and that no failure
// marks (the lock request that failed just before it, the release an acquire whose answer was lost sends just before
// it, the caller's failure right after it), nor a shutdown cancelled (after the host began shutting down). The watchdog
// reports an acquire still waiting, and a pair's pass backoff names its wait.
const NATIVE_TIME = String.raw`native: (\d{4}-\d\d-\d\dT[\d:.]+Z)\s+`
// An acquire of drive-write returning, with its span's busy and idle times.
const ACQUIRE_TIMES = new RegExp(
	String.raw`${NATIVE_TIME}INFO acquire_lock\{resource="drive-write"\}: \S+ close time\.busy=([\d.]+)(µs|ns|ms|s) time\.idle=([\d.]+)(µs|ns|ms|s)\b`
)
const UNIT_MS: Readonly<Record<string, number>> = { ns: 1e-6, µs: 1e-3, ms: 1, s: 1000 }
// A lock request's span: its id, and whether this line is its close or its failure.
const LOCK_REQUEST = new RegExp(
	String.raw`${NATIVE_TIME}(?:INFO|WARN) (?:\S+:)?http_request\{endpoint=v3/user/lock request_id=(\d+)\}: \S+ (close |request failed)(?: elapsed_ms=(\d+))?`
)
const ACQUIRE_RUNNING = new RegExp(String.raw`${NATIVE_TIME}WARN \S+: operation still running .*op_name="acquire_lock" .*elapsed_ms=(\d+)`)
const RELEASE_FAILED = new RegExp(String.raw`${NATIVE_TIME}WARN \S+: Failed to release lock drive-write`)
// A release attempt that failed in transport and is sent again (sdk-rs sync/lock release_loop); every other release
// line after a failed attempt ends the loop without an answer: given up for the lease's TTL, or failed otherwise.
const RELEASE_RETRYING = "Failed to release lock drive-write, retrying in "
const RELEASE_STOPPED = new RegExp(
	String.raw`${NATIVE_TIME}WARN \S+: (?:Failed to release lock drive-write(?!, retrying in )|Release of lock drive-write unanswered)`
)
// A pass that failed, as the pair's watch backs off before the next one: the pair's id (the desktop pair id) and the wait.
const PASS_BACKOFF = new RegExp(
	String.raw`${NATIVE_TIME}WARN \S+: sync pair (\S+): \d+ consecutive failure\(s\); waiting (\d+)s before the next pass`
)
// How close to an acquire's close a failed poll before it or its caller's failure after it lands.
const FAILURE_WINDOW_MS = 50
// main.log's own timestamp on each line it writes (fileLog.ts formatLogLine).
const MAIN_TIME = String.raw`^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] `
// The native host opened the engine and started every pair's watch (supervisor.ts).
const HOST_READY = new RegExp(String.raw`${MAIN_TIME}INFO native: ready \(`)
// An error N logged: main's, sdk-rs's, or a pair's pass that failed or had actions fail.
const MAIN_ERROR = new RegExp(String.raw`${MAIN_TIME}ERROR (.*)`)
const NATIVE_ERROR = new RegExp(
	String.raw`${NATIVE_TIME}(ERROR .*|WARN \S+: sync pair \S+ failed: .*|WARN \S+: sync pair \S+: \d+ action error.*)`
)
// How long after it started an acquire of drive-write still running is in the log at the latest: sdk-rs's watchdog
// reports an operation running 30 s, scanning every 15 s (obs WATCHDOG_WARN_AFTER, WATCHDOG_CHECK_INTERVAL), and a margin.
export const ACQUIRE_REPORTED_MS = 30_000 + 15_000 + 5000
// How much of an error line a failure quotes.
const ERROR_CHARS = 300

function matches(output: string, pattern: RegExp): RegExpExecArray[] {
	return output.split("\n").flatMap(line => {
		const match = pattern.exec(line)

		return match === null ? [] : [match]
	})
}

// Every lock request that answered, as the time of its close. A request that failed logs the failure inside its span
// just before the span closes; request ids restart with each launch, so the failure is matched by id and time.
function answeredLockRequests(output: string): number[] {
	const requests = matches(output, LOCK_REQUEST).map(match => ({
		at: Date.parse(match[1] ?? ""),
		id: match[2],
		failure: match[3] !== "close "
	}))
	const failures = requests.filter(request => request.failure)

	return requests
		.filter(
			request =>
				!request.failure &&
				!failures.some(failure => failure.id === request.id && request.at >= failure.at && request.at - failure.at <= 1000)
		)
		.map(request => request.at)
}

// A lock request that failed, the release an acquire's failure sends, and what the acquire's caller logs on failure.
const LOCK_REQUEST_FAILED = new RegExp(
	String.raw`${NATIVE_TIME}WARN (?:\S+:)?http_request\{endpoint=v3/user/lock request_id=\d+\}: \S+ request failed`
)
const RELEASE_UNSEEN = "Releasing lock drive-write in case a poll whose answer was lost got it"
const ACQUIRE_FAILED = new RegExp(String.raw`${NATIVE_TIME}WARN .*(?:lock acquisition failed|v3/user/lock)`)
// The host's first and last lines of a launch (main's, untimed): an acquire closing in between is cancelled.
const HOST_STARTING = "native: starting"
const HOST_SHUTTING_DOWN = "native: shutting down"

// What N's log says of drive-write so far, parsed line by line as the log grows: a wait polls it every few hundred ms
// while a bulk pass makes the output large, so nothing is read or split twice.
export class LockParser {
	// An acquire's close that counts as a grant unless a failure next to it marks it.
	private readonly candidates: { at: number; rejected: boolean }[] = []
	private readonly failedPolls: number[] = []
	// Every acquire's close with how long it ran (busy and idle), and every watchdog report of one still running.
	private readonly closes: { at: number; ms: number }[] = []
	private readonly running: { at: number; ms: number; stamp: string }[] = []
	private readonly ready: number[] = []
	private readonly errors: { at: number; text: string }[] = []
	private previous = ""
	private stopping = false
	private pending: { at: number; rejected: boolean } | null = null
	private partial = ""

	// Appends output; a line is read once it is complete.
	push(chunk: string): void {
		const lines = (this.partial + chunk).split("\n")

		this.partial = lines.pop() ?? ""

		for (const line of lines) {
			this.line(line)
		}
	}

	// The output is complete: its last line, unterminated, counts too.
	end(): void {
		if (this.partial !== "") {
			this.line(this.partial)
			this.partial = ""
		}
	}

	private line(line: string): void {
		if (this.pending !== null) {
			const next = ACQUIRE_FAILED.exec(line)

			if (next !== null && Date.parse(next[1] ?? "") - this.pending.at <= FAILURE_WINDOW_MS) {
				this.pending.rejected = true
			}

			this.pending = null
		}

		if (line.includes(HOST_STARTING)) {
			this.stopping = false
		} else if (line.includes(HOST_SHUTTING_DOWN)) {
			this.stopping = true
		}

		const failed = LOCK_REQUEST_FAILED.exec(line)

		if (failed !== null) {
			this.failedPolls.push(Date.parse(failed[1] ?? ""))
		}

		const times = ACQUIRE_TIMES.exec(line)

		if (times !== null) {
			const at = Date.parse(times[1] ?? "")

			this.closes.push({
				at,
				ms: Number(times[2]) * (UNIT_MS[times[3] ?? ""] ?? 0) + Number(times[4]) * (UNIT_MS[times[5] ?? ""] ?? 0)
			})

			// One that waited on the network (idle in ms or s), not one cancelled by a shutdown.
			if (!this.stopping && (times[5] === "ms" || times[5] === "s")) {
				const candidate = { at, rejected: this.previous.includes(RELEASE_UNSEEN) }

				this.candidates.push(candidate)
				this.pending = candidate
			}
		}

		const report = ACQUIRE_RUNNING.exec(line)

		if (report !== null) {
			this.running.push({ at: Date.parse(report[1] ?? ""), ms: Number(report[2]), stamp: report[1] ?? "" })
		}

		const ready = HOST_READY.exec(line)

		if (ready !== null) {
			this.ready.push(Date.parse(ready[1] ?? ""))
		}

		const error = NATIVE_ERROR.exec(line) ?? MAIN_ERROR.exec(line)

		if (error !== null) {
			this.errors.push({ at: Date.parse(error[1] ?? ""), text: (error[2] ?? "").slice(0, ERROR_CHARS) })
		}

		this.previous = line
	}

	// When N got drive-write, in the order logged (epoch ms).
	grants(): number[] {
		return this.candidates
			.filter(
				candidate =>
					!candidate.rejected && !this.failedPolls.some(at => at <= candidate.at && candidate.at - at <= FAILURE_WINDOW_MS)
			)
			.map(candidate => candidate.at)
	}

	// Whether the last acquire the watchdog reported still running has not returned: no acquire closed after the report
	// that took at least as long as the report says it had run. A wait's polls can go over the socket, which logs no lock
	// request, so this reads the acquire's own span, not the grants.
	waiting(): boolean {
		const last = this.running.at(-1)

		return last !== undefined && !this.closes.some(close => close.at >= last.at && close.ms >= last.ms)
	}

	// When N's native host was ready (main.log), in the order logged.
	readies(): number[] {
		return [...this.ready]
	}

	// The first error N logged at or after `since`, or null.
	errorSince(since: number): string | null {
		return this.errors.find(error => error.at >= since)?.text ?? null
	}

	// Whether N asked for drive-write at or after `since` and had to wait (the watchdog reported an acquire running).
	waitedSince(since: number): boolean {
		return this.running.some(report => report.at >= since)
	}

	// Why N has no drive-write yet: its acquire still running after its last grant, or nothing.
	note(): string {
		const lastGrant = Math.max(0, ...this.grants())
		const last = this.running.filter(report => report.at > lastGrant).at(-1)

		return last === undefined
			? "N's log shows no acquire of drive-write still running"
			: `N still waiting for drive-write (acquire_lock running ${String(Math.round(last.ms / 1000))} s at ${last.stamp}): another client holds it`
	}
}

function parsed(output: string): LockParser {
	const parser = new LockParser()

	parser.push(output)
	parser.end()

	return parser
}

// N's lock lines, read incrementally from where they stood.
export interface LockLog {
	read(): LockParser
}

// The chain's app output from `mark` on: only the bytes appended since the last read are decoded and parsed.
export function fileLockLog(file: string, mark: number): LockLog {
	const parser = new LockParser()
	const decoder = new StringDecoder("utf8")
	let offset = mark

	return {
		read() {
			const size = outputMark(file)

			if (size > offset) {
				const fd = openSync(file, "r")

				try {
					const buffer = Buffer.alloc(size - offset)
					const read = readSync(fd, buffer, 0, buffer.length, offset)

					offset += read
					parser.push(decoder.write(buffer.subarray(0, read)))
				} finally {
					closeSync(fd)
				}
			}

			return parser
		}
	}
}

// Output `text` gives whole each time (main.log since a mark): only what grew since the last read is parsed; output
// that shrank (a rotation) is parsed again from its start.
export function textLockLog(text: () => string): LockLog {
	let parser = new LockParser()
	let consumed = 0

	return {
		read() {
			const now = text()

			if (now.length < consumed) {
				parser = new LockParser()
				consumed = 0
			}

			parser.push(now.slice(consumed))
			consumed = now.length

			return parser
		}
	}
}

// When N got drive-write, in the order logged (epoch ms).
export function driveWriteGrants(output: string): number[] {
	return parsed(output).grants()
}

// Why N has no drive-write yet: its acquire still running after its last grant (the watchdog's report), or nothing.
export function lockWaitNote(output: string): string {
	return parsed(output).note()
}

// Whether the last acquire of drive-write the watchdog reported still running has not returned (LockParser.waiting).
export function driveWriteWaiting(output: string): boolean {
	return parsed(output).waiting()
}

// A wait timed from N's drive-write after `since` (a lift, an edit). The lock has no queue, so N's grant can follow a
// chain of other clients' holds (each a batch of up to 90 s, sdk-rs PASS_LOCK_MAX_HOLD), and a pass that does not carry
// the work can take it first: the window is `windowMs` from N's latest grant within `capMs` of `since` (each later grant
// opens it again), `untilGrantMs` from `since` before any, and never closes before `minMs` from `since`. An acquire still
// running keeps it open to `capMs` from `since`.
export interface GrantTiming {
	since: number
	untilGrantMs: number
	windowMs: number
	capMs: number
	minMs?: number
}

export interface GrantWindow {
	// When the window closes (epoch ms), N's latest grant it counts, and whether an acquire was still running.
	end: number
	grant: number | null
	waiting: boolean
}

export function grantWindow(output: string | LockParser, timing: GrantTiming): GrantWindow {
	const { since, untilGrantMs, windowMs, capMs, minMs = 0 } = timing
	const log = typeof output === "string" ? parsed(output) : output
	const grant = log.grants().findLast(at => at >= since && at <= since + capMs) ?? null
	const waiting = log.waiting()
	const end = Math.max(since + minMs, grant === null ? since + untilGrantMs : grant + windowMs, waiting ? since + capMs : 0)

	return { end, grant, waiting }
}

// An edit N syncs (a local file to upload, a cloud file to download), or anything a pass of N's must do after `since`:
// the pass that carries it takes drive-write first, so `windowMs` from N's latest grant within HEAVY_WAIT_MS of
// `since`, up to HEAVY_WAIT_MS before any.
export function editTiming(since: number, windowMs: number): GrantTiming {
	return { since, untilGrantMs: HEAVY_WAIT_MS, windowMs, capMs: HEAVY_WAIT_MS }
}

// A plan read until it is the one wanted: `timeoutMs` from the first read, or from N's latest grant after it (the
// cache lists the cloud only once N holds drive-write), never less than `timeoutMs`, up to HEAVY_WAIT_MS.
export function planTiming(since: number, timeoutMs: number): GrantTiming {
	return { since, untilGrantMs: timeoutMs, windowMs: timeoutMs, capMs: HEAVY_WAIT_MS, minMs: timeoutMs }
}

// How much of a pass backoff of pair `pairId` logged before `at` was still to run then (ms, 0 when none), at most `capMs`.
export function residualBackoff(output: string, pairId: string, at: number, capMs: number): number {
	const ends = matches(output, PASS_BACKOFF)
		.filter(match => match[2] === pairId)
		.map(match => ({ logged: Date.parse(match[1] ?? ""), ends: Date.parse(match[1] ?? "") + Number(match[3]) * 1000 }))
		.filter(backoff => backoff.logged <= at)
		.map(backoff => backoff.ends)

	return Math.min(capMs, Math.max(0, ...ends.map(end => end - at)))
}

// When the first pass of pair `pairId` that failed within [from, to] was logged (epoch ms), or null.
export function passFailedAt(output: string, pairId: string, from: number, to: number): number | null {
	return (
		matches(output, PASS_BACKOFF)
			.filter(match => match[2] === pairId)
			.map(match => Date.parse(match[1] ?? ""))
			.find(at => at >= from && at <= to) ?? null
	)
}

// How much earlier than its last confirmation plus the TTL the server may let a lease lapse (the two clocks, the
// request's own time on the wire).
export const LEASE_MARGIN_MS = 5000

export interface OrphanedLease {
	// When N's release failed, and when the server last confirmed the lease (N's last lock request that answered).
	failedAt: number
	confirmedAt: number
	// Before this, only a release N sent again can have freed the lease: the server keeps it until then.
	lapsesAt: number
}

// A drive-write lease N's release could not free because N was cut off at `blockedAt` (sdk-rs sends it again until
// the server answers, but no answer can come while N is cut off), still alive at `lifted` with `minRoomMs` left for N's
// next acquire before it lapses; null otherwise.
// Only a release whose request was sent after the block counts: one sent before it may have reached the server, whose
// answer alone was lost.
export function orphanedLease(output: string, blockedAt: number, lifted: number, minRoomMs: number): OrphanedLease | null {
	const failures = matches(output, LOCK_REQUEST)
		.filter(match => match[3] === "request failed")
		.map(match => ({ at: Date.parse(match[1] ?? ""), sentAt: Date.parse(match[1] ?? "") - Number(match[4] ?? Number.NaN) }))
	const failedAt = Math.max(
		0,
		...matches(output, RELEASE_FAILED)
			.map(match => Date.parse(match[1] ?? ""))
			.filter(at => at >= blockedAt && at <= lifted)
			// The release's own request failed just before it was reported, sent after the block went in.
			.filter(at => failures.some(failure => failure.at <= at && at - failure.at <= 50 && failure.sentAt >= blockedAt))
	)
	const confirmedAt = Math.max(0, ...answeredLockRequests(output).filter(at => at <= failedAt))
	const lapsesAt = confirmedAt + LOCK_SERVER_TTL_MS - LEASE_MARGIN_MS

	return failedAt === 0 || confirmedAt === 0 || lapsesAt - lifted < minRoomMs ? null : { failedAt, confirmedAt, lapsesAt }
}

// Why N's drive-write release that failed at `failedAt` was never answered, or null: the attempt that failed then is not
// one sdk-rs sends again, or a later one stopped the retries (the lease's TTL reached, an attempt unanswered within it,
// a failure other than transport). A retry that was answered logs nothing at INFO, so null is the release sent again.
export function releaseStopped(output: string, failedAt: number): string | null {
	const lines = output.split("\n")
	const failed = lines.find(line => {
		const match = RELEASE_FAILED.exec(line)

		return match !== null && Date.parse(match[1] ?? "") === failedAt
	})

	if (failed !== undefined && !failed.includes(RELEASE_RETRYING)) {
		return failed.trim()
	}

	return (
		lines
			.filter(line => {
				const match = RELEASE_STOPPED.exec(line)

				return match !== null && Date.parse(match[1] ?? "") >= failedAt
			})[0]
			?.trim() ?? null
	)
}

// The chain's app output file is appended by every launch: where it ends now, and what was appended since.
export function outputMark(file: string): number {
	return statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

export function outputSince(file: string, mark: number): string {
	const size = outputMark(file)

	if (size <= mark) {
		return ""
	}

	const fd = openSync(file, "r")

	try {
		const buffer = Buffer.alloc(size - mark)
		const read = readSync(fd, buffer, 0, buffer.length, mark)

		return buffer.subarray(0, read).toString("utf8")
	} finally {
		closeSync(fd)
	}
}

// A write the page starts itself (an in-app move, say) runs in its own wasm SDK, which waits for drive-write without a
// bound and logs nothing while it waits. Its activity toast is what shows it: untyped while running, then "success" or
// "error" (sonner's data-type).
export interface PageToast {
	type: string | null
	text: string
}

// How long the page has to show the write's toast at all.
export const PAGE_WRITE_START_MS = 90_000

// What the page showed of the write so far.
export type PageWriteState = { seen: "nothing" } | { seen: "running" | "succeeded"; text: string }

// `error`: the error the page showed, null when it showed none.
export type PageWriteWait = { state: PageWriteState } | { failure: string; error: string | null }

// One poll of a page write of `name` that has not landed yet, `elapsedMs` after it was started. Waits while the toast
// runs (up to HEAVY_WAIT_MS); fails at once on an error toast or when a running toast went away without a result.
export function pageWriteWait(toasts: readonly PageToast[], name: string, elapsedMs: number, state: PageWriteState): PageWriteWait {
	const seconds = `${String(Math.round(elapsedMs / 1000))} s`
	const own = toasts.filter(toast => toast.text.includes(name))
	const error = own.find(toast => toast.type === "error")

	if (error !== undefined) {
		return { failure: `the page reported "${error.text}" ${seconds} after the start`, error: error.text }
	}

	const running = own.find(toast => toast.type === null)
	const succeeded = own.find(toast => toast.type === "success")
	const next: PageWriteState =
		running !== undefined
			? { seen: "running", text: running.text }
			: succeeded !== undefined
				? { seen: "succeeded", text: succeeded.text }
				: state

	if (running === undefined && succeeded === undefined && state.seen === "running") {
		return { failure: `"${state.text}" went away without a result ${seconds} after the start, and the write did not land`, error: null }
	}

	if (elapsedMs < (next.seen === "nothing" ? PAGE_WRITE_START_MS : HEAVY_WAIT_MS)) {
		return { state: next }
	}

	return {
		error: null,
		failure:
			next.seen === "nothing"
				? `no toast for ${name} within ${seconds}`
				: next.seen === "running"
					? `still pending after ${seconds} ("${next.text}"), longer than the drive lock is held for`
					: `"${next.text}", but the write had not landed ${seconds} after the start`
	}
}
