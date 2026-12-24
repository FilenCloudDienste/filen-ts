import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { useTransfersStore, type Transfer, type UploadBatchRef } from "@/features/transfers/store/useTransfersStore"
import {
	parsePendingRowKey,
	pendingCancelSubject,
	pendingJobIds,
	pendingJobSpeed,
	pendingCancelTargets,
	pendingDismissTargets,
	pendingFailedCount,
	pendingGroupProgress,
	pendingGroupSpeed,
	pendingRowCount,
	pendingRunFigures,
	pendingSummaryFigures,
	pendingSummarySamples,
	pendingRowGroup,
	pendingRowOrderId,
	pendingUploadRowKeys
} from "@/features/drive/lib/pendingUploads.logic"
import { TRANSFER_GROUP } from "@/features/transfers/lib/order"
import { makeTransfer } from "@/tests/fixtures/transfers"
import { createCopyJob } from "@/features/drive/lib/copy.logic"

const DIR = "dir-uuid"
const OTHER_DIR = "other-dir-uuid"

function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

function store() {
	return useTransfersStore.getState()
}

function plainRun(id: string, parentUuid: string | null = DIR): UploadBatchRef {
	const ref = { id, parentUuid }

	store().startUploadBatch(ref)

	return ref
}

function directoryRun(id: string, directoryName: string, parentUuid: string | null = DIR): UploadBatchRef {
	const ref = { id, parentUuid, directoryName }

	store().startUploadBatch(ref)

	return ref
}

function addUpload(id: string, batch: UploadBatchRef | undefined, overrides: Partial<Transfer> = {}): void {
	const transfer = makeTransfer({ id, name: `${id}.txt`, ...overrides })

	store().add(batch === undefined ? transfer : { ...transfer, batch })
}

const NO_WAITING: ReadonlySet<string> = new Set()

function keys(parentUuid: string | null = DIR, waiting: ReadonlySet<string> = NO_WAITING) {
	return pendingUploadRowKeys(store(), parentUuid, waiting)
}

beforeEach(() => {
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
})

afterEach(() => {
	vi.useRealTimers()
})

describe("pendingUploadRowKeys — order by state", () => {
	it("puts running units active first, then queued, then paused, each in start order", () => {
		store().startUploadBatch({ id: "tree", parentUuid: DIR, directoryName: "Photos" }, undefined, { scanning: true })

		const run = plainRun("run")

		addUpload("paused", run)
		addUpload("moving", run)
		store().setPaused("paused", true)

		expect(keys()).toEqual(["upload:moving", "directory:tree", "upload:paused"])
		expect(keys().map(key => pendingRowGroup(store(), key, NO_WAITING))).toEqual([
			TRANSFER_GROUP.active,
			TRANSFER_GROUP.queued,
			TRANSFER_GROUP.paused
		])
	})

	it("puts a drive job waiting for the archive slot after the units that move", () => {
		store().add(makeTransfer({ id: "job", direction: "compress", status: "compressing", parentUuid: DIR }))
		addUpload("a", plainRun("run"))

		const waiting = new Set(["job"])

		expect(keys(DIR, waiting)).toEqual(["upload:a", "job:job"])
		expect(pendingRowGroup(store(), "job:job", waiting)).toBe(TRANSFER_GROUP.queued)
		expect(keys()).toEqual(["job:job", "upload:a"])
	})

	it("moves only the unit whose state changed, and back once it resumes", () => {
		const run = plainRun("run")

		addUpload("a", run)
		addUpload("b", run)
		addUpload("c", run)
		store().setPaused("a", true)

		expect(keys()).toEqual(["upload:b", "upload:c", "upload:a"])

		store().setPaused("a", false)

		expect(keys()).toEqual(["upload:a", "upload:b", "upload:c"])
	})

	it("does not reorder on a progress tick", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })
		addUpload("b", run, { size: 1_000 })
		store().setPaused("a", true)

		const before = keys()

		store().setProgress("b", 900)

		expect(keys()).toEqual(before)
	})

	it("keeps a unit's order id when it fails, so the move is followed", () => {
		expect(pendingRowOrderId("failedUpload:a")).toBe(pendingRowOrderId("upload:a"))
		expect(pendingRowOrderId("failedDirectory:t")).toBe(pendingRowOrderId("directory:t"))
		expect(pendingRowOrderId("job:j")).toBe("job:j")
		expect(pendingRowOrderId("upload:a")).not.toBe(pendingRowOrderId("directory:a"))
	})

	it("puts an upload that fails after the running ones, in the failed group", () => {
		const run = plainRun("run")

		addUpload("a", run)
		addUpload("b", run)
		store().settle("a", "error", sdkDto("Timeout"))

		expect(keys()).toEqual(["upload:b", "failedUpload:a"])
		expect(keys().map(key => pendingRowGroup(store(), key, NO_WAITING))).toEqual([TRANSFER_GROUP.active, TRANSFER_GROUP.failed])
	})

	it("gives the summary rows their own group", () => {
		expect(pendingRowGroup(store(), "uploading", NO_WAITING)).toBe(TRANSFER_GROUP.active)
		expect(pendingRowGroup(store(), "failed", NO_WAITING)).toBe(TRANSFER_GROUP.failed)
	})
})

