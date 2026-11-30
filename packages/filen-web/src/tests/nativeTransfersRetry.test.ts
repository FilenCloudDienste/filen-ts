// The desktop app's native rows: a failed one retries through main, which kept its source, and one that failed on the
// network restarts once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopTransfer, DesktopTransferError } from "@filen/shared/desktop"
import { testUuid } from "@/tests/support/uuid"

const { bridge, toastError } = vi.hoisted(() => ({
	bridge: {
		transfers: {
			onEvents: () => () => undefined,
			retry: vi.fn<(ids: string[]) => Promise<unknown>>()
		},
		offline: {
			retry: vi.fn<(uuids: string[]) => Promise<unknown>>()
		}
	},
	toastError: vi.fn()
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => bridge }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError, loading: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: vi.fn() }))

import { setSdkRejectionObserver } from "@/lib/sdk/sessionHealth"
import { applyNativeEvent, retryNativeTransfers, startNativeTransfersFeed } from "@/features/transfers/lib/nativeTransfers"
import { canRetry, canUploadAgain } from "@/features/transfers/lib/retry"
import { retryTransfers } from "@/features/transfers/lib/retryActions"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"

const NETWORK = { code: "unknown", kind: "Reqwest" } as const

function native(id: string, overrides: Partial<DesktopTransfer> = {}): DesktopTransfer {
	return {
		id,
		direction: "upload",
		kind: "file",
		origin: "page",
		group: testUuid("group"),
		name: `${id}.txt`,
		parentUuid: testUuid("parent"),
		size: 10,
		bytes: 0,
		files: null,
		paused: false,
		startedAt: 5,
		revealable: false,
		...overrides
	}
}

function failed(id: string, error: DesktopTransferError = NETWORK, overrides?: Partial<DesktopTransfer>) {
	applyNativeEvent({ t: "added", transfers: [native(id, { group: testUuid(`g-${id}`), ...overrides })] })
	applyNativeEvent({ t: "settled", id, outcome: "error", error })
}

function row(id: string): Transfer | undefined {
	return useTransfersStore.getState().transfers.find(transfer => transfer.id === id)
}

let stopFeed: () => void = () => undefined
const evidence = vi.fn()
let stopObserver: () => void = () => undefined

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(1_800_000_000_000)
	vi.clearAllMocks()
	stopFeed()
	useTransfersStore.setState({ transfers: [], uploadBatches: {}, speedSamples: [], rowSpeedSamples: {}, batchSpeedSamples: {} })
	stopFeed = startNativeTransfersFeed()
	stopObserver = setSdkRejectionObserver(evidence)
})

afterEach(() => {
	stopObserver()
	vi.useRealTimers()
})

describe("native rows' retry payload", () => {
	it("a failed native upload or download row offers Retry with a native payload", () => {
		failed("up")
		failed("down", NETWORK, { direction: "download", parentUuid: null, revealable: true })

		for (const id of ["up", "down"]) {
			const transfer = row(id)

			expect(transfer).toMatchObject({ status: "error", retry: { kind: "native", id } })
			expect(transfer !== undefined && canRetry(transfer)).toBe(true)
			expect(transfer !== undefined && canUploadAgain(transfer)).toBe(false)
		}
	})

	it("flags a native row that failed with a network-class kind", () => {
		failed("net")
		failed("local", { code: "localMissing" })

		expect(row("net")?.networkFailedAt).toBe(Date.now())
		expect(row("local")?.networkFailedAt).toBeUndefined()
		expect(row("local")?.retry).toEqual({ kind: "native", id: "local" })
	})

	it("gives an offline-store row no retry payload and no network flag, and Retry for its item", () => {
		failed("kept", NETWORK, { direction: "download", origin: "offline", parentUuid: null, itemUuid: testUuid("item") })

		const transfer = row("kept")

		expect(transfer).toMatchObject({ status: "error", offline: true, offlineItem: testUuid("item") })
		expect(transfer?.retry).toBeUndefined()
		expect(transfer?.networkFailedAt).toBeUndefined()
		expect(transfer !== undefined && canRetry(transfer)).toBe(true)
	})

	it("an offline-store row's Retry re-checks its item through the store and leaves the list", async () => {
		bridge.offline.retry.mockResolvedValue({ ok: true, value: null })
		failed("one", NETWORK, { direction: "download", origin: "offline", parentUuid: null, itemUuid: testUuid("item") })
		failed("two", NETWORK, { direction: "download", origin: "offline", parentUuid: null, itemUuid: testUuid("item") })

		retryTransfers([row("one"), row("two")].filter(transfer => transfer !== undefined))

		await vi.waitFor(() => {
			expect(row("one")).toBeUndefined()
		})
		expect(row("two")).toBeUndefined()
		expect(bridge.offline.retry.mock.calls).toEqual([[[testUuid("item")]]])
		expect(bridge.transfers.retry).not.toHaveBeenCalled()
	})

	it("an offline-store row the store refused to retry keeps its error and says why", async () => {
		bridge.offline.retry.mockResolvedValue({ ok: false, error: { code: "hostUnavailable" } })
		failed("one", NETWORK, { direction: "download", origin: "offline", parentUuid: null, itemUuid: testUuid("item") })

		retryTransfers([row("one")].filter(transfer => transfer !== undefined))

		await vi.waitFor(() => {
			expect(toastError).toHaveBeenCalled()
		})
		expect(row("one")).toMatchObject({ status: "error" })
	})

	it("gives a drag-out row no retry", () => {
		failed("drag", NETWORK, { direction: "download", origin: "drag", parentUuid: null })

		expect(row("drag")).toMatchObject({ status: "error" })
		expect(row("drag")?.retry).toBeUndefined()
		expect(row("drag")?.networkFailedAt).toBeUndefined()
	})

	it("gives an open-in-app row no retry payload and no network flag", () => {
		failed("save", NETWORK, { origin: "open" })
		failed("copy", NETWORK, { direction: "download", origin: "open", parentUuid: null })

		for (const id of ["save", "copy"]) {
			expect(row(id)).toMatchObject({ status: "error" })
			expect(row(id)?.retry).toBeUndefined()
			expect(row(id)?.networkFailedAt).toBeUndefined()
		}
	})

	it("an SDK failure is connectivity evidence, a host-local one is not", () => {
		failed("net")
		failed("local", { code: "localMissing" })

		expect(evidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ species: "sdk", kind: "Reqwest" }))
	})
})

