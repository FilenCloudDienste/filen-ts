import { describe, expect, it } from "vitest"
import { GeoStatsSink, elevationProfile, haversine, pointAtDistance } from "@/features/preview/lib/geo/stats.logic"
import { buildLod, chunkBoxes, lodLevel, traceTrack, typicalStep, type LodLevel } from "@/features/preview/lib/geo/lod.logic"
import { fitView, layoutPlot, projection, scaleBar, toCanvas, zoomView, type PlotLayout } from "@/features/preview/lib/geo/project.logic"
import { loadSource } from "@/features/preview/lib/geo/load"
import type { GeoSource } from "@/features/preview/lib/geo/extract.logic"
import { distanceParts, duration, nearestSample } from "@/features/preview/components/geoViewer.logic"

describe("geo stats", () => {
	it("sums distance, climbs past the hysteresis only, and moving time above walking speed", () => {
		const sink = new GeoStatsSink()

		sink.segment()
		// 2 m of jitter is not climbing; 10 m is.
		sink.point(8, 47, 500, 0)
		sink.point(8, 47.0001, 502, 10_000)
		sink.point(8, 47.0002, 500, 20_000)
		sink.point(8, 47.0003, 510, 30_000)
		// Standing still for a minute.
		sink.point(8, 47.0003, 510, 90_000)

		const stats = sink.stats()

		expect(stats.gain).toBe(10)
		expect(stats.loss).toBe(0)
		expect(stats.distance).toBeCloseTo(haversine(8, 47, 8, 47.0003), 3)
		expect(stats.duration).toBe(90_000)
		expect(stats.moving).toBe(30_000)
		expect(stats.bounds).toEqual({ minLon: 8, minLat: 47, maxLon: 8, maxLat: 47.0003 })
	})

	it("gives no times without timestamps", () => {
		const sink = new GeoStatsSink()

		sink.point(0, 0, Number.NaN, Number.NaN)

		expect(sink.stats()).toMatchObject({ duration: null, moving: null, maxSpeed: null, minElevation: null })
	})

	it("finds the point nearest a distance by binary search", () => {
		const cumulative = Float64Array.of(0, 10, 30, 60)

		expect(pointAtDistance(cumulative, 0)).toBe(0)
		expect(pointAtDistance(cumulative, 14)).toBe(1)
		expect(pointAtDistance(cumulative, 25)).toBe(2)
		expect(pointAtDistance(cumulative, 1000)).toBe(3)
		expect(pointAtDistance(new Float64Array(0), 5)).toBe(-1)
		expect(nearestSample(cumulative, 46)).toBe(3)
	})

	it("samples the elevation profile evenly along the track", () => {
		const points = {
			lon: new Float64Array(5),
			lat: new Float64Array(5),
			ele: Float64Array.of(1, 2, Number.NaN, 4, 5),
			time: new Float64Array(5),
			segments: Uint32Array.of(0, 5)
		}
		const profile = elevationProfile(points, Float64Array.of(0, 1, 2, 3, 4), 5)

		expect([...profile.elevation]).toEqual([1, 2, 4, 5])
	})
})

describe("geo LOD", () => {
	it("keeps every bucket's first, last and extreme points, within each line, ascending", () => {
		const count = 40
		const x = Float64Array.from({ length: count }, (_, i) => i)
		const y = Float64Array.from({ length: count }, (_, i) => (i === 7 ? 100 : i === 9 ? -100 : 0))
		const [level1] = buildLod(x, y, Uint32Array.of(0, 20, 40))

		expect(level1?.segments[0]).toBe(0)
		expect([...(level1?.indices.subarray(0, 6) ?? [])]).toEqual([0, 3, 4, 7, 8, 9])
		// Indices of the second line start at its first point.
		expect(level1?.indices[level1.segments[1] ?? 0]).toBe(20)

		for (let k = 1; k < (level1?.indices.length ?? 0); k++) expect(level1?.indices[k] ?? 0).toBeGreaterThan(level1?.indices[k - 1] ?? 0)
	})

	it("draws coarser levels the closer points sit on screen", () => {
		expect(lodLevel(10)).toBe(0)
		expect(lodLevel(0.5)).toBe(1)
		expect(lodLevel(0.001)).toBe(4)
	})
})

