import { describe, expect, it } from "vitest"
import {
	ITEM_COUNT_KEYS,
	ZERO_ITEM_COUNTS,
	applyCopyUpdate,
	copyJobGlyph,
	copyMaxBytes,
	createCopyJob,
	isQuotaPreflightFailure,
	settleCopyJob,
	toItemCounts,
	toPlanTotals,
	type CopyCountsInput,
	type CopyJob,
	type CopyReportInput,
	type CopySettlement,
	type CopyUpdateInput
} from "@filen/shared"

const ZERO_COUNTS_INPUT: CopyCountsInput = {
	dirsCreated: 0n,
	dirsFailed: 0n,
	filesDone: 0n,
	filesFailed: 0n,
	bytesDone: 0n,
	bytesFailed: 0n,
	dirsNotAttempted: 0n,
	filesNotAttempted: 0n,
	bytesNotAttempted: 0n,
	entriesSkipped: 0n,
	bytesSkipped: 0n
}

interface Failure {
	destName: string
}

interface TestError {
	kind?: string
	label: string
}

type Job = CopyJob<string, Failure, string, TestError>
type Report = CopyReportInput<Failure, string, TestError>

function rejected(error: TestError): CopySettlement<Failure, string, TestError> {
	return { error }
}

const DESTINATION = { uuid: null, name: "My Drive" }

function job(itemCount = 1): Job {
	return createCopyJob<string, Failure, string, TestError>("j", DESTINATION, itemCount)
}

function counts(overrides: Partial<CopyCountsInput> = {}): CopyCountsInput {
	return {
		dirsCreated: 0n,
		dirsFailed: 0n,
		filesDone: 0n,
		filesFailed: 0n,
		bytesDone: 0n,
		bytesFailed: 0n,
		dirsNotAttempted: 0n,
		filesNotAttempted: 0n,
		bytesNotAttempted: 0n,
		entriesSkipped: 0n,
		bytesSkipped: 0n,
		...overrides
	}
}

function update(overrides: Partial<CopyUpdateInput<Failure>> = {}): CopyUpdateInput<Failure> {
	return {
		phase: "copyingFiles",
		pausing: false,
		paused: false,
		cancelling: false,
		retryState: null,
		scan: { sourcesDone: 1n, sourcesTotal: 1n },
		totals: { dirs: 1n, files: 3n, bytes: 300n },
		counts: counts(),
		active: [],
		bytesPerSecond: undefined,
		etaMs: undefined,
		events: { failures: [], savedAsVersion: 0, renamed: 0, propagationFailed: 0 },
		...overrides
	}
}

function report(overrides: Partial<Report> = {}): Report {
	return {
		createdCount: 0,
		totals: { dirs: 1n, files: 3n, bytes: 300n },
		counts: counts({ filesDone: 3n, bytesDone: 300n, dirsCreated: 1n }),
		failures: [],
		savedAsVersionCount: 0,
		renamedCount: 0,
		error: undefined,
		...overrides
	}
}

const QUOTA_REPORT = report({
	counts: counts(),
	totals: { dirs: 1n, files: 2n, bytes: 100n },
	error: { kind: "MaxStorageReached", label: "needs more" }
})

describe("createCopyJob", () => {
	it("starts scanning with nothing counted", () => {
		const created = job(2)

		expect(created).toMatchObject({ id: "j", destination: DESTINATION, itemCount: 2, phase: "scanning", cancelRequest: null })
		expect(created.counts.bytesDone).toBe(0)
		expect(created.outcome).toEqual({ status: "running" })
	})
})

describe("copyJobGlyph", () => {
	it("names the one item's kind, or several items", () => {
		expect(copyJobGlyph(1, true)).toBe("directory")
		expect(copyJobGlyph(1, false)).toBe("file")
		expect(copyJobGlyph(0, false)).toBe("items")
		expect(copyJobGlyph(2, true)).toBe("items")
	})
})

