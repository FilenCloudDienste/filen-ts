// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import type { Transition } from "../core/anim/model"
import { ATLAS_PAGE_PX, packAtlas, planMorph, type MorphShape, type MorphVector } from "../core/anim/morph"
import { morphShapes } from "../core/anim/morphShapes"
import { drawingDataOf } from "../core/drawingml/data"
import { boxMatrix, DrawingList, ItemKind, measurePath } from "../core/drawingml/displayList"
import { slideRef } from "../core/presentation/model"
import type { SlideLayer } from "../core/presentation/output"
import { composeSlide, slideDraws } from "../react/presentation/show/webgl/compose"
import { GlDevice, type GlTexture } from "../react/presentation/show/webgl/device"
import { warmWebgl, webglTransitions } from "../react/presentation/show/webgl/index"
import { drawVectorAt, framePaths, vectorBox, vectorPlan } from "../react/presentation/show/webgl/vector"
import { PRESET_GEOMETRY } from "../core/drawingml/geometry/presets.generated"
import {
	capVectors,
	drawMorph,
	morphBuffers,
	morphElements,
	outlineSlots,
	morphPixelRatio,
	MORPH_LAYER_BYTES,
	prepareMorph,
	releaseMorph,
	shownObjects,
	startMorph,
	VECTOR_FRAME_SHAPES,
	type MorphData,
	type MorphElement,
	type Piece
} from "../react/presentation/show/webgl/morph"
import { budget, cpuMs } from "./timing"
import { particleScale, particleShape, PARTICLE_KINDS } from "../react/presentation/show/webgl/particles"

// The show's WebGL2 transitions on the page: when they decline (so the player plays the file's mc:Fallback), what
// each p14 particle transition's options select, how a run fits the GPU budget, and what of the stage they draw.
// The frames themselves are compared with the static slides in real browsers.

function transition(kind: string, namespace: Transition["namespace"], options: Transition["options"] = {}): Transition {
	return { kind, namespace, options, durationMs: 1000, advance: { onClick: true } }
}

const KINDS = [...PARTICLE_KINDS]

describe("declining to the file's fallback", () => {
	it("draws no particle transition and no morph without WebGL2", () => {
		expect(Reflect.get(globalThis, "WebGL2RenderingContext")).toBeUndefined()

		for (const kind of KINDS) expect(webglTransitions.draws(kind, "p14")).toBe(false)

		expect(webglTransitions.draws("morph", "morph")).toBe(false)
	})

	it("never claims ECMA, p15 or other p14 kinds", () => {
		vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {})

		expect(webglTransitions.draws("vortex", "p14")).toBe(true)
		expect(webglTransitions.draws("morph", "morph")).toBe(true)
		expect(webglTransitions.draws("fade", "p")).toBe(false)
		expect(webglTransitions.draws("vortex", "p15")).toBe(false)
		expect(webglTransitions.draws("doors", "p14")).toBe(false)
		expect(webglTransitions.draws("curtains", "p15")).toBe(false)
	})

	it("declines when the browser makes no WebGL2 context", async () => {
		vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {})

		const host = document.createElement("div")
		const outgoing = document.createElement("div")
		const incoming = document.createElement("div")
		const prepared = await webglTransitions.prepare?.({
			transition: transition("ripple", "p14"),
			session: undefined,
			outgoing: slideRef(256),
			outgoingSource: undefined,
			incoming: slideRef(257),
			incomingSource: undefined,
			widthPx: 960,
			dpr: 1,
			signal: { aborted: false }
		})
		const run = webglTransitions.start({
			document,
			host,
			outgoing,
			incoming,
			transition: transition("ripple", "p14"),
			slide: { w: 960, h: 540 },
			pixelRatio: 1,
			budgetBytes: 256 * 1024 * 1024,
			incomingSlide: slideRef(257)
		})

		expect(prepared).toBeUndefined()
		expect(run).toBeUndefined()
		expect(host.childElementCount).toBe(0)
	})

	it("declines morph without the slides' objects from the worker", async () => {
		vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {})

		const run = webglTransitions.start({
			document,
			host: document.createElement("div"),
			outgoing: document.createElement("div"),
			incoming: document.createElement("div"),
			transition: transition("morph", "morph", { option: "byObject" }),
			slide: { w: 960, h: 540 },
			pixelRatio: 1,
			budgetBytes: 256 * 1024 * 1024,
			incomingSlide: slideRef(257)
		})

		expect(run).toBeUndefined()
	})
})

describe("particle transition options (MS-PPTX §2.3.3 defaults)", () => {
	it("starts vortex, glitter at the schema's dir l, moving left", () => {
		expect(particleShape(transition("vortex", "p14"), 16 / 9)?.dir).toEqual([-1, 0])
		expect(particleShape(transition("vortex", "p14", { dir: "u" }), 16 / 9)?.dir).toEqual([0, -1])
		expect(particleShape(transition("glitter", "p14"), 16 / 9)).toMatchObject({ dir: [-1, 0], mode: 0 })
		expect(particleShape(transition("glitter", "p14", { pattern: "hexagon", dir: "r" }), 16 / 9)).toMatchObject({
			dir: [1, 0],
			mode: 1
		})
	})

	it("ripples from the centre, or the way its dir names from the opposite corner", () => {
		const from = (options?: Record<string, string>) => particleShape(transition("ripple", "p14", options), 16 / 9)?.dir

		expect(from()).toEqual([0.5, 0.5])
		expect(from({ dir: "lu" })).toEqual([1, 1])
		expect(from({ dir: "ru" })).toEqual([0, 1])
		expect(from({ dir: "ld" })).toEqual([1, 0])
		expect(from({ dir: "rd" })).toEqual([0, 0])
	})

	it("shreds strips in by default, rectangles out on request", () => {
		expect(particleShape(transition("shred", "p14"), 16 / 9)).toMatchObject({ mode: 0, grid: [24, 1], outgoingOver: false })
		expect(particleShape(transition("shred", "p14", { pattern: "rectangle", dir: "out" }), 16 / 9)).toMatchObject({
			mode: 3,
			outgoingOver: true
		})
	})

	it("leaves flythrough to the 3D renderer (it moves the content over a still backdrop)", () => {
		expect(PARTICLE_KINDS.has("flythrough")).toBe(false)
		expect(particleShape(transition("flythrough", "p14"), 16 / 9)).toBeUndefined()
	})

	it("draws honeycomb as its own effect", () => {
		expect(particleShape(transition("honeycomb", "p14"), 4 / 3)?.program).toBe("screen:honeycomb")
		expect(particleShape(transition("prism", "p14"), 4 / 3)).toBeUndefined()
	})
})

