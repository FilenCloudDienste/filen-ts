import { Layer, OBJECT_INTS, ObjectInt } from "./output"

// Which of a page's objects lie inside text boxes in front of its text: inline objects stand on lines of the text
// layer, but those of a front box's paragraphs are drawn with that box, over it.

export interface FrontBoxes {
	// Per object, the front layer's object whose box holds it, itself for that object (-1: not in a front box).
	readonly roots: Int32Array
	// How many boxes hold it, the root's included (0 for the root itself).
	readonly depths: Int32Array
	readonly deepest: number
}

export function frontBoxes(count: number, ints: ArrayLike<number>, owners: ArrayLike<number>): FrontBoxes {
	const roots = new Int32Array(count).fill(-1)
	const depths = new Int32Array(count)
	const seen = new Uint8Array(count)
	const byId = new Map<number, number>()
	let deepest = 0

	for (let o = count - 1; o >= 0; o--) byId.set(ints[o * OBJECT_INTS + ObjectInt.ID] ?? -1, o)

	const resolve = (o: number): void => {
		if (seen[o] === 1) return

		seen[o] = 1

		const layer = ints[o * OBJECT_INTS + ObjectInt.LAYER] ?? Layer.TEXT

		if (layer === Layer.FRONT) roots[o] = o
		if (layer !== Layer.TEXT) return

		const owner = byId.get(owners[ints[o * OBJECT_INTS + ObjectInt.SOURCE] ?? -1] ?? -1)

		if (owner === undefined) return

		resolve(owner)

		const root = roots[owner] ?? -1

		if (root < 0) return

		roots[o] = root
		depths[o] = (depths[owner] ?? 0) + 1
		deepest = Math.max(deepest, depths[o] ?? 0)
	}

	for (let o = 0; o < count; o++) resolve(o)

	return { roots, depths, deepest }
}
