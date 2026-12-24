import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MarkupItem } from "@/features/preview/imageEdit/types"
import { affineMatrix3 } from "@/features/preview/imageEdit/lib/recipe"
import type { Frame } from "@/features/preview/imageEdit/worker/renderer"
import { IDENTITY_GRADE } from "@/lib/gl/colorGrade"

// The render worker's markup drawing on a recording 2D context, with the worker's font set stubbed: where text and dots
// land, and that text drawn before its face landed is drawn again, under another font string, once the load settles.

const IDENTITY = affineMatrix3(1, 0, 0, 1, 0, 0)

function textItem(text: string, at: readonly [number, number] = [0, 0]): MarkupItem {
	return { kind: "text", id: text, color: "#000000", size: 100, at, text }
}

function recordingContext() {
	const texts: { text: string; x: number; y: number; font: string; baseline: string }[] = []
	const path: { call: "moveTo" | "lineTo"; x: number; y: number }[] = []
	const context = {
		canvas: { width: 0, height: 0 },
		font: "",
		textBaseline: "",
		setTransform: vi.fn(),
		clearRect: vi.fn(),
		beginPath: vi.fn(),
		stroke: vi.fn(),
		moveTo: (x: number, y: number) => path.push({ call: "moveTo", x, y }),
		lineTo: (x: number, y: number) => path.push({ call: "lineTo", x, y }),
		fillText: (text: string, x: number, y: number) => {
			texts.push({ text, x, y, font: context.font, baseline: context.textBaseline })
		}
	}

	return { context: context as unknown as OffscreenCanvasRenderingContext2D, texts, path }
}

type FaceName = "latin" | "cyrillic"

// A FontFaceSet whose faces are missing until the test settles their loads.
function stubFonts() {
	const faces = new Map<string, FakeFontFace>()

	class FakeFontFace {
		status: FontFaceLoadStatus = "unloaded"
		readonly settle = Promise.withResolvers<FakeFontFace>()
		readonly loaded = this.settle.promise

		constructor(_family: string, source: string) {
			// "…/inter-latin-wght-normal.woff2"
			faces.set(/inter-([a-z-]+)-wght/.exec(source)?.[1] ?? source, this)
		}
	}

	const face = (name: FaceName): FakeFontFace => {
		const found = faces.get(name)

		if (found === undefined) {
			throw new Error(`no ${name} face`)
		}

		return found
	}
	const needed = (text: string): FakeFontFace[] => [
		...(/[a-z]/i.test(text) ? [face("latin")] : []),
		...(/[а-я]/i.test(text) ? [face("cyrillic")] : [])
	]
	const fonts = {
		add: vi.fn(),
		check: vi.fn((_font: string, text: string) => needed(text).every(({ status }) => status === "loaded")),
		load: vi.fn((_font: string, text: string) => Promise.all(needed(text).map(({ loaded }) => loaded))),
		ready: Promise.resolve()
	}

	vi.stubGlobal("fonts", fonts)
	vi.stubGlobal("FontFace", FakeFontFace)

	return {
		fonts,
		land: (name: FaceName) => {
			const landed = face(name)

			landed.status = "loaded"
			landed.settle.resolve(landed)
		},
		fail: (name: FaceName) => {
			const failed = face(name)

			failed.status = "error"
			failed.settle.reject(new Error("network"))
		}
	}
}

// A WebGL context on which every call succeeds and does nothing.
function inertGl(): WebGL2RenderingContext {
	return new Proxy(
		{},
		{
			get: (_target, name) => {
				switch (name) {
					case "drawingBufferWidth":
					case "drawingBufferHeight":
						return 100
					case "isContextLost":
						return () => false
					case "getParameter":
						return () => [4096, 4096]
					case "getProgramParameter":
					case "getShaderParameter":
						return () => true
					case "getActiveUniform":
						return () => ({ name: "u_none" })
					default:
						return typeof name === "string" && name === name.toUpperCase() ? 1 : () => ({})
				}
			}
		}
	) as unknown as WebGL2RenderingContext
}