describe("the GPU budget", () => {
	const slide = { w: 960, h: 540 }

	it("draws at the stage's resolution when the budget holds it", () => {
		expect(particleScale(slide, 2, 256 * 1024 * 1024, 16384)).toBe(2)
	})

	it("lowers the resolution to fit the bytes left, two textures and a double-buffered canvas", () => {
		const budget = 960 * 540 * 4 * 16 * 0.5
		const scale = particleScale(slide, 2, budget, 16384) ?? 0
		const bytes = Math.floor(slide.w * scale) * Math.floor(slide.h * scale) * 16

		expect(scale).toBeLessThan(2)
		expect(bytes).toBeLessThanOrEqual(budget)
	})

	it("declines below a third of the stage's resolution, and caps at the device's texture size", () => {
		expect(particleScale(slide, 2, 4096, 16384)).toBeUndefined()
		expect(particleScale(slide, 4, 256 * 1024 * 1024, 2048)).toBeCloseTo(2048 / 960, 9)
	})
})

function layer(index: number, style = ""): HTMLDivElement {
	const element = document.createElement("div")

	element.className = "fo-show-layer"
	element.dataset["foShowLayer"] = String(index)
	element.style.cssText = style

	return element
}

function bitmap(x: number, y: number, w: number, h: number): HTMLCanvasElement {
	const canvas = document.createElement("canvas")

	canvas.className = "fo-show-bitmap"
	canvas.width = w * 2
	canvas.height = h * 2
	canvas.style.cssText = `position:absolute;left:${String(x)}px;top:${String(y)}px;width:${String(w)}px;height:${String(h)}px`

	return canvas
}

describe("what of the stage a particle transition draws", () => {
	it("draws each layer bitmap at its place with its layer's opacity, hidden layers left out", () => {
		const box = document.createElement("div")
		const shown = layer(0, "opacity:0.5")
		const hidden = layer(1, "visibility:hidden")
		const hotspot = document.createElement("button")

		hotspot.className = "fo-slide-hotspot"
		box.append(bitmap(0, 0, 960, 540), shown, hidden)
		shown.append(bitmap(10, 20, 100, 50), hotspot)
		hidden.append(bitmap(0, 0, 10, 10))

		const draws = slideDraws(box) ?? []

		expect(draws).toHaveLength(2)
		expect(draws[1]?.place).toEqual([100, 0, 0, 50, 10, 20])
		expect(draws[1]?.alpha).toBe(0.5)
	})

	it("draws a bitmap at its own opacity and leaves out one at none (a hidden medium's poster)", () => {
		const box = document.createElement("div")
		const shown = layer(0, "opacity:0.5")
		const poster = bitmap(0, 0, 10, 10)
		const faded = bitmap(20, 0, 10, 10)

		poster.style.opacity = "0"
		faded.style.opacity = "0.5"
		shown.append(poster, faded)
		box.append(shown)

		expect(slideDraws(box)?.map(draw => [draw.canvas, draw.alpha])).toEqual([[faded, 0.25]])
	})

	it("declines a slide whose visible layer is clipped, shown as DOM, or painted without layers", () => {
		const clipped = document.createElement("div")
		const clip = layer(0, "clip-path:inset(0 50% 0 0)")

		clip.append(bitmap(0, 0, 10, 10))
		clipped.append(clip)

		const dom = document.createElement("div")
		const domLayer = layer(0)
		const painted = document.createElement("div")

		painted.className = "fo-show-dom"
		domLayer.append(painted)
		dom.append(domLayer)

		const svg = document.createElement("div")

		svg.append(document.createElement("div"))

		expect(slideDraws(clipped)).toBeUndefined()
		expect(slideDraws(dom)).toBeUndefined()
		expect(slideDraws(svg)).toBeUndefined()
	})
})

describe("composing a slide for a particle transition", () => {
	// A device over a context whose texture uploads succeed except the `failing`-th (a GPU out of memory).
	function failingDevice(failing: number): { device: GlDevice; deleted: WebGLTexture[] } {
		const deleted: WebGLTexture[] = []
		let uploads = 0
		let error = 0
		const constants: Record<string, number> = { NO_ERROR: 0, FRAMEBUFFER_COMPLETE: 36053 }
		const calls: Record<string, (...args: unknown[]) => unknown> = {
			createTexture: () => ({}),
			createFramebuffer: () => ({}),
			deleteTexture: texture => {
				deleted.push(texture as WebGLTexture)
			},
			texImage2D: () => {
				uploads++
				error = uploads === failing ? 1285 : 0
			},
			getError: () => {
				const out = error

				error = 0

				return out
			},
			checkFramebufferStatus: () => constants["FRAMEBUFFER_COMPLETE"],
			isContextLost: () => false
		}
		const gl = new Proxy(
			{},
			{ get: (_target, name: string) => constants[name] ?? calls[name] ?? (() => undefined) }
		) as WebGL2RenderingContext
		const device = Object.create(GlDevice.prototype) as GlDevice

		Object.assign(device, {
			gl,
			canvas: { width: 0, height: 0 },
			quad: {},
			textureBytes: 1000,
			dead: false,
			programs: new Map([["compose", { program: {}, uniform: () => null }]])
		})

		return { device, deleted }
	}

	it("frees the scratch texture when a later layer's upload fails", () => {
		const box = document.createElement("div")
		const shown = layer(0)

		box.append(bitmap(0, 0, 960, 540), shown)
		shown.append(bitmap(10, 20, 100, 50))

		const { device, deleted } = failingDevice(2)
		const target: GlTexture = { texture: {} as WebGLTexture, width: 960, height: 540 }
		const free = vi.spyOn(device, "free")
		const before = device.bytes

		expect(composeSlide(device, box, { w: 960, h: 540 }, target)).toBe(false)
		expect(free).toHaveBeenCalledTimes(1)

		const scratch = free.mock.calls[0]?.[0]

		expect(scratch?.width).toBe(1920)
		expect(deleted).toContain(scratch?.texture)
		expect(device.bytes).toBe(before)
	})
})

function shapeOf(id: number, name: string, x: number): MorphShape {
	return { id, name, type: "sp", x, y: 0, w: 50, h: 50, rot: 0, flipH: false, flipV: false, outline: "rect" }
}

