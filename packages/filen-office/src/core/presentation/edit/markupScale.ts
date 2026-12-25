// The text scale (apply/design.ts contentScaleOf) an ODP deck's content was at when source markup an inverse holds was a
// page of the file, by the held bytes: an undo reads them again whatever size changes were saved meanwhile.
const SCALES = new WeakMap<Uint8Array, number>()

export function noteMarkupScale(markup: Uint8Array, scale: number): void {
	SCALES.set(markup, scale)
}

export function markupScaleOf(markup: Uint8Array): number | undefined {
	return SCALES.get(markup)
}

// Source markup as an inverse holds it: a copy of its own, not a view that keeps the whole part reachable.
export function copyMarkup(markup: Uint8Array): Uint8Array {
	const copy = markup.slice()
	const scale = SCALES.get(markup)

	if (scale !== undefined) SCALES.set(copy, scale)

	return copy
}
