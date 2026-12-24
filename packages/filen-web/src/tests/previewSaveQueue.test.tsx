// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { useState } from "react"

const { runPreviewSave, uploadFileBytes, followClipboardItem } = vi.hoisted(() => ({
	runPreviewSave: vi.fn(),
	uploadFileBytes: vi.fn(() => Promise.resolve()),
	followClipboardItem: vi.fn()
}))

vi.mock("@/features/drive/lib/previewSave.logic", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/previewSave.logic")>()),
	runPreviewSave
}))
vi.mock("@/features/drive/lib/actions", () => ({ currentRootUuid: () => "root" }))
vi.mock("@/features/drive/lib/clipboardSync", () => ({ followClipboardItem }))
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
import { PARENT_NOT_FOUND_PREFIX } from "@/lib/sdk/errors"
import type { usePreviewRemoteChanges } from "@/features/preview/hooks/usePreviewRemoteChanges"
import { usePreviewSave, type PreviewSaveEdits } from "@/features/preview/hooks/usePreviewSave"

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

const IDLE_REMOTE = {
	saveStarted: () => undefined,
	saveSettled: () => undefined,
	newFileForGone: () => null
} as unknown as ReturnType<typeof usePreviewRemoteChanges>

// The overlay as the hook sees it: a file left dirty by edits made during each save.
function useOverlay({
	remote = IDLE_REMOTE,
	commitSaved = () => undefined,
	savedRef = { current: new Map() },
	edits = { bytes: new Uint8Array([1]), commit: null },
	setLockedReadOnly = () => undefined,
	setSavedReadAs = () => undefined
}: {
	remote?: ReturnType<typeof usePreviewRemoteChanges>
	commitSaved?: () => void
	savedRef?: { current: ReadonlyMap<string, DriveItem> }
	edits?: PreviewSaveEdits
	setLockedReadOnly?: () => void
	setSavedReadAs?: () => void
} = {}) {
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
		savedRef,
		remote,
		readSaveEdits: () => Promise.resolve(edits),
		commitSaved,
		exitImageEdit: () => undefined,
		setLockedReadOnly,
		setSavedReadAs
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
	followClipboardItem.mockReset()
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
		const remote = { ...IDLE_REMOTE, saveStarted, saveSettled } as unknown as ReturnType<typeof usePreviewRemoteChanges>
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

	// The slot's file swapped (or only renamed) while the save of ITEM uploads.
	async function saveWhile(shown: DriveItem, edits: PreviewSaveEdits, outcome: unknown) {
		const upload = deferred<unknown>()

		runPreviewSave.mockReturnValueOnce(upload.promise)

		const savedRef = { current: new Map<string, DriveItem>() }
		const commitSaved = vi.fn()
		const setLockedReadOnly = vi.fn()
		const setSavedReadAs = vi.fn()
		const saveSettled = vi.fn()
		const remote = { ...IDLE_REMOTE, saveStarted: vi.fn(), saveSettled } as unknown as ReturnType<typeof usePreviewRemoteChanges>
		const { result } = renderHook(() => useOverlay({ remote, commitSaved, savedRef, edits, setLockedReadOnly, setSavedReadAs }))

		act(() => {
			result.current.performSave()
		})
		await flush()
		savedRef.current = new Map([["file", shown]])
		upload.resolve(outcome)
		await flush()

		return { commitSaved, setLockedReadOnly, setSavedReadAs, saveSettled }
	}

	const COPY = { data: { uuid: "copy" } } as unknown as DriveItem
	const RENAMED = { data: { uuid: "file", favorited: true } } as unknown as DriveItem
	const TEXT: PreviewSaveEdits = { bytes: new Uint8Array([1]), commit: null, encoding: "windows-1252" }
	const STREAMED = {
		kind: "port",
		port: { close: () => undefined },
		announced: Promise.resolve(true),
		result: Promise.resolve({ kind: "written", revision: 1, bytes: 1, notices: [] }),
		commit: () => Promise.resolve({ dirty: false })
	} as unknown as PreviewSaveEdits

	it.each([
		["text", TEXT],
		["streamed", STREAMED]
	])("leaves a slot that shows another file by the end of a save (%s) on that file", async (_name, edits) => {
		const { commitSaved, setSavedReadAs, saveSettled } = await saveWhile(COPY, edits, { status: "success", item: SAVED })

		expect(commitSaved).not.toHaveBeenCalled()
		expect(setSavedReadAs).not.toHaveBeenCalled()
		expect(followClipboardItem).toHaveBeenCalledExactlyOnceWith(SAVED, "file")
		expect(saveSettled).toHaveBeenCalledExactlyOnceWith(SAVED)
	})

	it.each([
		["text", TEXT],
		["streamed", STREAMED]
	])("shows the saved version of a file changed in place during its save (%s)", async (_name, edits) => {
		const { commitSaved } = await saveWhile(RENAMED, edits, { status: "success", item: SAVED })

		expect(commitSaved).toHaveBeenCalledExactlyOnceWith("file", SAVED, true)
	})

	it.each([
		["text", TEXT],
		["streamed", STREAMED]
	])("saves the kept edits of a file deleted elsewhere under the free name found for them (%s)", async (_name, edits) => {
		const own = { data: { uuid: "file", parent: "directory" } } as unknown as DriveItem
		const newFileForGone = vi.fn(() => Promise.resolve({ item: own, name: "budget (conflicted copy).xlsx" }))
		const remote = { ...IDLE_REMOTE, newFileForGone } as unknown as ReturnType<typeof usePreviewRemoteChanges>
		const commitSaved = vi.fn()

		runPreviewSave.mockResolvedValueOnce({ status: "success", item: SAVED })

		const { result } = renderHook(() => useOverlay({ remote, commitSaved, edits }))

		act(() => {
			result.current.performSave()
		})
		await flush()

		expect(newFileForGone).toHaveBeenCalledExactlyOnceWith("file", ITEM)
		expect(runPreviewSave.mock.calls.map(call => call[1] as unknown)).toEqual([
			expect.objectContaining({ item: own, asNewFile: "budget (conflicted copy).xlsx" })
		])
		expect(commitSaved).toHaveBeenCalledExactlyOnceWith("file", SAVED, true)
	})

	it("uploads nothing when no name can be found for a deleted file's kept edits", async () => {
		const setLockedReadOnly = vi.fn()
		const saveSettled = vi.fn()
		const remote = {
			...IDLE_REMOTE,
			saveSettled,
			newFileForGone: () => Promise.resolve({ dto: { species: "plain", label: "", message: `${PARENT_NOT_FOUND_PREFIX}file` } })
		} as unknown as ReturnType<typeof usePreviewRemoteChanges>
		const { result } = renderHook(() => useOverlay({ remote, setLockedReadOnly }))
		let asked: Promise<boolean> | undefined

		act(() => {
			asked = result.current.requestSaveRef.current()
		})
		await flush()

		await expect(asked).resolves.toBe(false)
		expect(runPreviewSave).not.toHaveBeenCalled()
		expect(saveSettled).toHaveBeenCalledExactlyOnceWith(null)
		expect(setLockedReadOnly).toHaveBeenCalledExactlyOnceWith({ forUuid: "file" })
	})

	it("locks only the file whose save can never succeed", async () => {
		const failed = { status: "error", dto: { species: "plain", message: `${PARENT_NOT_FOUND_PREFIX}file` } }

		expect((await saveWhile(RENAMED, TEXT, failed)).setLockedReadOnly).toHaveBeenCalledExactlyOnceWith({ forUuid: "file" })
		expect((await saveWhile(COPY, TEXT, failed)).setLockedReadOnly).not.toHaveBeenCalled()
	})
})
