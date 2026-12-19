import type { DrawingList } from "../displayList"
import { EMU_PER_PX } from "../reader"
import {
	BUILTIN_COUNT,
	GEOM_COMMAND_ARITY,
	GeomCommand,
	GuideOp,
	NO_ARGUMENT,
	OP_BY_FORMULA,
	PATH_FILL_MASK,
	PATH_NO_STROKE,
	PathFill,
	builtinIndex,
	fillBuiltins,
	opArity,
	parseProgram,
	type GeometryProgram
} from "./program"
import { PRESET_GEOMETRY } from "./presets.generated"

const TO_RADIANS = Math.PI / (180 * 60000)
const CIRCLE = 21600000

const compiled = new Map<string, GeometryProgram>()

// The compiled program of a preset (ST_ShapeType), or undefined for unknown names. Compiled once; unknown
// names (document strings) are never cached.
export function presetProgram(name: string): GeometryProgram | undefined {
	if (!Object.hasOwn(PRESET_GEOMETRY, name)) return undefined

	let program = compiled.get(name)

	if (program === undefined) {
		const encoded = PRESET_GEOMETRY[name]

		if (encoded === undefined) return undefined

		program = parseProgram(encoded)
		compiled.set(name, program)
	}

	return program
}

function finite(value: number): number {
	return Number.isFinite(value) ? value : 0
}

function operand(program: GeometryProgram, slots: Float64Array, arg: number): number {
	return arg >= 0 ? (slots[arg] ?? 0) : (program.literals[-1 - arg] ?? 0)
}

// Evaluates one guide formula.
export function evaluateOp(op: number, x: number, y: number, z: number): number {
	switch (op) {
		case GuideOp.VAL:
			return x
		case GuideOp.MUL_DIV:
			return z === 0 ? 0 : (x * y) / z
		case GuideOp.ADD_SUB:
			return x + y - z
		case GuideOp.ADD_DIV:
			return z === 0 ? 0 : (x + y) / z
		case GuideOp.IF_ELSE:
			return x > 0 ? y : z
		case GuideOp.ABS:
			return Math.abs(x)
		case GuideOp.AT2:
			return Math.atan2(y, x) / TO_RADIANS
		case GuideOp.CAT2:
			return x * Math.cos(Math.atan2(z, y))
		case GuideOp.COS:
			return x * Math.cos(y * TO_RADIANS)
		case GuideOp.MAX:
			return Math.max(x, y)
		case GuideOp.MIN:
			return Math.min(x, y)
		case GuideOp.MOD:
			return Math.sqrt(x * x + y * y + z * z)
		case GuideOp.PIN:
			return y < x ? x : y > z ? z : y
		case GuideOp.SAT2:
			return x * Math.sin(Math.atan2(z, y))
		case GuideOp.SIN:
			return x * Math.sin(y * TO_RADIANS)
		case GuideOp.SQRT:
			return x < 0 ? 0 : Math.sqrt(x)
		case GuideOp.TAN:
			return x * Math.tan(y * TO_RADIANS)
		default:
			return 0
	}
}

// Every slot of a program for a shape of w x h EMU. `adjust` overrides adjust values by name (a:avLst on
// the shape); it is called with the built-ins already set, so overrides may use them.
export function evaluateGuides(
	program: GeometryProgram,
	w: number,
	h: number,
	adjust?: (name: string, slots: Float64Array) => number | undefined
): Float64Array {
	const slots = new Float64Array(program.slotCount)

	fillBuiltins(slots, w, h)

	for (let k = 0; k < program.adjustNames.length; k++) {
		const override = adjust?.(program.adjustNames[k] ?? "", slots)

		slots[BUILTIN_COUNT + k] = override === undefined ? (program.adjustDefaults[k] ?? 0) : finite(override)
	}

	runGuides(program, slots)

	return slots
}

// The guide slots evaluated in order, from the built-ins and adjust values already in `slots`.
function runGuides(program: GeometryProgram, slots: Float64Array): void {
	const first = BUILTIN_COUNT + program.adjustNames.length
	const guides = program.guides

	for (let g = 0; g < program.guideCount; g++) {
		const at = g * 4

		slots[first + g] = finite(
			evaluateOp(
				guides[at] ?? 0,
				operand(program, slots, guides[at + 1] ?? 0),
				operand(program, slots, guides[at + 2] ?? 0),
				operand(program, slots, guides[at + 3] ?? 0)
			)
		)
	}
}

// An adjust handle where the slots a shape is drawn with put it.
export interface PlacedHandle {
	readonly polar: boolean
	// The guides it sets (gdRefX, gdRefY; polar: gdRefR, gdRefAng), "" for none.
	readonly refs: readonly [string, string]
	// EMU of the box before its turn and flips.
	readonly x: number
	readonly y: number
	// The lowest and highest value refs[0] takes, then refs[1]'s; NaN where the handle has no limit.
	readonly limits: readonly [number, number, number, number]
}

