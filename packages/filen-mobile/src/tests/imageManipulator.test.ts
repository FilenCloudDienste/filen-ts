import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: {
		manipulate: vi.fn()
	},
	SaveFormat: {
		JPEG: "jpeg",
		WEBP: "webp"
	}
}))

import * as ImageManipulator from "expo-image-manipulator"
import { renderAndSave } from "@/lib/imageManipulator"

function mockContext(saveAsync: () => Promise<{ uri: string }>) {
	const rendered = {
		saveAsync: vi.fn(saveAsync),
		release: vi.fn()
	}

	const context = {
		renderAsync: vi.fn(async () => rendered),
		resize: vi.fn(),
		release: vi.fn()
	}

	context.resize.mockReturnValue(context)

	vi.mocked(ImageManipulator.ImageManipulator.manipulate).mockReturnValue(
		context as unknown as ReturnType<typeof ImageManipulator.ImageManipulator.manipulate>
	)

	return {
		context,
		rendered
	}
}

describe("renderAndSave", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders, saves without base64 and releases both native objects", async () => {
		const { context, rendered } = mockContext(async () => ({ uri: "file:///cache/out.jpg" }))

		const result = await renderAndSave("file:///cache/in.heic", {
			format: ImageManipulator.SaveFormat.JPEG,
			compress: 0.8
		})

		expect(result.uri).toBe("file:///cache/out.jpg")
		expect(ImageManipulator.ImageManipulator.manipulate).toHaveBeenCalledWith("file:///cache/in.heic")
		expect(context.resize).not.toHaveBeenCalled()
		expect(rendered.saveAsync).toHaveBeenCalledWith({ format: "jpeg", compress: 0.8, base64: false })
		expect(rendered.release).toHaveBeenCalledTimes(1)
		expect(context.release).toHaveBeenCalledTimes(1)
	})

	it("resizes to the given width before rendering", async () => {
		const { context } = mockContext(async () => ({ uri: "file:///cache/out.webp" }))

		await renderAndSave("file:///cache/frame.jpg", { format: ImageManipulator.SaveFormat.WEBP }, 256)

		expect(context.resize).toHaveBeenCalledWith({ width: 256 })
	})

	it("releases both native objects when saving fails", async () => {
		const { context, rendered } = mockContext(async () => {
			throw new Error("save failed")
		})

		await expect(renderAndSave("file:///cache/in.png", { format: ImageManipulator.SaveFormat.JPEG })).rejects.toThrow("save failed")

		expect(rendered.release).toHaveBeenCalledTimes(1)
		expect(context.release).toHaveBeenCalledTimes(1)
	})

	it("releases the context when rendering fails", async () => {
		const { context } = mockContext(async () => ({ uri: "file:///cache/out.jpg" }))

		context.renderAsync.mockRejectedValueOnce(new Error("decode failed"))

		await expect(renderAndSave("file:///cache/in.png", { format: ImageManipulator.SaveFormat.JPEG })).rejects.toThrow("decode failed")

		expect(context.release).toHaveBeenCalledTimes(1)
	})

	// One gate per started decode, in start order; opening it finishes (or fails) that render.
	function mockGatedContexts() {
		const gates: ((error?: Error) => void)[] = []

		vi.mocked(ImageManipulator.ImageManipulator.manipulate).mockImplementation((() => {
			const { promise, resolve, reject } = Promise.withResolvers<void>()
			const context = {
				renderAsync: async () => {
					await promise

					return {
						saveAsync: async () => ({ uri: "file:///cache/out.jpg" }),
						release: () => {}
					}
				},
				resize: () => context,
				release: () => {}
			}

			gates.push(error => (error ? reject(error) : resolve()))

			return context
		}) as never)

		return gates
	}

	const save = { format: ImageManipulator.SaveFormat.JPEG }

	it("decodes at most two full-size images at once, and a failed render frees its place", async () => {
		const gates = mockGatedContexts()
		const renders = Array.from({ length: 4 }, (_, index) => renderAndSave(`file:///cache/${index}.heic`, save))
		const settled = Promise.allSettled(renders)

		await vi.waitFor(() => expect(gates).toHaveLength(2))

		gates[0]?.(new Error("decode failed"))
		await vi.waitFor(() => expect(gates).toHaveLength(3))

		gates[1]?.()
		await vi.waitFor(() => expect(gates).toHaveLength(4))

		gates[2]?.()
		gates[3]?.()

		expect((await settled).map(result => result.status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled"])
	})

	it("does not make a render with a target width wait for full-size ones", async () => {
		const gates = mockGatedContexts()
		const renders = [0, 1, 2].map(index => renderAndSave(`file:///cache/${index}.heic`, save, index === 2 ? 256 : undefined))

		await vi.waitFor(() => expect(gates).toHaveLength(3))

		for (const open of gates) {
			open()
		}

		await Promise.all(renders)
	})

	it("asks a waiting render whether to skip once its turn came, before it decodes", async () => {
		const gates = mockGatedContexts()
		const shouldSkip = vi.fn(() => true)
		const running = [renderAndSave("file:///cache/0.heic", save), renderAndSave("file:///cache/1.heic", save)]
		const waiting = renderAndSave("file:///cache/2.heic", save, undefined, shouldSkip)

		await vi.waitFor(() => expect(gates).toHaveLength(2))

		expect(shouldSkip).not.toHaveBeenCalled()

		gates[0]?.()

		expect(await waiting).toBeNull()
		expect(gates).toHaveLength(2)

		gates[1]?.()
		await Promise.all(running)
	})
})
