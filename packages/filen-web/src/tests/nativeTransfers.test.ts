import { beforeEach, describe, expect, it, vi } from "vitest"
import type { File as SdkFile } from "@filen/sdk-rs"
import type { DesktopTransfer, DesktopTransferEvent } from "@filen/shared/desktop"
import { stringifyEnvelope } from "@filen/shared/session"
import { testUuid } from "@/tests/support/uuid"

const { bridge, emit } = vi.hoisted(() => {
	let listener: ((event: unknown) => void) | undefined

	return {
		bridge: {
			transfers: {
				onEvents: (callback: (event: unknown) => void) => {
					listener = callback

					return () => {
						listener = undefined
					}
				},
				cancel: vi.fn(),
				setPaused: vi.fn(),
				download: vi.fn<(...args: unknown[]) => Promise<unknown>>(() =>
					Promise.resolve({ ok: true, value: { status: "started", ids: ["x"] } })
				)
			}
		},
		emit: (event: unknown) => {
			listener?.(event)
		}
	}
})

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => bridge }))

const { landUpload, invalidateUploadedDirectorySizes, markAccountStale } = vi.hoisted(() => ({
	landUpload: vi.fn(),
	invalidateUploadedDirectorySizes: vi.fn(),
	markAccountStale: vi.fn()
}))

vi.mock("@/features/drive/lib/upload", () => ({
	landUpload,
	invalidateUploadedDirectorySizes,
	defaultUploadDeps: { markAccountStale },
	newUploadBatchRef: (parentUuid: string | null, directoryName?: string, id = "random") => ({
		id,
		parentUuid: parentUuid === ROOT ? null : parentUuid,
		...(directoryName === undefined ? {} : { directoryName })
	})
}))

const { toastSuccess, toastError, toastTransferStarted } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
	toastTransferStarted: vi.fn()
}))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted }))

const { findCachedListingItem } = vi.hoisted(() => ({
	findCachedListingItem: vi.fn((_uuid: string): unknown => undefined)
}))

vi.mock("@/features/drive/queries/drive", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/queries/drive")>()),
	findCachedListingItem
}))
const account = vi.hoisted(() => ({ loaded: true }))

vi.mock("@/queries/account", () => ({ accountQueryGet: () => (account.loaded ? { rootDirUuid: ROOT } : undefined) }))