function handleArgument(program: GeometryProgram, slots: Float64Array, arg: number): number {
	return arg === NO_ARGUMENT ? Number.NaN : operand(program, slots, arg)
}

// The program's adjust handles placed by the slots evaluateGuides gave for drawing it (position and limits share the
// path's guides).
export function geometryHandles(program: GeometryProgram, slots: Float64Array): PlacedHandle[] {
	return program.handles.map(handle => {
		const arg = (index: number): number => handleArgument(program, slots, handle.args[index] ?? NO_ARGUMENT)

		return {
			polar: handle.polar,
			refs: handle.refs,
			x: arg(4),
			y: arg(5),
			limits: [arg(0), arg(1), arg(2), arg(3)]
		}
	})
}

// Values tried across a handle's range before the nearest is refined, and the refining steps (golden section): enough
// to reach a unit of the widest range a preset gives (2^32).
const HANDLE_SAMPLES = 48
const HANDLE_REFINES = 48
const GOLDEN = (Math.sqrt(5) - 1) / 2
// EMU: misses this close count as equal (the one nearer the value it had wins, so a flat stretch does not jump).
const SAME_MISS = 0.5

// The adjust values that bring handle `index` of a preset's program nearest (x, y), EMU of a w × h box before its turn
// and flips: each value the handle sets, within its limits, rounded as a:avLst holds it (an XY handle's first value
// follows x and its second y; a polar handle's both follow the point). `values`: the adjust values now, in
// adjustNames order. Undefined when the handle sets no adjust value of the program. The position is a guide formula
// of the values, so each one is found by search: sampled across its range, then refined about the nearest sample.
export function draggedHandle(
	program: GeometryProgram,
	w: number,
	h: number,
	values: ArrayLike<number>,
	index: number,
	x: number,
	y: number
): Map<string, number> | undefined {
	const handle = program.handles[index]

	if (handle === undefined) return undefined

	const refs = [program.adjustNames.indexOf(handle.refs[0]), program.adjustNames.indexOf(handle.refs[1])]

	if (refs[0] === -1 && refs[1] === -1) return undefined

	const adjusts = Float64Array.from(program.adjustNames, (_, k) => finite(values[k] ?? program.adjustDefaults[k] ?? 0))
	const slots = new Float64Array(program.slotCount)
	const args = handle.args

	fillBuiltins(slots, w, h)

	const settle = (): void => {
		slots.set(adjusts, BUILTIN_COUNT)
		runGuides(program, slots)
	}
	const solve = (side: number): void => {
		const k = refs[side] ?? -1

		if (k < 0) return

		settle()

		let low = handleArgument(program, slots, args[side * 2] ?? NO_ARGUMENT)
		let high = handleArgument(program, slots, args[side * 2 + 1] ?? NO_ARGUMENT)

		// No range to search without both limits.
		if (!Number.isFinite(low) || !Number.isFinite(high)) return
		if (low > high) [low, high] = [high, low]

		const now = Math.min(high, Math.max(low, adjusts[k] ?? 0))
		const miss = (value: number): number => {
			adjusts[k] = value
			settle()

			const dx = handleArgument(program, slots, args[4] ?? NO_ARGUMENT) - x
			const dy = handleArgument(program, slots, args[5] ?? NO_ARGUMENT) - y

			return handle.polar ? Math.hypot(dx, dy) : Math.abs(side === 0 ? dx : dy)
		}
		let best = now
		let bestMiss = miss(now)
		const consider = (value: number, missed: number): void => {
			if (
				missed < bestMiss - SAME_MISS ||
				(Math.abs(missed - bestMiss) <= SAME_MISS && Math.abs(value - now) < Math.abs(best - now))
			) {
				best = value
				bestMiss = missed
			}
		}
		const step = (high - low) / HANDLE_SAMPLES

		for (let sample = 0; sample <= HANDLE_SAMPLES; sample++) {
			const value = sample === HANDLE_SAMPLES ? high : low + sample * step

			consider(value, miss(value))
		}

		let a = Math.max(low, best - step)
		let b = Math.min(high, best + step)
		let c = b - GOLDEN * (b - a)
		let d = a + GOLDEN * (b - a)
		let missC = miss(c)
		let missD = miss(d)

		for (let refine = 0; refine < HANDLE_REFINES && b - a > 0.5; refine++) {
			if (missC <= missD) {
				b = d
				d = c
				missD = missC
				c = b - GOLDEN * (b - a)
				missC = miss(c)
			} else {
				a = c
				c = d
				missC = missD
				d = a + GOLDEN * (b - a)
				missD = miss(d)
			}
		}

		consider(c, missC)
		consider(d, missD)

		const lowest = Math.ceil(low)
		const highest = Math.floor(high)
		const rounded = Math.round(best)

		adjusts[k] = lowest > highest ? Math.round(low) : Math.min(highest, Math.max(lowest, rounded))
	}

	// One value placed, then the other with it, then the first again with the second's (a position may follow both).
	if (refs[0] !== -1 && refs[1] !== -1) {
		const [first, second] = handle.polar ? [1, 0] : [0, 1]

		solve(first)
		solve(second)
		solve(first)
	} else solve(refs[0] === -1 ? 1 : 0)

	const out = new Map<string, number>()

	for (let side = 0; side < 2; side++) {
		const k = refs[side] ?? -1

		if (k >= 0) out.set(program.adjustNames[k] ?? "", adjusts[k] ?? 0)
	}

	return out
}

