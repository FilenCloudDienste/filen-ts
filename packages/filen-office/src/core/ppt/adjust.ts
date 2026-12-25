import { presetProgram } from "../drawingml/geometry/evaluate"

// The adjust values of a built-in shape (MS-ODRAW §2.3.6.10, in 21600ths of its box) as the guides of the DrawingML
// preset that draws it, per MSOSPT (§2.4.24). Both formats place the same points, but DrawingML measures most lengths
// on the box's shorter side and some of them from the other end.

const UNIT = 21600
// 180 degrees as a FixedPoint (16.16).
const HALF_TURN = 180 * 65536
// Less than half a percent of the box: a stored value that near its default draws the same.
const NEAR = 100

// The adjust values and the box's sides over its shorter one → the preset's first guides, in a:avLst order.
type Guides = (adjusts: readonly number[], w: number, h: number) => readonly number[]

interface AdjustRule {
	// The values a shape that stores none has.
	readonly defaults: readonly number[]
	// Undefined: the preset takes other adjusts, or none.
	readonly guides?: Guides
}

function share(value: number): number {
	return (value * 100000) / UNIT
}

// A shaft's width from the distance between its side and the box's.
function shaft(value: number): number {
	return share(UNIT - 2 * value)
}

const each: Guides = adjusts => adjusts.map(share)
// (x, y) pairs from the end that points; DrawingML's are (y, x) from the text's.
const reversed: Guides = adjusts => adjusts.map(share).reverse()

// An angle in 60000ths of a degree, within one turn.
function turn(angle: number): number {
	return ((Math.round(angle) % 21600000) + 21600000) % 21600000
}

// The angle of a FixedPoint (16.16 degrees) on a circle stretched to the box, as the ray through its point.
export function ray(angle: number, w: number, h: number): number {
	const radians = (angle / 65536 / 180) * Math.PI

	return turn((Math.atan2(h * Math.sin(radians), w * Math.cos(radians)) / Math.PI) * 10800000)
}

