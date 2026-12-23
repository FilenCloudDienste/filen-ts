import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { activeStatusLabelKey, retryStatusLabelKey } from "@/features/transfers/components/transferRow.logic"
import { rowOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { DownloadReporter } from "@/lib/sw/downloadReporter"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { PROGRESS_THROTTLE_MS } from "@filen/shared/throttle"
import type { SwDownloadStatus } from "@/lib/sw/protocol"
import { makeTransfer } from "@/tests/fixtures/transfers"

function store() {
	return useTransfersStore.getState()
}

function row(id: string): Transfer | undefined {
	return store().transfers.find(transfer => transfer.id === id)
}

beforeEach(() => {
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
})

afterEach(() => {
	vi.useRealTimers()
})

describe("transfers store: retry state", () => {
	it("sets a row's state from a batch and clears it with null", () => {
		store().add(makeTransfer({ id: "a" }))

		store().setProgressMany({}, { a: "waitingForNetwork" })

		expect(row("a")?.retryState).toBe("waitingForNetwork")

		store().setProgressMany({}, { a: null })

		expect(row("a")?.retryState).toBeUndefined()
	})

	it("keeps it while bytes move: other chunks move while one waits, and the SDK says a state once", () => {
		store().add(makeTransfer({ id: "a" }))
		store().setProgressMany({}, { a: "retrying" })

		store().setProgressMany({ a: 10 })

		expect(row("a")).toMatchObject({ bytesTransferred: 10, retryState: "retrying" })

		store().setProgressMany({ a: 20 }, { a: null })

		expect(row("a")).toMatchObject({ bytesTransferred: 20 })
		expect(row("a")?.retryState).toBeUndefined()
	})

	it("writes nothing for a state that changes nothing", () => {
		store().add(makeTransfer({ id: "a" }))
		store().setProgressMany({}, { a: "retrying" })

		const before = store().transfers

		store().setProgressMany({}, { a: "retrying", missing: "retrying" })

		expect(store().transfers).toBe(before)
	})

	it("drops it when the row settles, and ignores a late state for a settled row", () => {
		store().add(makeTransfer({ id: "a" }))
		store().setProgressMany({}, { a: "waitingForNetwork" })

		store().settle("a", "error")

		expect(row("a")?.retryState).toBeUndefined()

		store().setProgressMany({}, { a: "retrying" })

		expect(row("a")?.retryState).toBeUndefined()
	})

	it("shows a directory run's files on its row, waiting for the network first, until none is held", () => {
		store().startUploadBatch({ id: "run", parentUuid: null, directoryName: "Photos" }, { files: 2, bytes: 200 })
		store().startRunFile({ id: "f1", batchId: "run", size: 100, counted: 100 })
		store().startRunFile({ id: "f2", batchId: "run", size: 100, counted: 100 })

		store().setProgressMany({}, { f1: "retrying" })

		expect(row("run")?.retryState).toBe("retrying")

		store().setProgressMany({}, { f2: "waitingForNetwork" })

		expect(row("run")?.retryState).toBe("waitingForNetwork")

		// Bytes keep it; the SDK's resume clears it.
		store().setProgressMany({ f2: 50 })

		expect(row("run")?.retryState).toBe("waitingForNetwork")

		store().setProgressMany({}, { f2: null })

		expect(row("run")?.retryState).toBe("retrying")

		store().settleRunFile("f1", "done")

		expect(row("run")?.retryState).toBeUndefined()
	})

	it("takes a native row's state with each of its figures", () => {
		store().add(makeTransfer({ id: "n", native: true }))

		store().applyNativeProgress([{ id: "n", size: 1_000, bytes: 0, retry: "waitingForNetwork" }])

		expect(row("n")?.retryState).toBe("waitingForNetwork")

		store().applyNativeProgress([{ id: "n", size: 1_000, bytes: 0 }])

		expect(row("n")?.retryState).toBeUndefined()
	})

	it("keeps a native snapshot row's state", () => {
		const transfer = rowOf(
			{
				id: "n",
				direction: "download",
				kind: "file",
				origin: "page",
				group: "g",
				name: "a.bin",
				parentUuid: null,
				size: 10,
				bytes: 0,
				paused: false,
				startedAt: 0,
				revealable: false,
				retry: "retrying"
			},
			undefined
		)

		expect(transfer.retryState).toBe("retrying")
	})
})

describe("row labels", () => {
	it("leads with the state, after a pause and the archive slot", () => {
		expect(activeStatusLabelKey("upload", false, false, "retrying")).toBe("transfersStatusRetrying")
		expect(activeStatusLabelKey("download", false, false, "waitingForNetwork")).toBe("transfersStatusWaitingForNetwork")
		expect(activeStatusLabelKey("upload", true, false, "retrying")).toBe("transfersStatusPaused")
		expect(activeStatusLabelKey("extract", false, true, "retrying")).toBe("transfersStatusWaitingForSlot")
		expect(activeStatusLabelKey("upload", false, false, null)).toBe("transfersStatusUploading")
	})

	it("names each state", () => {
		expect(retryStatusLabelKey("retrying")).toBe("transfersStatusRetrying")
		expect(retryStatusLabelKey("waitingForNetwork")).toBe("transfersStatusWaitingForNetwork")
	})
})

describe("service worker download reporter: retry state", () => {
	function watched() {
		const received: SwDownloadStatus[] = []
		const reporter = new DownloadReporter(8)

		reporter.attach(
			"a",
			{ postMessage: (status: SwDownloadStatus) => received.push(status), close: () => undefined } as unknown as MessagePort,
			true
		)

		return { received, stream: reporter.begin("a") }
	}

	it("says a state at once with the last figures, keeps it while bytes move, and drops it on resume", () => {
		vi.useFakeTimers()

		const { received, stream } = watched()

		stream.progress(10, 100)
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS)
		stream.network("waitingForNetwork")

		expect(received.at(-1)).toEqual({ type: "progress", bytes: 10, total: 100, retry: "waitingForNetwork" })

		// The same state again is no news.
		const count = received.length

		stream.network("waitingForNetwork")

		expect(received).toHaveLength(count)

		stream.progress(20, 100)
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS)

		expect(received.at(-1)).toEqual({ type: "progress", bytes: 20, total: 100, retry: "waitingForNetwork" })

		stream.network(null)

		expect(received.at(-1)).toEqual({ type: "progress", bytes: 20, total: 100 })
	})

	it("drops a state with the stream that set it, so another stream of the id never shows it", () => {
		vi.useFakeTimers()

		const received: SwDownloadStatus[] = []
		const reporter = new DownloadReporter(8)

		reporter.attach(
			"a",
			{ postMessage: (status: SwDownloadStatus) => received.push(status), close: () => undefined } as unknown as MessagePort,
			true
		)

		// A probe and the real fetch of one id.
		const probe = reporter.begin("a")
		const fetch = reporter.begin("a")

		probe.network("waitingForNetwork")
		probe.end({ type: "failed", error: plainErrorDTO("cut") })

		expect(received.at(-1)).toEqual({ type: "progress", bytes: 0, total: null })

		fetch.progress(50, 100)
		vi.advanceTimersByTime(PROGRESS_THROTTLE_MS)

		expect(received.at(-1)).toEqual({ type: "progress", bytes: 50, total: 100 })
	})
})
