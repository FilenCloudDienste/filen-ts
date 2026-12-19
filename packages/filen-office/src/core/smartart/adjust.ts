import { presetProgram } from "../drawingml/geometry/evaluate"

// A layout's dgm:adj value (§21.4.3.1) as the shape's a:avLst guide value. MS-OI29500 §2.1.1615(b): an adjustment
// a rotation handle turns (a:ahPolar@gdRefAng) is in degrees (60000ths of a degree in the guide); every other is a
// fraction (100000ths).
export function adjustGuideValue(preset: string, name: string, value: number): number {
	const turned = presetProgram(preset)?.handles.some(handle => handle.polar && handle.refs[1] === name) === true

	return Math.round(value * (turned ? 60000 : 100000))
}