const RULES: ReadonlyMap<number, AdjustRule> = new Map(
	(
		[
			// Corners, bevels and crosses cut the same on both sides.
			[[2, 21], { defaults: [3600], guides: each }],
			// A regular octagon.
			[[10], { defaults: [(1 - Math.SQRT1_2) * UNIT], guides: each }],
			[[11, 16, 23, 183], { defaults: [5400], guides: each }],
			[[84, 97, 98], { defaults: [2700], guides: each }],
			[[5, 184], { defaults: [10800], guides: each }],
			[[185], { defaults: [3600], guides: each }],
			[[186], { defaults: [1800], guides: each }],
			[[57], { defaults: [2700], guides: each }],
			// Insets of the width; a can's lid and brackets' curves of the height.
			[[7, 9], { defaults: [5400], guides: ([a = 0], w) => [share(a) * w] }],
			[[22], { defaults: [5400], guides: ([a = 0], _, h) => [share(a) * h] }],
			[[85, 86], { defaults: [1800], guides: ([a = 0], _, h) => [share(a) * h] }],
			[[87, 88], { defaults: [1800, 10800], guides: ([a = 0, b = 0], _, h) => [share(a) * h, share(b)] }],
			// Heads and folds given by where they start.
			[[65], { defaults: [18900], guides: ([a = 0]) => [share(UNIT - a)] }],
			[[15, 55], { defaults: [16200], guides: ([a = 0], w) => [share(UNIT - a) * w] }],
			[[13, 93, 94], { defaults: [16200, 5400], guides: ([a = 0, b = 0], w) => [shaft(b), share(UNIT - a) * w] }],
			[[67], { defaults: [16200, 5400], guides: ([a = 0, b = 0], _, h) => [shaft(b), share(UNIT - a) * h] }],
			[[66], { defaults: [5400, 5400], guides: ([a = 0, b = 0], w) => [shaft(b), share(a) * w] }],
			[[68], { defaults: [5400, 5400], guides: ([a = 0, b = 0], _, h) => [shaft(b), share(a) * h] }],
			[[69], { defaults: [4320, 5400], guides: ([a = 0, b = 0], w) => [shaft(b), share(a) * w] }],
			[[70], { defaults: [5400, 4320], guides: ([a = 0, b = 0], _, h) => [shaft(a), share(b) * h] }],
			[[53], { defaults: [5400, 2700], guides: ([a = 0, b = 0]) => [share(b), shaft(a)] }],
			[[54], { defaults: [5400, 18900], guides: ([a = 0, b = 0]) => [share(UNIT - b), shaft(a)] }],
			// Stars: the inner points' radius of 50000, from their distance to the box.
			[[187], { defaults: [8100], guides: ([a = 0]) => [share(UNIT / 2 - a)] }],
			[[18, 58, 59, 60, 92], { defaults: [2700], guides: ([a = 0]) => [share(UNIT / 2 - a)] }],
			[[64], { defaults: [2700, 10800], guides: ([a = 0, b = 0]) => [share(a), share(b - UNIT / 2)] }],
			[[188], { defaults: [1350, 10800], guides: ([a = 0, b = 0]) => [share(a), share(b - UNIT / 2)] }],
			// The mouth's curve, flat at 16515.
			[[96], { defaults: [17520], guides: ([a = 0]) => [share(a - 16515)] }],
			// Speech callouts: the tip from the middle of the box.
			[[61, 62, 63, 106], { defaults: [1350, 25920], guides: adjusts => adjusts.map(a => share(a - UNIT / 2)) }],
			[[41, 44, 47, 50], { defaults: [-8280, 24300, -1800, 4050], guides: reversed }],
			[[42, 45, 48, 51], { defaults: [-10080, 24300, -3600, 4050, -1800, 4050], guides: reversed }],
			[[43, 46, 49, 52], { defaults: [23400, 24400, 25200, 21600, 25200, 4050, 23400, 4050], guides: reversed }],
			[[178, 179, 180, 181], { defaults: [-1800, 24300, -1800, 4050], guides: reversed }],
			[[34, 38], { defaults: [10800], guides: each }],
			[[35, 39], { defaults: [10800, 10800], guides: each }],
			[[36, 40], { defaults: [10800, 10800, 10800], guides: each }],
			// One angle, mirrored for the other end, and the hole's radius.
			[
				[95],
				{
					defaults: [HALF_TURN, 5400],
					guides: ([a = 0, b = 0], w, h) => [ray(a, w, h), ray(HALF_TURN - a, w, h), share(UNIT / 2 - b)]
				}
			],
			// Shapes their preset draws from adjusts of another kind.
			[[17], { defaults: [1350, 25920] }],
			[[76], { defaults: [6480, 8640, 4320] }],
			[[77, 79], { defaults: [7200, 5400, 3600, 8100] }],
			[[78, 80], { defaults: [14400, 5400, 18000, 8100] }],
			[[81, 82], { defaults: [5400, 5400, 2700, 8100] }],
			[[83], { defaults: [5400, 8100, 2700, 9450] }],
			[[89], { defaults: [9257, 18514, 6171] }],
			[[90], { defaults: [9257, 18514, 7200] }],
			[[91], { defaults: [15126, 2912] }],
			[[99, 100], { defaults: [-HALF_TURN, 0, 5400] }],
			[[102, 105], { defaults: [12960, 19440, 14400] }],
			[[103, 104], { defaults: [12960, 19440, 7200] }],
			[[107], { defaults: [5400, 5400, 18900] }],
			[[108], { defaults: [5400, 16200, 2700] }],
			[[182], { defaults: [6480, 8640, 6171] }],
			[[189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200], { defaults: [1350] }]
		] as const satisfies readonly (readonly [readonly number[], AdjustRule])[]
	).flatMap(([types, rule]) => types.map(type => [type, rule] as const))
)

export interface Adjusted {
	// The a:gd elements; empty where the preset's own defaults draw the shape.
	readonly guides: string
	// The shape stores an adjustment its preset is drawn without.
	readonly lost: boolean
}

// The guides of `preset` for a shape of `shapeType` storing the adjust values `stored` (by index) on a box of any unit;
// without a box (or on an empty one) as on a square.
export function adjustedPreset(
	preset: string,
	shapeType: number,
	stored: (index: number) => number | undefined,
	box?: { readonly w: number; readonly h: number }
): Adjusted {
	const rule = RULES.get(shapeType)
	const program = rule === undefined ? undefined : presetProgram(preset)

	if (rule === undefined || program === undefined) return { guides: "", lost: false }

	const values = rule.defaults.map((_, index) => stored(index))

	if (rule.guides === undefined) {
		const lost = rule.defaults.some((value, index) => Math.abs((values[index] ?? value) - value) > NEAR)

		return { guides: "", lost }
	}

	const shorter = box === undefined ? 0 : Math.min(box.w, box.h)
	const [w, h] = box === undefined || !(shorter > 0) ? [1, 1] : [box.w / shorter, box.h / shorter]
	const adjusts = rule.defaults.map((value, index) => values[index] ?? value)
	const guides = rule.guides(adjusts, w, h).map(value => Math.max(-0x7fffffff, Math.min(0x7fffffff, Math.round(value))))

	if (values.every(value => value === undefined) && guides.every((value, index) => value === program.adjustDefaults[index]))
		return { guides: "", lost: false }

	return {
		guides: guides.map((value, index) => `<a:gd name="${program.adjustNames[index] ?? "adj"}" fmla="val ${String(value)}"/>`).join(""),
		lost: false
	}
}