beforeEach(() => {
	// The faces and their loads are module state, one set per worker.
	vi.resetModules()
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("rasterizeMarkup", () => {
	it("puts a line's baseline where the text field's 1.2 line box has it", async () => {
		const { rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, texts } = recordingContext()

		rasterizeMarkup(context, [textItem("One\nTwo", [10, 20])], "ink", IDENTITY, IDENTITY)

		expect(texts.map(({ text, x, baseline }) => [text, x, baseline])).toEqual([
			["One", 10, "alphabetic"],
			["Two", 10, "alphabetic"]
		])
		// Inter's ascent and descent (1984 and 494 of 2048) centred in 120 px.
		expect(texts[0]?.y).toBeCloseTo(20 + (120 - (96.875 + 24.121)) / 2 + 96.875, 1)
		expect((texts[1]?.y ?? 0) - (texts[0]?.y ?? 0)).toBeCloseTo(120)
	})

	it("draws a single point as a dot, a line of some length", async () => {
		const { rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, path } = recordingContext()

		rasterizeMarkup(context, [{ kind: "pen", id: "dot", color: "#000000", width: 8, points: [10, 10] }], "ink", IDENTITY, IDENTITY)

		expect(path.map(({ call }) => call)).toEqual(["moveTo", "lineTo"])
		expect(path[1]?.x).toBeGreaterThan(path[0]?.x ?? Infinity)
	})
})

describe("markup fonts", () => {
	it("draws text under another font string once a face it needed lands, for every face", async () => {
		const { fonts, land } = stubFonts()
		const { markupFontsReady, rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, texts } = recordingContext()
		const onLoaded = vi.fn()
		const draw = (item: MarkupItem): boolean => {
			const ready = markupFontsReady([item], onLoaded)

			rasterizeMarkup(context, [item], "ink", IDENTITY, IDENTITY)

			return ready
		}

		expect(draw(textItem("Rome"))).toBe(false)
		land("latin")
		await vi.waitFor(() => {
			expect(onLoaded).toHaveBeenCalledTimes(1)
		})
		expect(draw(textItem("Rome"))).toBe(true)

		// Another script at the same size.
		expect(draw(textItem("Рим"))).toBe(false)
		land("cyrillic")
		await vi.waitFor(() => {
			expect(onLoaded).toHaveBeenCalledTimes(2)
		})
		expect(draw(textItem("Рим"))).toBe(true)

		const [first, second, third, fourth] = texts.map(({ font }) => font)

		expect(second).not.toBe(first)
		expect(third).toBe(second)
		expect(fourth).not.toBe(third)

		for (const { font } of texts) {
			expect(font.startsWith('600 100px "Inter Variable", sans-serif')).toBe(true)
		}

		expect(fonts.load).toHaveBeenCalledTimes(2)
	})

	it("reports a failed load once and does not ask again on every frame", async () => {
		const { fonts, fail } = stubFonts()
		const { markupFontsReady } = await import("@/features/preview/imageEdit/worker/markup")
		const onSettled = vi.fn()

		markupFontsReady([textItem("Rome")], onSettled)
		fail("latin")
		await vi.waitFor(() => {
			expect(onSettled).toHaveBeenCalledTimes(1)
		})

		for (let frame = 0; frame < 5; frame++) {
			expect(markupFontsReady([textItem("Rome")], onSettled)).toBe(false)
			await Promise.resolve()
		}

		expect(fonts.load).toHaveBeenCalledTimes(1)
		expect(onSettled).toHaveBeenCalledTimes(1)
	})

	it("gives an export after a preview drawn in the fallback another font string", async () => {
		const { land } = stubFonts()
		const { loadMarkupFonts, rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, texts } = recordingContext()
		const items = [textItem("Rome")]

		rasterizeMarkup(context, items, "ink", IDENTITY, IDENTITY)

		const loading = loadMarkupFonts(items)

		land("latin")
		await loading
		rasterizeMarkup(context, items, "ink", IDENTITY, IDENTITY)

		expect(texts[1]?.font).not.toBe(texts[0]?.font)
	})

	it("draws a text whose face is in under another font string while a face of another text is pending", async () => {
		const { land } = stubFonts()
		const { loadMarkupFonts, markupFontsReady, rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, texts } = recordingContext()
		const onSettled = vi.fn()

		markupFontsReady([textItem("Rome"), textItem("Рим")], onSettled)
		rasterizeMarkup(context, [textItem("Rome")], "ink", IDENTITY, IDENTITY)
		land("latin")
		await vi.waitFor(() => {
			expect(onSettled).toHaveBeenCalledTimes(1)
		})

		await loadMarkupFonts([textItem("Rome")])
		rasterizeMarkup(context, [textItem("Rome")], "ink", IDENTITY, IDENTITY)

		expect(texts[1]?.font).not.toBe(texts[0]?.font)
	})

	it("limits an export's wait for a face, once per text", async () => {
		vi.useFakeTimers()
		stubFonts()

		const { loadMarkupFonts } = await import("@/features/preview/imageEdit/worker/markup")
		const first = vi.fn()
		const second = vi.fn()

		void loadMarkupFonts([textItem("Rome")]).then(first)
		await vi.advanceTimersByTimeAsync(5_000)
		expect(first).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(55_000)
		expect(first).toHaveBeenCalled()

		void loadMarkupFonts([textItem("Rome")]).then(second)
		await vi.advanceTimersByTimeAsync(0)
		expect(second).toHaveBeenCalled()
	})

	it("draws again under another font string when a face lands after the limit", async () => {
		vi.useFakeTimers()

		const { land } = stubFonts()
		const { loadMarkupFonts, markupFontsReady, rasterizeMarkup } = await import("@/features/preview/imageEdit/worker/markup")
		const { context, texts } = recordingContext()
		const items = [textItem("Rome")]
		const onSettled = vi.fn()

		markupFontsReady(items, onSettled)
		void loadMarkupFonts(items)
		await vi.advanceTimersByTimeAsync(12_000)
		rasterizeMarkup(context, items, "ink", IDENTITY, IDENTITY)
		onSettled.mockClear()

		land("latin")
		await vi.advanceTimersByTimeAsync(0)
		expect(onSettled).toHaveBeenCalledTimes(1)
		rasterizeMarkup(context, items, "ink", IDENTITY, IDENTITY)
		expect(texts[1]?.font).not.toBe(texts[0]?.font)
	})

	it("lets an export wait only for the faces of its own text", async () => {
		vi.useFakeTimers()

		const { land } = stubFonts()
		const { loadMarkupFonts, markupFontsReady } = await import("@/features/preview/imageEdit/worker/markup")
		const withoutText = vi.fn()
		const latinOnly = vi.fn()

		markupFontsReady([textItem("Rome"), textItem("Рим")], vi.fn())
		land("latin")
		void loadMarkupFonts([]).then(withoutText)
		void loadMarkupFonts([textItem("Rome")]).then(latinOnly)
		await vi.advanceTimersByTimeAsync(0)
		expect(withoutText).toHaveBeenCalled()
		expect(latinOnly).toHaveBeenCalled()
	})

	it("draws the preview's unchanged markup again once its face lands, and only then", async () => {
		const { land } = stubFonts()
		const { context, texts } = recordingContext()

		vi.stubGlobal(
			"OffscreenCanvas",
			class {
				getContext = () => context
			}
		)

		const { markupFontsReady } = await import("@/features/preview/imageEdit/worker/markup")
		const { Renderer } = await import("@/features/preview/imageEdit/worker/renderer")
		const renderer = new Renderer(inertGl())
		const frame: Frame = {
			output: { width: 100, height: 100 },
			outputToSource: IDENTITY,
			...IDENTITY_GRADE,
			sharpness: 0,
			markup: [textItem("Rome")]
		}
		const onLoaded = vi.fn()

		renderer.setPreview({ texture: {}, width: 100, height: 100 })
		markupFontsReady(frame.markup, onLoaded)
		renderer.drawPreview(frame, true)
		renderer.drawPreview(frame, true)
		expect(texts).toHaveLength(1)

		land("latin")
		await vi.waitFor(() => {
			expect(onLoaded).toHaveBeenCalled()
		})
		renderer.drawPreview(frame, true)
		renderer.drawPreview(frame, true)
		expect(texts).toHaveLength(2)
	})
})