describe("applyCopyUpdate", () => {
	it("narrows the SDK's bigint state to numbers", () => {
		const next = applyCopyUpdate(
			job(2),
			update({
				scan: { sourcesDone: 2n, sourcesTotal: 3n },
				counts: counts({ filesDone: 2n, bytesDone: 200n }),
				active: [{ destUuid: "d", name: "x", size: 50n, bytesDone: 10n }],
				bytesPerSecond: 1_000n,
				etaMs: 5_000n
			})
		)

		expect(next.scan).toEqual({ sourcesDone: 2, sourcesTotal: 3 })
		expect(next.totals).toEqual({ dirs: 1, files: 3, bytes: 300 })
		expect(next.counts.filesDone).toBe(2)
		expect(next.counts.bytesDone).toBe(200)
		expect(next.active).toEqual([{ destUuid: "d", name: "x", size: 50, bytesDone: 10 }])
		expect(next.bytesPerSecond).toBe(1_000)
		expect(next.etaMs).toBe(5_000)
		expect(next.phase).toBe("copyingFiles")
	})

	it("reads an unknown speed and ETA as null", () => {
		const next = applyCopyUpdate(job(), update())

		expect(next.bytesPerSecond).toBeNull()
		expect(next.etaMs).toBeNull()
	})

	it("appends failures and adds up the notes across updates", () => {
		let next = applyCopyUpdate(
			job(),
			update({ events: { failures: [{ destName: "a" }], savedAsVersion: 1, renamed: 2, propagationFailed: 0 } })
		)

		next = applyCopyUpdate(
			next,
			update({ events: { failures: [{ destName: "b" }], savedAsVersion: 1, renamed: 0, propagationFailed: 3 } })
		)

		expect(next.failures.map(failure => failure.destName)).toEqual(["a", "b"])
		expect(next.savedAsVersionCount).toBe(2)
		expect(next.renamedCount).toBe(2)
		expect(next.propagationFailedCount).toBe(3)
	})

	it("keeps the failures array identity when an update brings none", () => {
		const next = applyCopyUpdate(job(), update())

		expect(applyCopyUpdate(next, update()).failures).toBe(next.failures)
	})

	it("keeps an app's own fields", () => {
		const withExtra = { ...job(), glyph: "file" as const }

		expect(applyCopyUpdate(withExtra, update()).glyph).toBe("file")
	})
})

describe("copyMaxBytes", () => {
	it("is the free storage as a number", () => {
		expect(copyMaxBytes({ maxStorage: 1_000n, storageUsed: 400n })).toBe(600)
	})

	it("is undefined without a cached account or a resolvable quota", () => {
		expect(copyMaxBytes(undefined)).toBeUndefined()
		expect(copyMaxBytes({ maxStorage: 0n, storageUsed: 0n })).toBeUndefined()
	})

	it("floors at zero when usage exceeds the plan", () => {
		expect(copyMaxBytes({ maxStorage: 100n, storageUsed: 500n })).toBe(0)
	})
})

describe("isQuotaPreflightFailure", () => {
	it("is a MaxStorageReached report that wrote nothing", () => {
		expect(isQuotaPreflightFailure(QUOTA_REPORT)).toBe(true)
	})

	it("is not a server-side quota failure part way through", () => {
		expect(isQuotaPreflightFailure(report({ error: { kind: "MaxStorageReached", label: "full" } }))).toBe(false)
		expect(isQuotaPreflightFailure({ ...QUOTA_REPORT, createdCount: 1 })).toBe(false)
	})

	it("is not another error", () => {
		expect(isQuotaPreflightFailure(report({ counts: counts(), error: { kind: "Server", label: "x" } }))).toBe(false)
	})
})