describe("pendingUploadRowKeys — grouping", () => {
	it("gives each of up to three running uploads its own row, in start order", () => {
		const run = plainRun("run")

		addUpload("a", run)
		addUpload("b", run)
		addUpload("c", run)

		expect(keys()).toEqual(["upload:a", "upload:b", "upload:c"])
	})

	it("folds four or more running uploads into one summary row", () => {
		const run = plainRun("run")

		for (const id of ["a", "b", "c", "d"]) {
			addUpload(id, run)
		}

		expect(keys()).toEqual(["uploading"])
	})

	it("counts runs started separately together, as the directory shows them together", () => {
		addUpload("a", plainRun("first"))
		addUpload("b", plainRun("second"))
		addUpload("c", plainRun("third"))
		addUpload("d", plainRun("fourth"))

		expect(keys()).toEqual(["uploading"])
	})

	it("gives a directory upload ONE row for its top-level directory, however many files it holds", () => {
		const tree = directoryRun("tree", "Photos")

		for (let index = 0; index < 50; index++) {
			addUpload(`file-${String(index)}`, tree)
		}

		expect(keys()).toEqual(["directory:tree"])
	})

	it("shows a directory upload's row before any of its files started", () => {
		directoryRun("tree", "Photos")

		expect(keys()).toEqual(["directory:tree"])
		expect(pendingRowCount(store(), DIR) > 0).toBe(true)
	})

	it("counts a directory upload as one unit toward the summary threshold", () => {
		directoryRun("tree-1", "A")
		directoryRun("tree-2", "B")

		const run = plainRun("run")

		addUpload("a", run)

		expect(keys()).toEqual(["directory:tree-1", "directory:tree-2", "upload:a"])

		addUpload("b", run)

		expect(keys()).toEqual(["uploading"])
	})

	it("leaves out uploads into other directories, downloads, and uploads that are not a drive run", () => {
		addUpload("elsewhere", plainRun("other", OTHER_DIR))
		addUpload("chat-attachment", undefined)
		store().add({ ...makeTransfer({ id: "download", direction: "download", status: "downloading" }) })

		expect(keys()).toEqual([])
		expect(pendingRowCount(store(), DIR) > 0).toBe(false)
		expect(keys(OTHER_DIR)).toEqual(["upload:elsewhere"])
	})

	it("keys the root listing as null", () => {
		addUpload("a", plainRun("run", null))

		expect(keys(null)).toEqual(["upload:a"])
		expect(keys()).toEqual([])
	})

	it("drops a finished upload's row and keeps a failed one, after the running rows", () => {
		const run = plainRun("run")

		addUpload("a", run)
		addUpload("b", run)
		addUpload("c", run)
		store().settle("a", "done")
		store().settle("b", "error", sdkDto("Timeout"))

		expect(keys()).toEqual(["upload:c", "failedUpload:b"])
	})

	it("drops a cancelled upload's row", () => {
		const run = plainRun("run")

		addUpload("a", run)
		store().settle("a", "cancelled")
		store().remove("a")

		expect(keys()).toEqual([])
	})

	it("keeps failed uploads after their run ended, folding four or more into one row", () => {
		const run = plainRun("run")

		for (const id of ["a", "b", "c", "d"]) {
			addUpload(id, run)
			store().settle(id, "error", sdkDto("Timeout"))
		}

		store().endUploadBatch(run.id)

		expect(keys()).toEqual(["failed"])
		expect(pendingFailedCount(store(), DIR)).toBe(4)
		expect(pendingRowCount(store(), DIR) > 0).toBe(true)
	})

	it("keeps a directory upload that ended with failures as a failed row, and drops one that ended clean", () => {
		const failedTree = directoryRun("failed-tree", "A")
		const cleanTree = directoryRun("clean-tree", "B")

		addUpload("a", failedTree)
		addUpload("b", cleanTree)
		store().settle("a", "error", sdkDto("Timeout"))
		store().settle("b", "done")

		expect(keys()).toEqual(["directory:failed-tree", "directory:clean-tree"])

		store().endUploadBatch(failedTree.id)
		store().endUploadBatch(cleanTree.id)

		expect(keys()).toEqual(["failedDirectory:failed-tree"])
	})

	it("drops a cancelled directory upload's row when it ends, failures and all", () => {
		const tree = directoryRun("tree", "A")

		store().failUploadBatchItems(tree.id, 1, sdkDto("Timeout"))
		store().cancelUploadBatches(new Set([tree.id]))
		store().endUploadBatch(tree.id)

		expect(keys()).toEqual([])
	})

	it("returns equal keys across a progress tick, so the listing's shallow read does not change", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })

		const before = keys()

		store().setProgress("a", 500)

		expect(keys()).toEqual(before)
	})

	it("counts the rows pendingUploadRowKeys gives, in every state", () => {
		const run = plainRun("run")

		expect(pendingRowCount(store(), DIR)).toBe(keys().length)

		addUpload("a", run)

		expect(pendingRowCount(store(), DIR) > 0).toBe(true)

		store().settle("a", "done")
		store().endUploadBatch(run.id)

		expect(keys()).toEqual([])
		expect(pendingRowCount(store(), DIR) > 0).toBe(false)
	})
})

