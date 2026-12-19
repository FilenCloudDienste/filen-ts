import { motion } from "./build"
import type { EffectPreset, PresetGroup } from "./types"

// Motion path presets (presetClass "path"): lines, arcs, turns, shapes and loops as ECMA-376 §19.5.4 paths, our own
// geometry. Coordinates are fractions of the slide, relative to the shape's place (the path starts at 0 0), so a
// closed shape brings the shape back where it began; heights are scaled by the slide's aspect so circles stay round.

const SIZE = 0.25

function n(value: number): string {
	const rounded = Math.round(value * 10000) / 10000

	return Object.is(rounded, -0) ? "0" : String(rounded)
}

function pt(x: number, y: number): string {
	return `${n(x)} ${n(y)}`
}

function line(dx: number, dy: number) {
	return (aspect: number): string => `M 0 0 L ${pt(dx, dy * aspect)} E`
}

// A curve from 0 0 to (dx, dy) bowing by (bx, by) at both control points.
function arc(dx: number, dy: number, bx: number, by: number) {
	return (aspect: number): string => `M 0 0 C ${pt(bx, by * aspect)} ${pt(dx + bx, (dy + by) * aspect)} ${pt(dx, dy * aspect)} E`
}

// Straight on, a quarter turn, straight on again.
function turn(first: readonly [number, number], second: readonly [number, number]) {
	return (aspect: number): string => {
		const half = SIZE / 2
		const [ax, ay] = first
		const [bx, by] = second
		const corner: [number, number] = [ax * half, ay * half]
		const end: [number, number] = [corner[0] + bx * half, corner[1] + by * half]
		const k = 0.55 * (half / 2)
		const c1: [number, number] = [corner[0] - (ax * half) / 2 + ax * k, corner[1] - (ay * half) / 2 + ay * k]
		const c2: [number, number] = [corner[0] + (bx * half) / 2 - bx * k, corner[1] + (by * half) / 2 - by * k]
		const into: [number, number] = [corner[0] - (ax * half) / 2, corner[1] - (ay * half) / 2]
		const outOf: [number, number] = [corner[0] + (bx * half) / 2, corner[1] + (by * half) / 2]
		const y = (value: number): number => value * aspect

		return `M 0 0 L ${pt(into[0], y(into[1]))} C ${pt(c1[0], y(c1[1]))} ${pt(c2[0], y(c2[1]))} ${pt(outOf[0], y(outOf[1]))} L ${pt(end[0], y(end[1]))} E`
	}
}

// A closed polygon of `points` (unit coordinates, the first at the start), scaled to the preset size.
function polygon(points: readonly (readonly [number, number])[]) {
	return (aspect: number): string => {
		const [x0, y0] = points[0] ?? [0, 0]
		const at = ([x, y]: readonly [number, number]): string => pt((x - x0) * SIZE, (y - y0) * SIZE * aspect)

		return `M 0 0 ${points
			.slice(1)
			.map(p => `L ${at(p)}`)
			.join(" ")} Z E`
	}
}

// Points on a circle from the top, clockwise; `inner` alternates a second radius (stars).
function ring(count: number, inner?: number): [number, number][] {
	const out: [number, number][] = []
	const steps = inner === undefined ? count : count * 2

	for (let i = 0; i < steps; i++) {
		const r = inner !== undefined && i % 2 === 1 ? inner : 0.5
		const a = -Math.PI / 2 + (i * 2 * Math.PI) / steps

		out.push([r * Math.cos(a), r * Math.sin(a)])
	}

	return out
}

// An ellipse through the start (its top), clockwise, as four cubic Béziers.
function ellipse(rx: number, ry: number) {
	return (aspect: number): string => {
		const k = 0.5523
		const h = ry * aspect
		const y = (value: number): number => value * h

		return (
			`M 0 0 C ${pt(rx * k, 0)} ${pt(rx, y(1 - k))} ${pt(rx, y(1))} ` +
			`C ${pt(rx, y(1 + k))} ${pt(rx * k, y(2))} ${pt(0, y(2))} ` +
			`C ${pt(-rx * k, y(2))} ${pt(-rx, y(1 + k))} ${pt(-rx, y(1))} ` +
			`C ${pt(-rx, y(1 - k))} ${pt(-rx * k, 0)} 0 0 Z E`
		)
	}
}

