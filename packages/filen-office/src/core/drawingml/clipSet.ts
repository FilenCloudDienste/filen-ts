import type { DrawingClip } from "./displayList"
import { clamp, index } from "./paintShared"

const MAX_CLIP_CHAIN = 1024

// The clips an item is drawn inside (indexes, ascending) and their group opacity.
export interface ClipSet {
	readonly clips: readonly number[]
	readonly opacity: number
}

const NO_CLIPS: ClipSet = { clips: [], opacity: 1 }

// The one clip a boolean region adds: its area is that clip's, so clipping to it is exact. Undefined for a clip that
// is no region, or adds none or several.
export function addedClip(clip: DrawingClip): number | undefined {
	return Array.isArray(clip.add) && clip.add.length === 1 ? index(clip.add[0]) : undefined
}

// The clips an item clipped by `clipIndex` lies inside, each once and in list order: the clip, its parents, and, for a
// region adding one clip, that clip's own set in its place (a difference of a difference, a path within a rectangle);
// only the item's own chain gives opacity. No clips for none, undefined when malformed or past MAX_CLIP_CHAIN.
export function clipSetOf(clips: readonly DrawingClip[], clipIndex: number): ClipSet | undefined {
	if (clipIndex < 0) return NO_CLIPS

	const found = new Set<number>()
	const pending: number[] = [clipIndex]
	let own = clipIndex
	let opacity = 1

	for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
		if (found.has(at)) continue

		const clip = clips[at]

		if (clip === undefined || clip === null || found.size > MAX_CLIP_CHAIN) return undefined

		found.add(at)

		const parent = index(clip.parent)
		const member = addedClip(clip)

		// Parents and members precede what refers to them; anything else is malformed.
		if (parent >= at || (member !== undefined && !(member >= 0 && member < at))) return undefined

		if (member !== undefined) pending.push(member)
		// The parent last, so the item's own chain is walked first.
		if (parent >= 0) pending.push(parent)

		if (at === own) {
			opacity *= clamp(clip.opacity ?? 1, 0, 1, 1)
			own = parent
		}
	}

	return { clips: [...found].sort((a, b) => a - b), opacity }
}