describe("what of the stage morph draws", () => {
	const source = (shapes: number[], ranges?: ({ unit: "para"; start: number; end: number } | undefined)[]) =>
		({
			timing: undefined,
			layers: { shapes: Int32Array.from(shapes), ...(ranges === undefined ? {} : { ranges }) },
			parents: new Int32Array(shapes.length).fill(-1),
			slideSize: { cx: 1, cy: 1 },
			geometry: new Float64Array(0),
			colors: []
		}) as const

	it("leaves out an object the incoming slide's first state hides (an entrance still to come)", () => {
		const box = document.createElement("div")

		box.append(layer(0, "visibility:hidden"), layer(1))

		expect(shownObjects(box, { source: source([3, 4]), shapes: [shapeOf(2, "A", 0), shapeOf(3, "B", 0), shapeOf(4, "C", 0)] })).toEqual(
			[true, false, true]
		)
	})

	it("leaves out a medium whose poster is hidden, on a layer of its own or not", () => {
		const box = document.createElement("div")
		const own = layer(0)
		const canvas = (shape: number, opacity: string): HTMLCanvasElement => {
			const made = bitmap(0, 0, 10, 10)

			made.dataset["foShowShape"] = String(shape)
			made.style.opacity = opacity

			return made
		}

		own.append(canvas(3, "0"))
		// Shape 5 shows in one of its bitmaps; shape 6 has none.
		box.append(own, canvas(4, "0"), canvas(5, "0"), canvas(5, ""), canvas(7, "0.5"))

		expect(
			shownObjects(box, {
				source: source([3]),
				shapes: [3, 4, 5, 6, 7].map(id => shapeOf(id, String(id), 0))
			})
		).toEqual([false, false, true, true, true])
	})

	it("declines a slide with an object half built (a paragraph still hidden)", () => {
		const box = document.createElement("div")

		box.append(layer(0), layer(1, "visibility:hidden"))

		expect(
			shownObjects(box, {
				source: source([3, 3], [undefined, { unit: "para", start: 1, end: 1 }]),
				shapes: [shapeOf(3, "B", 0)]
			})
		).toBeUndefined()
	})

	it("stacks matched, leaving and entering objects and draws each once", () => {
		const texture = { texture: {} as WebGLTexture, width: 1, height: 1 }
		const piece = { page: texture, u0: 0, v0: 0, u1: 1, v1: 1, x: 0, y: 0, w: 1, h: 1 }
		const side = (shapes: MorphShape[]) => ({
			ref: slideRef(256),
			source: source([]),
			shapes,
			pages: [],
			statics: [],
			objects: shapes.map(() => [piece]),
			tokens: [],
			tokenPieces: []
		})
		const fromShapes = [shapeOf(2, "Kept", 0), shapeOf(3, "Gone", 100)]
		const toShapes = [{ ...shapeOf(5, "New", 0), outline: "ellipse" }, shapeOf(6, "Kept", 300)]
		const data: MorphData = {
			from: side(fromShapes),
			to: { ...side(toShapes), ref: slideRef(257) },
			plan: planMorph(fromShapes, toShapes),
			bytes: 0
		}
		const elements = morphElements(data, [true, true], [true, true])

		expect(elements).toHaveLength(3)
		expect(elements.map(element => [element.a.length, element.b.length, element.fromRank, element.toRank])).toEqual([
			[1, 1, 0, 1],
			[1, 0, 1, -1],
			[0, 1, -1, 0]
		])
		expect(elements[0]?.toBox.x).toBe(300)
	})
})

describe("starting morph on a slide of many like objects", () => {
	const vector = {
		geometry: { kind: "preset" as const, program: PRESET_GEOMETRY["rect"] ?? "", adjust: [] },
		fill: 0x0000ffff
	}
	const grid = (count: number, dx: number, name: (k: number) => string): MorphShape[] =>
		Array.from({ length: count }, (_, k) => ({
			...shapeOf(k + 2, name(k), ((k * 37) % 1280) + dx),
			y: (k * 91) % 720,
			w: 10,
			h: 10,
			vector
		}))
	const stage = (count: number, hidden: (k: number) => boolean): HTMLElement => {
		const box = document.createElement("div")

		for (let k = 0; k < count; k++) box.append(layer(k, hidden(k) ? "visibility:hidden" : ""))

		return box
	}
	const texture = { texture: {} as WebGLTexture, width: 1, height: 1 }
	const side = (shapes: MorphShape[], ref: number) => ({
		ref: slideRef(ref),
		source: {
			timing: undefined,
			layers: { shapes: Int32Array.from(shapes, shape => shape.id) },
			parents: new Int32Array(shapes.length).fill(-1),
			slideSize: { cx: 1, cy: 1 },
			geometry: new Float64Array(0),
			colors: []
		},
		shapes,
		pages: [texture],
		statics: [],
		objects: shapes.map(shape => [{ page: texture, u0: 0, v0: 0, u1: 0.01, v1: 0.01, x: shape.x, y: shape.y, w: shape.w, h: shape.h }]),
		tokens: [],
		tokenPieces: []
	})

	for (const [label, name] of [
		["names of their own", (k: number) => `Rectangle ${String(k)}`],
		["one shared name", () => "Rectangle"]
	] as const) {
		it(`plans 2,000 identical shapes per slide with ${label} and starts with no task over 50 ms`, () => {
			const fromShapes = grid(2000, 0, name)
			// Different names on the incoming slide, so matching falls to geometry.
			const toShapes = grid(2000, 3, k => `${name(k)}'`)
			// An entrance still to come hides every tenth incoming object.
			const fromBox = stage(2000, () => false)
			const toBox = stage(2000, k => k % 10 === 0)
			let prepare = Number.POSITIVE_INFINITY
			let click = Number.POSITIVE_INFINITY
			let elements: ReturnType<typeof morphElements> = []

			for (let run = 0; run < 3; run++) {
				const begin = cpuMs()
				const plan = planMorph(fromShapes, toShapes)

				prepare = Math.min(prepare, cpuMs() - begin)

				const data = { from: side(fromShapes, 256), to: side(toShapes, 257), plan, bytes: 0 } as unknown as MorphData
				const start = cpuMs()
				const shownFrom = shownObjects(fromBox, data.from) ?? []
				const shownTo = shownObjects(toBox, data.to) ?? []

				elements = capVectors(morphElements(data, shownFrom, shownTo), 2)
				click = Math.min(click, cpuMs() - start)
			}

			expect(prepare).toBeLessThan(budget(50))
			expect(click).toBeLessThan(budget(50))
			// Every shown incoming object takes its nearest outgoing one, 3 px to its left.
			const pairs = elements.filter(element => element.a.length > 0 && element.b.length > 0)

			expect(pairs).toHaveLength(1800)
			// Each redrawn outline is drawn and uploaded every frame: only so many are, the others mix their bitmaps.
			expect(elements.filter(element => element.vector !== undefined)).toHaveLength(VECTOR_FRAME_SHAPES)

			// A frame: every element written into one instance buffer, drawn in calls that grow with the pages and
			// redrawn outlines, not with the objects.
			const calls = new Map<string, number>()
			const gl = new Proxy(
				{},
				{
					get: (_target, name: string) =>
						/^[A-Z_0-9]+$/u.test(name)
							? 0
							: (...args: unknown[]) => {
									calls.set(name, (calls.get(name) ?? 0) + 1)

									return name.startsWith("create")
										? {}
										: name === "getError"
											? 0
											: args.length >= 0
												? undefined
												: undefined
								}
				}
			)
			const device = {
				gl,
				canvas: { width: 1920, height: 1080 },
				program: () => ({ program: {}, uniform: () => null }),
				upload: () => texture,
				uploadInto: () => (gl as { texSubImage2D(): void }).texSubImage2D(),
				free: () => undefined
			} as unknown as Parameters<typeof drawMorph>[0]
			const data = {
				from: side(fromShapes, 256),
				to: side(toShapes, 257),
				plan: planMorph(fromShapes, toShapes),
				bytes: 0
			} as unknown as MorphData
			const buffers = morphBuffers(device, 5 * elements.length)

			if (buffers === undefined) throw new Error("no buffers")

			// The outline canvas: a 2D context recording nothing.
			const context2d = new Proxy({}, { get: () => () => undefined }) as unknown as CanvasRenderingContext2D
			const outlines = outlineSlots(elements, 2, 4096)
			const page = outlines.size ?? { w: 1, h: 1 }
			const vectors = {
				canvas: { width: page.w, height: page.h } as HTMLCanvasElement,
				context: context2d,
				texture: { texture: {} as WebGLTexture, width: page.w, height: page.h },
				scale: 2,
				slots: outlines.slots
			}
			let frame = Number.POSITIVE_INFINITY

			for (let run = 0; run < 3; run++) {
				calls.clear()

				const start = cpuMs()

				drawMorph(device, data, outlines.elements, { w: 1280, h: 720 }, 0.5, buffers, vectors)
				frame = Math.min(frame, cpuMs() - start)
			}

			expect(frame).toBeLessThan(budget(20))
			// One upload of the instances and one of the outline canvas a frame; a call per run of instances sampling
			// the same pages (each redrawn outline, from the outline texture, breaks a run).
			expect(outlines.slots.size).toBe(VECTOR_FRAME_SHAPES)
			expect(calls.get("bufferSubData")).toBe(1)
			expect(calls.get("texSubImage2D")).toBe(1)
			expect(calls.get("drawArraysInstanced") ?? 0).toBeLessThanOrEqual(2 * VECTOR_FRAME_SHAPES + 1)
			expect(calls.get("drawArrays") ?? 0).toBe(0)
			expect(pairs.every(element => element.toBox.x - element.fromBox.x === 3 && element.toBox.y === element.fromBox.y)).toBe(true)
		})
	}
})

