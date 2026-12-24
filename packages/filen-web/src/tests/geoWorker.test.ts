import { beforeEach, describe, expect, it, vi } from "vitest"
import type { GeoWorkerApi } from "@/features/preview/workers/geo.worker"

// The geo worker from a file's bytes to what it draws: the canvas, its 2D context and the frame clock are stand-ins.

const h = vi.hoisted((): { api: unknown } => ({ api: null }))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		h.api = api
	},
	transfer: <T>(value: T) => value
}))

const WIDTH = 1000

beforeEach(() => {
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0))
})

await import("@/features/preview/workers/geo.worker")

const api = h.api as GeoWorkerApi
const COLORS = { track: "", waypoint: "", start: "", end: "", highlight: "", text: "", halo: "" }

// The canvas x of every point of the drawn line.
async function drawnX(text: string, format: "gpx" | "kml" | "geojson"): Promise<number[]> {
	const xs: number[] = []
	let done = false
	const context = new Proxy(
		{},
		{
			get: (_, name) => (x: number) => {
				if (!done && (name === "moveTo" || name === "lineTo")) xs.push(x)
				// The line is stroked twice; the first is enough.
				if (name === "stroke") done = true
			},
			set: () => true
		}
	)
	const port = { postMessage: () => undefined, close: () => undefined, onmessage: null as ((event: { data: unknown }) => void) | null }

	api.attach(port as unknown as MessagePort)
	await api.load(new TextEncoder().encode(text), format, COLORS)
	port.onmessage?.({
		data: { type: "canvas", canvas: { getContext: () => context }, width: WIDTH, height: 600, pixelRatio: 1, hidden: false }
	})
	api.fit()
	await vi.waitFor(() => {
		expect(done).toBe(true)
	})

	return xs
}

describe("the geo worker", () => {
	it("draws a track across 180° longitude as one line, fitted to its own width", async () => {
		const points = [178, 179, 179.9, -179.9, -179, -178].map(lon => `<trkpt lat="-17" lon="${String(lon)}"/>`)
		const xs = await drawnX(`<gpx><trk><trkseg>${points.join("")}</trkseg></trk></gpx>`, "gpx")

		expect(xs).toEqual(xs.toSorted((a, b) => a - b))
		expect(xs[0]).toBeCloseTo(WIDTH * 0.08)
		expect(xs[1]).toBeCloseTo(WIDTH * 0.08 + (WIDTH * 0.84) / 4)
		expect(xs.at(-1)).toBeCloseTo(WIDTH * 0.92)
	})
})

describe("the geo worker with KML", () => {
	it("draws a ring around the whole map as a box", async () => {
		const ring = "-180,-85 180,-85 180,85 -180,85 -180,-85"
		const xs = await drawnX(
			`<kml><Polygon><outerBoundaryIs><LinearRing><coordinates>${ring}</coordinates></LinearRing></outerBoundaryIs></Polygon></kml>`,
			"kml"
		)

		expect(xs.map(x => Math.round(x))).toEqual([80, 920, 920, 80, 80])
	})

	it("draws a line across 180° as one line", async () => {
		const xs = await drawnX("<kml><LineString><coordinates>178,-17 179,-17 -179,-17</coordinates></LineString></kml>", "kml")

		expect(xs.map(x => Math.round(x))).toEqual([80, 360, 920])
	})
})

describe("the geo worker with GeoJSON", () => {
	it("draws a shape wider than half the world as wide as it is", async () => {
		const ring = [
			[-170, 0],
			[170, 0],
			[170, 10],
			[-170, 0]
		]
		const xs = await drawnX(JSON.stringify({ type: "Polygon", coordinates: [ring] }), "geojson")

		expect(xs[0]).toBeCloseTo(WIDTH * 0.08)
		expect(xs[1]).toBeCloseTo(WIDTH * 0.92)
	})
})
