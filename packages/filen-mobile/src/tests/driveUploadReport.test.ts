import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ------------------------------------------------------------------
// Hoisted mocks (must be defined before any imports)
// ------------------------------------------------------------------

const {
	mockTransfersUpload,
	mockAlertsError,
	mockAlertsNormal,
	mockPickDocuments,
	mockUploadQuotaRefusal,
	mockIsConvertHeicToJpgEnabled,
	mockConvertHeicToJpg,
	mockListing,
	mockCachedListing,
	mockChoose,
	mockLaunchCamera,
	mockScanDocument,
	mockInput,
	mockSaveToLibrary,
	mockSavePermission,
	mockUnlocked,
	mockOpenPreview,
	scopes,
	account
} = vi.hoisted(() => ({
	mockListing: vi.fn(async (_parentUuid: string): Promise<unknown[]> => []),
	mockCachedListing: vi.fn((_params: { path: { type: string; uuid: string | null } }): unknown[] | undefined => undefined),
	mockChoose: vi.fn(async (_options: { title: string; message?: string; choices: { value: string }[] }): Promise<string | null> => null),
	mockLaunchCamera: vi.fn(),
	mockScanDocument: vi.fn(),
	mockInput: vi.fn(),
	mockSaveToLibrary: vi.fn(async (_uri: string) => {}),
	mockSavePermission: vi.fn(async () => true),
	mockUnlocked: vi.fn(async () => {}),
	mockOpenPreview: vi.fn(),
	account: { versioningEnabled: true },
	scopes: { foreground: new AbortController(), cancelAll: new AbortController() },
	mockTransfersUpload: vi.fn(),
	mockAlertsError: vi.fn(),
	mockAlertsNormal: vi.fn(),
	mockPickDocuments: vi.fn(),
	mockUploadQuotaRefusal: vi.fn(async (): Promise<string | null> => null),
	mockIsConvertHeicToJpgEnabled: vi.fn(async () => false),
	mockConvertHeicToJpg: vi.fn(async (file: { uri: string }): Promise<unknown> => file)
}))

vi.mock("@/features/transfers/quota", () => ({
	uploadQuotaRefusal: mockUploadQuotaRefusal
}))

// The real Semaphore, so the HEIC conversion bound is observable.
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	Semaphore: (await vi.importActual<typeof import("@filen/shared")>("@filen/shared")).Semaphore,
	conflictCopyStamp: (await vi.importActual<typeof import("@filen/shared")>("@filen/shared")).conflictCopyStamp
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@/lib/imageConversion", () => ({
	isConvertHeicToJpgEnabled: mockIsConvertHeicToJpgEnabled,
	convertHeicToJpg: mockConvertHeicToJpg,
	isHeicFile: (uri: string) => /\.heic$/i.test(uri)
}))

vi.mock("@filen/sdk-rs", async () => {
	const { parseName, encodeName } = await import("@/tests/mocks/sdkName")

	return {
		...(await import("@/tests/mocks/sdkRs")),
		parseName,
		encodeName
	}
})

vi.mock("@/lib/documentPicker", () => ({
	pickDocuments: mockPickDocuments
}))

vi.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: vi.fn(),
	launchCameraAsync: mockLaunchCamera,
	UIImagePickerPresentationStyle: { PAGE_SHEET: "pageSheet" }
}))

vi.mock("react-native-document-scanner-plugin", () => ({
	default: { scanDocument: mockScanDocument },
	ResponseType: { ImageFilePath: "imageFilePath" },
	ScanDocumentResponseStatus: { Success: "success" }
}))

vi.mock("@/lib/paths", () => ({
	normalizeFilePathForExpo: vi.fn((path: string) => path)
}))

vi.mock("@/hooks/useMediaPermissions", () => ({
	hasAllNeededMediaPermissions: vi.fn().mockResolvedValue(true)
}))

vi.mock("@/lib/systemPresentation", () => ({
	withSystemPresentation: vi.fn(async (fn: () => unknown) => await fn())
}))

vi.mock("@/features/transfers/transfers", () => ({
	default: {
		upload: mockTransfersUpload,
		scopeSignal: () => scopes.foreground.signal,
		cancelAllSignal: () => scopes.cancelAll.signal
	}
}))

// hiddenNameNotice (imported by useDriveUpload for the create-text-file notice) reaches
// driveHiddenItems -> secureStore -> expo-secure-store. Stub the accessor it uses; the preference is
// off here, so the notice never fires. isHiddenName now comes from @filen/shared (see filenShared mock).
vi.mock("@/features/drive/driveHiddenItems", () => ({
	readHideHiddenItems: async () => false
}))

vi.mock("@/lib/alerts", () => ({
	default: {
		error: mockAlertsError,
		normal: mockAlertsNormal
	}
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/prompts", () => ({
	default: { input: mockInput, alert: vi.fn(), choose: mockChoose }
}))

vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))

vi.mock("@/lib/tmp", async () => {
	const { Directory } = await import("@/tests/mocks/expoFileSystem")

	return { newTmpDir: () => new Directory("file:///cache/filen-tmp/new") }
})

// The upload flows' name checks (nameConflicts.ts) read the directory and the account through these.
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryReadNormalParent: mockListing,
	driveItemsQueryGet: mockCachedListing
}))

vi.mock("@/queries/useAccount.query", () => ({
	accountQueryGet: () => account
}))