describe("the track's culling", () => {
	const WIDTH = 1600
	const HEIGHT = 900

	// The canvas x ranges drawn between points, each within the canvas, for a level track centred at `x`.
	function drawn(
		xs: Float64Array,
		segments: Uint32Array,
		lod: LodLevel | null,
		x: number,
		scale: number
	): { ranges: [number, number][]; calls: number } {
		const ys = new Float64Array(xs.length)
		const ranges: [number, number][] = []
		let from = 0
		let calls = 0

		traceTrack(
			{
				moveTo: px => {
					from = px
					calls++
				},
				lineTo: px => {
					const start = Math.max(0, Math.min(from, px))
					const end = Math.min(WIDTH, Math.max(from, px))

					if (end > start) ranges.push([start, end])
					from = px
					calls++
				}
			},
			{ x: xs, y: ys, segments, chunks: chunkBoxes(xs, ys) },
			lod,
			{ x, y: 0, scale },
			WIDTH,
			HEIGHT
		)

		return { ranges, calls }
	}

	it("draws the step between any two points across a view inside it", () => {
		const xs = Float64Array.from({ length: 600 }, (_, i) => i * 1000)
		const segments = Uint32Array.of(0, xs.length)

		for (let i = 0; i + 1 < xs.length; i++) {
			// Ten canvases long on screen: both its points are out of view.
			expect(drawn(xs, segments, null, (i + 0.5) * 1000, (WIDTH * 10) / 1000).ranges, `step ${String(i)}`).toEqual([[0, WIDTH]])
		}
	})

	it("draws the step to the next chunk when only one of its ends is in view", () => {
		const xs = Float64Array.from({ length: 600 }, (_, i) => i * 1000)
		const segments = Uint32Array.of(0, xs.length)
		const scale = (WIDTH * 2) / 1000

		for (const at of [255, 256]) {
			expect(drawn(xs, segments, null, at * 1000, scale).ranges).toEqual([
				[0, WIDTH / 2],
				[WIDTH / 2, WIDTH]
			])
		}
	})

	it.each([250, 253, 254, 255, 256, 257, 511, 512])("draws a long gap in a dense track, at every level, after point %i", gap => {
		const xs = Float64Array.from({ length: 1000 }, (_, i) => i + (i > gap ? 100_000 : 0))
		// A line of two points first, so the levels' buckets do not start where the chunks do.
		const segments = Uint32Array.of(0, 2, xs.length)

		for (const lod of [null, ...buildLod(xs, new Float64Array(xs.length), segments)]) {
			expect(drawn(xs, segments, lod, gap + 50_000, WIDTH / 50_000).ranges).toEqual([[0, WIDTH]])
		}
	})

	it("joins no two lines, and skips what is off screen", () => {
		const xs = Float64Array.from({ length: 10_240 }, (_, i) => i * 1000)
		const scale = (WIDTH * 10) / 1000

		expect(drawn(xs, Uint32Array.of(0, 256, xs.length), null, 255_500, scale).ranges).toEqual([])
		// The one chunk in view and a point either side.
		expect(drawn(xs, Uint32Array.of(0, xs.length), null, 2_700_500, scale).calls).toBeLessThanOrEqual(256 + 2)
	})
})

describe("geo projection", () => {
	it("fits the bounds, zooms toward the pointer and picks round scale bars", () => {
		const bounds = { minLon: 8, minLat: 47, maxLon: 8.1, maxLat: 47.1 }
		const p = projection(bounds)
		const view = fitView(p, bounds, 1000, 1000)
		const zoomed = zoomView(view, view, 2, 1000, 1000, 100, 100)
		const before = toCanvas(view, 1000, 1000, (100 - 500) / view.scale + view.x, (100 - 500) / view.scale + view.y)
		const after = toCanvas(zoomed, 1000, 1000, (100 - 500) / view.scale + view.x, (100 - 500) / view.scale + view.y)

		expect(zoomed.scale).toBeCloseTo(view.scale * 2)
		expect(after.x).toBeCloseTo(before.x)
		expect(scaleBar(0.01, 100)).toEqual({ metres: 10_000, pixels: 100 })
		expect(scaleBar(1, 96).metres).toBe(50)
	})

	it("formats distances and durations", () => {
		expect(distanceParts(42_312).unit).toBe("km")
		expect(distanceParts(812)).toEqual({ unit: "m", value: "812" })
		expect(duration(7_864_000)).toBe("2:11:04")
		expect(duration(64_000)).toBe("1:04")
	})
})