function heart(aspect: number): string {
	const y = (value: number): number => value * SIZE * aspect
	const x = (value: number): number => value * SIZE

	return (
		`M 0 0 C ${pt(x(0.1), y(-0.35))} ${pt(x(0.55), y(-0.25))} ${pt(x(0.5), y(0.1))} ` +
		`C ${pt(x(0.45), y(0.4))} ${pt(x(0.1), y(0.55))} ${pt(0, y(0.75))} ` +
		`C ${pt(x(-0.1), y(0.55))} ${pt(x(-0.45), y(0.4))} ${pt(x(-0.5), y(0.1))} ` +
		`C ${pt(x(-0.55), y(-0.25))} ${pt(x(-0.1), y(-0.35))} 0 0 Z E`
	)
}

function loop(aspect: number): string {
	const y = (value: number): number => value * aspect

	return `M 0 0 C ${pt(0.15, 0)} ${pt(0.2, y(-0.12))} ${pt(0.12, y(-0.12))} C ${pt(0.04, y(-0.12))} ${pt(0.06, 0)} ${pt(0.25, 0)} E`
}

// Down through two loops and back up through them on the other side.
function figureEight(aspect: number): string {
	const y = (value: number): number => value * aspect
	const r = 0.06

	return (
		`M 0 0 C ${pt(r, 0)} ${pt(r, y(0.1))} ${pt(0, y(0.1))} C ${pt(-r, y(0.1))} ${pt(-r, y(0.2))} ${pt(0, y(0.2))} ` +
		`C ${pt(r, y(0.2))} ${pt(r, y(0.1))} ${pt(0, y(0.1))} C ${pt(-r, y(0.1))} ${pt(-r, 0)} 0 0 Z E`
	)
}

type Point = readonly [number, number]

// A path through `points` (unit coordinates, scaled to the preset size, the first at the start), closed or open.
function through(points: readonly Point[], closed: boolean) {
	return (aspect: number): string => {
		const [x0, y0] = points[0] ?? [0, 0]
		const at = ([x, y]: Point): string => pt((x - x0) * SIZE, (y - y0) * SIZE * aspect)

		return `M 0 0 ${points
			.slice(1)
			.map(p => `L ${at(p)}`)
			.join(" ")}${closed ? " Z" : ""} E`
	}
}

// A parametric curve sampled at `steps` chords over t in [0, 1] (unit coordinates).
function traced(curve: (t: number) => Point, closed: boolean, steps = 48) {
	return through(
		Array.from({ length: closed ? steps : steps + 1 }, (_, i) => curve(i / steps)),
		closed
	)
}

// A closed curve r(θ) around the centre, from the top, clockwise.
function polar(radius: (theta: number) => number, steps = 64) {
	return traced(
		t => {
			const theta = -Math.PI / 2 + t * 2 * Math.PI
			const r = radius(theta)

			return [r * Math.cos(theta), r * Math.sin(theta)]
		},
		true,
		steps
	)
}

// Cubic Béziers through unit coordinates: each segment its two controls and its end.
function curves(segments: readonly (readonly [Point, Point, Point])[], closed: boolean) {
	return (aspect: number): string => {
		const at = ([x, y]: Point): string => pt(x * SIZE, y * SIZE * aspect)

		return `M 0 0 ${segments.map(([a, b, c]) => `C ${at(a)} ${at(b)} ${at(c)}`).join(" ")}${closed ? " Z" : ""} E`
	}
}

// A square whose sides bow out (positive) or in (negative) by `bow`, from its top-left corner.
function bowedSquare(bow: number) {
	return curves(
		[
			[
				[0.33, -bow],
				[0.67, -bow],
				[1, 0]
			],
			[
				[1 + bow, 0.33],
				[1 + bow, 0.67],
				[1, 1]
			],
			[
				[0.67, 1 + bow],
				[0.33, 1 + bow],
				[0, 1]
			],
			[
				[-bow, 0.67],
				[-bow, 0.33],
				[0, 0]
			]
		],
		true
	)
}