vi.mock("@/features/drive/drive", () => ({
	default: {}
}))

vi.mock("@/features/drive/driveDownload", () => ({
	ensureSaveToPhotosPermission: mockSavePermission
}))

vi.mock("expo-media-library/legacy", () => ({
	saveToLibraryAsync: mockSaveToLibrary
}))

vi.mock("@/lib/unlockedForeground", () => ({
	unlockedForegroundGate: {},
	whenUnlockedForeground: mockUnlocked
}))

vi.mock("@/lib/cache", () => ({
	default: { rootUuid: "root", directoryUuidToAnyNormalDir: new Map(), uuidToAnyDriveItem: new Map() }
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({
			authedSdkClient: {
				root: () => ({ uuid: "root" }),
				getDirOptional: async (uuid: string) => ({ uuid, parent: { tag: "Uuid" } })
			}
		})
	}
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: vi.fn(),
	unwrappedFileIntoDriveItem: vi.fn(() => ({ type: "file", data: { uuid: "created" } })),
	isTrashParent: () => false
}))

vi.mock("@/stores/useDrivePreview.store", () => ({
	useDrivePreviewStore: {
		getState: () => ({ open: mockOpenPreview })
	}
}))

// ------------------------------------------------------------------
// Imports (after all vi.mock calls)
// ------------------------------------------------------------------

import { type TFunction } from "i18next"
import { onlineManager } from "@tanstack/react-query"
import { type Result } from "@filen/shared"
import { fs, Paths } from "@/tests/mocks/expoFileSystem"
import { summarizeTransferResults, useDriveUpload } from "@/features/drive/hooks/useDriveUpload"
import { offerLeftoverCaptures } from "@/features/drive/driveUpload"
import { LEFT_FOREGROUND } from "@/features/transfers/leftForeground"
import { AppState } from "react-native"
import { CAPTURES_DIRECTORY } from "@/lib/storageRoots"
import type { DrivePath } from "@/hooks/useDrivePath"

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function fulfilled<T>(data: T): PromiseSettledResult<Result<T>> {
	return {
		status: "fulfilled",
		value: {
			success: true,
			data,
			error: null
		}
	}
}

function failed(error: unknown): PromiseSettledResult<Result<unknown>> {
	return {
		status: "fulfilled",
		value: {
			success: false,
			data: null,
			error
		}
	}
}

function rejected(reason: unknown): PromiseSettledResult<Result<unknown>> {
	return {
		status: "rejected",
		reason
	}
}

const uploadOk = { files: [], directories: [] }

// ------------------------------------------------------------------
// 1. summarizeTransferResults: aborts are neither successes nor failures
// ------------------------------------------------------------------

describe("summarizeTransferResults", () => {
	it("counts a resolved non-null upload as succeeded", () => {
		const summary = summarizeTransferResults([fulfilled(uploadOk)])

		expect(summary).toEqual({
			succeeded: 1,
			failed: 0,
			aborted: 0,
			errors: []
		})
	})

	it("counts a null upload result (abort) as aborted — NOT succeeded, NOT failed", () => {
		const summary = summarizeTransferResults([fulfilled(null)])

		expect(summary.succeeded).toBe(0)
		expect(summary.failed).toBe(0)
		expect(summary.aborted).toBe(1)
		expect(summary.errors).toEqual([])
	})

	it("collects failure errors from both run-Failure results and rejected settlements", () => {
		const runError = new Error("run failed")
		const rejection = new Error("rejected")
		const summary = summarizeTransferResults([failed(runError), rejected(rejection), fulfilled(uploadOk)])

		expect(summary.succeeded).toBe(1)
		expect(summary.failed).toBe(2)
		expect(summary.aborted).toBe(0)
		expect(summary.errors).toEqual([runError, rejection])
	})

	it("mixed batch: aborts inflate neither succeeded nor failed", () => {
		const summary = summarizeTransferResults([fulfilled(uploadOk), fulfilled(null), fulfilled(null), failed(new Error("boom"))])

		expect(summary.succeeded).toBe(1)
		expect(summary.failed).toBe(1)
		expect(summary.aborted).toBe(2)
	})

	it("all-aborted batch yields zero successes and zero failures", () => {
		const summary = summarizeTransferResults([fulfilled(null), fulfilled(null)])

		expect(summary).toEqual({
			succeeded: 0,
			failed: 0,
			aborted: 2,
			errors: []
		})
	})

	it("empty batch yields all zeros", () => {
		expect(summarizeTransferResults([])).toEqual({
			succeeded: 0,
			failed: 0,
			aborted: 0,
			errors: []
		})
	})
})

// ------------------------------------------------------------------
// 2. Toast wiring through the real upload flow (uploadFiles)
// ------------------------------------------------------------------