describe("parsePendingRowKey", () => {
	it("reads every kind back with its id", () => {
		expect(parsePendingRowKey("upload:a")).toEqual({ kind: "upload", id: "a" })
		expect(parsePendingRowKey("failedUpload:a")).toEqual({ kind: "failedUpload", id: "a" })
		expect(parsePendingRowKey("directory:t")).toEqual({ kind: "directory", id: "t" })
		expect(parsePendingRowKey("failedDirectory:t")).toEqual({ kind: "failedDirectory", id: "t" })
		expect(parsePendingRowKey("job:j")).toEqual({ kind: "job", id: "j" })
		expect(parsePendingRowKey("uploading")).toEqual({ kind: "uploading", id: "" })
		expect(parsePendingRowKey("failed")).toEqual({ kind: "failed", id: "" })
	})
})

describe("run totals — the summary and directory rows' figures", () => {
	it("sums the files and bytes of every running run into the directory, and nothing else", () => {
		const first = plainRun("first")
		const tree = directoryRun("tree", "A")

		addUpload("a", first, { size: 1_000 })
		addUpload("b", tree, { size: 3_000 })
		addUpload("elsewhere", plainRun("other", OTHER_DIR), { size: 9_000 })
		store().setProgress("a", 400)
		store().setProgress("b", 600)

		expect(pendingSummaryFigures(store(), DIR)).toEqual({ files: 2, jobs: 0, bytes: 4_000, transferred: 1_000 })
		expect(pendingRunFigures(store(), tree.id)).toEqual({ files: 1, jobs: 0, bytes: 3_000, transferred: 600 })
	})

	it("keeps a finished file's bytes, so the run's progress never moves backwards", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })
		addUpload("b", run, { size: 1_000 })
		store().setProgress("a", 900)
		store().setProgress("b", 100)

		const before = pendingGroupProgress(pendingSummaryFigures(store(), DIR), 0).percent

		// The last tick before the settle can be short of the size; the done file still counts whole.
		store().settle("a", "done")
		store().remove("a")

		const after = pendingSummaryFigures(store(), DIR)

		expect(after).toEqual({ files: 1, jobs: 0, bytes: 2_000, transferred: 1_100 })
		expect(pendingGroupProgress(after, 0).percent).toBeGreaterThan(before)
	})

	it("takes a failed file's size out of what is left, and a cancelled one out of the run", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })
		addUpload("b", run, { size: 2_000 })
		addUpload("c", run, { size: 4_000 })
		store().setProgress("a", 500)
		store().setProgress("b", 500)
		store().settle("a", "error", sdkDto("Timeout"))
		store().settle("b", "cancelled")

		expect(pendingSummaryFigures(store(), DIR)).toEqual({ files: 1, jobs: 0, bytes: 4_000, transferred: 0 })
		expect(store().uploadBatches[run.id]).toMatchObject({ failed: 1, error: sdkDto("Timeout") })
	})

	it("counts a settle once, ignoring a second settle of an already finished row", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })
		store().settle("a", "error", sdkDto("Timeout"))
		store().settle("a", "error", sdkDto("Timeout"))

		expect(store().uploadBatches[run.id]).toMatchObject({ failed: 1, settledFiles: 1, failedBytes: 1_000 })
	})

	it("keeps one rolling window per run over its cumulative bytes, which the aging tick prunes", () => {
		vi.useFakeTimers()
		vi.setSystemTime(0)

		const run = plainRun("run")

		addUpload("a", run, { size: 10_000 })
		addUpload("b", run, { size: 10_000 })
		store().setProgress("a", 1_000)
		vi.setSystemTime(1_000)
		store().setProgress("b", 1_000)
		vi.setSystemTime(2_000)
		store().setProgress("a", 3_000)

		const samples = pendingSummarySamples(store(), DIR)

		expect(samples).toEqual([
			[
				{ timestamp: 0, totalBytes: 1_000 },
				{ timestamp: 1_000, totalBytes: 2_000 },
				{ timestamp: 2_000, totalBytes: 4_000 }
			]
		])
		// 3,000 bytes over 2 s, whichever file moved them.
		expect(pendingGroupSpeed(samples, 2_000)).toBe(1_500)

		vi.setSystemTime(60_000)
		store().pruneSpeedSamples()

		expect(pendingSummarySamples(store(), DIR)).toEqual([])
	})

	it("reports percent and a stepped time left from the measured speed", () => {
		expect(pendingGroupProgress({ files: 2, jobs: 0, bytes: 4_000, transferred: 1_000 }, 100)).toEqual({
			percent: 25,
			etaSeconds: 30
		})
		expect(pendingGroupProgress({ files: 2, jobs: 0, bytes: 4_000, transferred: 1_000 }, 0)).toEqual({
			percent: 25,
			etaSeconds: null
		})
		expect(pendingGroupProgress({ files: 0, jobs: 0, bytes: 0, transferred: 0 }, 100)).toEqual({ percent: 0, etaSeconds: null })
	})
})