describe("a word whose effects reach further on one slide", () => {
	it("moves by its glyph box, not by the bounds of its bitmap", () => {
		const page: GlTexture = { texture: {} as WebGLTexture, width: 1, height: 1 }
		const shape: MorphShape = {
			id: 2,
			name: "Title",
			type: "sp",
			x: 0,
			y: 0,
			w: 480,
			h: 192,
			rot: 0,
			flipH: false,
			flipV: false,
			outline: "",
			text: "Word"
		}
		const side = (y: number, h: number) => ({
			shapes: [shape],
			pages: [page],
			statics: [],
			objects: [[]],
			tokens: [{ shape: 0, start: 0, end: 3, text: "Word" }],
			tokenPieces: [{ page, u0: 0, v0: 0, u1: 1, v1: 1, x: 90, y, w: 60, h, frame: { x: 96, y: 100, width: 48, height: 29 } }]
		})
		const data = { from: side(91, 394), to: side(91, 59), plan: planMorph([shape], [shape]), bytes: 0 } as unknown as MorphData
		const [word] = morphElements(data, [true], [true]).filter(element => element.tie > 0)

		expect([word?.a, word?.b].map(pieces => pieces?.length)).toEqual([1, 1])
		expect(word?.fromBox).toEqual({ x: 96, y: 100, w: 48, h: 29, rot: 0, flipH: false, flipV: false })
		expect(word?.toBox).toEqual(word?.fromBox)
	})
})

describe("mixing a pair's bitmaps", () => {
	const texture: GlTexture = { texture: {} as WebGLTexture, width: 1, height: 1 }
	const box = { x: 0, y: 0, w: 10, h: 10, rot: 0, flipH: false, flipV: false }
	const piece = (drawing: boolean): Piece => ({
		page: texture,
		u0: 0,
		v0: 0,
		u1: 1,
		v1: 1,
		x: 0,
		y: 0,
		w: 10,
		h: 10,
		...(drawing ? { drawing } : {})
	})
	// The weights of the instances a frame halfway writes for one pair, outgoing and incoming.
	const weights = (a: readonly Piece[], b: readonly Piece[]): number[][] => {
		const gl = new Proxy(
			{},
			{ get: (_target, name: string) => (/^[A-Z_0-9]+$/u.test(name) ? 0 : () => (name === "getError" ? 0 : {})) }
		)
		const device = {
			gl,
			canvas: { width: 10, height: 10 },
			program: () => ({ program: {}, uniform: () => null })
		} as unknown as GlDevice
		const buffers = morphBuffers(device, 8)

		if (buffers === undefined) throw new Error("no buffers")

		const element: MorphElement = {
			a,
			b,
			fromBox: box,
			toBox: box,
			fromRank: 0,
			toRank: 0,
			fromCount: 1,
			toCount: 1,
			tie: 0
		}
		const side = { statics: [] }

		drawMorph(device, { from: side, to: side } as unknown as MorphData, [element], { w: 10, h: 10 }, 0.5, buffers)

		return Array.from({ length: 8 }, (_, k) => [...buffers.data.subarray(k * 26 + 24, k * 26 + 26)]).filter(
			([wa, wb]) => wa !== 0 || wb !== 0
		)
	}

	it("keeps a solid shape with text solid: its drawings mix as one quad, its texts as another", () => {
		expect(weights([piece(true), piece(false)], [piece(true), piece(false)])).toEqual([
			[0.5, 0.5],
			[0.5, 0.5]
		])
	})

	it("mixes a drawing with a whole object's bitmap and fades only the text left over", () => {
		expect(weights([piece(true), piece(false)], [piece(false)])).toEqual([
			[0.5, 0.5],
			[0.5, 0]
		])
		expect(weights([piece(true)], [piece(true), piece(false)])).toEqual([
			[0.5, 0.5],
			[0, 0.5]
		])
	})

	it("mixes one bitmap a side as one quad whatever they draw", () => {
		expect(weights([piece(true)], [piece(false)])).toEqual([[0.5, 0.5]])
	})
})