describe("settleCopyJob", () => {
	const running = job(3)

	it("settles a clean report as done with the report's totals and counts", () => {
		const settled = settleCopyJob(
			{ ...running, active: [{ destUuid: "d", name: "x", size: 1, bytesDone: 0 }], paused: true, pausing: true },
			{ report: report(), maxBytes: undefined }
		)

		expect(settled.outcome).toEqual({ status: "done" })
		expect(settled.totals.bytes).toBe(300)
		expect(settled.counts.filesDone).toBe(3)
		expect(settled.active).toEqual([])
		expect(settled.paused).toBe(false)
		expect(settled.pausing).toBe(false)
	})

	it("settles as doneWithFailures, replacing what the updates accumulated with the report's own", () => {
		const accumulated = { ...running, failures: [{ destName: "stale" }], savedAsVersionCount: 5, renamedCount: 5 }
		const settled = settleCopyJob(accumulated, {
			report: report({ failures: [{ failure: { destName: "b.txt" }, retryable: "raw-b" }], savedAsVersionCount: 1, renamedCount: 2 }),
			maxBytes: undefined
		})

		expect(settled.outcome).toEqual({ status: "doneWithFailures" })
		expect(settled.failures).toEqual([{ destName: "b.txt" }])
		expect(settled.retryable).toEqual(["raw-b"])
		expect(settled.savedAsVersionCount).toBe(1)
		expect(settled.renamedCount).toBe(2)
	})

	it("is done when the only failures were saved as versions", () => {
		const settled = settleCopyJob(running, { report: report({ savedAsVersionCount: 1 }), maxBytes: undefined })

		expect(settled.outcome).toEqual({ status: "done" })
		expect(settled.retryable).toEqual([])
	})

	it("settles a Cancelled report as cancelled", () => {
		const settled = settleCopyJob(running, { report: report({ error: { kind: "Cancelled", label: "c" } }), maxBytes: undefined })

		expect(settled.outcome).toEqual({ status: "cancelled" })
	})

	it("settles a quota pre-flight refusal with what it needs and the free storage it was checked against", () => {
		expect(settleCopyJob(running, { report: QUOTA_REPORT, maxBytes: 42 }).outcome).toEqual({
			status: "quotaExceeded",
			neededBytes: 100,
			freeBytes: 42
		})
	})

	it("settles a server refusal of a copy that fit the free figure as failed", () => {
		expect(settleCopyJob(running, { report: QUOTA_REPORT, maxBytes: 100 }).outcome).toEqual({
			status: "failed",
			error: { kind: "MaxStorageReached", label: "needs more" }
		})
	})

	it("settles a quota pre-flight refusal without a known free figure as failed", () => {
		expect(settleCopyJob(running, { report: QUOTA_REPORT, maxBytes: undefined }).outcome).toEqual({
			status: "failed",
			error: { kind: "MaxStorageReached", label: "needs more" }
		})
	})

	it("settles any other report error as failed with the adapter's error", () => {
		const error = { kind: "Server", label: "boom" }

		expect(settleCopyJob(running, { report: report({ error }), maxBytes: 42 }).outcome).toEqual({ status: "failed", error })
	})

	it("settles a rejection: Cancelled as cancelled, anything else as failed", () => {
		expect(settleCopyJob(running, rejected({ kind: "Cancelled", label: "c" })).outcome).toEqual({ status: "cancelled" })
		expect(settleCopyJob(running, rejected({ label: "no client" })).outcome).toEqual({
			status: "failed",
			error: { label: "no client" }
		})
	})

	it("stops a rejected job's in-flight state", () => {
		const settled = settleCopyJob(
			{ ...running, active: [{ destUuid: "d", name: "x", size: 1, bytesDone: 0 }], paused: true },
			rejected({ label: "x" })
		)

		expect(settled.active).toEqual([])
		expect(settled.paused).toBe(false)
	})

	describe("a retry carrying the failures it takes over", () => {
		const CARRIED = { failures: [{ destName: "a" }, { destName: "b" }], retryable: ["raw-a", "raw-b"] }
		const NETWORK = { kind: "Reqwest", label: "offline" }

		function retry(overrides: Partial<Job> = {}): Job {
			return { ...createCopyJob<string, Failure, string, TestError>("r", DESTINATION, 2, CARRIED), ...overrides }
		}

		function neverStarted(error: TestError): Report {
			return report({ counts: counts({ filesNotAttempted: 2n, bytesNotAttempted: 100n, dirsNotAttempted: 1n }), error })
		}

		it("shows none of them while it runs", () => {
			const running = applyCopyUpdate(retry(), update())

			expect(running.failures).toEqual([])
			expect(running.retryable).toEqual([])
		})

		it("offers them again when it ended before attempting anything", () => {
			const failed = settleCopyJob(retry(), { report: neverStarted(NETWORK), maxBytes: undefined })
			const refused = settleCopyJob(retry(), { report: neverStarted({ kind: "MaxStorageReached", label: "full" }), maxBytes: 42 })
			const rejectedJob = settleCopyJob(retry(), rejected({ label: "no client" }))

			expect(failed.outcome.status).toBe("failed")
			expect(refused.outcome.status).toBe("quotaExceeded")
			expect(rejectedJob.outcome.status).toBe("failed")

			for (const settled of [failed, refused, rejectedJob]) {
				expect(settled).toMatchObject({ ...CARRIED, carried: null })
			}
		})

		// Going again with all of them would copy what did land a second time.
		it("drops them once anything was attempted, by the report or by the job's own last counts", () => {
			const attempts: Partial<CopyCountsInput>[] = [{ dirsCreated: 1n }, { dirsFailed: 1n }, { filesDone: 1n }, { filesFailed: 1n }]

			for (const attempt of attempts) {
				const reported = settleCopyJob(retry(), {
					report: report({ counts: counts(attempt), error: NETWORK }),
					maxBytes: undefined
				})
				const counted = settleCopyJob(applyCopyUpdate(retry(), update({ counts: counts(attempt) })), rejected(NETWORK))

				expect(reported).toMatchObject({ failures: [], retryable: [], carried: null })
				expect(counted).toMatchObject({ failures: [], retryable: [], carried: null })
			}

			expect(
				settleCopyJob(retry(), {
					report: report({ counts: counts(), savedAsVersionCount: 1, error: NETWORK }),
					maxBytes: undefined
				})
			).toMatchObject({ failures: [], retryable: [] })
			expect(settleCopyJob(retry({ failures: [{ destName: "own" }] }), rejected(NETWORK))).toMatchObject({
				failures: [{ destName: "own" }],
				retryable: []
			})
		})

		it("lists the report's own failures instead", () => {
			const settled = settleCopyJob(retry(), {
				report: report({ counts: counts(), failures: [{ failure: { destName: "b" }, retryable: "new-b" }], error: NETWORK }),
				maxBytes: undefined
			})

			expect(settled).toMatchObject({ failures: [{ destName: "b" }], retryable: ["new-b"], carried: null })
		})

		it("carries nothing out of a stopped or finished retry", () => {
			const cancelled = { kind: "Cancelled", label: "c" }

			for (const settled of [
				settleCopyJob(retry(), { report: neverStarted(cancelled), maxBytes: undefined }),
				settleCopyJob(retry(), rejected(cancelled)),
				settleCopyJob(retry(), { report: report({ counts: counts() }), maxBytes: undefined })
			]) {
				expect(settled).toMatchObject({ failures: [], retryable: [], carried: null })
			}
		})
	})
})