describe("pendingCancelTargets / pendingDismissTargets", () => {
	it("cancels a single upload by its id", () => {
		addUpload("a", plainRun("run"))

		expect(pendingCancelTargets(store(), "upload:a", DIR)).toEqual({
			transferIds: new Set(["a"]),
			batchIds: new Set(),
			jobIds: new Set()
		})
	})

	// A directory run's one row stands for all of its files, which have none.
	it("cancels a directory upload through its run's own row", () => {
		directoryRun("tree", "A")
		directoryRun("other-tree", "B")

		expect(pendingCancelTargets(store(), "directory:tree", DIR)).toEqual({
			transferIds: new Set(["tree"]),
			batchIds: new Set(["tree"]),
			jobIds: new Set()
		})
	})

	it("cancels every running run into the directory from the summary row, and nothing elsewhere", () => {
		const first = plainRun("first")

		directoryRun("tree", "A")
		addUpload("a", first)
		addUpload("done", first)
		store().settle("done", "done")
		addUpload("elsewhere", plainRun("other", OTHER_DIR))

		expect(pendingCancelTargets(store(), "uploading", DIR)).toEqual({
			transferIds: new Set(["a", "tree"]),
			batchIds: new Set(["first", "tree"]),
			jobIds: new Set()
		})
	})

	it("cancels nothing from a failed row", () => {
		expect(pendingCancelTargets(store(), "failed", DIR)).toEqual({ transferIds: new Set(), batchIds: new Set(), jobIds: new Set() })
	})

	it("dismisses every failed unit into the directory from the failed summary row", () => {
		const run = plainRun("run")
		const tree = directoryRun("tree", "A")

		addUpload("a", run)
		addUpload("running", run)
		addUpload("b", plainRun("other", OTHER_DIR))
		store().settle("a", "error", sdkDto("Timeout"))
		store().settle("b", "error", sdkDto("Timeout"))
		store().failUploadBatchItems(tree.id, 1)
		store().endUploadBatch(tree.id)

		expect(pendingDismissTargets(store(), "failed", DIR)).toEqual({
			transferIds: new Set(["a"]),
			batchIds: new Set(["tree"]),
			jobIds: new Set()
		})
		expect(pendingDismissTargets(store(), "failedUpload:a", DIR)).toEqual({
			transferIds: new Set(["a"]),
			batchIds: new Set(),
			jobIds: new Set()
		})
		expect(pendingDismissTargets(store(), "failedDirectory:tree", DIR)).toEqual({
			transferIds: new Set(),
			batchIds: new Set(["tree"]),
			jobIds: new Set()
		})
	})
})