describe("what a prepared morph holds", () => {
	const MB = 1024 * 1024
	const slide = { w: 960, h: 540 }
	const canvasOf = (context: unknown): HTMLCanvasElement =>
		({ width: 0, height: 0, style: {}, remove: () => undefined, getContext: () => context }) as unknown as HTMLCanvasElement

	// A solid panel (by default over half the slide) on both slides, on a stage at pixel ratio 2 (by default 1920 px
	// wide); `canvas2d` false: no canvas gets a context past the one that uploads the layers.
	async function prepared(
		canvas2d: boolean,
		widthPx = 1920,
		panel: { readonly w: number; readonly h: number } = { w: 460, h: 500 }
	): Promise<{
		data: MorphData
		run: (budgetBytes: number, hidden?: boolean) => { width: number | undefined; canvases: number }
		live: () => number
		release: () => void
	}> {
		vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {})

		const canvases: HTMLCanvasElement[] = []
		const context2d = new Proxy({}, { get: () => () => undefined, set: () => true })
		const owner = {
			createElement: () => {
				const made = canvasOf(canvas2d || canvases.length === 0 ? context2d : null)

				canvases.push(made)

				return made
			}
		} as unknown as Document
		let textures = 0
		const target = (width: number, height: number): GlTexture => {
			textures += width * height * 4

			return { texture: {}, width, height } as GlTexture
		}
		const stage = canvasOf(null)
		const sizes: number[] = []
		const device = {
			gl: new Proxy({}, { get: (_target, name: string) => (/^[A-Z_0-9]+$/u.test(name) ? 0 : () => (name === "getError" ? 0 : {})) }),
			canvas: stage,
			lost: false,
			maxSide: 16384,
			target,
			upload: (_source: unknown, width: number, height: number) => target(width, height),
			uploadInto: () => true,
			free: (texture: GlTexture | undefined) => {
				textures -= texture === undefined ? 0 : texture.width * texture.height * 4
			},
			resize: (width: number) => sizes.push(width),
			program: () => ({ program: {}, uniform: () => null })
		} as unknown as GlDevice
		const source = (x: number) =>
			({
				slideSize: { cx: slide.w * 9525, cy: slide.h * 9525 },
				morph: [
					{
						...shapeOf(2, "Panel", x),
						y: 20,
						...panel,
						vector: {
							geometry: { kind: "preset", program: PRESET_GEOMETRY["roundRect"] ?? "", adjust: [["adj", 5000]] },
							fill: 0x336699ff
						}
					}
				],
				layers: { shapes: [] }
			}) as never
		const session = {
			layers: (_ref: unknown, widthPx: number, plan: { dpr: number }) => {
				const scale = (widthPx * plan.dpr) / slide.w
				const layers = [slide, { w: panel.w + 4, h: panel.h + 4 }].map(size => ({
					w: Math.ceil(size.w * scale),
					h: Math.ceil(size.h * scale)
				}))
				const packed = packAtlas(layers, ATLAS_PAGE_PX)
				const pages = packed.pages.map(page => ({ width: page.w, height: page.h, close: () => undefined }))

				return Promise.resolve(
					layers.map((size, k) => ({
						shape: k === 0 ? -1 : 2,
						bitmap: pages[packed.slots[k]?.page ?? 0],
						atlas: { x: 0, y: 0, ...packed.slots[k], width: size.w, height: size.h },
						x: 0,
						y: 0,
						width: size.w / scale,
						height: size.h / scale
					}))
				)
			}
		}
		const data = await prepareMorph(
			{
				transition: transition("morph", "morph"),
				session: session as never,
				outgoing: slideRef(256),
				outgoingSource: source(20),
				incoming: slideRef(257),
				incomingSource: source(480),
				widthPx,
				dpr: 2,
				signal: { aborted: false }
			},
			device,
			owner
		)

		if (data === undefined) throw new Error("not prepared")

		return {
			data,
			release: () => {
				releaseMorph(device, data)
			},
			live: () => textures + canvases.reduce((bytes, canvas) => bytes + canvas.width * canvas.height * 4, 0),
			// The width a run draws at and the canvases it makes; `hidden`: the panel is not on stage at the start.
			run: (budgetBytes, hidden = false) => {
				const made = canvases.length
				const poster = document.createElement("canvas")

				poster.dataset["foShowShape"] = "2"
				poster.style.opacity = hidden ? "0" : ""

				const box = { querySelectorAll: () => [poster] } as unknown as HTMLElement
				const run = startMorph(
					{
						document: owner,
						host: { appendChild: () => undefined } as unknown as HTMLElement,
						outgoing: box,
						incoming: box,
						transition: transition("morph", "morph"),
						slide,
						pixelRatio: (widthPx * 2) / slide.w,
						budgetBytes,
						outgoingSlide: slideRef(256),
						incomingSlide: slideRef(257)
					},
					device,
					data
				)
				const width = run === undefined ? undefined : sizes.at(-1)

				const drawn = { width, canvases: canvases.length - made }

				run?.finish()

				return drawn
			}
		}
	}

	it("counts the outline texture and its canvas with the slides' pages, all let go by a release", async () => {
		const { data, live, release } = await prepared(true)
		const outline = data.gpu?.outline

		if (outline === undefined) throw new Error("no outline")

		const pages = [...data.from.pages, ...data.to.pages].reduce((bytes, page) => bytes + page.width * page.height * 4, 0)

		expect(data.gpu?.outlines).toBeDefined()
		expect(data.bytes).toBe(pages + 2 * outline.width * outline.height * 4)
		expect(data.bytes).toBe(live())

		release()

		expect(live()).toBe(0)
	})

	it("counts the outline texture alone where no canvas is held", async () => {
		const { data, live } = await prepared(false)

		expect(data.gpu?.outline).toBeDefined()
		expect(data.gpu?.outlines).toBeUndefined()
		expect(data.bytes).toBe(live())
	})

	it("draws at the stage's resolution with two such slides held: the outlines a run reuses are not taken off its budget", async () => {
		const { data, run } = await prepared(true)
		// Each slide's bitmap on the stage and its preparation.
		const held = 2 * (3840 * 2160 * 4 + data.bytes)

		expect(run(256 * MB - held)).toEqual({ width: 3840, canvases: 0 })
	})

	it("draws no blurrier for the outlines held where a run cannot reuse them", async () => {
		const cases = [
			// The buffer the budget leaves is below the prepared outlines' pixel ratio, or an object is hidden at the start.
			{ widthPx: 2560, panel: { w: 300, h: 300 }, hidden: false },
			{ widthPx: 3008, panel: { w: 300, h: 285 }, hidden: false },
			{ widthPx: 2560, panel: { w: 300, h: 300 }, hidden: true }
		]

		for (const { widthPx, panel, hidden } of cases) {
			const { data, run } = await prepared(true, widthPx, panel)
			const stages = 2 * widthPx * 2 * Math.round((widthPx * 2 * slide.h) / slide.w) * 4
			const pages = [...data.from.pages, ...data.to.pages].reduce((bytes, page) => bytes + page.width * page.height * 4, 0)
			// The width a double-buffered canvas may have in what the slides alone leave.
			const width = Math.sqrt(((256 * MB - stages - pages) / 8) * (slide.w / slide.h))

			expect(data.bytes).toBeGreaterThan(pages)
			expect(width).toBeLessThan(widthPx * 2 * 0.9)
			expect(run(256 * MB - stages - data.bytes, hidden).width).toBeGreaterThanOrEqual(Math.floor(width) - 1)
		}
	})
})

