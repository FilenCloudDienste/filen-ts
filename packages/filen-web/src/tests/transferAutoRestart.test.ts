// A transfer that failed on the network restarts once when Filen is reachable again, through the row's own Retry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { makeTransfer } from "@/tests/fixtures/transfers"

const { reachabilityMock, retryTransfers, fsaAvailable, nativeAvailable, listeners, confirmedListeners, net } = vi.hoisted(() => {
	const listeners: ((online: boolean) => void)[] = []
	const confirmedListeners: (() => void)[] = []
	const net = { online: true }

	return {
		listeners,
		confirmedListeners,
		net,
		reachabilityMock: {
			isOnline: () => net.online,
			subscribe: (listener: (online: boolean) => void) => {
				listeners.push(listener)

				return () => {
					listeners.splice(listeners.indexOf(listener), 1)
				}
			},
			subscribeConfirmed: (listener: () => void) => {
				confirmedListeners.push(listener)

				return () => {
					confirmedListeners.splice(confirmedListeners.indexOf(listener), 1)
				}
			}
		},
		retryTransfers: vi.fn(),
		fsaAvailable: vi.fn(() => false),
		nativeAvailable: vi.fn(() => false)
	}
})

vi.mock("@/lib/reachability", () => ({ reachability: reachabilityMock }))
vi.mock("@/features/transfers/lib/retryActions", () => ({ retryTransfers }))
vi.mock("@/features/drive/lib/saveDownload", () => ({ isFsaAvailable: fsaAvailable }))
vi.mock("@/features/transfers/lib/nativeHost", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/transfers/lib/nativeHost")>()),
	nativeTransfersAvailable: nativeAvailable
}))

const { bridgeRetry, bridgeUpload, bridgeDownload } = vi.hoisted(() => ({
	bridgeRetry: vi.fn<(ids: string[]) => Promise<unknown>>(),
	bridgeUpload: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	bridgeDownload: vi.fn<(...args: unknown[]) => Promise<unknown>>()
}))

vi.mock("@/lib/desktop", () => ({
	desktopBridge: () => ({
		transfers: { onEvents: () => () => undefined, retry: bridgeRetry, upload: bridgeUpload, download: bridgeDownload }
	})
}))
vi.mock("@/features/drive/lib/quota", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/quota")>()),
	ensureUploadQuota: () => Promise.resolve(true)
}))
vi.mock("@/queries/account", async importOriginal => ({
	...(await importOriginal<typeof import("@/queries/account")>()),
	accountQueryGet: () => ({ rootDirUuid: "root" })
}))

import { useTransfersStore, type Transfer, type TransferRetry } from "@/features/transfers/store/useTransfersStore"
import { settleTransferFailure } from "@/features/transfers/lib/settle"
import { startTransferAutoRestart } from "@/features/transfers/lib/autoRestart"
import { narrowItem } from "@/features/drive/lib/item"
import { mockSharedFile } from "@/tests/fixtures/sdk"

const NETWORK: ErrorDTO = { species: "sdk", kind: "Reqwest", label: "Reqwest", message: "connection reset" }
const UPLOAD: TransferRetry = { kind: "upload", file: new File(["x"], "a.txt") }

let stop: (() => void) | null = null

// `retry: null` fails it without a source.
function fail(id: string, dto: ErrorDTO = NETWORK, retry: TransferRetry | null = UPLOAD): void {
	const store = useTransfersStore.getState()

	store.add(makeTransfer({ id }))
	settleTransferFailure(store, id, dto, retry ?? undefined)
}

function row(id: string): Transfer | undefined {
	return useTransfersStore.getState().transfers.find(transfer => transfer.id === id)
}

// An online/offline flip with no confirmation that Filen answers (an interface event).
function flipUnconfirmed(online: boolean): void {
	net.online = online

	for (const listener of [...listeners]) {
		listener(online)
	}
}

function confirm(): void {
	for (const listener of [...confirmedListeners]) {
		listener()
	}
}

// A flip back online comes with the probe's reachable answer, as in the core.
function flip(online: boolean): void {
	flipUnconfirmed(online)

	if (online) {
		confirm()
	}
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(1_800_000_000_000)
	vi.clearAllMocks()
	net.online = true
	fsaAvailable.mockReturnValue(false)
	nativeAvailable.mockReturnValue(false)
	useTransfersStore.setState({ transfers: [] })
})