import { readFileSync } from "node:fs"
import { parseEnvelope } from "@filen/shared/session"
import { ubrnOf } from "@filen/shared/sdkShapes"
import { applyNativeEvent, startNativeTransfersFeed, uploadParent } from "@/features/transfers/lib/nativeTransfers"
import { nativeTransfersAvailable, startNativeDownloads } from "@/features/transfers/lib/nativeHost"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { downloadItemOf, errorDtoOf, uploadParentOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { mockSharedFile, mockSharedRootDir } from "@/tests/fixtures/sdk"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { log } from "@/lib/log"

const ROOT = testUuid("root")
const PARENT = testUuid("parent")

function native(overrides: Partial<DesktopTransfer> = {}): DesktopTransfer {
	return {
		id: testUuid("a"),
		direction: "download",
		kind: "file",
		origin: "page",
		group: testUuid("group"),
		name: "a.txt",
		parentUuid: null,
		size: 100,
		bytes: 0,
		paused: false,
		startedAt: 5,
		revealable: true,
		...overrides
	}
}

function sdkFile(uuid: string, size: bigint): SdkFile {
	return {
		uuid,
		stableUUID: undefined,
		parent: PARENT,
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 3n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", created: 1n, modified: 2n, size, key: "k", version: 2 } }
	} as unknown as SdkFile
}

function rows() {
	return useTransfersStore.getState().transfers
}

let stopFeed: () => void = () => undefined

beforeEach(() => {
	vi.clearAllMocks()
	account.loaded = true
	stopFeed()
	useTransfersStore.setState({ transfers: [], uploadBatches: {}, speedSamples: [], rowSpeedSamples: {}, batchSpeedSamples: {} })
	stopFeed = startNativeTransfersFeed()
})

describe("native transfers feed", () => {
	it("exports only the feed, the retries and uploadParent", async () => {
		expect(Object.keys(await import("@/features/transfers/lib/nativeTransfers")).sort()).toEqual([
			"applyNativeEvent",
			"retryNativeTransfers",
			"retryOfflineRows",
			"startNativeTransfersFeed",
			"uploadParent"
		])
	})

	it("is available once started and idempotent", () => {
		expect(nativeTransfersAvailable()).toBe(true)
		expect(startNativeTransfersFeed()).toBe(stopFeed)
		stopFeed()
		expect(nativeTransfersAvailable()).toBe(false)
		stopFeed = startNativeTransfersFeed()
	})

	it("added downloads become native download rows with the item's size", () => {
		emit({ t: "added", transfers: [native({ size: 4096 })] } satisfies DesktopTransferEvent)

		expect(rows()).toEqual([
			{
				id: testUuid("a"),
				direction: "download",
				name: "a.txt",
				size: 4096,
				bytesTransferred: 0,
				status: "downloading",
				paused: false,
				parentUuid: null,
				startedAt: 5,
				native: true,
				revealable: true
			}
		])
		expect(toastTransferStarted).not.toHaveBeenCalled()
	})

	it("an offline-origin download is flagged offline", () => {
		emit({
			t: "added",
			transfers: [native({ origin: "offline", revealable: false, itemUuid: testUuid("item") })]
		} satisfies DesktopTransferEvent)
		emit({ t: "added", transfers: [native({ id: testUuid("b") })] } satisfies DesktopTransferEvent)

		expect(rows().find(row => row.id === testUuid("a"))).toMatchObject({ offline: true, offlineItem: testUuid("item") })
		expect(rows().find(row => row.id === testUuid("b"))?.offline).toBeUndefined()
		expect(rows().find(row => row.id === testUuid("b"))?.offlineItem).toBeUndefined()
	})

	it("a drag's download says it started", () => {
		emit({ t: "added", transfers: [native({ origin: "drag", revealable: false })] } satisfies DesktopTransferEvent)

		expect(toastTransferStarted).toHaveBeenCalledWith({ direction: "download", name: "a.txt", count: 1, noun: "items" })
	})

	it("a files group becomes one upload run with a row per file", () => {
		const group = testUuid("g")

		applyNativeEvent({
			t: "added",
			transfers: [
				native({ id: testUuid("f1"), direction: "upload", group, parentUuid: PARENT, size: 10, revealable: false }),
				native({ id: testUuid("f2"), direction: "upload", group, parentUuid: PARENT, size: 20, revealable: false })
			]
		})

		const { uploadBatches } = useTransfersStore.getState()

		expect(uploadBatches[group]).toMatchObject({ ref: { id: group, parentUuid: PARENT, native: true }, files: 2, bytes: 30 })
		expect(Object.keys(uploadBatches)).toEqual([group])
		expect(rows().map(row => [row.id, row.batch?.id, row.native])).toEqual([
			[testUuid("f1"), group, true],
			[testUuid("f2"), group, true]
		])
	})

	it("a progress event writes the store once", () => {
		applyNativeEvent({ t: "added", transfers: [native(), native({ id: testUuid("b"), name: "b.txt" })] })

		const listener = vi.fn()
		const unsubscribe = useTransfersStore.subscribe(listener)

		applyNativeEvent({
			t: "progress",
			updates: [
				{ id: testUuid("a"), size: 100, bytes: 40 },
				{ id: testUuid("b"), size: 120, bytes: 10 }
			]
		})
		unsubscribe()

		expect(listener).toHaveBeenCalledOnce()
		expect(rows().map(row => [row.size, row.bytesTransferred])).toEqual([
			[100, 40],
			[120, 10]
		])
	})

	it("a settled upload patches the listing with the decoded File and adds storage used", () => {
		const id = testUuid("f1")

		applyNativeEvent({ t: "added", transfers: [native({ id, direction: "upload", parentUuid: PARENT, revealable: false })] })
		applyNativeEvent({
			t: "settled",
			id,
			outcome: "done",
			uploaded: stringifyEnvelope(sdkFile(testUuid("new"), 9_007_199_254_740_993n))
		})

		const [, parentUuid, uploaded] = landUpload.mock.calls[0] as [unknown, string | null, SdkFile]

		expect(parentUuid).toBe(PARENT)
		expect(uploaded.size).toBe(9_007_199_254_740_993n)
		expect(rows()[0]).toMatchObject({ status: "done", item: { type: "file", data: { uuid: testUuid("new") } } })
		expect(invalidateUploadedDirectorySizes).toHaveBeenCalledExactlyOnceWith(PARENT)
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("cancelled rows are removed, error rows keep a label from the code", () => {
		applyNativeEvent({ t: "added", transfers: [native(), native({ id: testUuid("b"), name: "b.txt" })] })
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "cancelled" })
		applyNativeEvent({ t: "settled", id: testUuid("b"), outcome: "error", error: { code: "localFull" } })

		expect(rows()).toHaveLength(1)
		expect(rows()[0]).toMatchObject({ id: testUuid("b"), status: "error", error: { message: "The disk is full." } })
		expect(toastError).toHaveBeenCalledOnce()
	})

	it("logs one diagnostics line per failed native row, none for a cancel", () => {
		vi.mocked(log.warn).mockClear()
		vi.useFakeTimers({ now: 1005, toFake: ["Date"] })
		vi.stubGlobal("document", { visibilityState: "visible" })
		vi.stubGlobal("navigator", { onLine: true })
		applyNativeEvent({ t: "added", transfers: [native(), native({ id: testUuid("b"), name: "b.txt" })] })
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "cancelled" })
		applyNativeEvent({
			t: "settled",
			id: testUuid("b"),
			outcome: "error",
			error: { code: "localFull", message: "ENOSPC: no space left on device, write '/Users/me/Downloads/b.txt'" }
		})
		vi.useRealTimers()

		const lines = vi
			.mocked(log.warn)
			.mock.calls.filter(call => call[0] === "transfers")
			.map(call => String(call[1]))

		expect(lines).toEqual([
			`failed id=${testUuid("b")} dir=download size=100 done=0 ms=1000 idle=1000 vis=visible online=true reach=? active=1 preset=? err=code=localFull`
		])
	})

	it("failed downloads of one group show one toast", () => {
		applyNativeEvent({
			t: "added",
			transfers: [native(), native({ id: testUuid("b"), name: "b.txt" }), native({ id: testUuid("c"), name: "c.txt" })]
		})
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "error", error: { code: "localFull" } })
		applyNativeEvent({ t: "settled", id: testUuid("b"), outcome: "error", error: { code: "localFull" } })

		expect(toastError).not.toHaveBeenCalled()

		applyNativeEvent({ t: "settled", id: testUuid("c"), outcome: "done" })

		expect(toastError).toHaveBeenCalledOnce()
	})

	it("an offline mark whose listing left entries out keeps its status without a failure toast", () => {
		applyNativeEvent({ t: "added", transfers: [native({ kind: "directory", origin: "offline" })] })
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "completedWithErrors" })

		expect(rows()).toMatchObject([{ id: testUuid("a"), status: "completedWithErrors" }])
		expect(toastError).not.toHaveBeenCalled()
	})

	it("an offline mark with a failed file, and a download with skipped entries, show the failure toast", () => {
		applyNativeEvent({
			t: "added",
			transfers: [
				native({ kind: "directory", origin: "offline", group: testUuid("g1") }),
				native({ id: testUuid("b"), kind: "directory", group: testUuid("g2") })
			]
		})
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "completedWithErrors", error: { code: "unknown", kind: "Server" } })

		expect(toastError).toHaveBeenCalledOnce()

		applyNativeEvent({ t: "settled", id: testUuid("b"), outcome: "completedWithErrors" })

		expect(toastError).toHaveBeenCalledTimes(2)
	})

	it("open-origin rows get no group toasts, no reissue and no auto-restart", () => {
		applyNativeEvent({
			t: "added",
			transfers: [native({ origin: "open", revealable: false }), native({ id: testUuid("b"), origin: "open", revealable: false })]
		})
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "error", error: { code: "timeout", kind: "Reqwest" } })
		applyNativeEvent({ t: "settled", id: testUuid("b"), outcome: "error", error: { code: "localFull" } })

		expect(toastTransferStarted).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
		expect(rows().find(row => row.id === testUuid("a"))).toMatchObject({ status: "error" })

		for (const row of rows()) {
			expect(row.retry).toBeUndefined()
			expect(row.networkFailedAt).toBeUndefined()
		}
	})

	it("open-origin saves keep the listing's sizes and the account fresh, without a summary or the storage dialog", () => {
		const upload = { direction: "upload" as const, origin: "open" as const, parentUuid: PARENT, revealable: false }

		applyNativeEvent({ t: "added", transfers: [native({ ...upload }), native({ ...upload, id: testUuid("b"), name: "b.txt" })] })
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "done" })
		applyNativeEvent({ t: "settled", id: testUuid("b"), outcome: "error", error: { code: "storageFull" } })

		expect(invalidateUploadedDirectorySizes).toHaveBeenCalledExactlyOnceWith(PARENT)
		expect(markAccountStale).toHaveBeenCalledOnce()
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
		expect(rows().find(row => row.id === testUuid("b"))?.retry).toBeUndefined()
	})

	it("after the feed restarts, a snapshot's known rows end their group as before", () => {
		const group = testUuid("g")
		const upload = { direction: "upload" as const, origin: "open" as const, group, parentUuid: PARENT, revealable: false }

		applyNativeEvent({
			t: "added",
			transfers: [native({ ...upload, id: testUuid("f1") }), native({ ...upload, id: testUuid("f2") })]
		})
		stopFeed()
		stopFeed = startNativeTransfersFeed()
		emit({
			t: "snapshot",
			transfers: [native({ ...upload, id: testUuid("f1") }), native({ ...upload, id: testUuid("f2") })]
		} satisfies DesktopTransferEvent)
		applyNativeEvent({ t: "settled", id: testUuid("f1"), outcome: "done" })

		expect(invalidateUploadedDirectorySizes).not.toHaveBeenCalled()

		applyNativeEvent({ t: "settled", id: testUuid("f2"), outcome: "done" })

		expect(invalidateUploadedDirectorySizes).toHaveBeenCalledExactlyOnceWith(PARENT)
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("a storage refusal marks the account stale once per group", () => {
		const group = testUuid("g")
		const upload = { direction: "upload" as const, origin: "open" as const, group, parentUuid: PARENT, revealable: false }

		applyNativeEvent({
			t: "added",
			transfers: [native({ ...upload, id: testUuid("f1") }), native({ ...upload, id: testUuid("f2") })]
		})
		applyNativeEvent({ t: "settled", id: testUuid("f1"), outcome: "error", error: { code: "storageFull" } })
		applyNativeEvent({ t: "settled", id: testUuid("f2"), outcome: "error", error: { code: "storageFull" } })

		expect(markAccountStale).toHaveBeenCalledOnce()
		expect(rows()[0]?.error?.kind).toBe("MaxStorageReached")
	})

	it("snapshot after a reload restores running rows and their upload runs and drops ended ones", () => {
		const group = testUuid("g")

		applyNativeEvent({ t: "added", transfers: [native({ id: testUuid("gone") })] })
		applyNativeEvent({
			t: "snapshot",
			transfers: [
				native({ id: testUuid("f1"), direction: "upload", group, parentUuid: PARENT, size: 10, bytes: 4, paused: true }),
				native({ id: testUuid("dl"), bytes: 30 })
			]
		})

		expect(rows().map(row => [row.id, row.bytesTransferred, row.paused])).toEqual([
			[testUuid("f1"), 4, true],
			[testUuid("dl"), 30, false]
		])
		expect(useTransfersStore.getState().uploadBatches[group]).toMatchObject({ files: 1, bytes: 10, transferred: 4 })

		applyNativeEvent({ t: "snapshot", transfers: [native({ id: testUuid("dl"), bytes: 60, paused: true })] })

		expect(rows().map(row => [row.id, row.bytesTransferred, row.paused])).toEqual([[testUuid("dl"), 60, true]])
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("a finished native row survives a later snapshot", () => {
		applyNativeEvent({ t: "added", transfers: [native()] })
		applyNativeEvent({ t: "settled", id: testUuid("a"), outcome: "done" })
		applyNativeEvent({ t: "snapshot", transfers: [] })

		expect(rows()).toMatchObject([{ id: testUuid("a"), status: "done" }])
	})
})

describe("errorDtoOf", () => {
	it("labels local failures in the page's words and keeps SDK kinds", () => {
		expect(errorDtoOf({ code: "interrupted" }).message).toBe("Stopped because the desktop app's background process quit.")
		expect(errorDtoOf({ code: "unknown", kind: "Reqwest", message: "boom" })).toEqual({
			species: "plain",
			kind: "Reqwest",
			label: "boom",
			message: "boom"
		})
		expect(errorDtoOf({ code: "storageFull" }).kind).toBe("MaxStorageReached")
	})

	it("names the host's Io kind as the page does, so its text is translated", () => {
		const dto = errorDtoOf({ code: "unknown", kind: "Io", message: "Device not configured (os error 6)" })

		expect(dto.kind).toBe("IO")
		expect(errorLabel(dto)).toBe("Could not read or write a file on this device.")
	})
})

function fileDriveItem(name = "a.txt"): DriveItem {
	return narrowItem(sdkFile(testUuid(name), 10n))
}

function dirDriveItem(): DriveItem {
	return narrowItem({
		uuid: testUuid("dir"),
		parent: PARENT,
		color: "default",
		timestamp: 3n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Photos", created: 1n } }
	} as never)
}

describe("native entry points: downloads", () => {
	it("sends wire items with their variant, the SDK value only, that the host's converter takes", () => {
		const items = [fileDriveItem(), dirDriveItem(), narrowItem(mockSharedFile()), narrowItem(mockSharedRootDir())]
		const wire = items.map(downloadItemOf)

		expect(wire.map(item => [item.kind, item.ref.variant, item.name])).toEqual([
			["file", "AnyFile.File", "a.txt"],
			["directory", "AnyDirWithContext.Normal.Dir", "Photos"],
			["file", "AnyFile.Shared", "shared.pdf"],
			["directory", "AnyDirWithContext.Shared.Root", "SharedRoot"]
		])

		for (const item of wire) {
			expect(() => ubrnOf(item.ref.variant, parseEnvelope(item.ref.value))).not.toThrow()
		}

		expect(Object.keys(parseEnvelope(wire[0]?.ref.value ?? "") as object)).not.toContain("decryptedMeta")
	})

	it("startNativeDownloads asks the host once and says it started", async () => {
		const items = [fileDriveItem(), dirDriveItem()]

		bridge.transfers.download.mockResolvedValueOnce({ ok: true, value: { status: "started", ids: ["x", "y"] } })
		await startNativeDownloads(items, { ask: true })

		expect(bridge.transfers.download).toHaveBeenCalledWith(items.map(downloadItemOf), { ask: true })
		expect(toastTransferStarted).toHaveBeenCalledWith({ direction: "download", name: "a.txt", count: 2, noun: "items" })
	})

	it("a canceled dialog says nothing; a failure says why", async () => {
		bridge.transfers.download.mockResolvedValueOnce({ ok: true, value: { status: "canceled" } })
		await startNativeDownloads([fileDriveItem()])
		bridge.transfers.download.mockResolvedValueOnce({ ok: false, error: { code: "localDenied" } })
		await startNativeDownloads([fileDriveItem()])

		expect(toastTransferStarted).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledWith("Filen isn't allowed to read or write there.", expect.anything())
	})

	it("a failed start of several items shows one toast for its rows and the failure", async () => {
		const group = testUuid("g")

		bridge.transfers.download.mockImplementationOnce(() => {
			emit({
				t: "added",
				transfers: [native({ group }), native({ id: testUuid("b"), name: "b.txt", group })]
			} satisfies DesktopTransferEvent)

			for (const id of [testUuid("a"), testUuid("b")]) {
				emit({ t: "settled", id, outcome: "error", error: { code: "hostUnavailable" } } satisfies DesktopTransferEvent)
			}

			return Promise.resolve({ ok: false, error: { code: "hostUnavailable" } })
		})
		await startNativeDownloads([fileDriveItem(), fileDriveItem("b.txt")])

		const toastIds = new Set(toastError.mock.calls.map(([, options]) => (options as { id?: string } | undefined)?.id))

		expect(toastError).toHaveBeenCalled()
		expect([...toastIds]).toEqual([expect.any(String)])
	})

	it("public-link, archive-entry and Download as downloads stay on the web path", () => {
		for (const file of [
			"features/publicLinks/lib/download.ts",
			"features/archive/lib/entryDownload.ts",
			"features/drive/lib/downloadAs.ts"
		]) {
			const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8")

			expect(source).not.toMatch(/nativeTransfers|startDownloads|desktopBridge/)
		}
	})
})

describe("native entry points: uploads", () => {
	it("a parent is the held Dir, else a uuid-only Root, and the root is the account's", () => {
		const held = dirDriveItem()

		const parent = uploadParentOf(held.data.uuid, held)

		expect(parent.ref.variant).toBe("AnyNormalDir.Dir")
		expect(() => ubrnOf("AnyNormalDir.Dir", parseEnvelope(parent.ref.value))).not.toThrow()
		expect(uploadParentOf(PARENT, undefined)).toEqual({
			uuid: PARENT,
			ref: { variant: "AnyNormalDir.Root", value: stringifyEnvelope({ uuid: PARENT }) }
		})
	})

	it("uploadParent says why while the account's root directory is unknown", () => {
		account.loaded = false
		expect(uploadParent(null)).toBeNull()
		expect(toastError).toHaveBeenCalledOnce()
	})
})
