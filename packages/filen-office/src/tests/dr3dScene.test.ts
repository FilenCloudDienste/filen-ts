import { describe, expect, it } from "vitest"
import { DrawingList, ItemKind } from "../core/drawingml/displayList"
import { drawScene, readScene, transform3d, type Dr3dScene, type SceneSource } from "../core/metafile/dr3d"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { budget, cpuMs } from "./timing"

const NS =
	'xmlns:dr3d="urn:oasis:names:tc:opendocument:xmlns:dr3d:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'
const CAMERA = 'dr3d:vrp="(0 0 16885.7142857143)" dr3d:projection="perspective" dr3d:shade-mode="gouraud" dr3d:ambient-color="#666666"'
const LIGHT =
	'<dr3d:light dr3d:diffuse-color="#cccccc" dr3d:direction="(0.57735026918963 0.57735026918963 0.57735026918963)" dr3d:enabled="true" dr3d:specular="true"/>'

// Graphic styles by name: [own properties, parent].
type Styles = Record<string, [Record<string, string>, string | undefined]>

function source(document: XmlDocument, styles: Styles): SceneSource {
	const attributes = (node: number): ReadonlyMap<string, string> =>
		new Map(document.attributes(node).map(a => [a.name, a.value] as const))

	return {
		name: node => document.name(node),
		attributes,
		firstChild: node => document.firstChildElement(node),
		nextSibling: node => document.nextSiblingElement(node),
		style(name) {
			const resolved = new Map<string, string>()
			const chain: Record<string, string>[] = []

			for (let at = name, guard = 0; at !== undefined && guard < 8; guard++) {
				const style = styles[at]

				if (style === undefined) break

				chain.unshift(style[0])
				at = style[1]
			}

			for (const own of chain) for (const [key, value] of Object.entries(own)) resolved.set(key, value)

			return { resolved, own: new Map(Object.entries(name === undefined ? {} : (styles[name]?.[0] ?? {}))) }
		}
	}
}

function scene(xml: string, styles: Styles = {}): Dr3dScene | undefined {
	const document = parseXml(new TextEncoder().encode(`<dr3d:scene ${NS} ${CAMERA} draw:style-name="scene">${LIGHT}${xml}</dr3d:scene>`))

	return readScene(
		source(document, {
			scene: [{ "draw:fill-color": "#00b8ff" }, "standard"],
			standard: [{ "draw:fill-color": "#729fcf" }, undefined],
			...styles
		}),
		document.documentElement()
	)
}

function drawn(value: Dr3dScene, width = 200, height = 200): { points: Float32Array; colors: Uint32Array } {
	const list = new DrawingList()

	expect(drawScene(list, value, [1, 0, 0, 1, 0, 0], width, height)).toBe(true)
	expect(list.itemCount).toBe(1)
	expect(list.kind(0)).toBe(ItemKind.PATH)

	const paint = list.paints[0]

	if (paint?.kind !== "shaded") throw new Error("not a shaded paint")

	return paint
}

function bounds(points: Float32Array): [number, number, number, number] {
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity

	for (let k = 0; k < points.length; k += 2) {
		minX = Math.min(minX, points[k] ?? 0)
		maxX = Math.max(maxX, points[k] ?? 0)
		minY = Math.min(minY, points[k + 1] ?? 0)
		maxY = Math.max(maxY, points[k + 1] ?? 0)
	}

	return [minX, minY, maxX, maxY]
}