describe("pendingCancelSubject", () => {
	it("names what a confirm would stop, and nothing once it is gone", () => {
		const tree = directoryRun("tree", "Photos")

		addUpload("a", plainRun("run"))
		addUpload("b", tree)

		expect(pendingCancelSubject(store(), "upload:a", DIR)).toEqual({ name: "a.txt" })
		expect(pendingCancelSubject(store(), "directory:tree", DIR)).toEqual({ name: "Photos" })
		expect(pendingCancelSubject(store(), "uploading", DIR)).toEqual({ files: 2, jobs: 0, kept: null, archives: 0 })

		store().settle("a", "done")
		store().cancelUploadBatches(new Set([tree.id]))

		expect(pendingCancelSubject(store(), "upload:a", DIR)).toBeNull()
		expect(pendingCancelSubject(store(), "directory:tree", DIR)).toBeNull()
	})

	it("has the summary's confirm stand while directory runs without files are left, and close with the last", () => {
		directoryRun("tree-1", "A")
		directoryRun("tree-2", "B")

		expect(pendingCancelSubject(store(), "uploading", DIR)).toEqual({ files: 0, jobs: 0, kept: null, archives: 0 })

		store().cancelUploadBatches(new Set(["tree-1", "tree-2"]))

		expect(pendingCancelSubject(store(), "uploading", DIR)).toBeNull()
	})
})

describe("store — removeMany and removeUploadBatches", () => {
	it("removes many rows and runs in one update each", () => {
		const run = plainRun("run")
		const listener = vi.fn()

		addUpload("a", run)
		addUpload("b", run)
		addUpload("c", run)

		const unsubscribe = useTransfersStore.subscribe(listener)

		store().removeMany(new Set(["a", "b"]))
		store().removeUploadBatches(new Set([run.id]))
		unsubscribe()

		expect(listener).toHaveBeenCalledTimes(2)
		expect(store().transfers.map(transfer => transfer.id)).toEqual(["c"])
		expect(store().uploadBatches).toEqual({})
	})
})

function addJob(id: string, parentUuid: string | null = DIR, overrides: Partial<Transfer> = {}): void {
	store().add(makeTransfer({ id, name: `${id} job`, direction: "copy", status: "copying", parentUuid, ...overrides }))
}