describe("typicalStep", () => {
	it("takes a common step within lines, so far-apart clusters do not draw every point", () => {
		// Two dense clusters (steps of 1) joined by one long jump, and a second line starting far away.
		const x = Float64Array.from([0, 1, 2, 3, 1000, 1001, 1002, 5000, 5001])
		const y = new Float64Array(x.length)

		expect(typicalStep(x, y, Uint32Array.from([0, 7, 9]))).toBe(1)
		// Zoomed out to 0.01: the mean step (about 143) would pick every point; the common one picks a coarse level.
		expect(lodLevel(143 * 0.01)).toBe(0)
		expect(lodLevel(typicalStep(x, y, Uint32Array.from([0, 7, 9])) * 0.01)).toBe(3)
		expect(typicalStep(Float64Array.from([0]), Float64Array.from([0]), Uint32Array.from([0, 1]))).toBe(0)
	})

	it.each([
		[55, 45],
		[9700, 300]
	])("keeps the moving step of a track that repeats %i of its points and moves %i times", (parked, moves) => {
		const x = Float64Array.from({ length: parked + moves }, (_, i) => Math.max(0, i - parked + 1) * 10)
		const y = new Float64Array(x.length)
		const step = typicalStep(x, y, Uint32Array.of(0, x.length))

		expect(step).toBe(10)
		// Steps 10 px long on screen draw every point.
		expect(lodLevel(step)).toBe(0)
	})

	it("samples the moving steps, whatever their pattern among repeated points", () => {
		// Every position logged twice, over enough points for an even stride to land on the repeats only.
		const x = Float64Array.from({ length: 16_384 }, (_, i) => Math.floor(i / 2) * 10)

		expect(typicalStep(x, new Float64Array(x.length), Uint32Array.of(0, x.length))).toBe(10)
	})

	it("is 0 only for a track that never moves", () => {
		expect(typicalStep(new Float64Array(50), new Float64Array(50), Uint32Array.of(0, 50))).toBe(0)
	})
})