function teardrop(aspect: number): string {
	return curves(
		[
			[
				[0.15, 0.3],
				[0.45, 0.5],
				[0.4, 0.8]
			],
			[
				[0.35, 1.1],
				[-0.35, 1.1],
				[-0.4, 0.8]
			],
			[
				[-0.45, 0.5],
				[-0.15, 0.3],
				[0, 0]
			]
		],
		true
	)(aspect)
}

function crescent(aspect: number): string {
	return curves(
		[
			[
				[0.7, 0],
				[0.7, 1],
				[0, 1]
			],
			[
				[0.3, 0.8],
				[0.3, 0.2],
				[0, 0]
			]
		],
		true
	)(aspect)
}

const PLUS: readonly Point[] = [
	[-0.15, -0.5],
	[0.15, -0.5],
	[0.15, -0.15],
	[0.5, -0.15],
	[0.5, 0.15],
	[0.15, 0.15],
	[0.15, 0.5],
	[-0.15, 0.5],
	[-0.15, 0.15],
	[-0.5, 0.15],
	[-0.5, -0.15],
	[-0.15, -0.15]
]

// Teeth around a circle, each rising to the rim and dropping back on the same radius.
function buzzSaw(teeth: number): Point[] {
	const out: Point[] = []

	for (let i = 0; i < teeth; i++) {
		const a = -Math.PI / 2 + (i * 2 * Math.PI) / teeth
		const b = -Math.PI / 2 + ((i + 1) * 2 * Math.PI) / teeth

		out.push([0.35 * Math.cos(a), 0.35 * Math.sin(a)], [0.5 * Math.cos(b), 0.5 * Math.sin(b)])
	}

	return out
}

function spiral(side: 1 | -1) {
	return traced(t => {
		const theta = t * 4 * Math.PI
		const r = 0.5 * (1 - t * 0.85)

		return [side * r * Math.sin(theta), -r * Math.cos(theta)]
	}, false)
}

function bounce(side: 1 | -1) {
	return traced(t => [side * t * 1.4, 0.4 * t - 0.4 * Math.abs(Math.sin(3 * Math.PI * t)) * (1 - t * 0.6)], false)
}

function curvy(side: 1 | -1) {
	return traced(t => [side * t, -0.3 * Math.sin(2 * Math.PI * t) + 0.2 * Math.sin(4 * Math.PI * t)], false)
}

interface PathSpec {
	readonly id: number
	readonly name: string
	readonly group: PresetGroup
	readonly path: (aspect: number) => string
	readonly durationMs?: number
}

