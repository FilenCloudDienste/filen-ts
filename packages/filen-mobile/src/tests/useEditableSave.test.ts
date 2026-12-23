// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
	isOnline: true,
	readOnly: false,
	alertError: vi.fn(),
	upload: vi.fn(),
	downloadFileToPath: vi.fn(),
	applySaved: vi.fn(),
	beforeSave: vi.fn(),
	saveSettled: vi.fn(),
	saveAsNewFile: { current: null as ((name: string) => Promise<unknown>) | null },
	store: { saveEdits: null as (() => Promise<boolean>) | null }
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/paths", async () => await import("@/tests/mocks/paths"))
vi.mock("@/lib/signals", () => ({
	toSignalOpts: () => undefined,
	wrapAbortSignalForSdk: (signal: unknown) => signal,
	disposeSdkAbortSignal: vi.fn()
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@shopify/flash-list", async () => {
	const { useState } = await import("react")

	return { useRecyclingState: (initial: unknown) => useState(initial) }
})
vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: () => Promise.resolve({ authedSdkClient: { downloadFileToPath: mocks.downloadFileToPath } }) }
}))
vi.mock("@/features/offline/offline", () => ({ default: { getLocalFile: () => Promise.resolve(null) } }))
vi.mock("@/features/transfers/transfers", () => ({ default: { upload: mocks.upload } }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => mocks.isOnline }))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alertError } }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => {
	const { run } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return { runWithLoading: run }
})
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: (parent: string) => parent,
	unwrapFileMeta: (file: unknown) => file,
	unwrappedFileIntoDriveItem: (file: unknown) => ({ type: "file", data: file })
}))
vi.mock("@/components/drivePreview/gallery", () => ({
	galleryItemKey: (item: { data: { data: { uuid: string } } }) => item.data.data.uuid
}))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: {
		getState: () => ({
			setHasUnsavedEdits: vi.fn(),
			setSaveEdits: (save: (() => Promise<boolean>) | null) => {
				mocks.store.saveEdits = save
			}
		})
	}
}))
vi.mock("@/components/drivePreview/useEditableTarget", () => ({
	default: () => ({
		itemToUse: driveFile("v1", 5),
		resolveParent: () => Promise.resolve({ tag: "Normal", inner: [{ tag: "Dir" }] }),
		readOnly: mocks.readOnly,
		applySaved: mocks.applySaved
	})
}))
vi.mock("@/components/drivePreview/useRemoteRevisions", () => ({
	default: ({ saveAsNewFile }: { saveAsNewFile: (name: string) => Promise<unknown> }) => {
		mocks.saveAsNewFile.current = saveAsNewFile

		return { beforeSave: mocks.beforeSave, saveSettled: mocks.saveSettled }
	}
}))

import { fs, File } from "@/tests/mocks/expoFileSystem"
import useEditableSave from "@/components/drivePreview/useEditableSave"
import fileCache from "@/lib/fileCache"
import type { DriveItem } from "@/types"

const TMP = "file:///tmp/edited.md"

function rawFile(uuid: string, size: number, name = "notes.md") {
	return {
		uuid,
		parent: "dir",
		size: BigInt(size),
		undecryptable: false,
		decryptedMeta: { name, size: BigInt(size), modified: 1000, created: 900, mime: "text/markdown" }
	}
}

function driveFile(uuid: string, size: number): DriveItem {
	return { type: "file", data: rawFile(uuid, size) } as unknown as DriveItem
}

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined
	const promise = new Promise<T>(r => {
		resolve = r
	})

	return { promise, resolve }
}

function mount({ hasEdits = true }: { hasEdits?: boolean } = {}) {
	const hook = renderHook(() =>
		useEditableSave({ type: "drive", data: driveFile("v1", 5) } as never, { failed: "failed", notSerialised: "not serialised" })
	)

	hook.result.current.saveHandleRef.current = () => {
		fs.set(TMP, new Uint8Array([1, 2, 3]))

		return Promise.resolve(new File(TMP) as never)
	}

	if (hasEdits) {
		act(() => {
			hook.result.current.setHasEdits(true)
		})
	}

	return hook
}