describe("ODF 3D scenes", () => {
	it("fits a cube's projected bounding box to the frame and hides its far faces", () => {
		const value = scene('<dr3d:cube draw:style-name="cube"/>', { cube: [{ "draw:stroke": "none" }, "standard"] })

		if (value === undefined) throw new Error("no scene")

		const { points } = drawn(value, 204, 214)
		const [minX, minY, maxX, maxY] = bounds(points)

		expect(minX).toBeCloseTo(0, 3)
		expect(minY).toBeCloseTo(0, 3)
		expect(maxX).toBeCloseTo(204, 3)
		expect(maxY).toBeCloseTo(214, 3)
		// The front face only (two triangles), seen straight on.
		expect(points.length / 6).toBe(2)
	})

	it("leaves a sphere the margin its bounding box's perspective gives it", () => {
		const value = scene('<dr3d:sphere draw:style-name="ball"/>', { ball: [{}, "standard"] })

		if (value === undefined) throw new Error("no scene")

		const [minX, , maxX] = bounds(drawn(value, 160, 160).points)
		// The box's front corners reach (D - r) where the silhouette reaches sqrt(D² - r²): about 1.16 times wider.
		const ratio = 160 / (maxX - minX)

		expect(ratio).toBeGreaterThan(1.12)
		expect(ratio).toBeLessThan(1.2)
	})

	it("gives members the scene's fill unless their own style sets one, and lights them by the scene's light", () => {
		const inherited = scene('<dr3d:cube draw:style-name="cube"/>', { cube: [{}, "standard"] })
		const own = scene('<dr3d:cube draw:style-name="red"/>', { red: [{ "draw:fill-color": "#ff0000" }, "standard"] })

		expect(inherited?.objects[0]?.material.diffuse).toBe(0x00b8ff)
		expect(own?.objects[0]?.material.diffuse).toBe(0xff0000)

		// The face's corner nearest the light is the brightest.
		const { colors } = drawn(own as Dr3dScene)
		const red = Array.from(colors, color => color >>> 24)

		expect(Math.max(...red)).toBeGreaterThan(Math.min(...red))
	})

	it("turns a profile about the y axis with the segments its style asks for", () => {
		const value = scene('<dr3d:rotate draw:style-name="cone" svg:viewBox="0 -5000 2500 10000" svg:d="m0 5000 2500-10000h-2500"/>', {
			cone: [{ "dr3d:horizontal-segments": "4" }, "standard"]
		})

		if (value === undefined) throw new Error("no scene")

		const object = value.objects[0]

		expect(object?.kind).toBe("rotate")
		expect(object?.kind === "rotate" ? object.around : 0).toBe(4)

		const { points } = drawn(value)

		expect(points.length / 6).toBeGreaterThan(0)
		expect(points.length / 6).toBeLessThanOrEqual(16)
	})

	it("reads dr3d:transform as SVG does, the matrix's columns first", () => {
		expect(
			transform3d("matrix (1 0 0 0 0.939692620786134 -0.342020143325049 0 0.342020143325049 0.939692620786134 0cm 0cm 1cm)")
		).toEqual([1, 0, 0, 0, 0, 0.939692620786134, 0.342020143325049, 0, 0, -0.342020143325049, 0.939692620786134, 1000])
		expect(transform3d("rotatey(90deg)")[2]).toBeCloseTo(1, 9)
	})

	it("draws nothing for a scene past its triangle budget", () => {
		const balls = '<dr3d:sphere draw:style-name="ball"/>'.repeat(8)
		const value = scene(balls, { ball: [{ "dr3d:horizontal-segments": "256", "dr3d:vertical-segments": "256" }, "standard"] })

		expect(drawScene(new DrawingList(), value as Dr3dScene, [1, 0, 0, 1, 0, 0], 100, 100)).toBe(false)
	})

	it("draws an equal scene at the same size from one mesh, and only then", () => {
		const xml = '<dr3d:rotate draw:style-name="cone" svg:d="m0 5000 2500-10000h-2500"/>'
		const styles: Styles = { cone: [{ "dr3d:horizontal-segments": "60" }, "standard"] }
		const first = scene(xml, styles)
		const second = scene(xml, styles)
		const red = scene(xml, { cone: [{ "dr3d:horizontal-segments": "60", "draw:fill-color": "#ff0000" }, "standard"] })

		if (first === undefined || second === undefined || red === undefined) throw new Error("no scene")

		const list = new DrawingList()

		expect(drawScene(list, first, [1, 0, 0, 1, 0, 0], 120, 80)).toBe(true)
		expect(drawScene(list, second, [1, 0, 0, 1, 50, 0], 120, 80)).toBe(true)
		expect(list.paints.length).toBe(1)
		expect(list.itemCount).toBe(2)

		const shaded = (value: Dr3dScene, width: number): { points: Float32Array; colors: Uint32Array } => {
			const other = new DrawingList()

			drawScene(other, value, [1, 0, 0, 1, 0, 0], width, 80)

			const paint = other.paints[0]

			if (paint?.kind !== "shaded") throw new Error("no mesh")

			return paint
		}
		const held = shaded(first, 120)

		// Equal content, each drawing its own arrays: a render's buffers are transferred away (detached) after it.
		expect(shaded(second, 120)).toEqual(held)
		expect(shaded(second, 120).points).not.toBe(held.points)
		// Another size or another material is another mesh.
		expect(shaded(first, 121).points).not.toEqual(held.points)
		expect(shaded(red, 120).colors).not.toEqual(held.colors)
		structuredClone(held, { transfer: [held.points.buffer as ArrayBuffer, held.colors.buffer as ArrayBuffer] })
		expect(shaded(first, 120).points.length).toBeGreaterThan(0)
	})

	it("draws one 360-triangle scene 400 times in at most 40 ms of CPU", () => {
		const value = scene('<dr3d:sphere draw:style-name="ball"/>', {
			ball: [{ "dr3d:horizontal-segments": "15", "dr3d:vertical-segments": "13" }, "standard"]
		})

		if (value === undefined) throw new Error("no scene")

		const start = cpuMs()

		for (let k = 0; k < 400; k++) drawScene(new DrawingList(), value, [1, 0, 0, 1, 0, 0], 200, 200)

		expect(cpuMs() - start).toBeLessThan(budget(40))
	})

	it("reads a dr3d:transform left open in linear time, and well-formed lists as before", () => {
		const start = cpuMs()

		expect(transform3d("scale(".repeat(200_000))).toEqual(transform3d(undefined))
		expect(transform3d("rotatex(".repeat(600))).toEqual(transform3d(undefined))
		expect(cpuMs() - start).toBeLessThan(budget(50))

		// The translation is applied inside the rotation about x.
		const parsed = transform3d("rotatex(1.5) translate(1cm 2cm 3cm)")
		const cos = Math.cos((1.5 * Math.PI) / 180)
		const sin = Math.sin((1.5 * Math.PI) / 180)

		expect(parsed[3]).toBeCloseTo(1000, 9)
		expect(parsed[7]).toBeCloseTo(2000 * cos - 3000 * sin, 9)
		expect(parsed[11]).toBeCloseTo(2000 * sin + 3000 * cos, 9)
		expect(parsed[5]).toBeCloseTo(cos, 12)
	})

	it("caps a small extruded outline as a solid, and draws a long one open in bounded time", () => {
		const extrude = (d: string, open: boolean): Dr3dScene => {
			const value = scene(`<dr3d:extrude draw:style-name="slab" svg:d="${d}"/>`, {
				slab: [open ? { "dr3d:close-front": "false", "dr3d:close-back": "false" } : {}, "standard"]
			})

			if (value === undefined) throw new Error("no scene")

			return value
		}
		// An L: concave, so the caps need more than one ear search.
		const ell = "M0 0L4000 0 4000 1000 1000 1000 1000 3000 0 3000Z"

		expect(drawn(extrude(ell, false))).not.toEqual(drawn(extrude(ell, true)))

		// A 20,000-point star: every other point reflex, the worst case for ear clipping.
		const star: string[] = []

		for (let k = 0; k < 20_000; k++) {
			const radius = k % 2 === 0 ? 5000 : 2500
			const turn = (k * 2 * Math.PI) / 20_000

			star.push(`${(Math.cos(turn) * radius).toFixed(1)} ${(Math.sin(turn) * radius).toFixed(1)}`)
		}

		const d = `M${star.join(" ")}Z`
		const capped = extrude(d, false)
		const start = cpuMs()
		const long = drawn(capped)

		expect(cpuMs() - start).toBeLessThan(budget(2000))
		expect(long).toEqual(drawn(extrude(d, true)))
	})

	it("triangulates an extruded profile's caps once, however often it is drawn", () => {
		const value = scene('<dr3d:extrude draw:style-name="slab" svg:d="M0 0L10000 0 10000 10000 0 10000Z"/>', {
			slab: [{}, "standard"]
		})

		if (value === undefined) throw new Error("no scene")

		drawn(value, 200, 200)

		// Turn the square into a dart: triangulated afresh its caps differ from the square's.
		const profile = value.objects[0]?.kind === "extrude" ? value.objects[0].profile : undefined

		if (profile === undefined) throw new Error("no profile")

		profile.points[0] = 6000
		profile.points[1] = 4000

		const dart = scene('<dr3d:extrude draw:style-name="slab" svg:d="M6000 4000L10000 0 10000 10000 0 10000Z"/>', {
			slab: [{}, "standard"]
		})

		if (dart === undefined) throw new Error("no scene")

		// Another size is another mesh: the sides follow the moved point, the caps are the square's.
		expect(drawn(value, 201, 201)).not.toEqual(drawn(dart, 201, 201))
	})

	describe("extruded outlines with holes", () => {
		const extrude = (d: string, style: Record<string, string> = {}, transform = ""): Dr3dScene => {
			const value = scene(`<dr3d:extrude draw:style-name="slab"${transform} svg:d="${d}"/>`, { slab: [style, "standard"] })

			if (value === undefined) throw new Error("no scene")

			return value
		}
		// How many triangles cover a point of a 200 x 200 frame.
		const covering = (points: Float32Array, x: number, y: number): number => {
			let count = 0

			for (let t = 0; t < points.length; t += 6) {
				const side = (i: number, j: number): number =>
					((points[t + j] ?? 0) - (points[t + i] ?? 0)) * (y - (points[t + i + 1] ?? 0)) -
					((points[t + j + 1] ?? 0) - (points[t + i + 1] ?? 0)) * (x - (points[t + i] ?? 0))
				const sides = [side(0, 2), side(2, 4), side(4, 0)]

				if (sides.every(value => value >= 0) || sides.every(value => value <= 0)) count++
			}

			return count
		}
		const SQUARE = "M-4000-4000H4000V4000H-4000Z"
		const RINGS = [`${SQUARE}M-2000-2000V2000H2000V-2000Z`, `${SQUARE}M-2000-2000H2000V2000H-2000Z`]

		it("leaves the hole open, with the walls inside it drawn, whichever way it turns", () => {
			for (const ring of RINGS) {
				const { points } = drawn(extrude(ring))

				expect(covering(points, 101, 99)).toBe(0)
				expect(covering(points, 25, 99)).toBe(1)
				expect(covering(points, 101, 25)).toBe(1)
				expect(covering(points, 175, 99)).toBe(1)
				expect(covering(points, 101, 175)).toBe(1)
				// The back of the hole's walls, seen in perspective inside its front edge.
				expect(covering(points, 51.5, 99)).toBe(1)
				expect(covering(points, 148.5, 99)).toBe(1)
				// Eight cap triangles and the four walls of the hole.
				expect(points.length / 6).toBe(16)
			}
		})

		it("lights a hole's walls from inside it without caps too", () => {
			const open = { "dr3d:close-front": "false", "dr3d:close-back": "false" }
			const wall = (d: string): number[] => {
				const value = extrude(d, { ...open, "dr3d:backface-culling": "enabled" })
				const { points } = drawn(value)

				return [covering(points, 51.5, 99), covering(points, 148.5, 99)]
			}

			for (const ring of RINGS) expect(wall(ring)).toEqual([1, 1])
		})

		it("fills an island inside a hole, and outlines beside each other", () => {
			const island = drawn(extrude(`${RINGS[0] ?? ""}M-500-500H500V500H-500Z`)).points

			expect(covering(island, 101, 99)).toBe(1)
			expect(covering(island, 70, 99)).toBe(0)
			expect(covering(island, 25, 99)).toBe(1)

			const beside = drawn(extrude("M-4000-4000H-1000V4000H-4000ZM1000-4000H4000V4000H1000Z")).points

			expect(covering(beside, 25, 99)).toBe(1)
			expect(covering(beside, 101, 99)).toBe(0)
			expect(covering(beside, 175, 99)).toBe(1)
		})

		it("cuts several holes out of the cap, and keeps it whole where a hole meets its corner", () => {
			const { points } = drawn(
				extrude(`${SQUARE}M-3000-3000H-1000V-1000H-3000ZM1000-3000H3000V-1000H1000ZM-1000 1000H1000V3000H-1000Z`, {
					"dr3d:depth": "0.001cm"
				})
			)
			const at = (x: number, y: number): number => covering(points, 100 + x / 40, 100 - y / 40)

			for (const [x, y] of [
				[-2010, -1990],
				[2010, -1990],
				[10, 1990]
			] as const)
				expect(at(x, y)).toBe(0)

			for (const [x, y] of [
				[10, -1990],
				[-3490, -1990],
				[3490, -1990],
				[-2010, 1990],
				[2010, 1990],
				[10, 30],
				[10, 3490],
				[10, -3490]
			] as const)
				expect(at(x, y)).toBe(1)

			// Cut into a polygon that meets itself there, which has no ears left to clip: filled.
			const met = drawn(extrude(`${SQUARE}M4000 4000L2500 3500 3500 2500Z`)).points

			for (const [x, y] of [
				[101, 99],
				[10, 15],
				[190, 15],
				[10, 185],
				[190, 185]
			] as const)
				expect(covering(met, x, y)).toBe(1)
		})

		it("draws an outline that repeats its first point like the plain one", () => {
			const plain = drawn(extrude("M-4000-4000L4000-4000 4000 4000 -4000 4000Z")).points
			const repeated = drawn(extrude("M-4000-4000L4000-4000 4000 4000 -4000 4000 -4000-4000Z")).points

			expect(repeated.length).toBe(plain.length)

			for (const [x, y] of [
				[25, 90],
				[90, 25],
				[175, 90],
				[90, 175]
			] as const)
				expect(covering(repeated, x, y)).toBe(1)
		})

		it("leaves a hole open where the outlines' last curves end on their start points", () => {
			const circle = (r: number, c: number): string =>
				`M${r} 0C${r} ${c} ${c} ${r} 0 ${r}C${-c} ${r} ${-r} ${c} ${-r} 0C${-r} ${-c} ${-c} ${-r} 0 ${-r}C${c} ${-r} ${r} ${-c} ${r} 0Z`
			const { points } = drawn(extrude(circle(4000, 2209) + circle(2000, 1105)))

			expect(covering(points, 101, 99)).toBe(0)

			for (const [x, y] of [
				[25, 99],
				[175, 99],
				[101, 25],
				[101, 175],
				[48, 46],
				[153, 154]
			] as const)
				expect(covering(points, x, y)).toBe(1)
		})

		it("fills the holes of a cap that has too many points to cut them out", () => {
			const hole = (x: number, y: number): string =>
				`M${Array.from({ length: 33 }, (_, k) => `${(x + Math.cos((k * 2 * Math.PI) / 33) * 150).toFixed(1)} ${(y + Math.sin((k * 2 * Math.PI) / 33) * 150).toFixed(1)}`).join("L")}Z`
			const plate = extrude(
				SQUARE + Array.from({ length: 256 }, (_, k) => hole(-3375 + (k % 16) * 450, -3375 + Math.floor(k / 16) * 450)).join("")
			)
			const start = cpuMs()
			const { points } = drawn(plate)

			expect(cpuMs() - start).toBeLessThan(budget(2000))
			expect(covering(points, 101, 99)).toBe(1)
			expect(covering(points, 15, 99)).toBe(1)
			expect(covering(points, 101, 185)).toBe(1)
		})

		it("draws many outlines and a hole over the step bound in bounded time", () => {
			const circle = (radius: number, count: number): string =>
				`M${Array.from({ length: count }, (_, k) => `${(Math.cos((k * 2 * Math.PI) / count) * radius).toFixed(1)} ${(Math.sin((k * 2 * Math.PI) / count) * radius).toFixed(1)}`).join("L")}Z`
			const d = circle(5000, 9000) + circle(4900, 9000)
			const ring = extrude(d)
			const start = cpuMs()
			const { points } = drawn(ring)

			expect(cpuMs() - start).toBeLessThan(budget(2000))
			expect(points).toEqual(drawn(extrude(d, { "dr3d:close-front": "false", "dr3d:close-back": "false" })).points)
		})
	})

	it("reads nothing from a scene without members", () => {
		expect(scene("")).toBeUndefined()
	})
})
