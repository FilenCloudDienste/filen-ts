// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { useState } from "react"

const { runPreviewSave, uploadFileBytes } = vi.hoisted(() => ({
	runPreviewSave: vi.fn(),
	uploadFileBytes: vi.fn(() => Promise.resolve())
}))

vi.mock("@/features/drive/lib/previewSave.logic", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/previewSave.logic")>()),
	runPreviewSave
}))
vi.mock("@/features/drive/lib/actions", () => ({ currentRootUuid: () => "root" }))
vi.mock("@/features/drive/lib/clipboardSync", () => ({ followClipboardItem: () => undefined }))
vi.mock("@/features/drive/queries/drive", () => ({ driveListingQueryUpdate: () => undefined }))
vi.mock("@/features/photos/queries/photos", () => ({ splicePhotoSave: () => undefined }))
vi.mock("@/features/preview/lib/previewCache", () => ({
	forgetPreviewBytes: () => undefined,
	loadPreviewBytes: () => Promise.resolve()
}))
vi.mock("@/features/preview/lib/ownSaves", () => ({ recordOwnSave: () => undefined }))
vi.mock("@/features/preview/lib/imageSave", () => ({
	seedSavedImage: () => Promise.resolve(),
	writeImageCopy: () => Promise.resolve(null),
	writeImageInPlace: () => Promise.resolve(null)
}))
vi.mock("@/features/preview/store/usePreviewUnsavedGuard", () => ({ dropPreviewBuffer: () => undefined }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { uploadFileBytes } }))
vi.mock("@/lib/refuseOffline", () => ({ refuseOffline: () => false }))

import type { DriveItem } from "@/features/drive/lib/item"
import type { PreviewSaveDeps } from "@/features/drive/lib/previewSave.logic"
import type { usePreviewRemoteChanges } from "@/features/preview/hooks/usePreviewRemoteChanges"
import { usePreviewSave } from "@/features/preview/hooks/usePreviewSave"

const ITEM = {
	type: "file",
	data: { uuid: "file", timestamp: 1_700_000_000_000n, decryptedMeta: { created: 1_600_000_000_000n } }
} as unknown as DriveItem
const SAVED = { data: { uuid: "saved" } } as unknown as DriveItem

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => undefined
	const promise = new Promise<T>(settle => {
		resolve = settle
	})

	return { promise, resolve }
}

const IDLE_REMOTE = { saveStarted: () => undefined, saveSettled: () => undefined } as unknown as ReturnType<typeof usePreviewRemoteChanges>

// The overlay as the hook sees it: a file left dirty by edits made during each save.
function useOverlay({
	remote = IDLE_REMOTE,
	commitSaved = () => undefined
}: { remote?: ReturnType<typeof usePreviewRemoteChanges>; commitSaved?: () => void } = {}) {
	const [saving, setSaving] = useState(false)

	return usePreviewSave({
		cacheScope: null,
		driveItem: ITEM,
		rawDriveItem: ITEM,
		editable: true,
		dirty: true,
		saving,
		setSaving,
		saveBlocked: false,
		anyEditing: false,
		editing: null,
		imagePrimaryTarget: null,
		videoEditing: null,
		videoCommandsRef: { current: null },
		imageSaveRef: { current: null },
		contentRef: { current: null },
		mountedRef: { current: true },
		currentSlotRef: { current: null },
		remote,
		readSaveEdits: () => Promise.resolve({ bytes: new Uint8Array([1]), commit: null }),
		commitSaved,
		exitImageEdit: () => undefined,
		setLockedReadOnly: () => undefined,
		setSavedReadAs: () => undefined
	})
}

async function flush(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

afterEach(() => {
	cleanup()
	runPreviewSave.mockReset()
})

describe("the preview overlay's saves", () => {
	it("hands the saved file's times on to the upload", async () => {
		const options = { created: 1n, modified: 2n, noExifOverride: true }
		const data = new Uint8Array([1])

		runPreviewSave.mockImplementationOnce(async (deps: Pick<PreviewSaveDeps, "uploadFileBytes">) => {
			await deps.uploadFileBytes("parent", data, "notes.txt", "text/plain", options)

			return { status: "success", item: SAVED }
		})

		const { result } = renderHook(useOverlay)

		act(() => {
			result.current.performSave()
		})
		await flush()
		expect(uploadFileBytes).toHaveBeenCalledExactlyOnceWith("parent", data, "notes.txt", "text/plain", options)
	})

	it("runs a save asked for as another starts once that one ended, and tells the asker how it ended", async () => {
		const first = deferred<unknown>()
		const second = deferred<unknown>()

		runPreviewSave.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

		const { result } = renderHook(useOverlay)
		let asked: Promise<boolean> | undefined

		// Both before the render that shows the first save in flight.
		act(() => {
			expect(result.current.performSave()).toBe(true)
			asked = result.current.requestSaveRef.current()
		})
		await flush()
		expect(runPreviewSave).toHaveBeenCalledTimes(1)

		let told: boolean | undefined

		void asked?.then(stored => {
			told = stored
		})

		await act(async () => {
			first.resolve({ status: "success", item: SAVED })
			await Promise.resolve()
			// A save asked for through the closure of a render that predates the end: never beside the next one.
			result.current.performSaveRef.current()
		})
		await flush()
		expect(runPreviewSave).toHaveBeenCalledTimes(2)
		expect(told).toBeUndefined()

		await act(async () => {
			second.resolve({ status: "success", item: SAVED })
			await Promise.resolve()
		})
		await flush()
		expect(told).toBe(true)
		expect(runPreviewSave).toHaveBeenCalledTimes(2)
	})

	it("tells a save asked for that failed", async () => {
		runPreviewSave.mockResolvedValueOnce({ status: "error", dto: { kind: "Unknown", message: "failed" } })

		const { result } = renderHook(useOverlay)
		let asked: Promise<boolean> | undefined

		act(() => {
			asked = result.current.requestSaveRef.current()
		})
		await flush()
		await expect(asked).resolves.toBe(false)
	})

	it.each([
		["the upload rejects", (): void => void runPreviewSave.mockRejectedValueOnce(new Error("upload")), () => undefined],
		[
			"showing the saved version throws",
			(): void => void runPreviewSave.mockResolvedValueOnce({ status: "success", item: SAVED }),
			(): void => {
				throw new Error("commit")
			}
		]
	])("reports a save that threw (%s) to the remote-change watcher as ended, once", async (_name, arrange, commitSaved) => {
		arrange()

		const saveStarted = vi.fn()
		const saveSettled = vi.fn()
		const remote = { saveStarted, saveSettled } as unknown as ReturnType<typeof usePreviewRemoteChanges>
		const { result } = renderHook(() => useOverlay({ remote, commitSaved }))
		let asked: Promise<boolean> | undefined

		act(() => {
			asked = result.current.requestSaveRef.current()
		})
		await flush()
		await expect(asked).resolves.toBe(false)
		expect(saveStarted).toHaveBeenCalledTimes(1)
		expect(saveSettled).toHaveBeenCalledTimes(1)
		expect(saveSettled).toHaveBeenCalledWith(null)
	})
})
