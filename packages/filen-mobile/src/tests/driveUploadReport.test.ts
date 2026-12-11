import { vi, describe, it, expect, beforeEach } from "vitest"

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
	mockConvertHeicToJpg
} = vi.hoisted(() => ({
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
	Semaphore: (await vi.importActual<typeof import("@filen/shared")>("@filen/shared")).Semaphore
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@/lib/imageConversion", () => ({
	isConvertHeicToJpgEnabled: mockIsConvertHeicToJpgEnabled,
	convertHeicToJpg: mockConvertHeicToJpg,
	isHeicFile: (uri: string) => /\.heic$/i.test(uri)
}))

vi.mock("@filen/sdk-rs", async () => {
	const { parseName, encodeName } = await import("@/tests/mocks/sdkName")

	return { AnyNormalDir: class {}, parseName, encodeName }
})

vi.mock("@/lib/documentPicker", () => ({
	pickDocuments: mockPickDocuments
}))

vi.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: vi.fn(),
	launchCameraAsync: vi.fn(),
	UIImagePickerPresentationStyle: { PAGE_SHEET: "pageSheet" }
}))

vi.mock("react-native-document-scanner-plugin", () => ({
	default: { scanDocument: vi.fn() },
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
		upload: mockTransfersUpload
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
	default: { input: vi.fn(), alert: vi.fn() }
}))

vi.mock("@/components/ui/fullScreenLoadingModal", () => ({
	runWithLoading: vi.fn()
}))

vi.mock("@/lib/tmp", () => ({
	newTmpDir: vi.fn()
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: vi.fn(),
	unwrappedFileIntoDriveItem: vi.fn()
}))

vi.mock("@/stores/useDrivePreview.store", () => ({
	useDrivePreviewStore: {
		getState: () => ({ open: vi.fn() })
	}
}))

// ------------------------------------------------------------------
// Imports (after all vi.mock calls)
// ------------------------------------------------------------------

import { type TFunction } from "i18next"
import { type Result } from "@filen/shared"
import { fs } from "@/tests/mocks/expoFileSystem"
import { summarizeTransferResults, useDriveUpload } from "@/features/drive/hooks/useDriveUpload"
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
// 1. C2 — summarizeTransferResults: aborts are neither successes nor failures
// ------------------------------------------------------------------

describe("summarizeTransferResults (C2)", () => {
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
// 2. C2 — toast wiring through the real upload flow (uploadFiles)
// ------------------------------------------------------------------

describe("useDriveUpload reportTransferResults wiring (C2)", () => {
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