describe("useDriveUpload reportTransferResults wiring", () => {
	// Record key + params so plural/count interpolation is assertable.
	const t = ((key: string, params?: Record<string, unknown>) =>
		params ? `${key}:${JSON.stringify(params)}` : key) as unknown as TFunction

	const parent = { tag: "Dir", inner: [{ uuid: "parent-uuid" }] } as never
	const drivePath = { type: "drive", uuid: null } as unknown as DrivePath

	function primePicker(assetUris: string[]): void {
		mockPickDocuments.mockResolvedValue({
			canceled: false,
			documents: assetUris.map(uri => ({
				uri,
				name: uri.split("/").pop() ?? "file",
				lastModified: 1000,
				mimeType: "application/octet-stream"
			}))
		})

		for (const uri of assetUris) {
			fs.set(uri, new Uint8Array([1]))
		}
	}

	beforeEach(() => {
		fs.clear()
		mockUploadQuotaRefusal.mockReset().mockResolvedValue(null)
		mockTransfersUpload.mockReset()
		mockAlertsError.mockClear()
		mockAlertsNormal.mockClear()
		mockPickDocuments.mockReset()
	})

	it("an all-aborted batch shows NO success toast and NO error banner", async () => {
		primePicker(["file:///document/a.bin", "file:///document/b.bin"])

		// transfers.upload resolves null on abort — the user cancelled, nothing succeeded.
		mockTransfersUpload.mockResolvedValue(null)

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		await uploadFiles()

		expect(mockTransfersUpload).toHaveBeenCalledTimes(2)
		expect(mockAlertsNormal).not.toHaveBeenCalled()
		expect(mockAlertsError).not.toHaveBeenCalled()
	})

	it("aborted uploads are excluded from the success toast count", async () => {
		primePicker(["file:///document/a.bin", "file:///document/b.bin"])

		mockTransfersUpload.mockResolvedValueOnce(null).mockResolvedValueOnce(uploadOk)

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		await uploadFiles()

		// One actual success: a clean "Upload complete (1)" toast, no failures suffix —
		// the aborted entry counts as neither success nor failure.
		expect(mockAlertsNormal).toHaveBeenCalledTimes(1)
		expect(mockAlertsNormal).toHaveBeenCalledWith('upload_complete:{"count":1}')
		expect(mockAlertsError).not.toHaveBeenCalled()
	})

	it("aborts do not inflate the failed count in the with-failures toast", async () => {
		primePicker(["file:///document/a.bin", "file:///document/b.bin", "file:///document/c.bin"])

		mockTransfersUpload.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("upload failed")).mockResolvedValueOnce(uploadOk)

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		await uploadFiles()

		// The genuine failure is alerted...
		expect(mockAlertsError).toHaveBeenCalledTimes(1)

		// ...and the toast reports 1 succeeded / 1 failed — the abort appears in neither.
		expect(mockAlertsNormal).toHaveBeenCalledTimes(1)
		expect(mockAlertsNormal).toHaveBeenCalledWith('upload_complete_with_failures:{"count":1,"failed":1}')
	})

	it("uploads a name the SDK refuses under its encoded form and leaves Icon\\r out, counting it nowhere", async () => {
		primePicker(["file:///document/a.bin", "file:///document/b.bin"])
		mockPickDocuments.mockResolvedValue({
			canceled: false,
			documents: [
				{ uri: "file:///document/a.bin", name: "Icon\r", lastModified: 1000, mimeType: "application/octet-stream" },
				{ uri: "file:///document/b.bin", name: "a:b.txt", lastModified: 1000, mimeType: "text/plain" }
			]
		})
		mockTransfersUpload.mockResolvedValue(uploadOk)

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		await uploadFiles()

		expect(mockTransfersUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "a：b.txt" }))
		expect(mockAlertsNormal).toHaveBeenCalledExactlyOnceWith('upload_complete:{"count":1}')
		expect(mockAlertsError).not.toHaveBeenCalled()
		// The junk's picked copy goes too.
		expect(fs.has("file:///document/a.bin")).toBe(false)
	})

	it("a batch that won't fit is refused before any transfer: one error, no upload, picked files gone", async () => {
		primePicker(["file:///document/a.bin", "file:///document/b.bin"])
		mockUploadQuotaRefusal.mockResolvedValue("not_enough_storage")

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		await uploadFiles()

		// Checked once for the whole batch, against every picked file's size.
		expect(mockUploadQuotaRefusal).toHaveBeenCalledExactlyOnceWith([1, 1])
		expect(mockTransfersUpload).not.toHaveBeenCalled()
		expect(mockAlertsError).toHaveBeenCalledExactlyOnceWith("not_enough_storage")
		expect(mockAlertsNormal).not.toHaveBeenCalled()
		expect(fs.has("file:///document/a.bin")).toBe(false)
		expect(fs.has("file:///document/b.bin")).toBe(false)
	})
})

// ------------------------------------------------------------------
// 3. HEIC conversion fan-out is bounded; non-HEIC assets never wait on it
// ------------------------------------------------------------------