// Adjust overrides from a:avLst formulas by guide name (usually "val n"; built-ins and earlier adjust values may
// appear), for evaluateGuides.
export function formulaAdjust(
	formulas: ReadonlyMap<string, string>,
	program: GeometryProgram
): (name: string, slots: Float64Array) => number | undefined {
	return (name, slots) => {
		const formula = formulas.get(name)

		if (formula === undefined) return undefined

		const [opName, ...args] = formula.trim().split(/\s+/)
		const op = OP_BY_FORMULA.get(opName ?? "")

		if (op === undefined) return undefined

		const value = (token: string | undefined): number => {
			if (token === undefined) return 0

			const number = Number(token)

			if (token !== "" && Number.isFinite(number)) return number

			const builtin = builtinIndex(token)

			if (builtin >= 0) return slots[builtin] ?? 0

			const adjust = program.adjustNames.indexOf(token)

			return adjust >= 0 ? (slots[BUILTIN_COUNT + adjust] ?? 0) : 0
		}
		const arity = opArity(op)

		return evaluateOp(op, value(args[0]), arity > 1 ? value(args[1]) : 0, arity > 2 ? value(args[2]) : 0)
	}
}

// The text rectangle in px: [left, top, right, bottom].
export function textRect(program: GeometryProgram, slots: Float64Array, w: number, h: number): [number, number, number, number] {
	const rect = program.rect

	if (rect === null) return [0, 0, w / EMU_PER_PX, h / EMU_PER_PX]

	return [
		operand(program, slots, rect[0] ?? 0) / EMU_PER_PX,
		operand(program, slots, rect[1] ?? 0) / EMU_PER_PX,
		operand(program, slots, rect[2] ?? 0) / EMU_PER_PX,
		operand(program, slots, rect[3] ?? 0) / EMU_PER_PX
	]
}

// One emitted geometry path: the commands [firstCommand, list.commandCount at the next path) and how to
// paint it.
export interface GeometryPath {
	readonly firstCommand: number
	readonly firstCoord: number
	readonly commandCount: number
	readonly fill: number
	readonly stroke: boolean
	// The path is open (no close), so line ends get arrowheads.
	readonly open: boolean
}

// The visual angle `angle` (as DrawingML measures it: the direction of the ray from the centre) of an
// ellipse with radii rx, ry as the parametric angle.
function parametric(angle: number, rx: number, ry: number): number {
	return Math.atan2(rx * Math.sin(angle), ry * Math.cos(angle))
}

// Appends cubic segments for a:arcTo from the current point (x, y); returns the end point. The angles are measured
// on the arc as the path's own coordinates draw it (radii pathRx, pathRy), before the path is scaled to the shape.
export function appendArc(
	list: DrawingList,
	x: number,
	y: number,
	rx: number,
	ry: number,
	start: number,
	sweep: number,
	end: [number, number],
	pathRx = rx,
	pathRy = ry
): void {
	end[0] = x
	end[1] = y

	if (sweep === 0 || (rx === 0 && ry === 0)) return

	const startRadians = start * TO_RADIANS
	const sweepRadians = Math.max(-CIRCLE, Math.min(CIRCLE, sweep)) * TO_RADIANS
	const t0 = parametric(startRadians, pathRx, pathRy)
	let delta: number

	if (Math.abs(sweepRadians) >= 2 * Math.PI - 1e-9) {
		delta = Math.sign(sweepRadians) * 2 * Math.PI
	} else {
		delta = parametric(startRadians + sweepRadians, pathRx, pathRy) - t0

		if (sweepRadians > 0 && delta < 0) delta += 2 * Math.PI
		if (sweepRadians < 0 && delta > 0) delta -= 2 * Math.PI
	}

	const cx = x - rx * Math.cos(t0)
	const cy = y - ry * Math.sin(t0)
	const segments = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9))
	const step = delta / segments
	const k = (4 / 3) * Math.tan(step / 4)
	let a = t0
	let endX = x
	let endY = y

	for (let s = 0; s < segments; s++) {
		const b = a + step
		const cosA = Math.cos(a)
		const sinA = Math.sin(a)
		const cosB = Math.cos(b)
		const sinB = Math.sin(b)

		endX = cx + rx * cosB
		endY = cy + ry * sinB
		list.cubicTo(
			cx + rx * (cosA - k * sinA),
			cy + ry * (sinA + k * cosA),
			cx + rx * (cosB + k * sinB),
			cy + ry * (sinB - k * cosB),
			endX,
			endY
		)
		a = b
	}

	end[0] = endX
	end[1] = endY
}