const PATHS: readonly PathSpec[] = [
	{ id: 63, name: "Right", group: "lines", path: line(SIZE, 0) },
	{ id: 35, name: "Left", group: "lines", path: line(-SIZE, 0) },
	{ id: 42, name: "Down", group: "lines", path: line(0, SIZE) },
	{ id: 64, name: "Up", group: "lines", path: line(0, -SIZE) },
	{ id: 49, name: "DiagonalDownRight", group: "lines", path: line(SIZE * 0.8, SIZE * 0.8) },
	{ id: 56, name: "DiagonalUpRight", group: "lines", path: line(SIZE * 0.8, -SIZE * 0.8) },
	{ id: 37, name: "ArcDown", group: "arcs", path: arc(SIZE, 0, 0, SIZE / 2) },
	{ id: 44, name: "ArcUp", group: "arcs", path: arc(SIZE, 0, 0, -SIZE / 2) },
	{ id: 51, name: "ArcLeft", group: "arcs", path: arc(0, SIZE, -SIZE / 2, 0) },
	{ id: 58, name: "ArcRight", group: "arcs", path: arc(0, SIZE, SIZE / 2, 0) },
	{ id: 36, name: "TurnDownRight", group: "turns", path: turn([0, 1], [1, 0]) },
	{ id: 43, name: "TurnUp", group: "turns", path: turn([1, 0], [0, -1]) },
	{ id: 50, name: "TurnDown", group: "turns", path: turn([1, 0], [0, 1]) },
	{ id: 57, name: "TurnUpRight", group: "turns", path: turn([0, -1], [1, 0]) },
	{ id: 1, name: "Circle", group: "shapes", path: ellipse(SIZE / 2, SIZE / 2) },
	{ id: 12, name: "Oval", group: "shapes", path: ellipse(SIZE * 0.7, SIZE * 0.35) },
	{ id: 3, name: "Diamond", group: "shapes", path: polygon(ring(4)) },
	{ id: 4, name: "Hexagon", group: "shapes", path: polygon(ring(6)) },
	{ id: 5, name: "FivePointStar", group: "shapes", path: polygon(ring(5, 0.2)) },
	{
		id: 7,
		name: "Square",
		group: "shapes",
		path: polygon([
			[0, 0],
			[1, 0],
			[1, 1],
			[0, 1]
		])
	},
	{ id: 9, name: "Heart", group: "shapes", path: heart },
	{ id: 13, name: "Triangle", group: "shapes", path: polygon(ring(3)) },
	{ id: 24, name: "LoopDeLoop", group: "loops", path: loop },
	{ id: 22, name: "VerticalFigureEight", group: "loops", path: figureEight },
	{
		id: 2,
		name: "RightTriangle",
		group: "shapes",
		path: through(
			[
				[-0.5, -0.5],
				[0.5, 0.5],
				[-0.5, 0.5]
			],
			true
		)
	},
	{ id: 6, name: "CrescentMoon", group: "shapes", path: crescent },
	{
		id: 8,
		name: "Trapezoid",
		group: "shapes",
		path: through(
			[
				[-0.25, -0.5],
				[0.25, -0.5],
				[0.5, 0.5],
				[-0.5, 0.5]
			],
			true
		)
	},
	{ id: 10, name: "Octagon", group: "shapes", path: polygon(ring(8)) },
	{ id: 11, name: "SixPointStar", group: "shapes", path: polygon(ring(6, 0.29)) },
	{
		id: 14,
		name: "Parallelogram",
		group: "shapes",
		path: through(
			[
				[-0.25, -0.5],
				[0.5, -0.5],
				[0.25, 0.5],
				[-0.5, 0.5]
			],
			true
		)
	},
	{ id: 15, name: "Pentagon", group: "shapes", path: polygon(ring(5)) },
	{ id: 16, name: "FourPointStar", group: "shapes", path: polygon(ring(4, 0.18)) },
	{ id: 17, name: "EightPointStar", group: "shapes", path: polygon(ring(8, 0.35)) },
	{ id: 18, name: "Teardrop", group: "shapes", path: teardrop },
	{ id: 19, name: "PointyStar", group: "loops", path: polygon(ring(8, 0.12)) },
	{ id: 20, name: "CurvedSquare", group: "loops", path: bowedSquare(0.2) },
	{ id: 21, name: "CurvedX", group: "loops", path: polar(theta => 0.5 * Math.abs(Math.sin(2 * theta))) },
	{ id: 23, name: "CurvyStar", group: "loops", path: polar(theta => 0.4 + 0.1 * Math.cos(5 * theta)) },
	{ id: 25, name: "BuzzSaw", group: "loops", path: through(buzzSaw(8), true) },
	{
		id: 26,
		name: "HorizontalFigureEight",
		group: "loops",
		path: traced(t => [0.6 * Math.sin(2 * Math.PI * t), 0.25 * Math.sin(4 * Math.PI * t)], true)
	},
	{ id: 27, name: "Peanut", group: "loops", path: polar(theta => 0.35 + 0.15 * Math.cos(2 * theta)) },
	{ id: 28, name: "FigureEightFour", group: "loops", path: polar(theta => 0.5 * Math.abs(Math.cos(2 * theta))) },
	{ id: 29, name: "Neutron", group: "loops", path: polar(theta => 0.5 * Math.abs(Math.cos(3 * theta)), 96) },
	{
		id: 30,
		name: "Swoosh",
		group: "loops",
		path: traced(t => [t * 1.2 - 0.3 * Math.sin(2 * Math.PI * t), -0.3 * (1 - Math.cos(2 * Math.PI * t))], false)
	},
	{ id: 31, name: "Bean", group: "loops", path: polar(theta => 0.4 + 0.1 * Math.sin(2 * theta)) },
	{ id: 32, name: "Plus", group: "loops", path: through(PLUS, true) },
	{
		id: 33,
		name: "InvertedTriangle",
		group: "loops",
		path: through(
			[
				[0, 0.5],
				[-0.43, -0.25],
				[0.43, -0.25]
			],
			true
		)
	},
	{ id: 34, name: "InvertedSquare", group: "loops", path: bowedSquare(-0.2) },
	{
		id: 38,
		name: "Zigzag",
		group: "lines",
		path: through(
			Array.from({ length: 9 }, (_, i): Point => [i / 8, i % 2 === 0 ? 0 : -0.2]),
			false
		)
	},
	{
		id: 39,
		name: "SCurve2",
		group: "lines",
		path: curves(
			[
				[
					[0.6, 0],
					[0.6, 0.5],
					[0, 0.5]
				],
				[
					[-0.6, 0.5],
					[-0.6, 1],
					[0, 1]
				]
			],
			false
		)
	},
	{ id: 40, name: "SineWave", group: "lines", path: traced(t => [t, -0.15 * Math.sin(4 * Math.PI * t)], false) },
	{ id: 41, name: "BounceLeft", group: "lines", path: bounce(-1) },
	{
		id: 45,
		name: "Heartbeat",
		group: "lines",
		path: through(
			[
				[0, 0],
				[0.3, 0],
				[0.38, -0.3],
				[0.46, 0.25],
				[0.54, -0.1],
				[0.6, 0],
				[1, 0]
			],
			false
		)
	},
	{ id: 46, name: "SpiralRight", group: "lines", path: spiral(1) },
	{ id: 47, name: "Wave", group: "lines", path: traced(t => [t, 0.2 * Math.sin(2 * Math.PI * t)], false) },
	{ id: 48, name: "CurvyLeft", group: "lines", path: curvy(-1) },
	{
		id: 52,
		name: "Funnel",
		group: "lines",
		path: traced(t => [0.5 * (1 - t) * Math.sin(6 * Math.PI * t), 0.8 * t], false, 96)
	},
	{
		id: 53,
		name: "Spring",
		group: "lines",
		path: traced(t => [0.15 * Math.sin(8 * Math.PI * t), 0.8 * t + 0.1 * (1 - Math.cos(8 * Math.PI * t))], false, 96)
	},
	{ id: 54, name: "BounceRight", group: "lines", path: bounce(1) },
	{ id: 55, name: "SpiralLeft", group: "lines", path: spiral(-1) },
	{
		id: 59,
		name: "SCurve1",
		group: "lines",
		path: curves(
			[
				[
					[0, -0.6],
					[0.5, -0.6],
					[0.5, 0]
				],
				[
					[0.5, 0.6],
					[1, 0.6],
					[1, 0]
				]
			],
			false
		)
	},
	{
		id: 60,
		name: "DecayingWave",
		group: "lines",
		path: traced(t => [t, -0.3 * Math.sin(6 * Math.PI * t) * (1 - t)], false, 72)
	},
	{ id: 61, name: "CurvyRight", group: "lines", path: curvy(1) },
	{
		id: 62,
		name: "StairsDown",
		group: "lines",
		path: through(
			[
				[0, 0],
				[0.25, 0],
				[0.25, 0.25],
				[0.5, 0.25],
				[0.5, 0.5],
				[0.75, 0.5],
				[0.75, 0.75],
				[1, 0.75]
			],
			false
		)
	}
]

export const PATH_PRESETS: readonly EffectPreset[] = PATHS.map((spec): EffectPreset => ({
	presetClass: "path",
	id: spec.id,
	name: spec.name,
	group: spec.group,
	subtypes: [],
	durationMs: spec.durationMs ?? 2000,
	build: ({ target, durationMs, aspect }) => [motion(target, spec.path(aspect), durationMs)]
}))