describe("useDriveUpload HEIC conversion bound", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const parent = { tag: "Dir", inner: [{ uuid: "parent-uuid" }] } as never
	const drivePath = { type: "drive", uuid: null } as unknown as DrivePath

	beforeEach(() => {
		fs.clear()
		mockUploadQuotaRefusal.mockReset().mockResolvedValue(null)
		mockTransfersUpload.mockReset().mockResolvedValue(uploadOk)
		mockAlertsError.mockClear()
		mockAlertsNormal.mockClear()
		mockPickDocuments.mockReset()
		mockIsConvertHeicToJpgEnabled.mockReset().mockResolvedValue(true)
		mockConvertHeicToJpg.mockReset()
	})

	it("keeps at most 2 conversions in flight, uploads every asset, and does not delay non-HEIC uploads", async () => {
		const heicUris = Array.from({ length: 6 }, (_, i) => `file:///document/${i}.heic`)
		const plainUri = "file:///document/plain.bin"
		const uris = [...heicUris, plainUri]

		mockPickDocuments.mockResolvedValue({
			canceled: false,
			documents: uris.map(uri => ({
				uri,
				name: uri.split("/").pop() ?? "file",
				lastModified: 1000,
				mimeType: "application/octet-stream"
			}))
		})

		for (const uri of uris) {
			fs.set(uri, new Uint8Array([1]))
		}

		let inFlight = 0
		let maxInFlight = 0
		const pending: (() => void)[] = []

		// Mirrors the real no-op on non-HEIC input.
		mockConvertHeicToJpg.mockImplementation(async (file: { uri: string }) => {
			if (!file.uri.endsWith(".heic")) {
				return file
			}

			inFlight++
			maxInFlight = Math.max(maxInFlight, inFlight)

			await new Promise<void>(resolve => pending.push(resolve))

			inFlight--

			return file
		})

		const { uploadFiles } = useDriveUpload({
			parent,
			drivePath,
			t
		})

		const done = uploadFiles()

		await vi.waitFor(() => {
			expect(pending).toHaveLength(2)
		})

		// The non-HEIC asset uploaded while every conversion is still pending.
		expect(mockTransfersUpload).toHaveBeenCalledTimes(1)
		expect(mockTransfersUpload.mock.calls[0]?.[0]).toMatchObject({ name: "plain.bin" })

		let released = 0

		while (released < heicUris.length) {
			await vi.waitFor(() => {
				expect(pending.length).toBeGreaterThan(released)
			})

			pending[released]?.()
			released++
		}

		await done

		expect(maxInFlight).toBe(2)
		expect(mockConvertHeicToJpg).toHaveBeenCalledTimes(uris.length)
		expect(mockTransfersUpload).toHaveBeenCalledTimes(uris.length)
		expect(mockAlertsError).not.toHaveBeenCalled()
		expect(mockAlertsNormal).toHaveBeenCalledWith("upload_complete")
	})
})

// ------------------------------------------------------------------
// 4. Cancel all and leaving the app reach what has not started yet
// ------------------------------------------------------------------

describe("useDriveUpload stopped before its uploads start", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const parent = { tag: "Dir", inner: [{ uuid: "parent-uuid" }] } as never
	const drivePath = { type: "drive", uuid: null } as unknown as DrivePath
	const uris = Array.from({ length: 5 }, (_, i) => `file:///document/${i}.heic`)
	const pending: (() => void)[] = []

	const stop = (kind: "cancelAll" | "leave") => {
		const { foreground, cancelAll } = scopes

		scopes.foreground = new AbortController()

		if (kind === "leave") {
			foreground.abort(LEFT_FOREGROUND)

			return
		}

		scopes.cancelAll = new AbortController()
		cancelAll.abort()
		foreground.abort()
	}

	beforeEach(() => {
		fs.clear()
		pending.length = 0
		scopes.foreground = new AbortController()
		scopes.cancelAll = new AbortController()
		AppState.currentState = "active"
		mockUploadQuotaRefusal.mockReset().mockResolvedValue(null)
		mockTransfersUpload
			.mockReset()
			.mockImplementation(async ({ signal }: { signal: AbortSignal }) => (signal.aborted ? null : uploadOk))
		mockAlertsError.mockClear()
		mockAlertsNormal.mockClear()
		mockListing.mockReset().mockResolvedValue([])
		mockChoose.mockReset().mockResolvedValue(null)
		mockIsConvertHeicToJpgEnabled.mockReset().mockResolvedValue(true)
		mockConvertHeicToJpg.mockReset().mockImplementation(async file => {
			await new Promise<void>(resolve => pending.push(resolve))

			return file
		})
		mockPickDocuments.mockReset().mockResolvedValue({
			canceled: false,
			documents: uris.map((uri, i) => ({ uri, name: `${i}.heic`, lastModified: 1000 }))
		})

		for (const uri of uris) {
			fs.set(uri, new Uint8Array([1]))
		}
	})

	afterEach(() => {
		AppState.currentState = "active"
	})

	it.each([
		// Cancelled: no row ever shows. Stopped by the app: each settles as a row that says so.
		["cancelAll", 0],
		["leave", 5]
	] as const)("%s while photos wait for their conversion: none of them is converted or uploaded", async (kind, uploads) => {
		const done = useDriveUpload({ parent, drivePath, t }).uploadFiles()

		await vi.waitFor(() => expect(pending).toHaveLength(2))
		stop(kind)
		pending.forEach(resolve => resolve())
		await done

		expect(mockConvertHeicToJpg).toHaveBeenCalledTimes(2)
		expect(mockTransfersUpload).toHaveBeenCalledTimes(uploads)
		expect(mockTransfersUpload.mock.calls.every(([params]) => params.signal.aborted)).toBe(true)
		expect(uris.some(uri => fs.has(uri))).toBe(false)
		expect(mockAlertsNormal).not.toHaveBeenCalled()
		expect(mockAlertsError).not.toHaveBeenCalled()
	})

	it.each([
		["left and back: uploads", "leave", "active", 5],
		["still away: nothing starts", "leave", "background", 0],
		["Cancel all: nothing starts", "cancelAll", "active", 0]
	] as const)("while a name is asked about, %s", async (_, kind, state, uploaded) => {
		mockIsConvertHeicToJpgEnabled.mockResolvedValue(false)
		mockConvertHeicToJpg.mockImplementation(async file => file)
		mockListing.mockResolvedValue([{ type: "file", data: { uuid: "held", decryptedMeta: { name: "0.heic" } } }])
		mockChoose.mockImplementation(async () => {
			stop(kind)
			AppState.currentState = state

			return "keepBoth"
		})

		await useDriveUpload({ parent, drivePath, t }).uploadFiles()

		expect(mockTransfersUpload.mock.calls.filter(([params]) => !params.signal.aborted)).toHaveLength(uploaded)
	})

	it.each([
		["left and back: uploads", "leave", "active", 5],
		["still away: nothing starts", "leave", "background", 0],
		["Cancel all: nothing starts", "cancelAll", "active", 0]
	] as const)("while the storage is checked, %s", async (_, kind, state, uploaded) => {
		mockIsConvertHeicToJpgEnabled.mockResolvedValue(false)
		mockConvertHeicToJpg.mockImplementation(async file => file)
		mockUploadQuotaRefusal.mockImplementation(async () => {
			stop(kind)
			AppState.currentState = state

			return null
		})

		await useDriveUpload({ parent, drivePath, t }).uploadFiles()

		expect(mockTransfersUpload.mock.calls.filter(([params]) => !params.signal.aborted)).toHaveLength(uploaded)
	})
})