describe("toItemCounts and toPlanTotals", () => {
	it("narrow every field to a number", () => {
		expect(toItemCounts(counts({ dirsCreated: 1n, filesDone: 2n, bytesDone: 3n, entriesSkipped: 4n, bytesSkipped: 5n }))).toEqual({
			dirsCreated: 1,
			dirsFailed: 0,
			filesDone: 2,
			filesFailed: 0,
			bytesDone: 3,
			bytesFailed: 0,
			dirsNotAttempted: 0,
			filesNotAttempted: 0,
			bytesNotAttempted: 0,
			entriesSkipped: 4,
			bytesSkipped: 5
		})
		expect(toPlanTotals({ dirs: 1n, files: 2n, bytes: 3n })).toEqual({ dirs: 1, files: 2, bytes: 3 })
	})
})

describe("ITEM_COUNT_KEYS", () => {
	it("names every item counter once, so the count adders miss none", () => {
		expect(new Set(ITEM_COUNT_KEYS).size).toBe(ITEM_COUNT_KEYS.length)
		expect([...ITEM_COUNT_KEYS].sort()).toEqual(Object.keys(ZERO_ITEM_COUNTS).sort())
		expect(Object.keys(toItemCounts(ZERO_COUNTS_INPUT)).sort()).toEqual([...ITEM_COUNT_KEYS].sort())
	})

	it("starts a copy job with nothing counted", () => {
		const { counts } = createCopyJob("job", { uuid: null, name: "Drive" }, 1)

		expect(Object.values(counts).every(value => value === 0)).toBe(true)
	})
})
