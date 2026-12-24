import { describe, expect, it } from "vitest"
import { transformPoint } from "@/features/preview/imageEdit/lib/recipe"
import {
	fitWidth,
	minification,
	outputToTexture,
	overlayBox,
	overlayVisible,
	planeSamples,
	videoGrade
} from "@/features/preview/videoEdit/gl/pipeline.logic"
import { displayToCoded } from "@/features/preview/videoEdit/lib/plan"
import type { VideoEditRecipe, VideoRotation } from "@/features/preview/videoEdit/types"

function recipe(overrides: Partial<VideoEditRecipe> = {}): VideoEditRecipe {
	return {
		keep: [{ start: 0, end: 10 }],
		crop: null,
		rotate: 0,
		flipH: false,
		flipV: false,
		output: { resolution: "original", quality: "high" },
		audio: { mute: false, gainDb: 0, keepTracks: "first" },
		speed: 1,
		adjust: { exposure: 0, brightness: 0, contrast: 0, highlights: 0, shadows: 0, warmth: 0, tint: 0, saturation: 0, vibrance: 0 },
		filter: null,
		text: [],
		precise: false,
		removeLocation: false,
		...overrides
	}
}

const HD = { width: 1920, height: 1080 }
const UHD = { width: 3840, height: 2160 }

function expectPoint(actual: [number, number], expected: [number, number]): void {
	expect(actual[0]).toBeCloseTo(expected[0], 9)
	expect(actual[1]).toBeCloseTo(expected[1], 9)
}

describe("fitWidth", () => {
	it("fits a preview inside the width without enlarging", () => {
		expect(fitWidth(HD, 480)).toEqual({ width: 480, height: 270 })
		expect(fitWidth({ width: 300, height: 200 }, 480)).toEqual({ width: 300, height: 200 })
		expect(fitWidth({ width: 300, height: 1 }, 10)).toEqual({ width: 10, height: 1 })
	})
})

describe("outputToTexture", () => {
	it("is the normalised identity for an untouched recipe", () => {
		const m = outputToTexture(HD, 0, recipe(), { width: 960, height: 540 })

		expectPoint(transformPoint(m, 0, 0), [0, 0])
		expectPoint(transformPoint(m, 960, 540), [1, 1])
		expectPoint(transformPoint(m, 480, 270), [0.5, 0.5])
	})

	it("crops in display space", () => {
		const m = outputToTexture(HD, 0, recipe({ crop: { x: 192, y: 108, width: 960, height: 540 } }), { width: 960, height: 540 })

		expectPoint(transformPoint(m, 0, 0), [0.1, 0.1])
		expectPoint(transformPoint(m, 960, 540), [0.6, 0.6])
	})

	it("turns clockwise: the output's top-left shows the picture's bottom-left, its top-right the top-left", () => {
		const m = outputToTexture(HD, 0, recipe({ rotate: 90 }), { width: 1080, height: 1920 })

		expectPoint(transformPoint(m, 0, 0), [0, 1])
		expectPoint(transformPoint(m, 1080, 0), [0, 0])
		expectPoint(transformPoint(m, 1080, 1920), [1, 0])
	})

	it("turns 180 and 270", () => {
		expectPoint(transformPoint(outputToTexture(HD, 0, recipe({ rotate: 180 }), HD), 0, 0), [1, 1])
		// 270 clockwise = 90 anticlockwise: the output's top-left shows the picture's top-right.
		expectPoint(transformPoint(outputToTexture(HD, 0, recipe({ rotate: 270 }), { width: 1080, height: 1920 }), 0, 0), [1, 0])
	})

	it("flips in the turned frame", () => {
		expectPoint(transformPoint(outputToTexture(HD, 0, recipe({ flipH: true }), HD), 0, 0), [1, 0])
		expectPoint(transformPoint(outputToTexture(HD, 0, recipe({ flipV: true }), HD), 0, 0), [0, 1])
		// Turned, then mirrored left to right: the top-left shows what the turned frame had top-right.
		expectPoint(
			transformPoint(outputToTexture(HD, 0, recipe({ rotate: 90, flipH: true }), { width: 1080, height: 1920 }), 0, 0),
			[0, 0]
		)
	})

	it("undoes the source's rotation metadata: display space is the turned picture", () => {
		// A phone video: decoded 1920×1080, shown turned 90° clockwise as 1080×1920.
		const display = { width: 1080, height: 1920 }
		const m = outputToTexture(display, 90, recipe(), display)

		// The display's top-left is the decoded picture's bottom-left.
		expectPoint(transformPoint(m, 0, 0), [0, 1])
		expectPoint(transformPoint(m, 1080, 0), [0, 0])

		// A crop of the display's top half is the decoded picture's left half.
		const top = outputToTexture(display, 90, recipe({ crop: { x: 0, y: 0, width: 1080, height: 960 } }), { width: 1080, height: 960 })

		expectPoint(transformPoint(top, 0, 0), [0, 1])
		expectPoint(transformPoint(top, 1080, 960), [0.5, 0])
	})

	it("draws the same picture from the export's coded-orientation recipe as from the preview's display one", () => {
		// Decoded 1920×1080; shown turned by the source's rotation.
		const natural = { width: 1920, height: 1080 }

		for (const source of [0, 90, 180, 270] as VideoRotation[]) {
			for (const user of [0, 90, 180, 270] as VideoRotation[]) {
				const sideways = source % 180 !== 0
				const display = sideways ? { width: 1080, height: 1920 } : natural
				const crop = { x: 100, y: 60, width: 400, height: 300 }
				const out = user % 180 === 0 ? { width: 400, height: 300 } : { width: 300, height: 400 }
				const flips = { flipH: true, flipV: false }
				const preview = outputToTexture(display, source, recipe({ crop, rotate: user, ...flips }), out)
				const exported = outputToTexture(
					natural,
					0,
					recipe({
						crop: displayToCoded(crop, source, natural.width, natural.height),
						rotate: ((source + user) % 360) as VideoRotation,
						...flips
					}),
					out
				)

				for (const [x, y] of [
					[0, 0],
					[out.width, 0],
					[17, 233],
					[out.width, out.height]
				] as const) {
					expectPoint(transformPoint(exported, x, y), transformPoint(preview, x, y))
				}
			}
		}
	})

	it("scales to the output", () => {
		const m = outputToTexture(HD, 0, recipe(), { width: 192, height: 108 })

		expectPoint(transformPoint(m, 96, 54), [0.5, 0.5])
		expect(minification(HD, m)).toBeCloseTo(10, 9)
		expect(minification(HD, outputToTexture(HD, 0, recipe(), HD))).toBeCloseTo(1, 9)
	})
})