describe("drive jobs into the directory", () => {
	it("gives a running job of every kind its own row, after the uploads, and none once it settles", () => {
		addUpload("a", plainRun("run"))
		addJob("copy")
		addJob("compress", DIR, { direction: "compress", status: "compressing" })
		addJob("extract", DIR, { direction: "extract", status: "extracting", paused: true })
		addJob("elsewhere", OTHER_DIR, { direction: "extract", status: "extracting" })

		expect(keys()).toEqual(["uploading"])

		store().settle("compress", "done")
		store().settle("extract", "error", sdkDto("Timeout"))

		expect(keys()).toEqual(["upload:a", "job:copy"])
		expect(pendingRowCount(store(), DIR)).toBe(2)

		store().settle("copy", "error", sdkDto("Timeout"))

		expect(keys()).toEqual(["upload:a"])
	})

	it("counts jobs toward the summary threshold and its figures", () => {
		const run = plainRun("run")

		addUpload("a", run, { size: 1_000 })
		addUpload("b", run, { size: 1_000 })
		addJob("job-1", DIR, { size: 4_000 })
		addJob("job-2", DIR, { size: 2_000, direction: "extract", status: "extracting" })
		store().setProgress("job-1", 1_000)

		expect(keys()).toEqual(["uploading"])
		expect(pendingSummaryFigures(store(), DIR)).toEqual({ files: 2, jobs: 2, bytes: 8_000, transferred: 1_000 })
		expect(pendingJobIds(store(), DIR)).toEqual(["job-1", "job-2"])
		expect(pendingCancelSubject(store(), "uploading", DIR)).toEqual({ files: 2, jobs: 2, kept: "copiedOrExtracted", archives: 0 })
	})

	it("tells the summary's confirm what its stopped jobs leave behind", () => {
		addJob("copy-1")
		addJob("copy-2")
		addJob("compress", DIR, { direction: "compress", status: "compressing" })
		addJob("elsewhere", OTHER_DIR, { direction: "extract", status: "extracting" })

		expect(pendingCancelSubject(store(), "uploading", DIR)).toEqual({ files: 0, jobs: 3, kept: "copied", archives: 1 })

		store().settle("copy-1", "done")
		store().settle("copy-2", "done")
		addJob("compress-2", DIR, { direction: "compress", status: "compressing" })
		addJob("compress-3", DIR, { direction: "compress", status: "compressing" })
		addJob("extract", DIR, { direction: "extract", status: "extracting" })

		expect(pendingCancelSubject(store(), "uploading", DIR)).toEqual({ files: 0, jobs: 4, kept: "extracted", archives: 3 })
	})

	it("stops the summary's jobs through their own cancel, and a job row through its prompt", () => {
		const run = plainRun("run")

		for (const id of ["a", "b", "c"]) {
			addUpload(id, run)
		}

		addJob("job", DIR, { direction: "compress", status: "compressing" })

		expect(pendingCancelTargets(store(), "uploading", DIR)).toEqual({
			transferIds: new Set(["a", "b", "c"]),
			batchIds: new Set([run.id]),
			jobIds: new Set(["job"])
		})
		expect(pendingCancelTargets(store(), "job:job", DIR)).toEqual({ transferIds: new Set(), batchIds: new Set(), jobIds: new Set() })
	})
})

describe("pendingJobSpeed", () => {
	it("adds up the running jobs' own rates, skipping paused and unknown ones", () => {
		const running = { ...createCopyJob("a", { uuid: DIR, name: "Dir" }, 1), bytesPerSecond: 100 }
		const paused = { ...createCopyJob("b", { uuid: DIR, name: "Dir" }, 1), bytesPerSecond: 50, paused: true }

		expect(pendingJobSpeed({ a: running, b: paused }, ["a", "b", "gone"])).toBe(100)
	})
})

describe("directory runs in the listing", () => {
	it("drops a cancelled directory run's row at once, before its files have all stopped", () => {
		directoryRun("tree", "A")
		directoryRun("kept", "B")
		store().cancelUploadBatches(new Set(["tree"]))

		expect(keys()).toEqual(["directory:kept"])
		expect(pendingSummaryFigures(store(), DIR)).toMatchObject({ files: 0 })
	})

	it("sizes a run from its start, before any of its files has started", () => {
		store().startUploadBatch({ id: "tree", parentUuid: DIR, directoryName: "A" }, { files: 3, bytes: 900 })

		expect(pendingRunFigures(store(), "tree")).toEqual({ files: 3, jobs: 0, bytes: 900, transferred: 0 })
	})
})
