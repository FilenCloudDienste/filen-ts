// @vitest-environment jsdom

// Every entry point that starts a transfer refuses offline at once, with one toast and nothing started; a file the
// preview already holds whole still saves, since that needs no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { AnyFile, AnyLinkedDirWithContext, DirPublicLink, File as SdkFile, UuidStr } from "@filen/sdk-rs"
import "@/lib/i18n"

const mocks = vi.hoisted(() => ({
	sdkCall: vi.fn((..._args: unknown[]) => Promise.resolve()),
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), warning: vi.fn() }),
	getPreviewBytes: vi.fn<(scope: string | null, uuid: string) => Uint8Array | undefined>(),
	joinPreviewBytes: vi.fn(() => Promise.resolve(undefined)),
	saveDownload: vi.fn(),
	saveBlob: vi.fn(),
	pickFsaFile: vi.fn(),
	startZipDownload: vi.fn(() => Promise.resolve()),
	startNativeDownloads: vi.fn(() => Promise.resolve()),
	pickUpload: vi.fn(),
	toastTransferStarted: vi.fn()
}))

// Any SDK call at all is one spy: a refused action makes none.
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: new Proxy(
		{},
		{
			get:
				(_target, key) =>
				(...args: unknown[]) =>
					mocks.sdkCall(key, ...args)
		}
	)
}))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: mocks.toastTransferStarted }))
vi.mock("@/features/preview/lib/previewCache", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/previewCache")>()),
	getPreviewBytes: mocks.getPreviewBytes,
	joinPreviewBytes: mocks.joinPreviewBytes
}))
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()),
	saveDownload: mocks.saveDownload,
	saveBlob: mocks.saveBlob,
	pickFsaFile: mocks.pickFsaFile,
	isFsaAvailable: () => true
}))
vi.mock("@/features/drive/lib/downloadZip", () => ({ startZipDownload: mocks.startZipDownload }))
vi.mock("@/features/transfers/lib/nativeHost", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/transfers/lib/nativeHost")>()),
	nativeTransfersAvailable: () => false,
	startNativeDownloads: mocks.startNativeDownloads
}))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ transfers: { pickUpload: mocks.pickUpload } }) }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { startDownloads } from "@/features/drive/lib/download"
import { startDownloadAs } from "@/features/drive/lib/downloadAs"
import { startUploads } from "@/features/drive/lib/upload"
import { startDirectoryUpload } from "@/features/drive/lib/uploadDirectory"
import { pickNativeUpload, startNativeDrop, startNativeUploads } from "@/features/transfers/lib/nativeTransfers"
import { startAnonDirZipDownload, startAnonFileDownload, startAnonItemsZipDownload } from "@/features/publicLinks/lib/download"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"

const OFFLINE = "Unavailable while offline"

function file(name: string, uuid: UuidStr): DriveItem {
	return narrowItem({
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222" as UuidStr,
		size: 4n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 0n, size: 4n, key: "key", version: 2 } }
	} satisfies SdkFile)
}

const A = file("a.docx", "11111111-1111-1111-1111-111111111111")
const B = file("b.docx", "33333333-3333-3333-3333-333333333333")
const HELD = new Uint8Array([1, 2, 3, 4])

function expectRefused(): void {
	expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
	expect(mocks.sdkCall).not.toHaveBeenCalled()
	expect(useTransfersStore.getState().transfers).toEqual([])
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.getPreviewBytes.mockReturnValue(undefined)
	mocks.saveDownload.mockImplementation((name: string) => Promise.resolve({ kind: "sw", name }))
	useTransfersStore.setState({ transfers: [] })
	onlineManager.setOnline(false)
})

afterEach(() => {
	onlineManager.setOnline(true)
})

describe("downloads offline", () => {
	it("startDownloads refuses offline and starts nothing", async () => {
		await startDownloads([A])
		await startDownloads([A, B])

		expect(mocks.toast.error.mock.calls).toEqual([[OFFLINE], [OFFLINE]])
		expect(mocks.saveDownload).not.toHaveBeenCalled()
		expect(mocks.startZipDownload).not.toHaveBeenCalled()
		expect(mocks.startNativeDownloads).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().transfers).toEqual([])
	})

	it("a lone file the preview holds whole still saves offline", async () => {
		mocks.getPreviewBytes.mockReturnValue(HELD)

		await startDownloads([A])

		expect(mocks.toast.error).not.toHaveBeenCalled()
		expect(mocks.saveBlob).toHaveBeenCalledOnce()
		expect(useTransfersStore.getState().transfers).toMatchObject([{ direction: "download", name: "a.docx", status: "done" }])
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("startDownloadAs refuses offline unless every item's bytes are held", async () => {
		const context = { accessMode: "authed", cacheScope: "authed" } as const

		mocks.getPreviewBytes.mockImplementation((_scope, uuid) => (uuid === A.data.uuid ? HELD : undefined))
		await startDownloadAs([A, B], "pdf", context)

		expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
		expect(mocks.toast.loading).not.toHaveBeenCalled()
		expect(mocks.joinPreviewBytes).not.toHaveBeenCalled()

		vi.clearAllMocks()
		mocks.getPreviewBytes.mockReturnValue(HELD)
		mocks.joinPreviewBytes.mockImplementation(() => Promise.resolve(undefined))
		await startDownloadAs([A], "pdf", context)

		expect(mocks.toast.error).not.toHaveBeenCalledWith(OFFLINE)
		expect(mocks.joinPreviewBytes).toHaveBeenCalled()
	})
})

describe("uploads and public-link downloads offline", () => {
	it("startUploads, startDirectoryUpload, pickNativeUpload and the public-link downloads refuse offline", async () => {
		const picked = new File(["x"], "a.txt")

		await startUploads([picked], null)
		expectRefused()

		vi.clearAllMocks()
		await startDirectoryUpload({ kind: "files", files: [picked] }, null)
		expectRefused()
		expect(mocks.toast.loading).not.toHaveBeenCalled()

		vi.clearAllMocks()
		await startNativeUploads([picked], null)
		expectRefused()

		vi.clearAllMocks()
		await startNativeDrop([picked], [], null)
		expectRefused()

		vi.clearAllMocks()
		expect(await pickNativeUpload("file", null)).toBe(false)
		expectRefused()
		expect(mocks.pickUpload).not.toHaveBeenCalled()

		const anonFile = {} as AnyFile
		const outcomes = []

		vi.clearAllMocks()
		outcomes.push(await startAnonFileDownload({ file: anonFile, name: "a.txt", size: 4n, linkScope: "link", onProgress: vi.fn() }))
		outcomes.push(await startAnonDirZipDownload({ dir: {} as AnyLinkedDirWithContext, name: "Photos", onProgress: vi.fn() }))
		outcomes.push(await startAnonItemsZipDownload({ items: [], link: {} as DirPublicLink, name: "Photos", onProgress: vi.fn() }))

		expect(outcomes).toEqual([{ status: "cancelled" }, { status: "cancelled" }, { status: "cancelled" }])
		expect(mocks.toast.error.mock.calls).toEqual([[OFFLINE], [OFFLINE], [OFFLINE]])
		expect(mocks.pickFsaFile).not.toHaveBeenCalled()
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})
})
