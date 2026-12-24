import { describe, expect, it, vi } from "vitest"
import type { EditSession, ImageEditRecipe, SaveTarget, SourceInfo } from "@/features/preview/imageEdit/types"
import { exportForTarget } from "@/features/preview/imageEdit/components/editorSession"
import { identityRecipe } from "@/features/preview/imageEdit/lib/recipe"

// What a save asks the render session for: the quality per format, and the lossless turn of a JPEG.

function info(overrides: Partial<SourceInfo>): SourceInfo {
	return {
		mime: "image/webp",
		width: 8,
		height: 4,
		orientation: 1,
		hasAlpha: false,
		animated: false,
		pngTruecolor8: false,
		webpLossless: false,
		jpegQuality: null,
		icc: null,
		exif: null,
		needsTail: false,
		...overrides
	}
}

const turned: ImageEditRecipe = { ...identityRecipe(), geometry: { ...identityRecipe().geometry, quarterTurns: 1 } }

async function asked(source: SourceInfo, target: SaveTarget) {
	const exported = vi.fn<EditSession["export"]>(() => Promise.resolve(new Blob(["x"])))
	const session: EditSession = {
		attach: () => Promise.resolve(),
		resize: () => undefined,
		load: () => Promise.resolve({ width: 8, height: 4 }),
		render: () => undefined,
		filterThumbnails: () => Promise.resolve([]),
		export: exported,
		close: () => undefined
	}
	const result = await exportForTarget(session, source, turned, target)

	return { result, target: exported.mock.lastCall?.[1], meta: exported.mock.lastCall?.[2] }
}

describe("exportForTarget", () => {
	it("re-encodes a lossy WebP lossily", async () => {
		const { target, meta } = await asked(info({}), { kind: "inPlace", mime: "image/webp" })

		expect(target).toEqual({ mime: "image/webp", quality: 0.92 })
		expect(meta?.webpLossless).toBe(false)
	})

	it("tells the encoder that a WebP is lossless", async () => {
		const { meta } = await asked(info({ webpLossless: true }), { kind: "inPlace", mime: "image/webp" })

		expect(meta?.webpLossless).toBe(true)
	})

	it("keeps a PNG at quality 1 and a JPEG at its own", async () => {
		const png = await asked(info({ mime: "image/png" }), { kind: "copy", mime: "image/png", extension: "png" })
		const jpeg = await asked(info({ mime: "image/jpeg", jpegQuality: 85 }), { kind: "copy", mime: "image/jpeg", extension: "jpg" })

		expect(png.target).toEqual({ mime: "image/png", quality: 1 })
		expect(jpeg.target).toEqual({ mime: "image/jpeg", quality: 0.85 })
	})

	it("turns a JPEG saved in place without an export", async () => {
		const { result, target } = await asked(info({ mime: "image/jpeg", jpegQuality: 85 }), { kind: "inPlace", mime: "image/jpeg" })

		expect(target).toBeUndefined()
		expect(result).toEqual({ blob: null, geometryOnly: { orientation: 6 } })
	})
})
