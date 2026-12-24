// @vitest-environment jsdom

// A public link's download into a picked file (File System Access): picking already created the file, so
// a download that fails or is cancelled deletes it instead of leaving it empty on disk.
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyLinkedDirWithContext, DirPublicLink, NonRootLinkedItem } from "@filen/sdk-rs"
import { linkedFileItem } from "@/tests/fixtures/sdk"
import { log } from "@/lib/log"

const { downloadLinkedDirToZipAnon, downloadLinkedItemsToZipAnon, downloadLinkedFileToWriterAnon, pickFsaTarget } = vi.hoisted(() => ({
	downloadLinkedDirToZipAnon: vi.fn<(dir: AnyLinkedDirWithContext, id: string, writable: WritableStream<Uint8Array>) => Promise<void>>(),
	downloadLinkedItemsToZipAnon:
		vi.fn<(items: NonRootLinkedItem[], link: DirPublicLink, id: string, writable: WritableStream<Uint8Array>) => Promise<void>>(),
	downloadLinkedFileToWriterAnon: vi.fn<(file: unknown, id: string, writable: WritableStream<Uint8Array>) => Promise<void>>(),
	pickFsaTarget: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { downloadLinkedDirToZipAnon, downloadLinkedItemsToZipAnon, downloadLinkedFileToWriterAnon }
}))
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()),
	isFsaAvailable: () => true,
	pickFsaTarget
}))

const { startAnonDirZipDownload, startAnonFileDownload, startAnonItemsZipDownload } = await import("@/features/publicLinks/lib/download")
const { narrowToAnyFile } = await import("@/features/drive/lib/download")
const { clearPreviewCache } = await import("@/features/preview/lib/previewCache")
const { hasUnloadHold } = await import("@/lib/unloadGuard")

const dir = {} as AnyLinkedDirWithContext
const failure = { species: "sdk", kind: "Network", message: "offline", label: "offline" }

function pick(onRemove: () => void = () => undefined): { remove: ReturnType<typeof vi.fn> } {
	const remove = vi.fn(() => {
		onRemove()

		return Promise.resolve()
	})
	const writable = Object.assign(new WritableStream<Uint8Array>(), {
		write: () => Promise.resolve(),
		seek: () => Promise.resolve(),
		truncate: () => Promise.resolve()
	})

	pickFsaTarget.mockResolvedValue({ kind: "fsa", handle: { kind: "file", name: "picked", createWritable: vi.fn(), remove }, writable })

	return { remove }
}

beforeEach(() => {
	vi.clearAllMocks()
	clearPreviewCache()
})

