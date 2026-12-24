import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: { manipulate: vi.fn() },
	SaveFormat: { JPEG: "jpeg", PNG: "png" }
}))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/constants", () => ({ EXPO_IMAGE_MANIPULATOR_SUPPORTED_EXTENSIONS: new Set([".heic", ".webp"]) }))

import { ImageManipulator } from "expo-image-manipulator"
import { fs, Paths } from "@/tests/mocks/expoFileSystem"
import { prepareAvatarFileForUpload } from "@/features/settings/avatarUpload"

const RENDERED_URI = "file:///tmp/rendered"

const noopDefer = () => {}
const resize = vi.fn()
const saveAsync = vi.fn(async (_options: unknown) => ({ uri: RENDERED_URI }))

// Minimal ImagePickerAsset shape used by the function under test.
function makeAsset(over: Record<string, unknown> = {}) {
	return {
		uri: "file:///pick/img.jpg",
		mimeType: "image/jpeg",
		fileSize: 100,
		fileName: "img.jpg",
		width: 4032,
		height: 3024,
		...over
	} as unknown as Parameters<typeof prepareAvatarFileForUpload>[0]["asset"]
}

describe("prepareAvatarFileForUpload", () => {
	beforeEach(() => {
		fs.clear()
		vi.clearAllMocks()
		fs.set(RENDERED_URI, new Uint8Array([2]))

		const context = {
			resize,
			renderAsync: vi.fn(async () => ({ saveAsync, release: vi.fn() })),
			release: vi.fn()
		}

		resize.mockReturnValue(context)
		vi.mocked(ImageManipulator.manipulate).mockReturnValue(context as unknown as ReturnType<typeof ImageManipulator.manipulate>)
	})

	it("downsizes a JPEG and returns the rendered file", async () => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))

		const file = await prepareAvatarFileForUpload({ asset: makeAsset(), defer: noopDefer })

		expect(file.uri).toBe(RENDERED_URI)
		expect(ImageManipulator.manipulate).toHaveBeenCalledWith("file:///pick/img.jpg", { maxWidth: 512 })
		expect(resize).toHaveBeenCalledWith({ width: 512 })
		expect(saveAsync).toHaveBeenCalledWith({ format: "jpeg", compress: 0.9, base64: false })
	})

	it("downsizes a PNG and keeps it a PNG (transparency)", async () => {
		fs.set("file:///pick/img.png", new Uint8Array([1]))

		const file = await prepareAvatarFileForUpload({
			asset: makeAsset({ uri: "file:///pick/img.png", mimeType: "image/png", fileName: "img.png" }),
			defer: noopDefer
		})

		expect(file.uri).toBe(RENDERED_URI)
		expect(resize).toHaveBeenCalledWith({ width: 512 })
		expect(saveAsync).toHaveBeenCalledWith({ format: "png", base64: false })
	})

	it.each([
		["a portrait photo is bounded by its height", 3024, 4032, 384],
		["a wide crop keeps its short side at 128 px", 4000, 500, 1024],
		["a very tall crop stays small", 400, 8000, 128],
		["a small image is not enlarged", 300, 200, 300],
		["a crop with a short side under 128 px is not enlarged", 4000, 100, 4000],
		["unknown dimensions fall back to the default width", 0, 0, 512]
	])("resize width: %s", async (_name, width, height, expected) => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))

		await prepareAvatarFileForUpload({ asset: makeAsset({ width, height }), defer: noopDefer })

		expect(resize).toHaveBeenCalledWith({ width: expected })
	})

	it.each([[""], [null], [undefined]])("accepts a JPEG whose file name is %j", async fileName => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))

		const file = await prepareAvatarFileForUpload({ asset: makeAsset({ fileName }), defer: noopDefer })

		expect(file.uri).toBe(RENDERED_URI)
	})

	it.each([[""], [null], [undefined]])("checks the extension of the uri when the file name is %j", async fileName => {
		fs.set("file:///pick/img.heic", new Uint8Array([1]))
		fs.set("file:///pick/img.gif", new Uint8Array([1]))

		const heic = makeAsset({ uri: "file:///pick/img.heic", mimeType: "image/heic", fileName })
		const gif = makeAsset({ uri: "file:///pick/img.gif", mimeType: "image/gif", fileName })

		expect((await prepareAvatarFileForUpload({ asset: heic, defer: noopDefer })).uri).toBe(RENDERED_URI)
		await expect(prepareAvatarFileForUpload({ asset: gif, defer: noopDefer })).rejects.toThrow("avatar_unsupported_format")
	})

	it("reads the extension of a file name with a colon and a bare percent", async () => {
		fs.set("file:///pick/img", new Uint8Array([1]))

		const extnameSpy = vi.spyOn(Paths, "extname")
		const asset = makeAsset({ uri: "file:///pick/img", mimeType: "image/webp", fileName: "Sale: 50% off.WEBP" })

		expect((await prepareAvatarFileForUpload({ asset, defer: noopDefer })).uri).toBe(RENDERED_URI)
		expect(extnameSpy).not.toHaveBeenCalled()

		extnameSpy.mockRestore()
	})

	it("does not check the extension of a JPEG", async () => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))

		const file = await prepareAvatarFileForUpload({ asset: makeAsset({ fileName: "1000012345" }), defer: noopDefer })

		expect(file.uri).toBe(RENDERED_URI)
	})

	it("throws avatar_upload_failed when the picked file does not exist", async () => {
		await expect(prepareAvatarFileForUpload({ asset: makeAsset(), defer: noopDefer })).rejects.toThrow("avatar_upload_failed")
	})

	it("throws avatar_not_an_image when mimeType is missing", async () => {
		fs.set("file:///pick/x", new Uint8Array([1]))

		await expect(
			prepareAvatarFileForUpload({ asset: makeAsset({ uri: "file:///pick/x", mimeType: undefined }), defer: noopDefer })
		).rejects.toThrow("avatar_not_an_image")
	})

	it("throws avatar_not_an_image for a non-image mimeType", async () => {
		fs.set("file:///pick/x", new Uint8Array([1]))

		await expect(
			prepareAvatarFileForUpload({ asset: makeAsset({ uri: "file:///pick/x", mimeType: "video/mp4" }), defer: noopDefer })
		).rejects.toThrow("avatar_not_an_image")
	})

	it("throws avatar_not_an_image when fileSize is 0 (zero-byte file — falsy guard)", async () => {
		fs.set("file:///pick/x", new Uint8Array([1]))

		await expect(
			prepareAvatarFileForUpload({ asset: makeAsset({ uri: "file:///pick/x", fileSize: 0 }), defer: noopDefer })
		).rejects.toThrow("avatar_not_an_image")
	})

	it("throws avatar_unsupported_format for a non-jpeg/png with an unsupported extension", async () => {
		fs.set("file:///pick/img.gif", new Uint8Array([1]))

		await expect(
			prepareAvatarFileForUpload({
				asset: makeAsset({ uri: "file:///pick/img.gif", mimeType: "image/gif", fileName: "img.gif" }),
				defer: noopDefer
			})
		).rejects.toThrow("avatar_unsupported_format")
	})

	it("transcodes a supported non-jpeg/png (heic) to a downsized JPEG and returns the converted file", async () => {
		const originalUri = "file:///pick/img.heic"

		fs.set(originalUri, new Uint8Array([1]))

		const file = await prepareAvatarFileForUpload({
			asset: makeAsset({ uri: originalUri, mimeType: "image/heic", fileName: "img.heic" }),
			defer: noopDefer
		})

		expect(file.uri).toBe(RENDERED_URI)
		expect(resize).toHaveBeenCalledWith({ width: 512 })
		expect(saveAsync).toHaveBeenCalledWith({ format: "jpeg", compress: 0.9, base64: false })
	})

	it("throws avatar_upload_failed when the rendered file does not exist", async () => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))
		saveAsync.mockResolvedValueOnce({ uri: "file:///tmp/missing.jpg" })

		await expect(prepareAvatarFileForUpload({ asset: makeAsset(), defer: noopDefer })).rejects.toThrow("avatar_upload_failed")
	})

	it("registers temp-file cleanup via defer and the callback deletes the original file", async () => {
		fs.set("file:///pick/img.jpg", new Uint8Array([1]))

		const deferred: Array<() => void> = []

		await prepareAvatarFileForUpload({ asset: makeAsset(), defer: fn => deferred.push(fn) })

		// At least one cleanup should have been registered
		expect(deferred.length).toBeGreaterThanOrEqual(1)

		// The original file is still present before cleanup runs
		expect(fs.has("file:///pick/img.jpg")).toBe(true)

		// Invoke all deferred cleanups (as run() would do on exit)
		for (const fn of deferred) {
			fn()
		}

		// The original file must have been deleted by the cleanup callback
		expect(fs.has("file:///pick/img.jpg")).toBe(false)
	})

	it("registers converted-file cleanup via defer and the callback deletes the converted file", async () => {
		const originalUri = "file:///pick/img.heic"

		fs.set(originalUri, new Uint8Array([1]))

		const deferred: Array<() => void> = []

		await prepareAvatarFileForUpload({
			asset: makeAsset({ uri: originalUri, mimeType: "image/heic", fileName: "img.heic" }),
			defer: fn => deferred.push(fn)
		})

		// Two cleanups should be registered: one for originalFile, one for convertedFile
		expect(deferred.length).toBe(2)

		// Both files exist before cleanup
		expect(fs.has(originalUri)).toBe(true)
		expect(fs.has(RENDERED_URI)).toBe(true)

		// Invoke all deferred cleanups
		for (const fn of deferred) {
			fn()
		}

		// Both files must have been removed by their respective cleanup callbacks
		expect(fs.has(originalUri)).toBe(false)
		expect(fs.has(RENDERED_URI)).toBe(false)
	})
})