describe("retryNativeTransfers", () => {
	it("Retry re-issues through the bridge, drops the re-issued rows and keeps skipped ones without Retry", async () => {
		failed("a")
		failed("b")
		bridge.transfers.retry.mockResolvedValue({ ok: true, value: { status: "started", ids: ["n1"], skipped: [1] } })

		const rows = [row("a"), row("b")].flatMap(transfer => transfer ?? [])

		retryTransfers(rows)
		await vi.waitFor(() => {
			expect(row("a")).toBeUndefined()
		})

		expect(bridge.transfers.retry).toHaveBeenCalledExactlyOnceWith(["a", "b"])
		expect(row("b")).toMatchObject({ status: "error", error: expect.anything() as unknown })
		expect(row("b")?.retry).toBeUndefined()
		expect(row("b")?.networkFailedAt).toBeUndefined()
	})

	it("keeps every row and toasts when the bridge refuses", async () => {
		failed("a")
		bridge.transfers.retry.mockResolvedValue({ ok: false, error: { code: "unauthenticated" } })

		const before = row("a")

		toastError.mockClear()
		await retryNativeTransfers(before === undefined ? [] : [before])

		expect(row("a")).toBe(before)
		expect(toastError).toHaveBeenCalledOnce()
	})

	it("an auto-restarted native row that fails on the network again is not flagged", async () => {
		failed("a")
		bridge.transfers.retry.mockResolvedValue({ ok: true, value: { status: "started", ids: ["n1"], skipped: [] } })

		const first = row("a")

		await retryNativeTransfers(first === undefined ? [] : [first], { autoRestarted: true })
		failed("n1")

		expect(row("n1")).toMatchObject({ status: "error", retry: { kind: "native", id: "n1", autoRestarted: true } })
		expect(row("n1")?.networkFailedAt).toBeUndefined()

		// A manual Retry of it may restart once more.
		bridge.transfers.retry.mockResolvedValue({ ok: true, value: { status: "started", ids: ["n2"], skipped: [] } })

		const second = row("n1")

		await retryNativeTransfers(second === undefined ? [] : [second])
		failed("n2")

		expect(row("n2")?.networkFailedAt).toBe(Date.now())
	})

	it("a restarted row that failed before main answered is marked, not flagged", async () => {
		failed("a")

		const first = row("a")

		bridge.transfers.retry.mockImplementation(() => {
			failed("n1")

			return Promise.resolve({ ok: true, value: { status: "started", ids: ["n1"], skipped: [] } })
		})

		await retryNativeTransfers(first === undefined ? [] : [first], { autoRestarted: true })

		expect(row("n1")).toMatchObject({ retry: { kind: "native", id: "n1", autoRestarted: true } })
		expect(row("n1")?.networkFailedAt).toBeUndefined()
	})
})
