import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockLaunchLibrary, mockLaunchCamera, mockHasPermissions } = vi.hoisted(() => ({
	mockLaunchLibrary: vi.fn(),
	mockLaunchCamera: vi.fn(),
	mockHasPermissions: vi.fn()
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: mockLaunchLibrary,
	launchCameraAsync: mockLaunchCamera,
	UIImagePickerPresentationStyle: { PAGE_SHEET: "pageSheet" }
}))

vi.mock("@/hooks/useMediaPermissions", () => ({
	hasAllNeededMediaPermissions: mockHasPermissions
}))

vi.mock("@/lib/systemPresentation", () => ({
	withSystemPresentation: vi.fn(async (fn: () => unknown) => await fn())
}))

import { fs } from "@/tests/mocks/expoFileSystem"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import { pickMedia, pickedAssetName, requireMediaPermissions } from "@/lib/mediaPicker"
import type { ImagePickerAsset } from "expo-image-picker"

const PICKS = "file:///cache/filen-tmp/document-picks"

function asset(overrides: Partial<ImagePickerAsset>): ImagePickerAsset {
	return {
		uri: "file:///tmp/picked.heic",
		width: 1,
		height: 1,
		...overrides
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	fs.clear()
	mockHasPermissions.mockResolvedValue(true)
})

describe("requireMediaPermissions", () => {
	it("alerts and returns false when permission is denied", async () => {
		mockHasPermissions.mockResolvedValue(false)

		expect(await requireMediaPermissions({ needCamera: false })).toBe(false)
		expect(alerts.error).toHaveBeenCalledWith("no_permissions_enable_manually")
	})

	it("alerts the error and returns false when the check throws", async () => {
		const error = new Error("boom")

		mockHasPermissions.mockRejectedValue(error)

		expect(await requireMediaPermissions({ needCamera: true })).toBe(false)
		expect(alerts.error).toHaveBeenCalledWith(error)
	})
})

describe("pickMedia", () => {
	it("opens the library without requesting the camera", async () => {
		const picked = [asset({})]

		mockLaunchLibrary.mockResolvedValue({ canceled: false, assets: picked })

		expect(await pickMedia({ source: "library" })).toEqual(picked)
		expect(mockHasPermissions).toHaveBeenCalledWith(expect.objectContaining({ needCamera: false }))
		expect(mockLaunchCamera).not.toHaveBeenCalled()
	})

	it("opens the camera after requesting camera permission", async () => {
		mockLaunchCamera.mockResolvedValue({ canceled: false, assets: [asset({})] })

		await pickMedia({ source: "camera" })

		expect(mockHasPermissions).toHaveBeenCalledWith(expect.objectContaining({ needCamera: true }))
		expect(mockLaunchLibrary).not.toHaveBeenCalled()
	})

	it.each([
		["library", mockLaunchLibrary],
		["camera", mockLaunchCamera]
	] as const)("moves %s assets out of the picker's cache directory, keeping their extension and metadata", async (source, launch) => {
		const picked = [
			asset({ uri: "file:///cache/ImagePicker/a.heic", fileName: "IMG_1.HEIC", mimeType: "image/heic" }),
			asset({ uri: "file:///cache/ImagePicker/b.mov", fileName: null, mimeType: "video/quicktime" })
		]

		fs.set("file:///cache/ImagePicker/a.heic", new Uint8Array([1]))
		fs.set("file:///cache/ImagePicker/b.mov", new Uint8Array([2]))
		launch.mockResolvedValue({ canceled: false, assets: picked })

		const assets = (await pickMedia({ source })) ?? []
		const uris = assets.map(({ uri }) => uri)

		expect(uris).toEqual([
			expect.stringMatching(new RegExp(`^${PICKS}/[^/]+\\.heic$`)),
			expect.stringMatching(new RegExp(`^${PICKS}/[^/]+\\.mov$`))
		])
		expect(uris.map(uri => fs.get(uri))).toEqual([new Uint8Array([1]), new Uint8Array([2])])
		expect([...fs.keys()].some(uri => uri.startsWith("file:///cache/ImagePicker/"))).toBe(false)
		expect(assets).toEqual(picked.map((original, index) => ({ ...original, uri: uris[index] })))
	})

	it("returns an asset that can't be moved where it is, and the others moved", async () => {
		const missing = asset({ uri: "file:///cache/ImagePicker/gone.jpg" })

		fs.set("file:///cache/ImagePicker/a.jpg", new Uint8Array([1]))
		mockLaunchLibrary.mockResolvedValue({ canceled: false, assets: [missing, asset({ uri: "file:///cache/ImagePicker/a.jpg" })] })

		const assets = await pickMedia({ source: "library" })

		expect(assets?.[0]).toEqual(missing)
		expect(assets?.[1]?.uri.startsWith(`${PICKS}/`)).toBe(true)
		expect(logger.error).toHaveBeenCalledTimes(1)
		expect(alerts.error).not.toHaveBeenCalled()
	})

	it("returns null on cancel without alerting", async () => {
		mockLaunchLibrary.mockResolvedValue({ canceled: true, assets: null })

		expect(await pickMedia({ source: "library" })).toBeNull()
		expect(alerts.error).not.toHaveBeenCalled()
	})

	it("returns null without launching when permission is denied", async () => {
		mockHasPermissions.mockResolvedValue(false)

		expect(await pickMedia({ source: "camera" })).toBeNull()
		expect(mockLaunchCamera).not.toHaveBeenCalled()
	})

	it("alerts and returns null when the picker throws", async () => {
		const error = new Error("picker")

		mockLaunchLibrary.mockRejectedValue(error)

		expect(await pickMedia({ source: "library" })).toBeNull()
		expect(alerts.error).toHaveBeenCalledWith(error)
	})
})

describe("pickedAssetName", () => {
	it("prefers the asset file name", () => {
		expect(pickedAssetName(asset({ fileName: "IMG_1.HEIC" }))).toBe("IMG_1.HEIC")
	})

	it("falls back to a random name keeping the uri extension", () => {
		expect(pickedAssetName(asset({ fileName: null }))).toMatch(/^mock-uuid-\d+\.heic$/)
	})
})