describe("public link downloads into a picked file", () => {
	it("reports a picker that failed as an error, logged with the time since the download started", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		pickFsaTarget.mockImplementation(() => {
			vi.advanceTimersByTime(1200)

			return Promise.reject(Object.assign(new Error("not allowed"), { name: "SecurityError" }))
		})

		const zip = await startAnonDirZipDownload({ dir, name: "Photos", onProgress: vi.fn() })
		const file = await startAnonFileDownload({
			file: narrowToAnyFile(linkedFileItem("a.txt")),
			name: "a.txt",
			size: 3n,
			linkScope: "scope",
			onProgress: vi.fn()
		})

		vi.useRealTimers()

		expect(zip.status).toBe("error")
		expect(file.status).toBe("error")
		expect(vi.mocked(log.warn).mock.calls).toEqual([
			["public-link", "download failed what=picker ms=1200 err=SecurityError: not allowed"],
			["public-link", "download failed what=picker ms=1200 err=SecurityError: not allowed"]
		])
	})

	it("deletes the picked file when the zip fails", async () => {
		const { remove } = pick()
		downloadLinkedDirToZipAnon.mockRejectedValue(failure)

		const outcome = await startAnonDirZipDownload({ dir, name: "Photos", onProgress: vi.fn() })

		expect(outcome.status).toBe("error")
		expect(remove).toHaveBeenCalledTimes(1)
	})

	it("deletes the picked file when the file download is cancelled", async () => {
		const { remove } = pick()
		downloadLinkedFileToWriterAnon.mockRejectedValue({ ...failure, kind: "Cancelled" })

		const outcome = await startAnonFileDownload({
			file: narrowToAnyFile(linkedFileItem("a.txt")),
			name: "a.txt",
			size: 4n,
			linkScope: "link",
			onProgress: vi.fn()
		})

		expect(outcome).toEqual({ status: "cancelled" })
		expect(remove).toHaveBeenCalledTimes(1)
	})

	it("keeps the file of a zip that finished", async () => {
		const { remove } = pick()
		downloadLinkedDirToZipAnon.mockImplementation(async (_dir, _id, writable) => {
			await writable.getWriter().close()
		})

		const outcome = await startAnonDirZipDownload({ dir, name: "Photos", onProgress: vi.fn() })

		expect(outcome).toEqual({ status: "success" })
		expect(remove).not.toHaveBeenCalled()
	})

	it("zips a selection with its link into a file named after the level, deleting it when the zip fails", async () => {
		const { remove } = pick()
		const items = [{}, {}] as NonRootLinkedItem[]
		const link = { linkKey: "key" } as unknown as DirPublicLink

		downloadLinkedItemsToZipAnon.mockRejectedValue(failure)

		const outcome = await startAnonItemsZipDownload({ items, link, name: "Photos", onProgress: vi.fn() })

		expect(pickFsaTarget).toHaveBeenCalledExactlyOnceWith("Photos.zip")
		expect(downloadLinkedItemsToZipAnon).toHaveBeenCalledExactlyOnceWith(
			items,
			link,
			expect.any(String),
			expect.any(WritableStream),
			expect.any(Function)
		)
		expect(outcome.status).toBe("error")
		expect(remove).toHaveBeenCalledTimes(1)
	})

	// The picked file changed on disk before its commit: written once more into a fresh writable, downloading again.
	function changingPick(retryClose: () => Promise<void>): { remove: ReturnType<typeof vi.fn>; createWritable: ReturnType<typeof vi.fn> } {
		const remove = vi.fn(() => Promise.resolve())
		const fsaWritable = (close: () => Promise<void>) =>
			Object.assign(new WritableStream<Uint8Array>({ close }), {
				write: () => Promise.resolve(),
				seek: () => Promise.resolve(),
				truncate: () => Promise.resolve()
			})
		const createWritable = vi.fn(() => Promise.resolve(fsaWritable(retryClose)))

		pickFsaTarget.mockResolvedValue({
			kind: "fsa",
			handle: { kind: "file", name: "picked", createWritable, remove },
			writable: fsaWritable(() => Promise.reject(new DOMException("changed", "InvalidStateError")))
		})

		return { remove, createWritable }
	}

	function fileDownload(onProgress: (loaded: number, total: number | null) => void) {
		return startAnonFileDownload({
			file: narrowToAnyFile(linkedFileItem("a.txt")),
			name: "a.txt",
			size: 4n,
			linkScope: "link",
			onProgress
		})
	}

	it("downloads a file again when its picked file changed before the commit, restarting the progress", async () => {
		const { remove, createWritable } = changingPick(() => Promise.resolve())
		const progress: number[] = []

		downloadLinkedFileToWriterAnon.mockImplementation(async (_file, _id, writable) => {
			progress.push(4)
			await writable.getWriter().close()
		})

		const outcome = await fileDownload(loaded => {
			progress.push(loaded)
		})

		expect(outcome).toEqual({ status: "success" })
		expect(createWritable).toHaveBeenCalledOnce()
		expect(downloadLinkedFileToWriterAnon).toHaveBeenCalledTimes(2)
		expect(progress).toEqual([4, 0, 4])
		expect(remove).not.toHaveBeenCalled()
	})

	it("reports DownloadSaveFailed and deletes the picked file once when the retry fails too", async () => {
		const { remove } = changingPick(() => Promise.reject(new DOMException("changed", "InvalidStateError")))

		downloadLinkedDirToZipAnon.mockImplementation(async (_dir, _id, writable) => {
			await writable.getWriter().close()
		})

		const outcome = await startAnonDirZipDownload({ dir, name: "Photos", onProgress: vi.fn() })

		expect(outcome.status === "error" ? outcome.dto.kind : outcome.status).toBe("DownloadSaveFailed")
		expect(downloadLinkedDirToZipAnon).toHaveBeenCalledTimes(2)
		expect(remove).toHaveBeenCalledOnce()
	})

	// Closing or reloading the page ends the download, whose bytes this page's SDK produces.
	describe.each([
		[
			"a file",
			downloadLinkedFileToWriterAnon,
			() =>
				startAnonFileDownload({
					file: narrowToAnyFile(linkedFileItem("a.txt")),
					name: "a.txt",
					size: 4n,
					linkScope: "link",
					onProgress: vi.fn()
				})
		],
		["a zip", downloadLinkedDirToZipAnon, () => startAnonDirZipDownload({ dir, name: "Photos", onProgress: vi.fn() })]
	] as const)("%s", (_name, sdkCall, start) => {
		it("holds the tab open while it downloads", async () => {
			const held: boolean[] = []

			pick()
			sdkCall.mockImplementation(async (_source, _id, writable) => {
				held.push(hasUnloadHold())
				await writable.getWriter().close()
			})

			expect(await start()).toEqual({ status: "success" })
			expect(held).toEqual([true])
			expect(hasUnloadHold()).toBe(false)
		})

		it("holds the tab open until a failed download's file is deleted", async () => {
			const held: boolean[] = []

			pick(() => {
				held.push(hasUnloadHold())
			})
			sdkCall.mockRejectedValue(failure)

			expect((await start()).status).toBe("error")
			expect(held).toEqual([true])
			expect(hasUnloadHold()).toBe(false)
		})

		it("holds nothing once the picker is dismissed", async () => {
			pickFsaTarget.mockRejectedValue(new DOMException("dismissed", "AbortError"))

			expect(await start()).toEqual({ status: "cancelled" })
			expect(hasUnloadHold()).toBe(false)
		})
	})
})
