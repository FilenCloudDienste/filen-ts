import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { awaitCloud, CloudTimeout, InfraError, infraFail } from "../../scripts/ci/e2e/awaitCloud.ts"
import { fetchArgs } from "../../scripts/ci/e2e/cloud.ts"
import {
	DRIVE_LOCK_TIMING,
	driveWriteGrants,
	editTiming,
	fileLockLog,
	HEAVY_WAIT_MS,
	LOCK_SERVER_TTL_MS,
	LockParser,
	PASS_LOCK_MAX_HOLD_MS,
	planTiming,
	textLockLog
} from "../../scripts/ci/e2e/driveLock.ts"
import { quiet, SHOWN_AT_START_LOG, startDecision, STARTED_HIDDEN_LOG } from "../../scripts/ci/e2e/chains/common.ts"
import { convergeTiming } from "../../scripts/ci/e2e/chains/offlineListing.ts"

const at = (base: number, offset: number) => new Date(base + offset).toISOString().replace("Z", "000Z")
const grant = (base: number, offset: number, idle: string) =>
	`native: ${at(base, offset)}  INFO acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: close time.busy=25.0µs time.idle=${idle}`
const running = (base: number, offset: number, ms: number) =>
	`native: ${at(base, offset)}  WARN filen_sdk_rs::obs: operation still running op_target=filen_sdk_rs::sync::lock op_name="acquire_lock" op_fields= elapsed_ms=${String(ms)}`

const dirs: string[] = []

function tempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "e2e-await-"))

	dirs.push(dir)

	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("one contention cap", () => {
	it("is three chained passes' holds, a lapsed lease and a margin, for every lock-aware timing", () => {
		expect(HEAVY_WAIT_MS).toBe(3 * PASS_LOCK_MAX_HOLD_MS + LOCK_SERVER_TTL_MS + 30_000)
		expect(editTiming(0, 60_000)).toEqual({ since: 0, untilGrantMs: HEAVY_WAIT_MS, windowMs: 60_000, capMs: HEAVY_WAIT_MS })
		expect(planTiming(0, 60_000).capMs).toBe(HEAVY_WAIT_MS)
		expect(convergeTiming(0).capMs).toBe(HEAVY_WAIT_MS)
		// The harness's own hold of drive-write is capped apart: it never holds the account's drive that long.
		expect(DRIVE_LOCK_TIMING.capMs).toBeLessThan(HEAVY_WAIT_MS)
	})
})

describe("the incremental lock parser", () => {
	it("reads the same grants line by line as from the whole output, a line split across reads and a µ across bytes", () => {
		const base = Date.parse("2026-12-03T10:00:00.000Z")
		const lines = [grant(base, 1000, "3.0ms"), running(base, 40_000, 39_000), grant(base, 80_000, "79s"), ""].join("\n")
		const dir = tempDir()
		const file = path.join(dir, "out.log")

		writeFileSync(file, "before\n")

		const log = fileLockLog(file, 7)
		const bytes = Buffer.from(lines, "utf8")
		// Cut inside the µ of the first line's busy time.
		const cut = bytes.indexOf(Buffer.from("µ", "utf8")) + 1

		appendFileSync(file, bytes.subarray(0, cut))
		expect(log.read().grants()).toEqual([])
		appendFileSync(file, bytes.subarray(cut))

		const read = log.read()

		expect(read.grants()).toEqual(driveWriteGrants(lines))
		expect(read.grants()).toEqual([base + 1000, base + 80_000])
		expect(read.waiting()).toBe(false)
		expect(read.waitedSince(base)).toBe(true)
	})

	it("parses only what a text source appended since the last read", () => {
		const base = Date.parse("2026-12-03T10:00:00.000Z")
		let text = `${running(base, 1000, 900)}\n`
		const log = textLockLog(() => text)

		expect(log.read().waiting()).toBe(true)
		text += `${grant(base, 2000, "1.9s")}\n`
		expect(log.read().waiting()).toBe(false)
		expect(log.read().grants()).toEqual([base + 2000])
	})

	it("is the same parser the whole-output helpers use", () => {
		const parser = new LockParser()

		parser.push(grant(0, 5, "1.0ms"))
		expect(parser.grants()).toEqual([])
		parser.end()
		expect(parser.grants()).toEqual([5])
	})
})