describe("planeSamples", () => {
	it("takes one sample up to exactly 2x, then one per texel the output pixel covers, up to 5", () => {
		const at = (width: number, rotate: VideoRotation = 0): number => {
			const long = { width, height: (width * 9) / 16 }
			const out = rotate % 180 === 0 ? long : { width: long.height, height: long.width }

			return planeSamples(UHD, outputToTexture(UHD, 0, recipe({ rotate }), out))
		}

		expect(at(3840)).toBe(1)
		expect(at(1920)).toBe(1)
		expect(at(1920, 90)).toBe(1)
		expect(at(1600)).toBe(3)
		expect(at(1280)).toBe(3)
		expect(at(1280, 270)).toBe(3)
		expect(at(960)).toBe(4)
		expect(at(320)).toBe(5)
	})

	it("takes fewer from a subsampled plane", () => {
		const m = outputToTexture(UHD, 0, recipe(), { width: 1280, height: 720 })

		expect(planeSamples({ width: 1920, height: 1080 }, m)).toBe(1)
	})
})

describe("videoGrade", () => {
	it("adds the filter preset's offsets, vignette included, without touching the sliders", () => {
		const r = recipe({ filter: "noir", adjust: { ...recipe().adjust, contrast: 10 } })
		const grade = videoGrade(r)

		expect(grade.saturation).toBe(-100)
		expect(grade.contrast).toBe(55)
		expect(grade.vignette).toBe(30)
		expect(r.adjust.contrast).toBe(10)
	})

	it("has no vignette or sharpening without a filter", () => {
		const grade = videoGrade(recipe({ adjust: { ...recipe().adjust, exposure: 20 } }))

		expect(grade.exposure).toBe(20)
		expect(grade.vignette).toBe(0)
	})
})

describe("overlays", () => {
	it("shows from the start up to the end", () => {
		expect(overlayVisible({ startSec: 1, endSec: 2 }, 0.99)).toBe(false)
		expect(overlayVisible({ startSec: 1, endSec: 2 }, 1)).toBe(true)
		expect(overlayVisible({ startSec: 1, endSec: 2 }, 2)).toBe(false)
	})

	it("centres the raster on the box's point", () => {
		expect(overlayBox({ x: 0.5, y: 0.25 }, { width: 200, height: 50 }, HD)).toEqual({ left: 860, top: 245, right: 1060, bottom: 295 })
	})
})