afterEach(() => {
	stop?.()
	stop = null
	vi.useRealTimers()
})

describe("flagging a network failure", () => {
	it("flags a row that failed on the network and kept a source with its failure time", () => {
		fail("a")

		expect(row("a")?.networkFailedAt).toBe(Date.now())
	})

	it("does not flag an API failure, a cancel, a row without a source, or an auto-restarted payload", () => {
		fail("api", { species: "sdk", kind: "Server", label: "Server", message: "boom" })
		fail("plain", plainErrorDTO("nope"))
		fail("cancel", { ...NETWORK, kind: "Cancelled" })
		fail("sourceless", NETWORK, null)
		fail("restarted", NETWORK, { ...UPLOAD, autoRestarted: true })

		expect(row("api")?.networkFailedAt).toBeUndefined()
		expect(row("plain")?.networkFailedAt).toBeUndefined()
		expect(row("cancel")).toBeUndefined()
		expect(row("sourceless")?.networkFailedAt).toBeUndefined()
		expect(row("restarted")?.networkFailedAt).toBeUndefined()
	})

	it("an auto-restarted transfer that fails on the network again is not flagged again", () => {
		fail("again", NETWORK, { ...UPLOAD, autoRestarted: true })

		expect(row("again")).toMatchObject({ status: "error", retry: { autoRestarted: true } })
		expect(row("again")?.networkFailedAt).toBeUndefined()
	})

	it("after a manual Retry, a network failure is flagged again", () => {
		fail("manual", NETWORK, { kind: "upload", file: UPLOAD.file })

		expect(row("manual")?.networkFailedAt).toBe(Date.now())
	})

	it("flags a directory run's failed file", () => {
		const store = useTransfersStore.getState()

		store.startUploadBatch({ id: "run", parentUuid: null, directoryName: "dir" }, { files: 1, bytes: 1 })
		store.startRunFile({ id: "f", batchId: "run", size: 1 })
		store.settleRunFile("f", "error", NETWORK, { name: "dir/a", parentUuid: null, file: UPLOAD.file, networkFailedAt: Date.now() })

		expect(row("f")?.networkFailedAt).toBe(Date.now())
	})
})

