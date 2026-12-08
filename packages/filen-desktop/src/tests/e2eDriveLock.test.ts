import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
	acquireDriveLock,
	DRIVE_LOCK_TIMING,
	DRIVE_WRITE,
	driveWriteGrants,
	driveWriteWaiting,
	editTiming,
	grantWindow,
	HEAVY_WAIT_MS,
	type LockAnswer,
	lockAnswerOf,
	type LockPost,
	LOCK_SERVER_TTL_MS,
	type LockType,
	LEASE_MARGIN_MS,
	lockWaitNote,
	orphanedLease,
	outputMark,
	PAGE_WRITE_START_MS,
	type PageToast,
	type PageWriteState,
	pageWriteWait,
	outputSince,
	passFailedAt,
	releaseStopped,
	residualBackoff,
	textLockLog
} from "../../scripts/ci/e2e/driveLock.ts"
import { hostWindow } from "../../scripts/ci/e2e/awaitCloud.ts"
import {
	allOffline,
	allWaiting,
	backOnline,
	CONVERGE_AFTER_GRANT_MS,
	CONVERGE_MS,
	convergeTiming,
	converged,
	grantNote,
	offlineFailure,
	P11_TURN,
	P11_TURN_TIMING
} from "../../scripts/ci/e2e/chains/offlineListing.ts"
import { stallNote } from "../../scripts/ci/e2e/chains/offlineCheck.ts"
import type { Sample } from "../../scripts/ci/e2e/offlineBlock.ts"

const FAST = { pollMs: 1, acquireMs: 200, refreshMs: 5, capMs: 10_000 }

function answer(overrides: Partial<LockAnswer> = {}): LockAnswer {
	return { acquired: false, refreshed: false, released: false, ...overrides }
}

// A scripted server: `acquireAfter` refusals before the acquire succeeds; every request recorded.
function server(acquireAfter = 0): { post: LockPost; sent: { uuid: string; type: LockType; resource: string }[] } {
	const sent: { uuid: string; type: LockType; resource: string }[] = []
	let refusals = acquireAfter

	const post: LockPost = body => {
		sent.push(body)

		if (body.type === "acquire") {
			return Promise.resolve(answer({ acquired: refusals-- <= 0 }))
		}

		return Promise.resolve(answer(body.type === "refresh" ? { refreshed: true } : { released: true }))
	}

	return { post, sent }
}