// The route guard's way in, the only one that reaches save() with the button disabled.
async function saveEdits(): Promise<boolean | undefined> {
	let ok: boolean | undefined

	await act(async () => {
		ok = await mocks.store.saveEdits?.()
	})

	return ok
}

beforeEach(() => {
	fs.clear()
	vi.clearAllMocks()
	mocks.isOnline = true
	mocks.readOnly = false
	mocks.beforeSave.mockResolvedValue(driveFile("v1", 5))
	mocks.upload.mockResolvedValue({ files: [rawFile("v2", 3)], directories: [] })
	mocks.downloadFileToPath.mockRejectedValue(new Error("must not download"))
})

afterEach(() => {
	cleanup()
})

describe("useEditableSave", () => {
	describe("offline", () => {
		it("says why nothing is saved, once", async () => {
			mocks.isOnline = false
			mount()

			expect(await saveEdits()).toBe(false)
			expect(mocks.alertError).toHaveBeenCalledExactlyOnceWith(new Error("youre_offline"))
			expect(mocks.upload).not.toHaveBeenCalled()
		})

		it("stays silent with nothing to save", async () => {
			mocks.isOnline = false
			mount({ hasEdits: false })

			expect(await saveEdits()).toBe(false)
			expect(mocks.alertError).not.toHaveBeenCalled()
		})

		it("stays silent for a file that cannot be written", async () => {
			mocks.isOnline = false
			mocks.readOnly = true
			mount()

			expect(await saveEdits()).toBe(false)
			expect(mocks.alertError).not.toHaveBeenCalled()
		})

		it("stays silent while a save is already running", async () => {
			const uploading = deferred<unknown>()

			mocks.upload.mockReturnValue(uploading.promise)

			const hook = mount()
			const first = mocks.store.saveEdits?.()

			mocks.isOnline = false
			hook.rerender()

			expect(await saveEdits()).toBe(false)
			expect(mocks.alertError).not.toHaveBeenCalled()

			await act(async () => {
				uploading.resolve({ files: [rawFile("v2", 3)], directories: [] })
				await first
			})
		})
	})

	describe("the bytes just uploaded", () => {
		it("are what the preview then opens, without a download", async () => {
			const cachedWhenApplied: Promise<boolean>[] = []

			mocks.applySaved.mockImplementation((item: DriveItem) => {
				cachedWhenApplied.push(fileCache.has({ type: "drive", data: item }))
			})
			mount()

			expect(await saveEdits()).toBe(true)
			expect(await Promise.all(cachedWhenApplied)).toEqual([true])

			const { file, source } = await fileCache.getWithSource({ item: { type: "drive", data: driveFile("v2", 3) } })

			expect(source).toBe("fileCache")
			expect(fs.get(file.uri)).toEqual(new Uint8Array([1, 2, 3]))
			expect(mocks.downloadFileToPath).not.toHaveBeenCalled()
			expect(fs.has(TMP)).toBe(false)
		})

		it("are kept for a copy too", async () => {
			mount()

			await act(async () => {
				await mocks.saveAsNewFile.current?.("copy.md")
			})

			expect(await fileCache.has({ type: "drive", data: driveFile("v2", 3) })).toBe(true)
		})

		it("are dropped when the upload made nothing", async () => {
			mocks.upload.mockResolvedValue(null)

			const adopt = vi.spyOn(fileCache, "adopt")

			mount()

			expect(await saveEdits()).toBe(false)
			expect(adopt).not.toHaveBeenCalled()
			expect(fs.has(TMP)).toBe(false)

			adopt.mockRestore()
		})

		it("failing to be kept never fails the save", async () => {
			const adopt = vi.spyOn(fileCache, "adopt").mockRejectedValue(new Error("no space"))

			mount()

			expect(await saveEdits()).toBe(true)
			expect(mocks.alertError).not.toHaveBeenCalled()
			expect(mocks.applySaved).toHaveBeenCalledTimes(1)
			expect(fs.has(TMP)).toBe(false)

			adopt.mockRestore()
		})
	})
})
