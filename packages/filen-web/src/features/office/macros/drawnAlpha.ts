import type { DrawingData } from "@filen/office/core/drawingml"

// How opaque a display list's items draw, for the hosts' click-trigger checks (a transparent trigger never runs).

// The alpha a picture shows: its a:alphaModFix; a missing picture, or one whose alpha is not a number, shows nothing.
export function imageAlpha(images: readonly { readonly alpha: number }[], index: number): number {
	const image = index < 0 ? undefined : images[index]

	return image === undefined || !Number.isFinite(image.alpha) ? 0 : Math.min(1, Math.max(0, image.alpha))
}

// The opacity an item's clips draw it at (each clip's group opacity, its parents' too): 0 when a clip hides it (an empty
// clip, a clip out of range, or opacity 0 or not a number). An expanded metafile picture keeps its alpha here.
export function clipOpacity(drawing: Pick<DrawingData, "clips" | "itemClips">, item: number): number {
	const clips = drawing.clips ?? []
	let clip = drawing.itemClips?.[item] ?? -1
	let opacity = 1

	// Parents are earlier clips: the walk ends within clips.length steps.
	for (let steps = 0; clip >= 0 && steps <= clips.length; steps++) {
		const entry = clips[clip]

		if (entry === undefined) {
			return 0
		}

		if (entry.commandCount === 0 && (entry.shapes?.length ?? 0) === 0 && (entry.add?.length ?? 0) === 0) {
			return 0
		}

		const own = entry.opacity ?? 1

		if (!Number.isFinite(own)) {
			return 0
		}

		opacity *= Math.min(1, Math.max(0, own))
		clip = entry.parent < clip ? entry.parent : -1
	}

	return opacity
}