describe("e2e drive-write lock", () => {
	it("reads the API's envelope", () => {
		expect(lockAnswerOf(200, { status: true, message: "ok", code: "ok", data: answer({ acquired: true }) })).toEqual(
			answer({ acquired: true })
		)
		expect(() => lockAnswerOf(401, { status: false, message: "Invalid API key.", code: "api_key_not_found" })).toThrow(
			"v3/user/lock answered HTTP 401: api_key_not_found (Invalid API key.)"
		)
		expect(() => lockAnswerOf(502, null)).toThrow("v3/user/lock answered HTTP 502 without its JSON")
	})

	it("polls the acquire, refreshes the lease and releases it once", async () => {
		const { post, sent } = server(2)
		const lock = await acquireDriveLock(post, FAST)

		await new Promise(resolve => setTimeout(resolve, 30))

		const first = await lock.release()

		expect(await lock.release()).toBe(first)
		expect(first).toMatch(/^released after \d+\.\d s$/)
		expect(lock.capped()).toBe(false)
		expect(lock.refreshFailures()).toEqual([])
		expect(sent.slice(0, 3).map(body => body.type)).toEqual(["acquire", "acquire", "acquire"])
		expect(sent.some(body => body.type === "refresh")).toBe(true)
		expect(sent.filter(body => body.type === "release")).toHaveLength(1)
		expect(new Set(sent.map(body => `${body.uuid} ${body.resource}`))).toEqual(new Set([`${lock.uuid} ${DRIVE_WRITE}`]))

		// Nothing is sent once released.
		const count = sent.length

		await new Promise(resolve => setTimeout(resolve, 20))
		expect(sent).toHaveLength(count)
	})

	it("gives up on a lock another client keeps, naming the last answer", async () => {
		const { post } = server(Number.POSITIVE_INFINITY)

		await expect(acquireDriveLock(post, { ...FAST, acquireMs: 20 })).rejects.toThrow(
			"drive-write not acquired within 0.02 s (last: held by another client)"
		)
	})

	it("keeps polling through failed requests", async () => {
		let calls = 0
		const post: LockPost = body => {
			calls++

			if (body.type === "acquire" && calls < 3) {
				return Promise.reject(new Error("v3/user/lock (acquire) did not answer: fetch failed"))
			}

			return Promise.resolve(answer({ acquired: true, released: true }))
		}
		const lock = await acquireDriveLock(post, FAST)

		expect(calls).toBe(3)
		expect(await lock.release()).toMatch(/^released after/)
	})

	it("takes any resource, naming it", async () => {
		const { post, sent } = server()
		const lock = await acquireDriveLock(post, FAST, P11_TURN)

		await lock.release()
		expect(new Set(sent.map(body => body.resource))).toEqual(new Set([P11_TURN]))
		await expect(acquireDriveLock(server(Number.POSITIVE_INFINITY).post, { ...FAST, acquireMs: 20 }, P11_TURN)).rejects.toThrow(
			`${P11_TURN} not acquired within 0.02 s (last: held by another client)`
		)
	})

	it("keeps the P11 turn past P11's longest path and within the server's limits", () => {
		expect(P11_TURN).not.toBe(DRIVE_WRITE)
		// filen-backend userLock.ts: resource 1-128 characters; a lease lapses 60 s after its last refresh.
		expect(P11_TURN.length).toBeLessThanOrEqual(128)
		expect(P11_TURN_TIMING.refreshMs).toBeLessThan(60_000)
		// P11's three sub-steps with their relaunches, and the drive-write cap, fit in the turn's cap.
		expect(P11_TURN_TIMING.capMs).toBeGreaterThan(10 * 60 * 1000)
		expect(P11_TURN_TIMING.acquireMs).toBeGreaterThan(P11_TURN_TIMING.capMs)
	})

	it("releases at the cap and records refused refreshes", async () => {
		const sent: LockType[] = []
		const post: LockPost = body => {
			sent.push(body.type)

			return Promise.resolve(answer({ acquired: true, refreshed: false, released: true }))
		}
		const lock = await acquireDriveLock(post, { ...FAST, capMs: 25 })

		await new Promise(resolve => setTimeout(resolve, 60))

		expect(lock.capped()).toBe(true)
		expect(sent.filter(type => type === "release")).toHaveLength(1)
		expect(lock.refreshFailures()[0]).toMatch(/^refused after/)
		expect(await lock.release()).toMatch(/^released after/)
		expect(sent.filter(type => type === "release")).toHaveLength(1)
	})
})

describe("P11 listing drop", () => {
	const sample = (waiting: number, offline: number, errors: number, pairs = 3): Sample => ({
		at: 0,
		phases: "",
		offline,
		waiting,
		errors,
		pairs,
		lastErrors: errors,
		rail: "Computer",
		syncAttention: false
	})

	it("holds the staging only while every pair waits for the cloud", () => {
		expect(allWaiting(sample(3, 0, 0))).toBe(true)
		expect(allWaiting(sample(2, 1, 0))).toBe(false)
		expect(allWaiting(sample(3, 0, 1))).toBe(false)
		expect(allWaiting(sample(0, 0, 0, 0))).toBe(false)
	})

	it("is back online before converged: a pair still waiting for the cloud is online", () => {
		expect(backOnline(sample(2, 0, 0))).toBe(true)
		expect(converged(sample(2, 0, 0))).toBe(false)
		expect(backOnline(sample(0, 1, 0))).toBe(false)
		expect(backOnline(sample(0, 0, 1))).toBe(false)
		expect(converged(sample(0, 0, 0))).toBe(true)
		expect(converged({ ...sample(0, 0, 0), lastErrors: 1 })).toBe(false)
	})

	it("counts no pair as offline, back online or converged in a sample without pairs", () => {
		expect(allOffline(sample(0, 3, 0))).toBe(true)
		expect(allOffline(sample(0, 2, 1))).toBe(false)
		expect(allOffline(sample(0, 0, 0, 0))).toBe(false)
		expect(backOnline(sample(0, 0, 0, 0))).toBe(false)
		expect(converged(sample(0, 0, 0, 0))).toBe(false)
	})

	it("names a pair still waiting for the cloud as the regression", () => {
		expect(offlineFailure(sample(1, 2, 0))).toBe(
			"1 of 3 pairs still waiting for the cloud: the listing's wait does not notice the lost network (the regression)"
		)
		expect(offlineFailure(sample(0, 2, 1))).toBe("1 of 3 pairs in error instead of offline")
		expect(offlineFailure(sample(0, 2, 0))).toBe("2 of 3 pairs offline")
	})
})

