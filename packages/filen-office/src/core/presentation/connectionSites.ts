import { evaluateGuides, presetProgram } from "../drawingml/geometry/evaluate"
import { PRESET_CONNECTION_SITES } from "./connectionSites.generated"

function coordinate(token: string, slots: Float64Array): number {
	return token.startsWith("=") ? Number(token.slice(1)) : (slots[Number(token)] ?? 0)
}

// A preset's connection sites for a box of w × h EMU, x y pairs in EMU of the box before its turn and flips, in
// a:cxnLst order; `adjust` overrides its adjust values (a:avLst). Undefined for a preset without sites.
export function presetSites(
	preset: string,
	w: number,
	h: number,
	adjust?: (name: string, slots: Float64Array) => number | undefined
): Float64Array | undefined {
	if (!Object.hasOwn(PRESET_CONNECTION_SITES, preset)) return undefined

	const encoded = PRESET_CONNECTION_SITES[preset]
	const program = presetProgram(preset)

	if (encoded === undefined || program === undefined) return undefined

	const slots = evaluateGuides(program, w, h, adjust)
	const sites = encoded.split(",")
	const out = new Float64Array(sites.length * 2)

	sites.forEach((site, k) => {
		const [x = "0", y = "0"] = site.split(" ")

		out[k * 2] = coordinate(x, slots)
		out[k * 2 + 1] = coordinate(y, slots)
	})

	return out
}