describe("awaitCloud", () => {
	it("returns what the probe gives, with the window it arrived in", async () => {
		const since = Date.now()
		const arrived = await awaitCloud({
			what: "x",
			via: { host: textLockLog(() => ""), timing: { since, untilGrantMs: 1000, windowMs: 1000, capMs: 1000 } },
			probe: () => 42,
			pollMs: 1
		})

		expect(arrived.value).toBe(42)
		expect(arrived.window).toEqual({ end: since + 1000, grant: null, waiting: false })
	})

	it("treats an infra error as not yet, keeps it, and names it as the kind when the last probe failed", async () => {
		const since = Date.now()
		const failure = await awaitCloud({
			what: "f in the cloud",
			via: { host: textLockLog(() => ""), timing: { since, untilGrantMs: 30, windowMs: 30, capMs: 30 } },
			probe: () => infraFail("rclone lsjson d: exit 1: 500"),
			pollMs: 1,
			describe: () => "3 of 4"
		}).catch((error: unknown) => error)

		expect(failure).toBeInstanceOf(CloudTimeout)
		expect((failure as CloudTimeout).failure).toMatchObject({
			what: "f in the cloud",
			kind: "infra",
			grant: null,
			waiting: false,
			last: "3 of 4",
			infra: "infra: rclone lsjson d: exit 1: 500"
		})
		expect((failure as CloudTimeout).message).toMatch(/^infra: f in the cloud not within /)
	})

	it("gives every probe the time left, never less than a floor", async () => {
		const given: number[] = []

		await awaitCloud({
			what: "x",
			via: { host: textLockLog(() => ""), timing: { since: Date.now(), untilGrantMs: 60_000, windowMs: 60_000, capMs: 60_000 } },
			probe: remainingMs => {
				given.push(remainingMs)

				return given.length === 2 ? true : null
			},
			pollMs: 1
		})

		expect(given[0]).toBeGreaterThan(55_000)
		expect(given[0]).toBeLessThanOrEqual(60_000)
	})

	it("names contention while N's acquire still runs, and keeps the window open for it", async () => {
		const since = Date.now()
		const log = `${running(since, 5, 4)}\n`
		const started = Date.now()
		const failure = (await awaitCloud({
			what: "x",
			via: { host: textLockLog(() => log), timing: { since, untilGrantMs: 10, windowMs: 10, capMs: 60 } },
			probe: () => null,
			pollMs: 1
		}).catch((error: unknown) => error)) as CloudTimeout

		expect(Date.now() - started).toBeGreaterThanOrEqual(50)
		expect(failure.failure).toMatchObject({ kind: "contention", waiting: true })
		expect(failure.failure.lockNote).toMatch(/^N still waiting for drive-write/)
	})

	it("names a product failure once N got drive-write and the window closed", async () => {
		const since = Date.now()
		const failure = (await awaitCloud({
			what: "x",
			via: {
				host: textLockLog(() => `${grant(since, 1, "2.0ms")}\n`),
				timing: { since, untilGrantMs: 10, windowMs: 10, capMs: 100 }
			},
			probe: () => null,
			pollMs: 1
		}).catch((error: unknown) => error)) as CloudTimeout

		expect(failure.failure).toMatchObject({ kind: "product", grant: since + 1, waiting: false })
	})

	it("lets a product error through at once", async () => {
		await expect(
			awaitCloud({
				what: "x",
				via: { host: textLockLog(() => ""), timing: { since: Date.now(), untilGrantMs: 10_000, windowMs: 10_000, capMs: 10_000 } },
				probe: () => {
					throw new Error("pair p is gone")
				}
			})
		).rejects.toThrow("pair p is gone")
		expect(new InfraError("infra: x")).toBeInstanceOf(Error)
	})

	it("times a page write by its toast: contention while it stays pending, product on an error toast", async () => {
		const since = Date.now()
		const failed = (await awaitCloud({
			what: "moved",
			via: { page: { name: "a.txt", since, toasts: () => Promise.resolve([{ type: "error", text: "Couldn't move a.txt" }]) } },
			probe: () => null,
			pollMs: 1
		}).catch((error: unknown) => error)) as CloudTimeout

		expect(failed.failure).toMatchObject({
			kind: "product",
			lockNote: 'the page: the page reported "Couldn\'t move a.txt" 0 s after the start'
		})

		const pending = (await awaitCloud({
			what: "moved",
			via: {
				page: { name: "a.txt", since: since - HEAVY_WAIT_MS, toasts: () => Promise.resolve([{ type: null, text: "Moving a.txt" }]) }
			},
			probe: () => null,
			pollMs: 1
		}).catch((error: unknown) => error)) as CloudTimeout

		expect(pending.failure).toMatchObject({ kind: "contention", waiting: true })
	})
})

describe("quiet", () => {
	const fast = { quietMs: 20, maxMs: 1000, pollMs: 5 }

	it("never passes before the evidence that N's passes ran, however long nothing was written", async () => {
		const dir = tempDir()
		let ran = false
		let quietDone = false
		const done = quiet(
			[dir],
			async () => {
				await new Promise(resolve => setTimeout(resolve, 80))
				ran = true
			},
			fast
		).then(() => {
			quietDone = true
		})

		await new Promise(resolve => setTimeout(resolve, 50))
		expect(quietDone).toBe(false)
		await done
		expect(ran).toBe(true)
	})

	it("fails when the passes' evidence fails", async () => {
		await expect(quiet([tempDir()], () => Promise.reject(new Error("contention: no grant")), fast)).rejects.toThrow(
			"contention: no grant"
		)
	})
})

describe("the harness's reach of the cloud and its launch", () => {
	it("fetches a cloud file into a local file, never through rclone's stdout", () => {
		expect(fetchArgs("d/f.bin", "/tmp/x/file", [])).toEqual(["copyto", "FILEN:d/f.bin", "/tmp/x/file"])
		expect(fetchArgs("d/f.bin", "/tmp/x/file", ["--retries", "1"])).not.toContain("cat")
	})

	it("decides a launch's window from main.log, the page first", () => {
		expect(startDecision(true, STARTED_HIDDEN_LOG)).toBe("page")
		expect(startDecision(false, `x\n${STARTED_HIDDEN_LOG}\n`)).toBe("hidden")
		expect(startDecision(false, SHOWN_AT_START_LOG)).toBe("shown")
		expect(startDecision(false, "Filen 4.0.2 starting (Electron 45)")).toBeNull()
	})
})