describe("e2e drive-write in N's log", () => {
	// Lines as the chain's app output has them (main.log prefixes its own timestamp and level: the same match).
	const grant = (at: string, idle = "98.2ms") =>
		`native: ${at}  INFO acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: close time.busy=25.0µs time.idle=${idle}`
	const attempt =
		'native: 2026-11-03T12:49:13.886735Z  WARN acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: Attempt 7/60: lock request for resource drive-write failed, retrying in 2s: Error of kind Reqwest'
	const running = (at: string, ms: number) =>
		`native: ${at}  WARN filen_sdk_rs::obs: operation still running op_target=filen_sdk_rs::sync::lock op_name="acquire_lock" op_fields= elapsed_ms=${String(ms)}`
	const backoff = (at: string, s: number) =>
		`native: ${at}  WARN filen_sdk_rs::sync_engine::watch: sync pair 2: 3 consecutive failure(s); waiting ${String(s)}s before the next pass`

	const poll = (at: string, id: number) =>
		`native: ${at}  INFO http_request{endpoint=v3/user/lock request_id=${String(id)}}: filen_sdk_rs::auth::http::logging: close time.busy=139µs time.idle=103ms`
	const pollFailed = (at: string, id: number) =>
		`native: ${at}  WARN http_request{endpoint=v3/user/lock request_id=${String(id)}}: filen_sdk_rs::auth::http::logging: request failed elapsed_ms=1583 error=Error of kind Reqwest`

	it("reads when N got drive-write: the acquire's close right after the poll the server answered", () => {
		const output = [
			attempt,
			poll("2026-11-03T12:54:28.076408Z", 39),
			grant("2026-11-03T12:54:28.076534Z", "58.6s"),
			`[2026-11-03T12:54:30.000Z] INFO ${poll("2026-11-03T12:54:29.990000Z", 49)}`,
			`[2026-11-03T12:54:30.000Z] INFO ${grant("2026-11-03T12:54:30.000000Z", "103ms")}`
		].join("\n")

		expect(driveWriteGrants(output)).toEqual([Date.parse("2026-11-03T12:54:28.076Z"), Date.parse("2026-11-03T12:54:30.000Z")])
		expect(driveWriteGrants(attempt)).toEqual([])
	})

	it("reads a grant whose polls went over the socket, which logs no lock request", () => {
		expect(driveWriteGrants(grant("2026-12-01T09:21:44.620111Z", "19.9s"))).toEqual([Date.parse("2026-12-01T09:21:44.620Z")])
		expect(
			driveWriteGrants([poll("2026-11-03T12:57:10.000000Z", 3), grant("2026-11-03T12:57:13.925182Z", "10.6ms")].join("\n"))
		).toEqual([Date.parse("2026-11-03T12:57:13.925Z")])
	})

	it("never takes for a grant a close in µs, a failed acquire's or one the host's shutdown cancelled", () => {
		// Answered before any poll.
		expect(driveWriteGrants(grant("2026-11-03T12:57:13.483845Z", "27.4µs"))).toEqual([])
		// Its poll failed offline.
		expect(
			driveWriteGrants(
				[
					pollFailed("2026-11-03T12:57:15.498160Z", 7),
					poll("2026-11-03T12:57:15.498166Z", 7),
					grant("2026-11-03T12:57:15.498447Z", "19.9ms")
				].join("\n")
			)
		).toEqual([])
		// The release sent in case a lost answer granted it, and the caller's failure.
		expect(
			driveWriteGrants(
				[
					'native: 2026-12-01T09:13:10.544428Z  WARN acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: Releasing lock drive-write in case a poll whose answer was lost got it: Error of kind Reqwest',
					grant("2026-12-01T09:13:10.544445Z", "1.47s")
				].join("\n")
			)
		).toEqual([])
		expect(
			driveWriteGrants(
				[
					grant("2026-12-01T09:14:08.849651Z", "16.5s"),
					"native: 2026-12-01T09:14:08.849657Z  WARN filen_sdk_rs::cache::state: resync: drive lock acquisition failed (Error of kind Reqwest: context: v3/user/lock); retrying in 5s"
				].join("\n")
			)
		).toEqual([])
		// Cancelled by the quit; the next launch's grant counts again.
		expect(
			driveWriteGrants(
				[
					"native: shutting down",
					grant("2026-12-01T09:09:17.181144Z", "124s"),
					"native: starting (notifications off)",
					grant("2026-12-01T09:11:18.728674Z", "117s")
				].join("\n")
			)
		).toEqual([Date.parse("2026-12-01T09:11:18.728Z")])
	})

	it("finds a lease N's lost network left, while the server still keeps it", () => {
		const output = [
			poll("2026-11-03T12:57:13.769220Z", 3),
			poll("2026-11-03T12:57:13.910538Z", 4),
			pollFailed("2026-11-03T12:57:15.498098Z", 6),
			poll("2026-11-03T12:57:15.498123Z", 6),
			"native: 2026-11-03T12:57:15.498131Z  WARN filen_sdk_rs::sync::lock: Failed to release lock drive-write: Error of kind Reqwest"
		].join("\n")
		const blocked = Date.parse("2026-11-03T12:57:13.750Z")
		const lifted = Date.parse("2026-11-03T12:57:18.100Z")
		const confirmedAt = Date.parse("2026-11-03T12:57:13.910Z")

		expect(orphanedLease(output, blocked, lifted, 10_000)).toEqual({
			failedAt: Date.parse("2026-11-03T12:57:15.498Z"),
			confirmedAt,
			lapsesAt: confirmedAt + LOCK_SERVER_TTL_MS - LEASE_MARGIN_MS
		})
		// Lapsed (or too close to it) by the lift: nothing to tell a release sent again from the TTL by.
		expect(orphanedLease(output, blocked, Date.parse("2026-11-03T12:58:05.000Z"), 10_000)).toBeNull()
		// A release that failed after the lift is not this outage's.
		expect(orphanedLease(output, blocked, Date.parse("2026-11-03T12:57:15.000Z"), 10_000)).toBeNull()
		// Sent (1583 ms before it failed) before the block went in: it may have reached the server.
		expect(orphanedLease(output, Date.parse("2026-11-03T12:57:14.000Z"), lifted, 10_000)).toBeNull()
		expect(orphanedLease(output.split("\n").slice(0, 4).join("\n"), blocked, lifted, 10_000)).toBeNull()
		// No lock request answered before it: no confirmation to date the lease from.
		expect(orphanedLease(output.split("\n").slice(2).join("\n"), blocked, lifted, 10_000)).toBeNull()
	})

	it("names what the engine last said about each pair a lift left unconverged", () => {
		const pairs = [
			{ name: "e2e-twoway", id: "1" },
			{ name: "e2e-l2r", id: "2" },
			{ name: "e2e-r2l", id: "3" },
			{ name: "e2e-extra", id: "12" }
		]
		const backoff =
			"native: 2026-11-04T19:42:15.717698Z  WARN filen_sdk_rs::sync_engine::watch: sync pair 2: 4 consecutive failure(s); waiting 16s before the next pass"
		const output = [
			"native: 2026-11-04T19:42:05.533800Z  WARN filen_sdk_rs::sync_engine::watch: sync pair 2: 3 consecutive failure(s); waiting 8s before the next pass",
			backoff,
			"native: 2026-11-04T19:42:18.584798Z  WARN filen_sdk_rs::sync_engine::watch: sync pair 1: 4 consecutive failure(s); waiting 16s before the next pass",
			"native: 2026-11-04T19:42:26.548544Z  INFO http_request{endpoint=v3/dir request_id=18}: filen_sdk_rs::auth::http::logging: close"
		].join("\n")
		const sample = {
			at: Date.parse("2026-11-04T19:44:26.000Z"),
			phases: "e2e-twoway:idle, e2e-l2r:offline(lastError), e2e-r2l:idle(lastError), e2e-extra:offline"
		}

		expect(stallNote(sample, pairs, output)).toBe(
			`e2e-l2r (pair 2): last engine line 130.3 s before: ${backoff} | e2e-r2l (pair 3): no engine line names it since the block | e2e-extra (pair 12): no engine line names it since the block`
		)
	})

	it("tells a release sent again until answered from one whose retries stopped", () => {
		const release = (at: string, text: string) => `native: ${at}  WARN filen_sdk_rs::sync::lock: ${text}`
		const transport = "Error of kind Reqwest: context: v3/user/lock, error: error sending request"
		const retrying = (at: string, pause: string) =>
			release(at, `Failed to release lock drive-write, retrying in ${pause}: ${transport}`)
		const failedAt = Date.parse("2026-11-04T19:09:25.390Z")
		const retried = [
			retrying("2026-11-04T19:09:21.790862Z", "250ms"),
			retrying("2026-11-04T19:09:23.471387Z", "500ms"),
			retrying("2026-11-04T19:09:25.390035Z", "1s")
		]

		// Answered after the lift: nothing more is logged at INFO.
		expect(releaseStopped(retried.join("\n"), failedAt)).toBeNull()
		// Given up once the lease could stand no longer, or unanswered within it.
		const expired = release(
			"2026-11-04T19:10:15.000000Z",
			`Failed to release lock drive-write, the server expires its lease on its own: ${transport}`
		)
		const unanswered = release(
			"2026-11-04T19:10:15.000000Z",
			"Release of lock drive-write unanswered within its lease, the server expires it on its own"
		)

		expect(releaseStopped([...retried, expired].join("\n"), failedAt)).toBe(expired)
		expect(releaseStopped([...retried, unanswered].join("\n"), failedAt)).toBe(unanswered)
		// A release never sent again: its one failure is the last word.
		const once = release("2026-11-04T19:09:25.390035Z", `Failed to release lock drive-write: ${transport}`)

		expect(releaseStopped(once, failedAt)).toBe(once)
		// A stop before the failure that counts is an earlier release's.
		expect(releaseStopped([unanswered.replace("19:10:15", "19:09:20"), ...retried].join("\n"), failedAt)).toBeNull()
	})

	it("matches a failed lock request to its close by id and time, ids restarting with each launch", () => {
		const output = [
			pollFailed("2026-11-03T12:50:00.000000Z", 7),
			poll("2026-11-03T12:50:00.000100Z", 7),
			poll("2026-11-03T12:51:00.000000Z", 7),
			grant("2026-11-03T12:51:00.000200Z", "2.1s")
		].join("\n")

		expect(driveWriteGrants(output)).toEqual([Date.parse("2026-11-03T12:51:00.000Z")])
	})

	it("says whether N was still waiting for drive-write after its last grant", () => {
		expect(
			lockWaitNote(
				[
					poll("2026-11-03T12:57:05.899000Z", 3),
					grant("2026-11-03T12:57:05.900000Z"),
					running("2026-11-03T12:57:56.900000Z", 39_447)
				].join("\n")
			)
		).toBe("N still waiting for drive-write (acquire_lock running 39 s at 2026-11-03T12:57:56.900000Z): another client holds it")
		expect(
			lockWaitNote(
				[
					running("2026-11-03T12:57:56.900000Z", 39_447),
					poll("2026-11-03T12:58:04.990000Z", 9),
					grant("2026-11-03T12:58:05.000000Z")
				].join("\n")
			)
		).toBe("N's log shows no acquire of drive-write still running")
	})

	it("says whether an acquire the watchdog reported still running has returned, its polls logged or not", () => {
		expect(driveWriteWaiting(grant("2026-12-01T09:09:21.687065Z", "510µs"))).toBe(false)
		expect(
			driveWriteWaiting([running("2026-12-01T09:10:05.768090Z", 44_067), grant("2026-12-01T09:10:06.000000Z", "24.5µs")].join("\n"))
		).toBe(true)
		// A wait whose polls went over the socket: no lock request before its close.
		expect(
			driveWriteWaiting([running("2026-12-01T09:10:05.768090Z", 44_067), grant("2026-12-01T09:11:18.728674Z", "117s")].join("\n"))
		).toBe(false)
	})

	it("takes what the last pass backoff before a moment still had to run, within a cap", () => {
		const at = Date.parse("2026-11-03T12:57:12.000Z")
		const output = [backoff("2026-11-03T12:56:59.000000Z", 8), backoff("2026-11-03T12:57:03.497000Z", 16)].join("\n")

		expect(residualBackoff(output, "2", at, 60_000)).toBe(7497)
		expect(residualBackoff(output, "2", at, 5000)).toBe(5000)
		// Another pair's backoff is not this one's.
		expect(residualBackoff(output, "1", at, 60_000)).toBe(0)
		expect(residualBackoff(output, "12", at, 60_000)).toBe(0)
		// Logged after the moment: not yet a backoff then.
		expect(residualBackoff(backoff("2026-11-03T12:57:13.000000Z", 32), "2", at, 60_000)).toBe(0)
		expect(residualBackoff(backoff("2026-11-03T12:50:00.000000Z", 32), "2", at, 60_000)).toBe(0)
		expect(residualBackoff("", "2", at, 60_000)).toBe(0)
	})

	it("finds a pair's first failed pass logged within a window", () => {
		const from = Date.parse("2026-11-03T12:57:00.000Z")
		const to = Date.parse("2026-11-03T12:58:00.000Z")
		const failed = (at: string, pair: number) =>
			`native: ${at}  WARN filen_sdk_rs::sync_engine::watch: sync pair ${String(pair)}: 1 consecutive failure(s); waiting 2s before the next pass`
		const output = [
			failed("2026-11-03T12:56:59.000000Z", 2),
			failed("2026-11-03T12:57:20.000000Z", 1),
			failed("2026-11-03T12:57:28.239000Z", 2),
			failed("2026-11-03T12:57:40.000000Z", 2)
		].join("\n")

		expect(passFailedAt(output, "2", from, to)).toBe(Date.parse("2026-11-03T12:57:28.239Z"))
		expect(passFailedAt(output, "1", from, to)).toBe(Date.parse("2026-11-03T12:57:20.000Z"))
		// Another pair's id that starts with this one's, and a failure outside the window.
		expect(passFailedAt(failed("2026-11-03T12:57:20.000000Z", 12), "1", from, to)).toBeNull()
		expect(passFailedAt(failed("2026-11-03T12:58:01.000000Z", 1), "1", from, to)).toBeNull()
		expect(passFailedAt("", "1", from, to)).toBeNull()
	})

	it("reads what a launch appended to the chain's output since a mark", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "e2e-output-"))
		const file = path.join(dir, "app-output.log")

		try {
			expect(outputMark(file)).toBe(0)
			expect(outputSince(file, 0)).toBe("")
			writeFileSync(file, "before\n")

			const mark = outputMark(file)

			appendFileSync(file, "after µ\n")
			expect(outputSince(file, mark)).toBe("after µ\n")
			expect(outputSince(file, outputMark(file))).toBe("")
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("caps the harness's own hold past a lapsed lease", () => {
		expect(DRIVE_LOCK_TIMING.capMs).toBeGreaterThan(LOCK_SERVER_TTL_MS)
	})
})