// ------------------------------------------------------------------
// 5. Names: one file per name, in the directory and within the batch
// ------------------------------------------------------------------

describe("useDriveUpload names", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const parent = { tag: "Dir", inner: [{ uuid: "parent-uuid" }] } as never
	const drivePath = { type: "drive", uuid: null } as unknown as DrivePath
	const hook = () => useDriveUpload({ parent, drivePath, t })

	function pick(names: string[]): string[] {
		const uris = names.map((name, index) => `file:///document/${index}/pick${name.slice(name.lastIndexOf("."))}`)

		mockPickDocuments.mockResolvedValue({
			canceled: false,
			documents: names.map((name, index) => ({ uri: uris[index], name, lastModified: 1000 }))
		})

		for (const uri of uris) {
			fs.set(uri, new Uint8Array([1]))
		}

		return uris
	}

	function holds(...items: [type: "file" | "directory", name: string | null][]): void {
		mockListing.mockResolvedValue(
			items.map(([type, name], index) => ({ type, data: { uuid: `held-${index}`, decryptedMeta: name === null ? null : { name } } }))
		)
	}

	const uploadedNames = () => mockTransfersUpload.mock.calls.map(([params]) => (params as { name: string }).name)

	beforeEach(() => {
		fs.clear()
		account.versioningEnabled = true
		mockUploadQuotaRefusal.mockReset().mockResolvedValue(null)
		mockTransfersUpload.mockReset().mockResolvedValue(uploadOk)
		mockAlertsError.mockClear()
		mockAlertsNormal.mockClear()
		mockPickDocuments.mockReset()
		mockIsConvertHeicToJpgEnabled.mockReset().mockResolvedValue(false)
		mockConvertHeicToJpg.mockReset().mockImplementation(async file => file)
		mockListing.mockReset().mockResolvedValue([])
		mockCachedListing.mockReset().mockReturnValue(undefined)
		mockChoose.mockReset().mockResolvedValue(null)
		mockOpenPreview.mockClear()
	})

	it("numbers same-named files of one batch without asking, clear of the names the directory and the batch hold", async () => {
		pick(["IMG_0001.jpg", "img_0001.JPG", "IMG_0001 (1).jpg"])
		holds(["file", "IMG_0001 (2).jpg"])

		await hook().uploadFiles()

		expect(mockChoose).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["IMG_0001.jpg", "img_0001 (3).JPG", "IMG_0001 (1).jpg"])
	})

	it("a converted HEIC never takes the name of a picked JPG, and a failed conversion keeps its extension", async () => {
		pick(["IMG_0001.heic", "IMG_0001.jpg", "IMG_0002.heic", "IMG_0002.jpg"])
		mockIsConvertHeicToJpgEnabled.mockResolvedValue(true)
		mockConvertHeicToJpg.mockImplementation(async file => {
			if (file.uri === "file:///document/0/pick.heic") {
				const { File } = await import("@/tests/mocks/expoFileSystem")

				fs.set("file:///cache/converted.jpg", new Uint8Array([1]))

				return new File("file:///cache/converted.jpg")
			}

			return file
		})

		await hook().uploadFiles()

		expect(uploadedNames().sort()).toEqual(["IMG_0001 (1).jpg", "IMG_0001.jpg", "IMG_0002.heic", "IMG_0002.jpg"])
	})

	it("names a converted HEIC by plain text, colon and bare percent included", async () => {
		const stem = `Sale: 50% ${"x".repeat(250)}`
		const basenameSpy = vi.spyOn(Paths, "basename")

		pick([`${stem}.heic`])
		mockIsConvertHeicToJpgEnabled.mockResolvedValue(true)
		mockConvertHeicToJpg.mockImplementation(async () => {
			const { File } = await import("@/tests/mocks/expoFileSystem")

			fs.set("file:///cache/converted.jpg", new Uint8Array([1]))

			return new File("file:///cache/converted.jpg")
		})

		await hook().uploadFiles()

		expect(uploadedNames()).toEqual([`${stem}.jpg`])
		expect(basenameSpy).not.toHaveBeenCalled()

		basenameSpy.mockRestore()
	})

	it("asks once, before any transfer, about names the directory holds in any case; Replace uploads onto the file", async () => {
		pick(["A.txt", "b.txt", "new.txt"])
		holds(["file", "a.TXT"], ["file", "B.txt"])
		mockChoose.mockImplementation(async () => {
			expect(mockTransfersUpload).not.toHaveBeenCalled()

			return "replace"
		})

		await hook().uploadFiles()

		expect(mockListing).toHaveBeenCalledExactlyOnceWith("parent-uuid")
		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(mockChoose.mock.calls[0]?.[0].choices.map(choice => choice.value)).toEqual(["replace", "keepBoth", "skip"])
		expect(uploadedNames()).toEqual(["A.txt", "b.txt", "new.txt"])
	})

	it("Replace replaces a held file once: a second pick under its name keeps both", async () => {
		pick(["a.txt", "a.txt"])
		holds(["file", "a.txt"])
		mockChoose.mockResolvedValue("replace")

		await hook().uploadFiles()

		expect(mockChoose.mock.calls[0]?.[0].message).toContain("name_conflict_replace_partly")
		expect(uploadedNames()).toEqual(["a.txt", "a (1).txt"])
	})

	it("Keep both numbers the file", async () => {
		pick(["a.txt"])
		holds(["file", "a.txt"], ["file", "a (1).txt"])
		mockChoose.mockResolvedValue("keepBoth")

		await hook().uploadFiles()

		expect(uploadedNames()).toEqual(["a (2).txt"])
	})

	it("offers no Replace onto a directory", async () => {
		pick(["docs"])
		holds(["directory", "Docs"])
		mockChoose.mockResolvedValue("keepBoth")

		await hook().uploadFiles()

		expect(mockChoose.mock.calls[0]?.[0].choices.map(choice => choice.value)).toEqual(["keepBoth", "skip"])
		expect(uploadedNames()).toEqual(["docs (1)"])
	})

	it("Skip leaves the clashing file out, deletes its pick and does not count its size", async () => {
		const uris = pick(["a.txt", "b.txt"])

		holds(["file", "a.txt"])
		mockChoose.mockResolvedValue("skip")

		await hook().uploadFiles()

		expect(uploadedNames()).toEqual(["b.txt"])
		expect(mockUploadQuotaRefusal).toHaveBeenCalledExactlyOnceWith([1])
		expect(uris.some(uri => fs.has(uri))).toBe(false)
	})

	it("a dismissed prompt uploads nothing and deletes the picks", async () => {
		const uris = pick(["a.txt", "b.txt"])

		holds(["file", "a.txt"])

		await hook().uploadFiles()

		expect(mockTransfersUpload).not.toHaveBeenCalled()
		expect(uris.some(uri => fs.has(uri))).toBe(false)
		expect(mockAlertsError).not.toHaveBeenCalled()
	})

	it("a name an upload of an earlier pick still takes is asked about, and Keep both avoids it", async () => {
		let settle = (_: unknown): void => {}

		mockTransfersUpload.mockImplementationOnce(() => new Promise(resolve => (settle = resolve)))
		pick(["report.pdf"])

		const first = hook().uploadFiles()

		await vi.waitFor(() => expect(mockTransfersUpload).toHaveBeenCalledTimes(1))
		pick(["Report.pdf"])
		mockChoose.mockResolvedValueOnce("keepBoth")
		await hook().uploadFiles()

		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(uploadedNames()).toEqual(["report.pdf", "Report (1).pdf"])

		settle(null)
		await first
		pick(["report.pdf"])
		await hook().uploadFiles()

		expect(mockChoose).toHaveBeenCalledTimes(1)
	})

	it("a pick made while an earlier one is still being asked about sees that one's names", async () => {
		holds(["file", "held.txt"])
		mockChoose
			.mockImplementationOnce(async () => {
				pick(["a.txt"])
				await hook().uploadFiles()
				pick(["held.txt", "a.txt"])

				return "replace"
			})
			.mockResolvedValueOnce("keepBoth")
		pick(["held.txt", "a.txt"])

		await hook().uploadFiles()

		expect(uploadedNames()).toEqual(["a (1).txt", "held.txt", "a.txt"])
	})

	it("goes on without a check when the directory can't be read", async () => {
		pick(["a.txt", "a.txt"])
		mockListing.mockRejectedValue(new Error("offline"))

		await hook().uploadFiles()

		expect(mockChoose).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["a.txt", "a (1).txt"])
	})

	describe("the directory's cached rows", () => {
		const root = { tag: "Root", inner: [{ uuid: "root" }] } as never
		const rows = [{ type: "file", data: { uuid: "held", decryptedMeta: { name: "a.txt" } } }]

		afterEach(() => {
			onlineManager.setOnline(true)
		})

		it.each([
			["under its own uuid", parent, "drive", "parent-uuid"],
			["opened from the favorites", parent, "favorites", "parent-uuid"],
			["as the root", root, "drive", null]
		] as const)("answer when it can't be read (%s)", async (_, target, type, uuid) => {
			pick(["a.txt"])
			mockListing.mockRejectedValue(new Error("network"))
			mockCachedListing.mockImplementation(({ path }) => (path.type === type && path.uuid === uuid ? rows : undefined))
			mockChoose.mockResolvedValueOnce("keepBoth")

			await useDriveUpload({ parent: target, drivePath, t }).uploadFiles()

			expect(mockChoose).toHaveBeenCalledTimes(1)
			expect(uploadedNames()).toEqual(["a (1).txt"])
		})

		it("answer without a read while offline", async () => {
			pick(["a.txt"])
			onlineManager.setOnline(false)
			mockCachedListing.mockReturnValue(rows)
			mockChoose.mockResolvedValueOnce("keepBoth")

			await hook().uploadFiles()

			expect(mockListing).not.toHaveBeenCalled()
			expect(uploadedNames()).toEqual(["a (1).txt"])
		})
	})

	describe("createTextFile", () => {
		beforeEach(() => {
			mockInput.mockReset().mockResolvedValue({ cancelled: false, value: "notes" })
			mockTransfersUpload.mockResolvedValue({ files: [{}], directories: [] })
		})

		it.each([
			["a file differing in case", "file", "Notes.TXT"],
			["a directory", "directory", "notes.txt"]
		] as const)("refuses a name %s holds: an error, no upload, nothing opened or written", async (_, type, name) => {
			holds([type, name])

			await hook().createTextFile()

			expect(mockAlertsError).toHaveBeenCalledExactlyOnceWith("name_already_taken")
			expect(mockTransfersUpload).not.toHaveBeenCalled()
			expect(mockOpenPreview).not.toHaveBeenCalled()
			expect(fs.size).toBe(0)
		})

		it("uploads a free name from a neutral temp file and opens it", async () => {
			mockInput.mockResolvedValue({ cancelled: false, value: "a/b.txt" })
			holds(["file", "other.txt"])

			await hook().createTextFile()

			const params = mockTransfersUpload.mock.calls[0]?.[0] as { name: string; localFileOrDir: { uri: string } }

			expect(params.name).toBe("a/b.txt")
			expect(params.localFileOrDir.uri).toBe("file:///cache/filen-tmp/new/new.txt")
			expect(mockOpenPreview).toHaveBeenCalledTimes(1)
		})

		it("uploads nothing when the directory can't be read", async () => {
			const error = new Error("offline")

			mockListing.mockRejectedValue(error)

			await hook().createTextFile()

			expect(mockAlertsError).toHaveBeenCalledExactlyOnceWith(error)
			expect(mockTransfersUpload).not.toHaveBeenCalled()
		})
	})
})