describe("morph's layer bytes", () => {
	const slide = { w: 960, h: 540 }

	it("draws both slides' objects at the stage's pixel ratio when they fit", () => {
		expect(morphPixelRatio([[shapeOf(2, "A", 0)], [shapeOf(3, "B", 0)]], slide, 960, 2)).toBe(2)
	})

	it("lowers the pixel ratio so many large objects fit the layer budget", () => {
		const many = Array.from({ length: 40 }, (_, k) => ({ ...shapeOf(k + 2, `S${String(k)}`, 0), w: 900, h: 500 }))
		const dpr = morphPixelRatio([many, many], slide, 1920, 2)
		const reach = Math.hypot(900, 500) + 16
		const area = 2 * (960 * 540 + 40 * reach * reach)
		const scale = (1920 * dpr) / 960

		expect(dpr).toBeLessThan(2)
		expect(area * scale * scale * 4).toBeLessThanOrEqual(MORPH_LAYER_BYTES * 1.0001)
	})
})

describe("morphing outlines", () => {
	const preset = (name: string, adj?: number) => ({
		geometry: {
			kind: "preset" as const,
			program: PRESET_GEOMETRY[name] ?? "",
			adjust: adj === undefined ? [] : [["adj", adj] as const]
		}
	})
	const custom = (coords: number[], commands = [0, 1, 1, 4]) => ({
		geometry: {
			kind: "custom" as const,
			paths: [{ commands: Uint8Array.from(commands), coords: Float32Array.from(coords), fill: true, stroke: true }]
		}
	})

	it("morphs the same preset by its adjust values: a rounded rectangle's corners grow with the transition", () => {
		const plan = vectorPlan(preset("roundRect", 0), preset("roundRect", 50000))

		expect(plan?.kind).toBe("preset")

		if (plan === undefined) return

		// roundRect starts at the left edge, one corner radius (min(w, h) × adj) down.
		const start = (t: number): number => framePaths(plan, { w: 200, h: 100 }, t)[0]?.coords[1] ?? Number.NaN

		expect(start(0)).toBeCloseTo(0, 6)
		expect(start(0.5)).toBeCloseTo(25, 6)
		expect(start(1)).toBeCloseTo(50, 6)
	})

	it("uses a preset's default where one side writes no adjust value", () => {
		const plan = vectorPlan(preset("roundRect"), preset("roundRect", 0))

		if (plan === undefined) throw new Error("no plan")

		// The default adj is 16667: halfway, half of it.
		expect(framePaths(plan, { w: 100, h: 100 }, 0.5)[0]?.coords[1]).toBeCloseTo(100 * (16667 / 2 / 100000), 4)
	})

	it("morphs custom geometry of the same command structure point by point", () => {
		const plan = vectorPlan(custom([0, 0, 1, 0, 1, 1]), custom([0, 0.5, 1, 0.5, 0, 1]))

		if (plan === undefined) throw new Error("no plan")

		expect([...(framePaths(plan, { w: 10, h: 10 }, 0.5)[0]?.coords ?? [])]).toEqual([0, 2.5, 10, 2.5, 5, 10])
	})

	it("mixes bitmaps for different presets, different structures, or a preset against custom paths", () => {
		expect(vectorPlan(preset("rect"), preset("ellipse"))).toBeUndefined()
		expect(vectorPlan(custom([0, 0, 1, 0, 1, 1]), custom([0, 0, 1, 0], [0, 1, 4]))).toBeUndefined()
		expect(vectorPlan(preset("rect"), custom([0, 0, 1, 0, 1, 1]))).toBeUndefined()
		// A shaded path (a cube's darker sides) keeps its bitmap.
		expect(vectorPlan(preset("cube"), preset("cube"))).toBeUndefined()
	})

	// A 2D context that records what an outline is painted with.
	function recorder(): { context: CanvasRenderingContext2D; log: unknown[][] } {
		const log: unknown[][] = []
		const context = new Proxy(
			{},
			{
				get:
					(_target, name: string) =>
					(...args: unknown[]) => {
						log.push([name, ...args])
					},
				set: (_target, name: string, value: unknown) => {
					log.push([name, value])

					return true
				}
			}
		) as CanvasRenderingContext2D

		return { context, log }
	}

	const at = (w: number, h: number) => ({ x: 0, y: 0, w, h, rot: 0, flipH: false, flipV: false })

	const line = (style: Partial<NonNullable<MorphVector["line"]>> = {}): NonNullable<MorphVector["line"]> => ({
		color: 0x000000ff,
		width: 20,
		join: "miter",
		cap: "flat",
		miterLimit: 8,
		...style
	})

	// Frames over the whole run of a pair's outline at `scale`, drawn into the slot the run gives it.
	function frames(
		from: MorphVector,
		to: MorphVector,
		fromBox: ReturnType<typeof at>,
		toBox: ReturnType<typeof at>,
		scale: number,
		steps = 100
	) {
		const element: MorphElement = {
			a: [],
			b: [],
			fromBox,
			toBox,
			fromRank: 0,
			toRank: 0,
			fromCount: 1,
			toCount: 1,
			tie: 0,
			outline: { from, to }
		}
		const outlines = outlineSlots(capVectors([element], scale), scale, 16384)
		const drawn = outlines.elements[0]
		const slot = drawn === undefined ? undefined : outlines.slots.get(drawn)
		const plan = drawn?.vector?.plan

		if (slot === undefined || plan === undefined) throw new Error("not redrawn")

		return {
			slot,
			frames: Array.from({ length: steps + 1 }, (_, k) => {
				const t = k / steps
				const size = vectorBox(fromBox, toBox, t)
				const bounds = { x0: 0, y0: 0, x1: size.w, y1: size.h }

				for (const path of framePaths(plan, size, t)) {
					if (path === undefined) throw new Error("shaded")

					measurePath(path.commands, path.coords, 0, path.commands.length, 0, (x, y) => {
						bounds.x0 = Math.min(bounds.x0, x)
						bounds.y0 = Math.min(bounds.y0, y)
						bounds.x1 = Math.max(bounds.x1, x)
						bounds.y1 = Math.max(bounds.y1, y)
					})
				}

				const { context, log } = recorder()
				const shown = drawVectorAt(context, slot, plan, from, to, size, t, scale)

				if (shown === undefined) throw new Error(`no outline at ${String(t)}`)

				return { bounds, covers: shown.covers, shown, log }
			})
		}
	}

	it("holds a callout's pointer, wherever it goes between the ends, in what it covers and in its slot", () => {
		const callout = (x: number, y: number): MorphVector => ({
			geometry: {
				kind: "preset",
				program: PRESET_GEOMETRY["wedgeRoundRectCallout"] ?? "",
				adjust: [
					["adj1", x],
					["adj2", y],
					["adj3", 16667]
				]
			},
			fill: 0xff0000ff
		})
		const cases = [
			// Not moving; the pointer dragged out; out furthest between the ends, as the box grows while it draws in.
			[callout(-20833, 62500), callout(-20833, 62500), at(200, 150), at(200, 150)],
			[callout(-100000, 120000), callout(150000, -90000), at(200, 150), at(300, 100)],
			[callout(-400000, 0), callout(0, 0), at(20, 100), at(400, 100)]
		] as const

		for (const [from, to, fromBox, toBox] of cases) {
			for (const { bounds, covers } of frames(from, to, fromBox, toBox, 2).frames) {
				expect(covers.x).toBeLessThanOrEqual(bounds.x0)
				expect(covers.y).toBeLessThanOrEqual(bounds.y0)
				expect(covers.x + covers.w).toBeGreaterThanOrEqual(bounds.x1)
				expect(covers.y + covers.h).toBeGreaterThanOrEqual(bounds.y1)
			}
		}
	})

	it("redraws every frame of a mitred outline whose corners sharpen past the miter limit and back, its body whole", () => {
		const mitred = (name: string, width: number, adjust: readonly (readonly [string, number])[] = []): MorphVector => ({
			geometry: { kind: "preset", program: PRESET_GEOMETRY[name] ?? "", adjust },
			fill: 0xff0000ff,
			line: line({ width })
		})
		const callout = (x: number, y: number): MorphVector =>
			mitred("wedgeRectCallout", 3, [
				["adj1", x],
				["adj2", y]
			])
		const cases = [
			[mitred("triangle", 1.33), mitred("triangle", 1.33), at(40, 300), at(300, 300)],
			[mitred("star10", 6), mitred("star10", 6), at(293, 113), at(56, 250)],
			[callout(-3845, -71430), callout(18359, 88453), at(200, 120), at(200, 120)]
		] as const

		for (const [from, to, fromBox, toBox] of cases) {
			const half = (from.line?.width ?? 0) / 2
			const { slot, frames: all } = frames(from, to, fromBox, toBox, 2, 400)

			for (const { bounds, shown } of all) {
				const { covers } = shown

				expect(covers.x).toBeLessThanOrEqual(bounds.x0 - half)
				expect(covers.y).toBeLessThanOrEqual(bounds.y0 - half)
				expect(covers.x + covers.w).toBeGreaterThanOrEqual(bounds.x1 + half)
				expect(covers.y + covers.h).toBeGreaterThanOrEqual(bounds.y1 + half)
				expect(shown.w).toBeLessThanOrEqual(slot.w)
				expect(shown.h).toBeLessThanOrEqual(slot.h)
			}
		}
	})

	it("takes no more than its box and a margin for an outline inside it, its curves' control points aside", () => {
		for (const name of ["rect", "ellipse", "wave", "flowChartDocument"]) {
			const shape: MorphVector = { ...preset(name), fill: 0xff0000ff }
			const { slot, frames: all } = frames(shape, shape, at(200, 150), at(200, 150), 2)

			expect([slot.w, slot.h]).toEqual([409, 309])
			expect(all[50]?.covers.x).toBeCloseTo(-2, 3)
			expect(all[50]?.covers.w).toBeCloseTo(204, 3)
			expect(all[50]?.covers.h).toBeCloseTo(154, 3)
		}
	})

	it("sizes the slot of a growing or shrinking outline by its larger end, so a large one is still redrawn", () => {
		const card: MorphVector = { ...preset("roundRect"), fill: 0xff0000ff }
		const small = at(200, 150)
		const large = at(460, 500)

		for (const [fromBox, toBox] of [
			[small, large],
			[large, small]
		] as const) {
			const { slot } = frames(card, card, fromBox, toBox, 4, 1)

			// The larger end with its margin, and a px for rounding.
			expect(slot.w).toBeLessThanOrEqual((large.w + 4) * 4 + 2)
			expect(slot.h).toBeLessThanOrEqual((large.h + 4) * 4 + 2)
		}
	})

	it("redraws an outline turning from tall to wide by the px a frame of it takes, not its height by its width", () => {
		const bar: MorphVector = { ...preset("roundRect"), fill: 0xff0000ff, line: line({ width: 2, join: "round" }) }
		const tall = at(250, 680)
		const wide = at(1200, 150)

		for (const [fromBox, toBox] of [
			[tall, wide],
			[wide, tall]
		] as const) {
			const { slot } = frames(bar, bar, fromBox, toBox, 3, 1)

			expect(slot.w).toBeGreaterThanOrEqual(wide.w * 3)
			expect(slot.h).toBeGreaterThanOrEqual(tall.h * 3)
		}

		// Past the limit between its ends alone.
		expect(() => frames(bar, bar, at(100, 1400), at(1400, 100), 3, 1)).toThrow("not redrawn")
	})

	it("counts what an outline paints past its box in the device px a frame may redraw", () => {
		const far = {
			geometry: {
				kind: "preset" as const,
				program: PRESET_GEOMETRY["wedgeRectCallout"] ?? "",
				adjust: [["adj1", 50000] as const, ["adj2", 900000] as const]
			},
			fill: 0xff0000ff
		}
		const pair = { a: [], b: [], fromBox: at(600, 300), toBox: at(600, 300), fromRank: 0, toRank: 0, fromCount: 1, toCount: 1, tie: 0 }

		expect(capVectors([{ ...pair, outline: { from: far, to: far } }], 2)[0]?.vector).toBeUndefined()
		expect(capVectors([{ ...pair, outline: { from: preset("rect"), to: preset("rect") } }], 2)[0]?.vector).toBeDefined()
	})

	it("mixes bitmaps for an outline wider than a texture may be, and still redraws the others", () => {
		const pair = (w: number, h: number): MorphElement => ({
			a: [],
			b: [],
			fromBox: at(w, h),
			toBox: at(w, h),
			fromRank: 0,
			toRank: 0,
			fromCount: 1,
			toCount: 1,
			tie: 0,
			outline: { from: preset("rect"), to: preset("rect") }
		})
		const outlines = outlineSlots(capVectors([pair(3000, 200), pair(50, 50)], 1), 1, 2048)

		expect(outlines.elements.map(element => element.vector !== undefined)).toEqual([false, true])
		expect(outlines.size?.w).toBeLessThan(2048)
	})

	it("paints an outline as its bitmap is: even-odd fill and the line's own join, cap and miter limit", () => {
		const shape: MorphVector = { ...custom([0, 0, 1, 0, 1, 1]), fill: 0xff0000ff, line: line({ cap: "square", miterLimit: 5 }) }
		const log = frames(shape, shape, at(100, 100), at(100, 100), 1).frames[50]?.log ?? []

		expect(log).toContainEqual(["fill", "evenodd"])
		expect(log).toContainEqual(["lineJoin", "miter"])
		expect(log).toContainEqual(["lineCap", "square"])
		expect(log).toContainEqual(["miterLimit", 5])

		// A side without a line fades the other's in.
		const { line: _line, ...bare } = shape
		const fading = frames(bare, shape, at(100, 100), at(100, 100), 1).frames[20]?.log ?? []

		expect(fading).toContainEqual(["lineJoin", "miter"])
	})

	it("holds a mitred corner's tip without the whole miter limit around every line", () => {
		// A 60° tip at the top: its miter reaches the line's width up.
		const triangle: MorphVector = { ...custom([0.5, 0, 1, 1, 0, 1]), line: line() }
		const tip = frames(triangle, triangle, at(100, 86.6), at(100, 86.6), 1).frames[50]?.covers

		expect(tip?.y).toBeLessThanOrEqual(-19.9)
		expect(tip?.y).toBeGreaterThan(-24)

		const square: MorphVector = { ...preset("rect"), line: line() }
		const corner = frames(square, square, at(100, 100), at(100, 100), 1).frames[50]?.covers

		expect(corner?.x).toBeLessThanOrEqual(-10)
		expect(corner?.x).toBeGreaterThan(-18)

		const round: MorphVector = { ...preset("rect"), line: line({ join: "round" }) }

		expect(frames(round, round, at(100, 100), at(100, 100), 1).frames[50]?.covers.x).toBe(-12)
	})

	it("mixes bitmaps where the two lines join differently", () => {
		const mitred: MorphVector = { ...preset("rect"), line: line() }

		expect(vectorPlan(mitred, { ...preset("rect"), line: line({ join: "round" }) })).toBeUndefined()
		expect(vectorPlan(mitred, { ...preset("rect"), line: line({ cap: "round", miterLimit: 4 }) })).toBeDefined()
		expect(vectorPlan(mitred, preset("rect"))).toBeDefined()
	})

	it("places the interpolated box: centre, size, rotation", () => {
		const box = vectorBox(
			{ x: 0, y: 0, w: 100, h: 50, rot: 0, flipH: false, flipV: false },
			{ x: 200, y: 100, w: 200, h: 100, rot: 90, flipH: false, flipV: false },
			1
		)
		const [a, b, c, d, e, f] = box.place

		expect([box.w, box.h]).toEqual([200, 100])
		// The local centre lands on the incoming box's centre.
		expect(a * 100 + c * 50 + e).toBeCloseTo(300, 6)
		expect(b * 100 + d * 50 + f).toBeCloseTo(150, 6)
	})

	describe("draws a flipped freeform's outline where its bitmap is", () => {
		const ref = slideRef(300)
		const node = { id: 2, name: "Freeform 1", hidden: false, kind: "sp" } as const

		interface Placed {
			readonly x: number
			readonly y: number
			readonly rot: number
			readonly flipH: boolean
			readonly flipV: boolean
		}

		const upright: Placed = { x: 10, y: 20, rot: 0, flipH: false, flipV: false }

		// As rendered: the layer matrix holds the place and the rotation, the drawing's item matrix the flips.
		function freeform(place: Placed): SlideLayer {
			const list = new DrawingList()

			list.width = 100
			list.height = 50
			list.moveTo(0, 0)
			list.lineTo(25, 50)
			list.lineTo(0, 30)
			list.close()
			list.addItem(ItemKind.PATH, boxMatrix(0, 0, 100, 50, 0, place.flipH, place.flipV), 0, 0, 100, 50, 0, 0, 0, -1, -1, -1, 0, 0)

			return {
				shape: { slide: ref, id: 2 },
				drawing: { ...drawingDataOf(list), paints: [{ kind: "solid", color: 0xff0000ff }] },
				matrix: boxMatrix(place.x, place.y, 100, 50, place.rot, false, false),
				role: "shape",
				box: {
					id: 2,
					xfrm: {
						x: place.x * 9525,
						y: place.y * 9525,
						cx: 952500,
						cy: 476250,
						rot: place.rot * 60000,
						flipH: place.flipH,
						flipV: place.flipV
					}
				}
			}
		}

		function transformed(m: readonly number[], coords: ArrayLike<number>): number[] {
			const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m
			const out: number[] = []

			for (let n = 0; n < coords.length; n += 2) {
				const x = coords[n] ?? 0
				const y = coords[n + 1] ?? 0

				out.push(a * x + c * y + e, b * x + d * y + f)
			}

			return out
		}

		function bitmapPoints(layer: SlideLayer): number[] {
			return transformed(layer.matrix, transformed([...layer.drawing.itemFloats.subarray(0, 6)], layer.drawing.coords))
		}

		function outlinePoints(from: Placed, to: Placed, t: number): number[] {
			const describe = (place: Placed): MorphShape | undefined =>
				morphShapes([node], {
					ref,
					index: 0,
					revision: 1,
					hidden: false,
					background: freeform(upright).drawing,
					layers: [freeform(place)],
					notesText: "",
					animated: false
				})?.[0]
			const a = describe(from)
			const b = describe(to)

			if (a?.vector === undefined || b?.vector === undefined) throw new Error("not a plain shape")

			const plan = vectorPlan(a.vector, b.vector)

			if (plan?.kind !== "custom") throw new Error("no outline to morph")

			const box = vectorBox(a, b, t)

			return transformed(box.place, framePaths(plan, box, t)[0]?.coords ?? [])
		}

		function expectPoints(actual: readonly number[], expected: readonly number[]): void {
			expect(actual).toHaveLength(expected.length)

			for (const [k, value] of expected.entries()) expect(actual[k]).toBeCloseTo(value, 3)
		}

		const moved = { x: 300, y: 200 }
		const cases: Record<string, readonly [Placed, Placed]> = {
			"not flipped": [upright, { ...upright, ...moved }],
			"flipped horizontally": [
				{ ...upright, flipH: true },
				{ ...upright, ...moved, flipH: true }
			],
			"flipped vertically": [
				{ ...upright, flipV: true },
				{ ...upright, ...moved, flipV: true }
			],
			"flipped both ways": [
				{ ...upright, flipH: true, flipV: true },
				{ ...upright, ...moved, flipH: true, flipV: true }
			],
			"rotated and flipped": [
				{ ...upright, rot: 30, flipH: true },
				{ ...upright, ...moved, rot: 75, flipV: true }
			],
			"flipped on the outgoing slide only": [
				{ ...upright, flipH: true },
				{ ...upright, ...moved }
			],
			"flipped on the incoming slide only": [upright, { ...upright, ...moved, flipV: true }]
		}

		for (const [label, [from, to]] of Object.entries(cases)) {
			it(label, () => {
				expectPoints(outlinePoints(from, to, 0), bitmapPoints(freeform(from)))
				expectPoints(outlinePoints(from, to, 1), bitmapPoints(freeform(to)))
			})
		}
	})
})

describe("warming the WebGL context at show entry", () => {
	it("makes nothing for a deck that uses no particle transition or morph", () => {
		vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {})

		const create = vi.spyOn(document, "createElement")

		expect(warmWebgl(document, [])).toBeUndefined()
		expect(warmWebgl(document, ["doors", "fallOver"])).toBeUndefined()
		expect(create).not.toHaveBeenCalled()
	})

	it("makes nothing without WebGL2", () => {
		expect(warmWebgl(document, ["vortex", "morph"])).toBeUndefined()
	})
})