describe("e2e drive-write grant window", () => {
	// N's log lines as the native host writes them, at `offset` ms from `base`.
	const at = (base: number, offset: number) => new Date(base + offset).toISOString().replace("Z", "000Z")
	const grant = (base: number, offset: number, idle: string) =>
		`native: ${at(base, offset)}  INFO acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: close time.busy=25.0µs time.idle=${idle}`
	const running = (base: number, offset: number, ms: number) =>
		`native: ${at(base, offset)}  WARN filen_sdk_rs::obs: operation still running op_target=filen_sdk_rs::sync::lock op_name="acquire_lock" op_fields= elapsed_ms=${String(ms)}`
	const upload = editTiming

	it("times a P14 edit from the pass that carried it, not the launch's pass that took the lock first", () => {
		const written = Date.parse("2026-12-02T02:41:18.180Z")
		// The launch's own pass took the lock 0.2 s after the edit without it; the edit's pass waited 86 s on another
		// entry's batch, the watchdog reporting it 43.6 s in, and uploaded 4 s after its grant.
		const launchGrant = grant(written, 200, "3.91ms")
		const report = running(written, 44_130, 43_634)
		const editGrant = grant(written, 86_680, "86.2s")

		expect(grantWindow(launchGrant, upload(written, 60_000))).toEqual({ end: written + 60_200, grant: written + 200, waiting: false })
		// The acquire still running keeps the window open to the cap, past the launch grant's 60 s.
		expect(grantWindow([launchGrant, report].join("\n"), upload(written, 60_000))).toEqual({
			end: written + HEAVY_WAIT_MS,
			grant: written + 200,
			waiting: true
		})
		// The later grant opens it again: the upload at 90.8 s is inside.
		const window = grantWindow([launchGrant, report, editGrant].join("\n"), upload(written, 60_000))

		expect(window).toEqual({ end: written + 146_680, grant: written + 86_680, waiting: false })
		expect(written + 90_800).toBeLessThan(window.end)
	})

	it("times a P14 cloud edit found by syncNow from the grant of the pass syncNow asked for", () => {
		const asked = Date.parse("2026-12-03T14:53:35.000Z")
		// The requested pass started at once and waited 62.4 s on another entry's hold, the watchdog reporting it 33.4 s
		// in; it listed and downloaded the edit 2.3 s after its grant, 65 s after syncNow.
		const report = running(asked, 33_663, 33_445)
		const passGrant = grant(asked, 62_616, "62.4s")
		const downloaded = asked + 64_964

		expect(grantWindow(report, editTiming(asked, 60_000))).toEqual({
			end: asked + HEAVY_WAIT_MS,
			grant: null,
			waiting: true
		})

		const window = grantWindow([report, passGrant].join("\n"), editTiming(asked, 60_000))

		expect(window).toEqual({ end: asked + 122_616, grant: asked + 62_616, waiting: false })
		expect(downloaded).toBeGreaterThan(asked + 60_000)
		expect(downloaded).toBeLessThan(window.end)
	})

	it("fails a P14 edit with no grant within the cap and no acquire running, and counts no grant past the cap", () => {
		const written = Date.parse("2026-12-02T02:41:18.180Z")

		expect(grantWindow("", upload(written, 60_000))).toEqual({ end: written + HEAVY_WAIT_MS, grant: null, waiting: false })
		expect(grantWindow(grant(written, HEAVY_WAIT_MS + 1, "361s"), upload(written, 60_000)).grant).toBeNull()
		// An F4-sized window from a grant: the upload's own window, not the cap.
		expect(grantWindow(grant(written, 1000, "1.0s"), upload(written, 5 * 60 * 1000)).end).toBe(written + 1000 + 5 * 60 * 1000)
	})

	it("waits out two consecutive foreign holds of about 65 s after a P11 lift, then converges from N's grant", () => {
		const lifted = Date.parse("2026-12-02T03:04:50.000Z")
		const report = running(lifted, 35_000, 34_745)
		const nGrant = grant(lifted, 131_000, "130s")

		// Before any report the window is the lift's 120 s.
		expect(grantWindow("", convergeTiming(lifted))).toEqual({ end: lifted + CONVERGE_MS, grant: null, waiting: false })
		// N's acquire still running at 120 s: open to the lock's cap.
		expect(grantWindow(report, convergeTiming(lifted))).toEqual({
			end: lifted + HEAVY_WAIT_MS,
			grant: null,
			waiting: true
		})
		expect(lifted + HEAVY_WAIT_MS).toBeGreaterThan(lifted + 131_000)

		// Granted at 131 s: 60 s from then.
		const window = grantWindow([report, nGrant].join("\n"), convergeTiming(lifted))

		expect(window).toEqual({ end: lifted + 131_000 + CONVERGE_AFTER_GRANT_MS, grant: lifted + 131_000, waiting: false })
		expect(grantNote(window, lifted)).toBe("N's latest drive-write 131.0 s after it")
	})

	it("never closes a P11 window before 120 s of the lift, and fails three chained holds past the cap", () => {
		const lifted = Date.parse("2026-12-02T03:04:50.000Z")

		expect(grantWindow(grant(lifted, 5000, "4.0s"), convergeTiming(lifted)).end).toBe(lifted + CONVERGE_MS)

		const capped = grantWindow(running(lifted, 35_000, 34_000), convergeTiming(lifted))

		expect(capped.end).toBe(lifted + HEAVY_WAIT_MS)
		expect(grantNote(capped, lifted)).toBe("no drive-write grant seen, an acquire still running at the lock's cap")
		// A grant past the cap does not count: the window had closed at the cap.
		expect(grantWindow([running(lifted, 35_000, 34_000), grant(lifted, 361_000, "360s")].join("\n"), convergeTiming(lifted))).toEqual({
			end: lifted + CONVERGE_MS,
			grant: null,
			waiting: false
		})
	})

	it("stops polling once the window closes, and parses only what the output appended", async () => {
		let reads = 0
		const output = () => {
			reads++

			return ""
		}
		const since = Date.now()
		const missed = await hostWindow(textLockLog(output), { since, untilGrantMs: 40, windowMs: 1000, capMs: 1000 }, () => null, 5)

		expect(missed.value).toBeNull()
		expect(missed.window).toEqual({ end: since + 40, grant: null, waiting: false })
		expect(Date.now()).toBeGreaterThanOrEqual(since + 40)
		expect(reads).toBeGreaterThan(0)

		const arrived = await hostWindow(
			textLockLog(() => ""),
			{ since: Date.now(), untilGrantMs: 40, windowMs: 1000, capMs: 1000 },
			() => true,
			5
		)

		expect(arrived.value).toBe(true)
	})
})