describe("the plot across 180° longitude", () => {
	function place(
		lines: readonly (readonly number[])[],
		waypoints: readonly number[] = [],
		wraps = true,
		// The first `rings` of the lines are.
		rings = 0
	): { layout: PlotLayout; lon: number[]; waypoints: number[] } {
		const source: GeoSource = {
			format: "gpx",
			references: 0,
			count: () => ({ points: lines.flat().length, waypoints: waypoints.length, segments: lines.length }),
			emit: (points, places) => {
				for (const [index, line] of lines.entries()) {
					points.segment(index < rings)

					for (const lon of line) points.point(lon, -17, Number.NaN, Number.NaN)
				}

				for (const lon of waypoints) places?.waypoint({ lon, lat: -17 })
			}
		}
		const loaded = loadSource(source)

		if (loaded.points === null || loaded.stats.bounds === null) throw new Error("nothing to plot")

		const lon = new Float64Array(loaded.points.lon.length)
		const layout = layoutPlot(loaded.points, loaded.waypointBounds, loaded.stats.bounds, wraps, lon)

		return {
			layout,
			lon: [...lon],
			waypoints: loaded.waypoints.map(waypoint => waypoint.lon + (waypoint.lon < 0 ? layout.west : layout.east))
		}
	}

	const span = ({ layout }: { layout: PlotLayout }): [number, number] => [layout.bounds.minLon, layout.bounds.maxLon]

	it("leaves a track that does not cross where it is", () => {
		const placed = place([[8, 8.1, 8.2], [-3]], [7, -4])

		expect(placed.lon).toEqual([8, 8.1, 8.2, -3])
		expect(placed.waypoints).toEqual([7, -4])
		expect(span(placed)).toEqual([-4, 8.2])
	})

	it("continues a line past 180° in either direction", () => {
		expect(place([[178, 179, -179, -178]]).lon).toEqual([178, 179, 181, 182])
		expect(span(place([[178, 179, -179, -178]]))).toEqual([178, 182])
		expect(place([[-178, -179, 179, 178]]).lon).toEqual([-178, -179, -181, -182])
	})

	it("joins the lines of a track split at 180°, and puts its waypoints on the near side", () => {
		const placed = place(
			[
				[178, 179],
				[-179, -178]
			],
			[-179.5, 178.5]
		)

		expect(placed.lon).toEqual([178, 179, 181, 182])
		expect(placed.waypoints).toEqual([180.5, 178.5])
		expect(span(placed)).toEqual([178, 182])
		// A track wholly past -180° pulls them over too.
		expect(place([[-178, 179]], [179.5]).waypoints).toEqual([-180.5])
	})

	it("joins places on both sides of 180° without a track", () => {
		expect(place([], [179, -179]).waypoints).toEqual([179, 181])
		expect(span(place([], [179, -179]))).toEqual([179, 181])
	})

	it("moves whole lines only when that makes the plot narrower", () => {
		// Around the world in thirds: following the short way round from line to line would add a turn.
		expect(place([[0], [120], [-120], [-1]]).lon).toEqual([0, 120, -120, -1])
	})

	it("keeps places around the world where they are for a slightly narrower plot", () => {
		const world = [179.4, -175.2, 139.7, 23.7, -74, -77, 3, -157.9, 13.4, 2.35, -9.1, 77.2]
		const kept = place([], world)

		expect(kept.layout).toMatchObject({ west: 0, east: 0 })
		expect(kept.waypoints).toEqual(world)
		expect(span(kept)).toEqual([-175.2, 179.4])
		// Lines that do not cross stay with them, whether the narrower plot moves the places or the lines.
		expect(place([[2, 3, 4]], world).lon).toEqual([2, 3, 4])
		expect(
			place([
				[100, 179],
				[-179, -70],
				[2, 100]
			]).lon
		).toEqual([100, 179, -179, -70, 2, 100])
		// Places around the Pacific are clearly narrower across 180°.
		expect(span(place([], [115, 140, 174, -157, -122, -71]))).toEqual([115, 289])
	})

	it("continues a line across 180° whatever width that leaves", () => {
		const crossing = place([[179, 180, -180]], [-170, -74, -9, 2, 140])

		expect(crossing.lon).toEqual([179, 180, 180])
		// Every place moved a turn on would be 321° wide, hardly less than where they are.
		expect(crossing.waypoints).toEqual([-170, -74, -9, 2, 140])
		expect(span(crossing)).toEqual([-170, 180])
	})

	it("keeps places around the world where they are beside a line across 180°", () => {
		const world = [-0.1, 2.35, 13.4, -9.1, -74, -118, 139.7, 151, 174.8]
		const flight = place([[174.8, -118.4]], world)

		expect(flight.lon).toEqual([174.8, 241.6])
		expect(flight.waypoints).toEqual(world)
		expect(span(flight)).toEqual([-118, 241.6])
	})

	it.each([
		["a little", [-0.1, 2.35, 13.4, -9.1, -74, -118, 139.7, 151, 174.8], [-118, 286.2]],
		["nothing", [-9, 2, 13, 77, 100, 139.7, -73.8], [-73.8, 286.2]]
	])("never moves every place a full turn to gain %s in width", (_gain, places, width) => {
		const flight = place([[139.7, -73.8]], places)

		expect(flight.lon).toEqual([139.7, 286.2])
		expect(flight.waypoints).toEqual(places)
		expect(span(flight)).toEqual(width)
	})

	it("keeps a ring's own width, whatever edges it has", () => {
		const world = [-180, 180, 180, -180, -180]
		// A polar shape closed along the map's edge, starting in the middle.
		const polar = [-60, 60, 170, 180, 180, -180, -180, -170, -60]

		expect(place([world], [], true, 1).lon).toEqual(world)
		expect(place([world, [8, 9, 9, 8]], [], true, 2).lon).toEqual([...world, 8, 9, 9, 8])

		const beside = place([polar, [-170, -60, -60, -170], [0, 170, 0]], [], true, 3)

		expect(beside.lon).toEqual([...polar, -170, -60, -60, -170, 0, 170, 0])
		expect(span(beside)).toEqual([-180, 180])
	})

	it("keeps a line drawn along the map's border from one side to the other", () => {
		const frame = [-180, 180, 180, -180, -180]
		const polar = [-60, 60, 170, 180, 180, -180, -180, -170, -60]

		expect(place([frame]).lon).toEqual(frame)
		expect(place([polar]).lon).toEqual(polar)
		expect(place([[-180, 180]]).lon).toEqual([-180, 180])
		// A track with a point on either side of 180° crosses it.
		expect(place([[179, 180, -180, -179]]).lon).toEqual([179, 180, 180, 181])
		expect(place([[180, -180, -179]]).lon).toEqual([180, 180, 181])
		expect(
			place([
				[179, 180],
				[-180, -179]
			]).lon
		).toEqual([179, 180, 180, 181])
	})

	it("moves whole rings next to each other and to a track across 180°", () => {
		expect(
			place(
				[
					[178, 179, 178],
					[-179, -178, -179],
					[177, -177]
				],
				[],
				true,
				2
			).lon
		).toEqual([178, 179, 178, 181, 182, 181, 177, 183])
	})

	it("keeps a ground track of many turns, and a format whose edges are flat, on one world", () => {
		const orbits = Array.from({ length: 24 }, (_, i) => ((i * 90 + 180) % 360) - 180)

		expect(place([orbits]).lon).toEqual(orbits)
		expect(span(place([[-170, 170, -170]], [], false))).toEqual([-170, 170])
		expect(place([[-170, 170, -170]], [], false).lon).toEqual([-170, 170, -170])
	})
})