// ------------------------------------------------------------------
// 6. Camera and scan files are kept until uploaded, saved or discarded
// ------------------------------------------------------------------

describe("useDriveUpload captures", () => {
	const t = ((key: string) => key) as unknown as TFunction
	const parent = { tag: "Dir", inner: [{ uuid: "parent-uuid" }] } as never
	const drivePath = { type: "drive", uuid: null } as unknown as DrivePath
	const hook = () => useDriveUpload({ parent, drivePath, t })
	const kept = () => [...fs].filter(([uri, entry]) => uri.startsWith(`${CAPTURES_DIRECTORY.uri}/`) && entry instanceof Uint8Array)

	function scan(pages: number): void {
		const scannedImages = Array.from({ length: pages }, (_, index) => `file:///document/DOCUMENT_SCAN_${index}.jpg`)

		for (const uri of scannedImages) {
			fs.set(uri, new Uint8Array([1]))
		}

		mockScanDocument.mockResolvedValue({ status: "success", scannedImages })
	}

	beforeEach(() => {
		fs.clear()
		mockUploadQuotaRefusal.mockReset().mockResolvedValue(null)
		mockTransfersUpload.mockReset().mockResolvedValue(uploadOk)
		mockAlertsError.mockClear()
		mockAlertsNormal.mockClear()
		mockIsConvertHeicToJpgEnabled.mockReset().mockResolvedValue(false)
		mockConvertHeicToJpg.mockReset().mockImplementation(async file => file)
		mockListing.mockReset().mockResolvedValue([])
		mockCachedListing.mockReset().mockReturnValue(undefined)
		mockChoose.mockReset().mockResolvedValue(null)
		mockSaveToLibrary.mockReset().mockResolvedValue(undefined)
		mockSavePermission.mockReset().mockResolvedValue(true)
		mockUnlocked.mockReset().mockResolvedValue(undefined)
		mockLaunchCamera.mockReset().mockImplementation(async () => {
			fs.set("file:///cache/ImagePicker/shot.jpg", new Uint8Array([1]))

			return { canceled: false, assets: [{ uri: "file:///cache/ImagePicker/shot.jpg", mimeType: "image/jpeg", fileName: null }] }
		})
	})

	it("names every page of a scan once, in page order", async () => {
		scan(12)

		await hook().scanDocument()

		const names = mockTransfersUpload.mock.calls.map(([params]) => (params as { name: string }).name)

		expect(new Set(names).size).toBe(12)
		expect(names[0]).toMatch(/^scanned_document_name_[^_]+_01\.jpg$/)
		expect(names[11]).toMatch(/_12\.jpg$/)
	})

	it("a single page has no page number, and the time is the phone's own", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 1, 19, 44, 5) })
		scan(1)

		await hook().scanDocument()
		vi.useRealTimers()

		expect((mockTransfersUpload.mock.calls[0]?.[0] as { name: string }).name).toBe("scanned_document_name_2027-01-01 19-44-05.jpg")
	})

	it("an uploaded capture is deleted without a question", async () => {
		await hook().takePhotoOrVideo()

		expect(mockTransfersUpload).toHaveBeenCalledTimes(1)
		expect(mockChoose).not.toHaveBeenCalled()
		expect([...fs.values()].filter(entry => entry instanceof Uint8Array)).toHaveLength(0)
	})

	describe("offline", () => {
		beforeEach(() => {
			onlineManager.setOnline(false)
		})

		afterEach(() => {
			onlineManager.setOnline(true)
		})

		it("a capture is handed to the transfers at once, which wait for the network", async () => {
			await hook().takePhotoOrVideo()

			expect(mockTransfersUpload).toHaveBeenCalledTimes(1)
			expect(mockAlertsError).not.toHaveBeenCalled()
			expect(mockChoose).not.toHaveBeenCalled()
		})

		it("so is a Retry", async () => {
			mockTransfersUpload.mockResolvedValueOnce(null)
			mockChoose.mockResolvedValueOnce("retry")

			await hook().takePhotoOrVideo()

			expect(mockTransfersUpload).toHaveBeenCalledTimes(2)
			expect(mockAlertsError).not.toHaveBeenCalled()
			expect(kept()).toHaveLength(0)
		})
	})

	it.each([
		["stopped", () => mockTransfersUpload.mockResolvedValue(null)],
		["failed", () => mockTransfersUpload.mockRejectedValue(new Error("network"))],
		["refused for the quota", () => mockUploadQuotaRefusal.mockResolvedValue("not_enough_storage")]
	])("a capture whose upload was %s is kept outside the cache and asked about", async (_, arrange) => {
		arrange()

		await hook().takePhotoOrVideo()

		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(mockChoose.mock.calls[0]?.[0].choices.map(choice => choice.value)).toEqual(["retry", "save", "discard"])
		// The capture and its index.
		expect(kept()).toHaveLength(2)
		expect(fs.has("file:///cache/ImagePicker/shot.jpg")).toBe(false)
	})

	it("the prompt can be cancelled, which keeps the captures", async () => {
		mockTransfersUpload.mockResolvedValue(null)

		await hook().takePhotoOrVideo()

		// An iOS alert closes only through a button.
		expect(mockChoose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cancelText: "cancel" }))
		expect(kept()).toHaveLength(2)
	})

	it("asks only once the app is unlocked and in front", async () => {
		let unlock = (): void => {}

		mockUnlocked.mockImplementation(() => new Promise<void>(resolve => (unlock = resolve)))
		mockTransfersUpload.mockResolvedValue(null)

		const done = hook().takePhotoOrVideo()

		await vi.waitFor(() => expect(mockUnlocked).toHaveBeenCalled())
		expect(mockChoose).not.toHaveBeenCalled()

		unlock()
		await done

		expect(mockChoose).toHaveBeenCalledTimes(1)
	})

	it("Retry uploads only what is left, under its name and time", async () => {
		scan(2)
		mockTransfersUpload.mockResolvedValueOnce(uploadOk).mockResolvedValueOnce(null)
		mockChoose.mockResolvedValueOnce("retry")

		await hook().scanDocument()

		expect(mockTransfersUpload).toHaveBeenCalledTimes(3)

		const [, stopped, again] = mockTransfersUpload.mock.calls.map(([params]) => params as { name: string; created: number })

		expect(again).toMatchObject({ name: stopped?.name, created: stopped?.created })
		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(kept()).toHaveLength(0)
	})

	it("Save to device deletes a capture only once saved, and asks again after a failure", async () => {
		mockTransfersUpload.mockResolvedValue(null)
		mockSaveToLibrary.mockRejectedValueOnce(new Error("disk full"))
		mockChoose.mockResolvedValueOnce("save").mockImplementationOnce(async () => {
			expect(kept()).toHaveLength(2)

			return "save"
		})

		await hook().takePhotoOrVideo()

		expect(mockSaveToLibrary).toHaveBeenCalledTimes(2)
		expect(mockAlertsError).toHaveBeenCalledTimes(1)
		expect(mockAlertsNormal).toHaveBeenCalledExactlyOnceWith("captures_saved_to_device")
		expect(kept()).toHaveLength(0)
	})

	it("Discard deletes the captures", async () => {
		scan(3)
		mockTransfersUpload.mockResolvedValue(null)
		mockChoose.mockResolvedValueOnce("discard")

		await hook().scanDocument()

		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(kept()).toHaveLength(0)
	})

	it("offers what an earlier process left once, and uploads it where it was going", async () => {
		mockTransfersUpload.mockResolvedValueOnce(null)
		await hook().takePhotoOrVideo()

		const name = (mockTransfersUpload.mock.calls[0]?.[0] as { name: string }).name

		mockTransfersUpload.mockClear()
		mockChoose.mockClear().mockResolvedValueOnce("retry")

		await offerLeftoverCaptures()
		await offerLeftoverCaptures()

		expect(mockChoose).toHaveBeenCalledTimes(1)
		expect(mockTransfersUpload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				name,
				parent: expect.objectContaining({ inner: [expect.objectContaining({ uuid: "parent-uuid" })] })
			})
		)
		expect(kept()).toHaveLength(0)
	})
})
