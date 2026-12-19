import { draggedHandle, evaluateGuides, formulaAdjust, geometryHandles, presetProgram } from "../../../drawingml/geometry/evaluate"
import { BUILTIN_COUNT, type GeometryProgram } from "../../../drawingml/geometry/program"
import type { GeometryGuide, PresetGeometry, SlideRef } from "../../model"
import type { DeckOp } from "../ops"

// A preset outline's adjust handles (ECMA-376 Part 1 §20.1.9.1 a:ahLst): where they sit in a box, the outline a drag of
// one gives (its a:avLst values, §20.1.9.5), and the op that writes it.

export interface AdjustPoint {
	readonly x: number
	readonly y: number
}

function slotsOf(program: GeometryProgram, geometry: PresetGeometry, w: number, h: number): Float64Array {
	const adjust =
		geometry.guides.length === 0
			? undefined
			: formulaAdjust(new Map(geometry.guides.map(guide => [guide.name, guide.formula])), program)

	return evaluateGuides(program, w, h, adjust)
}

// The outline's adjust handles in a w × h EMU box, in a:ahLst order: EMU of the box before its turn and flips.
export function adjustHandles(geometry: PresetGeometry, w: number, h: number): AdjustPoint[] {
	const program = presetProgram(geometry.preset)

	if (program === undefined || program.handles.length === 0) return []

	return geometryHandles(program, slotsOf(program, geometry, w, h)).map(handle => ({ x: handle.x, y: handle.y }))
}

// The outline with handle `index` dragged to `to` (EMU of the w × h box before its turn and flips): the a:avLst values
// the handle sets written as constants, the other guides kept; undefined when the handle sets nothing, or nothing
// changes.
export function adjustedGeometry(
	geometry: PresetGeometry,
	w: number,
	h: number,
	index: number,
	to: AdjustPoint
): PresetGeometry | undefined {
	const program = presetProgram(geometry.preset)

	if (program === undefined) return undefined

	const slots = slotsOf(program, geometry, w, h)
	const values = slots.subarray(BUILTIN_COUNT, BUILTIN_COUNT + program.adjustNames.length)
	const set = draggedHandle(program, w, h, values, index, to.x, to.y)

	if (set === undefined) return undefined

	let changed = false

	for (const [name, value] of set) if (values[program.adjustNames.indexOf(name)] !== value) changed = true

	if (!changed) return undefined

	const written = new Set<string>()
	const guides: GeometryGuide[] = geometry.guides.map(guide => {
		const value = set.get(guide.name)

		if (value === undefined) return guide

		written.add(guide.name)

		return { name: guide.name, formula: `val ${value}` }
	})

	// A value the outline did not override yet goes in a:avLst order.
	for (const name of program.adjustNames) {
		const value = set.get(name)

		if (value !== undefined && !written.has(name)) guides.push({ name, formula: `val ${value}` })
	}

	return { kind: "preset", preset: geometry.preset, guides }
}

// The op that gives a shape the outline a handle drag left.
export function adjustOp(slide: SlideRef, id: number, geometry: PresetGeometry): DeckOp {
	return { family: "shape", kind: "setProps", target: { slide, id }, props: { geometry } }
}