describe("a page write waiting for drive-write", () => {
	const NAME = "move-me.txt"
	const running: PageToast = { type: null, text: `Moving ${NAME} to dest Moving…` }
	const shown: PageWriteState = { seen: "running", text: running.text }

	it("waits for the toast to show up, then fails without one", () => {
		expect(pageWriteWait([], NAME, 5000, { seen: "nothing" })).toEqual({ state: { seen: "nothing" } })
		expect(pageWriteWait([{ type: "success", text: "Uploaded other.txt" }], NAME, PAGE_WRITE_START_MS, { seen: "nothing" })).toEqual({
			failure: `no toast for ${NAME} within 90 s`,
			error: null
		})
	})

	it("keeps waiting while the move runs, past the start deadline, up to the lock's holds", () => {
		expect(pageWriteWait([running], NAME, 5000, { seen: "nothing" })).toEqual({ state: shown })
		expect(pageWriteWait([running], NAME, 3 * PAGE_WRITE_START_MS, shown)).toEqual({ state: shown })
		expect(HEAVY_WAIT_MS).toBe(6 * 60 * 1000)
		expect(pageWriteWait([running], NAME, HEAVY_WAIT_MS, shown)).toEqual({
			failure: `still pending after 360 s ("${running.text}"), longer than the drive lock is held for`,
			error: null
		})
	})

	it("fails at once on an error toast", () => {
		expect(pageWriteWait([{ type: "error", text: `Couldn't move ${NAME} to dest Not found` }], NAME, 12_000, shown)).toEqual({
			failure: `the page reported "Couldn't move ${NAME} to dest Not found" 12 s after the start`,
			error: `Couldn't move ${NAME} to dest Not found`
		})
	})

	it("fails at once when the running toast goes away without a result", () => {
		expect(pageWriteWait([], NAME, 20_000, shown)).toEqual({
			failure: `"${running.text}" went away without a result 20 s after the start, and the write did not land`,
			error: null
		})
	})

	it("after a success toast, waits for the listing, even once the toast is gone", () => {
		const done: PageWriteState = { seen: "succeeded", text: `Moved ${NAME} to dest` }

		expect(pageWriteWait([{ type: "success", text: done.text }], NAME, 30_000, shown)).toEqual({ state: done })
		expect(pageWriteWait([], NAME, 2 * PAGE_WRITE_START_MS, done)).toEqual({ state: done })
		expect(pageWriteWait([], NAME, HEAVY_WAIT_MS, done)).toEqual({
			failure: `"${done.text}", but the write had not landed 360 s after the start`,
			error: null
		})
	})
})