describe("restarting once Filen is reachable again", () => {
	it("restarts the rows that failed around the outage once Filen is reachable again", async () => {
		stop = startTransferAutoRestart()
		fail("a")
		fail("b")

		flip(false)
		flip(true)

		expect(retryTransfers).not.toHaveBeenCalled()

		await Promise.resolve()

		expect(retryTransfers).toHaveBeenCalledExactlyOnceWith([row("a"), row("b")], { autoRestarted: true })
	})

	it("waits for Filen to be confirmed reachable: an online flip alone restarts nothing", async () => {
		stop = startTransferAutoRestart()
		fail("a")

		flipUnconfirmed(false)
		flipUnconfirmed(true)
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()

		confirm()
		confirm()
		await Promise.resolve()

		expect(retryTransfers).toHaveBeenCalledExactlyOnceWith([row("a")], { autoRestarted: true })
	})

	it("a confirmation with no outage recorded, or while still offline, restarts nothing", async () => {
		stop = startTransferAutoRestart()
		fail("a")

		confirm()
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()

		flipUnconfirmed(false)
		confirm()
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()
	})

	it("an unconfirmed return then a second drop is one outage, dated from the first drop", async () => {
		stop = startTransferAutoRestart()
		fail("a")

		flipUnconfirmed(false)
		flipUnconfirmed(true)
		vi.advanceTimersByTime(60_000)
		flipUnconfirmed(false)
		flip(true)
		await Promise.resolve()

		expect(retryTransfers).toHaveBeenCalledExactlyOnceWith([row("a")], { autoRestarted: true })
	})

	it("does not restart a failure older than the outage and clears its flag", async () => {
		stop = startTransferAutoRestart()
		fail("old")

		vi.advanceTimersByTime(36_000)
		flip(false)
		flip(true)
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()
		expect(row("old")?.networkFailedAt).toBeUndefined()
		expect(row("old")?.status).toBe("error")
	})

	it("does nothing on a flip to online with no outage recorded, or on a flip to offline", async () => {
		stop = startTransferAutoRestart()
		fail("a")

		flip(true)
		await Promise.resolve()
		flip(false)
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()
		expect(row("a")?.networkFailedAt).toBe(Date.now())
	})

	it("restarts after one outage only: a second flip to online without a new outage restarts nothing", async () => {
		stop = startTransferAutoRestart()
		fail("a")

		flip(false)
		flip(true)
		await Promise.resolve()
		flip(true)
		await Promise.resolve()

		expect(retryTransfers).toHaveBeenCalledOnce()
	})

	it("leaves a download that would need the save picker for the user's own Retry", async () => {
		stop = startTransferAutoRestart()
		fsaAvailable.mockReturnValue(true)
		fail("dl", NETWORK, { kind: "download", items: [] })

		flip(false)
		flip(true)
		await Promise.resolve()

		expect(retryTransfers).not.toHaveBeenCalled()
		expect(row("dl")?.networkFailedAt).toBeUndefined()
		expect(row("dl")?.retry).toEqual({ kind: "download", items: [] })
	})

	it("restarts a download the desktop app's host saves, which needs no picker", async () => {
		stop = startTransferAutoRestart()
		fsaAvailable.mockReturnValue(true)
		nativeAvailable.mockReturnValue(true)
		fail("dl", NETWORK, { kind: "download", items: [] })

		flip(false)
		flip(true)
		await Promise.resolve()

		expect(retryTransfers).toHaveBeenCalledExactlyOnceWith([row("dl")], { autoRestarted: true })
	})

	it("restarts a network-failed native row through the bridge once Filen is reachable again", async () => {
		const actual = await vi.importActual<typeof import("@/features/transfers/lib/retryActions")>(
			"@/features/transfers/lib/retryActions"
		)
		const { applyNativeEvent } = await import("@/features/transfers/lib/nativeTransfers")

		function nativeFailure(id: string): void {
			applyNativeEvent({
				t: "added",
				transfers: [
					{
						id,
						direction: "download",
						kind: "file",
						origin: "page",
						group: `group-${id}`,
						name: "a.txt",
						parentUuid: null,
						size: 1,
						bytes: 0,
						files: null,
						paused: false,
						startedAt: 1,
						revealable: true
					}
				]
			})
			applyNativeEvent({ t: "settled", id, outcome: "error", error: { code: "unknown", kind: "Reqwest" } })
		}

		retryTransfers.mockImplementationOnce(actual.retryTransfers)
		bridgeRetry.mockResolvedValue({ ok: true, value: { status: "started", ids: ["n1"], skipped: [] } })
		stop = startTransferAutoRestart()
		nativeFailure("n0")

		flip(false)
		flip(true)
		await vi.waitFor(() => {
			expect(row("n0")).toBeUndefined()
		})

		expect(bridgeRetry).toHaveBeenCalledExactlyOnceWith(["n0"])

		// The re-issued row fails on the network again: the next outage's end restarts nothing.
		nativeFailure("n1")
		flip(false)
		flip(true)
		await Promise.resolve()

		expect(row("n1")).toMatchObject({ status: "error", retry: { kind: "native", id: "n1", autoRestarted: true } })
		expect(bridgeRetry).toHaveBeenCalledOnce()
	})

	describe("on the desktop app, page rows the host takes over", () => {
		async function nativeFeed(): Promise<typeof import("@/features/transfers/lib/nativeTransfers")> {
			const actual = await vi.importActual<typeof import("@/features/transfers/lib/retryActions")>(
				"@/features/transfers/lib/retryActions"
			)

			retryTransfers.mockImplementation(actual.retryTransfers)
			nativeAvailable.mockReturnValue(true)

			return import("@/features/transfers/lib/nativeTransfers")
		}

		// Main's row for the re-run, failing on the network.
		function nativeNetworkFailure(
			applyNativeEvent: (typeof import("@/features/transfers/lib/nativeTransfers"))["applyNativeEvent"],
			id: string,
			direction: "upload" | "download"
		): void {
			applyNativeEvent({
				t: "added",
				transfers: [
					{
						id,
						direction,
						kind: "file",
						origin: "page",
						group: `group-${id}`,
						name: "a.txt",
						parentUuid: null,
						size: 1,
						bytes: 0,
						files: null,
						paused: false,
						startedAt: 1,
						revealable: true
					}
				]
			})
			applyNativeEvent({ t: "settled", id, outcome: "error", error: { code: "unknown", kind: "Reqwest" } })
		}

		it("marks the rows a restarted page upload became, so a second outage restarts nothing", async () => {
			const { applyNativeEvent } = await nativeFeed()

			bridgeUpload.mockResolvedValue({ ok: true, value: { status: "started", ids: ["u1"], skipped: [] } })
			stop = startTransferAutoRestart()
			fail("u0")

			flip(false)
			flip(true)
			await vi.waitFor(() => {
				expect(bridgeUpload).toHaveBeenCalledOnce()
			})

			expect(row("u0")).toBeUndefined()

			nativeNetworkFailure(applyNativeEvent, "u1", "upload")
			flip(false)
			flip(true)
			await Promise.resolve()
			await Promise.resolve()

			expect(row("u1")).toMatchObject({ status: "error", retry: { kind: "native", id: "u1", autoRestarted: true } })
			expect(row("u1")?.networkFailedAt).toBeUndefined()
			expect(bridgeUpload).toHaveBeenCalledOnce()
			expect(bridgeRetry).not.toHaveBeenCalled()
		})

		it("marks a restarted page upload's row that failed before main answered", async () => {
			const { applyNativeEvent } = await nativeFeed()
			let answer: (value: unknown) => void = () => undefined

			bridgeUpload.mockReturnValue(
				new Promise(resolve => {
					answer = resolve
				})
			)
			stop = startTransferAutoRestart()
			fail("u0")

			flip(false)
			flip(true)
			await vi.waitFor(() => {
				expect(bridgeUpload).toHaveBeenCalledOnce()
			})

			nativeNetworkFailure(applyNativeEvent, "u1", "upload")

			expect(row("u1")?.networkFailedAt).toBe(Date.now())

			answer({ ok: true, value: { status: "started", ids: ["u1"], skipped: [] } })
			await vi.waitFor(() => {
				expect(row("u1")?.retry).toMatchObject({ autoRestarted: true })
			})

			expect(row("u1")?.networkFailedAt).toBeUndefined()
		})

		it("marks the rows a restarted page download became, so a second outage restarts nothing", async () => {
			const { applyNativeEvent } = await nativeFeed()

			bridgeDownload.mockResolvedValue({ ok: true, value: { status: "started", ids: ["d1"] } })
			stop = startTransferAutoRestart()
			fail("d0", NETWORK, { kind: "download", items: [narrowItem(mockSharedFile())] })

			flip(false)
			flip(true)
			await vi.waitFor(() => {
				expect(bridgeDownload).toHaveBeenCalledOnce()
			})

			nativeNetworkFailure(applyNativeEvent, "d1", "download")
			flip(false)
			flip(true)
			await Promise.resolve()
			await Promise.resolve()

			expect(row("d1")).toMatchObject({ status: "error", retry: { kind: "native", id: "d1", autoRestarted: true } })
			expect(row("d1")?.networkFailedAt).toBeUndefined()
			expect(bridgeDownload).toHaveBeenCalledOnce()
			expect(bridgeRetry).not.toHaveBeenCalled()
		})

		it("a manual Retry's page upload on the host is flagged again", async () => {
			const { applyNativeEvent } = await nativeFeed()

			bridgeUpload.mockResolvedValue({ ok: true, value: { status: "started", ids: ["m1"], skipped: [] } })
			fail("m0")
			retryTransfers([row("m0")].flatMap(transfer => transfer ?? []))
			await vi.waitFor(() => {
				expect(bridgeUpload).toHaveBeenCalledOnce()
			})

			nativeNetworkFailure(applyNativeEvent, "m1", "upload")

			expect(row("m1")?.networkFailedAt).toBe(Date.now())
			expect(row("m1")?.retry).not.toHaveProperty("autoRestarted")
		})
	})

	it("starting twice subscribes once", () => {
		stop = startTransferAutoRestart()

		expect(startTransferAutoRestart()).toBe(stop)
		expect(listeners).toHaveLength(1)
		expect(confirmedListeners).toHaveLength(1)

		stop()
		stop = null

		expect(listeners).toHaveLength(0)
		expect(confirmedListeners).toHaveLength(0)
	})
})