// Appends every path of the program for a w x h EMU shape, in local px (0..w/9525, 0..h/9525).
export function emitPaths(list: DrawingList, program: GeometryProgram, slots: Float64Array, w: number, h: number): GeometryPath[] {
	const out: GeometryPath[] = []
	const paths = program.paths
	const end: [number, number] = [0, 0]
	let scaleX = 1 / EMU_PER_PX
	let scaleY = 1 / EMU_PER_PX
	let x = 0
	let y = 0
	let startX = 0
	let startY = 0
	let firstCommand = -1
	let firstCoord = 0
	let flags = 0
	let open = true
	let hasStart = false
	const finish = (): void => {
		if (firstCommand < 0) return

		const commandCount = list.commandCount - firstCommand

		if (commandCount > 0) {
			out.push({
				firstCommand,
				firstCoord,
				commandCount,
				fill: flags & PATH_FILL_MASK,
				stroke: (flags & PATH_NO_STROKE) === 0,
				open
			})
		}

		firstCommand = -1
	}
	const value = (arg: number): number => operand(program, slots, arg)
	const ensureStart = (): void => {
		if (!hasStart) {
			list.moveTo(x, y)
			hasStart = true
		}
	}

	for (let k = 0; k < paths.length;) {
		const command = paths[k] ?? 0
		const arity = GEOM_COMMAND_ARITY[command] ?? 0
		const a1 = paths[k + 1] ?? 0
		const a2 = paths[k + 2] ?? 0

		switch (command) {
			case GeomCommand.PATH: {
				finish()

				const pathW = value(a2)
				const pathH = value(paths[k + 3] ?? 0)

				flags = value(a1)
				scaleX = pathW > 0 ? w / pathW / EMU_PER_PX : 1 / EMU_PER_PX
				scaleY = pathH > 0 ? h / pathH / EMU_PER_PX : 1 / EMU_PER_PX
				firstCommand = list.commandCount
				firstCoord = list.coordCount
				open = true
				hasStart = false
				x = y = 0

				break
			}
			case GeomCommand.MOVE:
				x = value(a1) * scaleX
				y = value(a2) * scaleY
				startX = x
				startY = y
				list.moveTo(x, y)
				hasStart = true
				break
			case GeomCommand.LINE:
				ensureStart()
				x = value(a1) * scaleX
				y = value(a2) * scaleY
				list.lineTo(x, y)
				break
			case GeomCommand.ARC:
				ensureStart()
				appendArc(
					list,
					x,
					y,
					Math.abs(value(a1) * scaleX),
					Math.abs(value(a2) * scaleY),
					value(paths[k + 3] ?? 0),
					value(paths[k + 4] ?? 0),
					end,
					Math.abs(value(a1)),
					Math.abs(value(a2))
				)
				x = end[0]
				y = end[1]
				break
			case GeomCommand.QUAD: {
				ensureStart()

				const ex = value(paths[k + 3] ?? 0) * scaleX
				const ey = value(paths[k + 4] ?? 0) * scaleY

				list.quadTo(value(a1) * scaleX, value(a2) * scaleY, ex, ey)
				x = ex
				y = ey

				break
			}
			case GeomCommand.CUBIC: {
				ensureStart()

				const ex = value(paths[k + 5] ?? 0) * scaleX
				const ey = value(paths[k + 6] ?? 0) * scaleY

				list.cubicTo(
					value(a1) * scaleX,
					value(a2) * scaleY,
					value(paths[k + 3] ?? 0) * scaleX,
					value(paths[k + 4] ?? 0) * scaleY,
					ex,
					ey
				)
				x = ex
				y = ey

				break
			}
			case GeomCommand.CLOSE:
				if (hasStart) list.close()

				open = false
				x = startX
				y = startY
				break
			default:
				break
		}

		k += 1 + arity
	}

	finish()

	return out
}

export { PathFill }
