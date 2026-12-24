// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { useState } from "react"
import type { DriveItem } from "@/features/drive/lib/item"

// What a save stores and keeps, through the real write path and the real preview cache: the new version has the file's
// own creation time, and only the newest version's bytes stay in memory.

const { uploadFileBytes, uploadFileFromPort, writeImageInPlace } = vi.hoisted(() => ({
	uploadFileBytes: vi.fn(),
	uploadFileFromPort: vi.fn(),
	writeImageInPlace: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { uploadFileBytes, uploadFileFromPort } }))
vi.mock("@/features/drive/lib/quota", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/quota")>()),
	checkUploadQuota: () => Promise.resolve({ status: "ok" })
}))
vi.mock("@/features/drive/lib/actions", () => ({ currentRootUuid: () => "00000000-0000-0000-0000-0000000000aa" }))
vi.mock("@/features/drive/lib/clipboardSync", () => ({ followClipboardItem: () => undefined }))
vi.mock("@/features/drive/queries/drive", () => ({ driveListingQueryUpdate: () => undefined }))
vi.mock("@/features/photos/queries/photos", () => ({ splicePhotoSave: () => undefined }))
vi.mock("@/features/preview/lib/imageSave", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/imageSave")>()),
	writeImageInPlace
}))
vi.mock("@/lib/refuseOffline", () => ({ refuseOffline: () => false }))

import { narrowItem } from "@/features/drive/lib/item"
import type { usePreviewRemoteChanges } from "@/features/preview/hooks/usePreviewRemoteChanges"
import { usePreviewSave, type PreviewSaveEdits } from "@/features/preview/hooks/usePreviewSave"
import type { ImageEditState } from "@/features/preview/imageEdit/editSession"
import { clearPreviewCache, getPreviewBytes, loadPreviewBytes } from "@/features/preview/lib/previewCache"

const SCOPE = "scope"
const CREATED = 1_600_000_000_000n
const IDLE_REMOTE = {
	saveStarted: () => undefined,
	saveSettled: () => undefined,
	newFileForGone: () => null
} as unknown as ReturnType<typeof usePreviewRemoteChanges>
const IMAGE_TARGET = { kind: "inPlace", mime: "image/png" } as const

function uuidOf(version: number): DriveItem["data"]["uuid"] {
	return `11111111-1111-1111-1111-00000000000${String(version)}` as DriveItem["data"]["uuid"]
}

function rawVersion(version: number, created: bigint) {
	return {
		uuid: uuidOf(version),
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 3n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: { name: "notes.txt", mime: "text/plain", created, modified: created, size: 3n, key: "key", version: 2 }
		}
	} as unknown as Parameters<typeof narrowItem>[0]
}

let versions = 0

function upload(): Promise<unknown> {
	versions++

	return Promise.resolve(rawVersion(versions, CREATED))
}

// The overlay as the hook sees it, moving on to each version its saves make.
function useOverlay(readSaveEdits: () => Promise<PreviewSaveEdits | null>, editingImage = false) {
	const [saving, setSaving] = useState(false)
	const [item, setItem] = useState(() => narrowItem(rawVersion(0, CREATED)))

	return {
		item,
		...usePreviewSave({
			cacheScope: SCOPE,
			driveItem: item,
			rawDriveItem: item,
			editable: true,
			dirty: true,
			saving,
			setSaving,
			saveBlocked: false,
			anyEditing: editingImage,
			editing: editingImage ? ({ buffered: true } as unknown as ImageEditState) : null,
			imagePrimaryTarget: IMAGE_TARGET,
			videoEditing: null,
			videoCommandsRef: { current: null },
			imageSaveRef: { current: null },
			contentRef: { current: null },
			mountedRef: { current: true },
			currentSlotRef: { current: null },
			savedRef: { current: new Map() },
			remote: IDLE_REMOTE,
			readSaveEdits,
			commitSaved: (_frozenUuid, saved) => {
				setItem(saved)
			},
			exitImageEdit: () => undefined,
			setLockedReadOnly: () => undefined,
			setSavedReadAs: () => undefined
		})
	}
}

async function saved(save: () => boolean): Promise<void> {
	await act(async () => {
		expect(save()).toBe(true)
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

function cachedVersions(): number[] {
	return [0, 1, 2, 3, 4].filter(version => getPreviewBytes(SCOPE, uuidOf(version)) !== undefined)
}

beforeEach(async () => {
	versions = 0
	clearPreviewCache()
	uploadFileBytes.mockReset().mockImplementation(upload)
	uploadFileFromPort.mockReset().mockImplementation(upload)
	writeImageInPlace.mockReset()
	// The version opened first.
	await loadPreviewBytes(SCOPE, uuidOf(0), 3, () => Promise.resolve(new Uint8Array(3)))
})

afterEach(() => {
	cleanup()
})

function bytesEdits(): Promise<PreviewSaveEdits> {
	return Promise.resolve({ bytes: new Uint8Array([1, 2, 3]), commit: () => undefined })
}

describe("the creation time of a saved version", () => {
	it("stays the file's own for bytes an editor wrote", async () => {
		const { result } = renderHook(() => useOverlay(bytesEdits))

		await saved(() => result.current.performSave())

		expect(uploadFileBytes).toHaveBeenCalledTimes(1)
		expect(uploadFileBytes.mock.calls[0]?.[4]).toMatchObject({ created: CREATED })
	})

	it("stays the file's own for a deck its session streams", async () => {
		const { port2 } = new MessageChannel()
		const { result } = renderHook(() =>
			useOverlay(() =>
				Promise.resolve({
					kind: "port",
					port: port2,
					announced: Promise.resolve(true),
					result: Promise.resolve({ kind: "written", revision: 1, bytes: 3, notices: [] }),
					commit: () => Promise.resolve({ dirty: false })
				} as unknown as PreviewSaveEdits)
			)
		)

		await saved(() => result.current.performSave())

		expect(uploadFileFromPort).toHaveBeenCalledTimes(1)
		expect(uploadFileFromPort.mock.calls[0]?.[4]).toMatchObject({ created: CREATED })
	})
})

describe("the preview bytes kept over a file's saves", () => {
	it("are the newest version's only", async () => {
		const { result } = renderHook(() => useOverlay(bytesEdits))

		for (let save = 1; save <= 3; save++) {
			await saved(() => result.current.performSave())
			expect(cachedVersions()).toEqual([save])
		}
	})

	it("stay as they are when the save failed", async () => {
		uploadFileBytes.mockReset().mockRejectedValue(new Error("offline"))

		const { result } = renderHook(() => useOverlay(bytesEdits))

		await saved(() => result.current.performSave())

		expect(cachedVersions()).toEqual([0])
	})

	it.each([
		["an exported image", new Blob([new Uint8Array(3)]), (save: number) => [save]],
		["a rewritten orientation, never downloaded again here", null, () => []]
	])("are the newest version's only over in-place image saves: %s", async (_name, blob, expected) => {
		writeImageInPlace.mockImplementation(async () => ({
			outcome: { status: "success", item: narrowItem((await upload()) as Parameters<typeof narrowItem>[0]) },
			blob
		}))

		const { result } = renderHook(() => useOverlay(bytesEdits, true))

		for (let save = 1; save <= 2; save++) {
			await saved(() => result.current.performSave())
			expect(cachedVersions()).toEqual(expected(save))
		}
	})
})
