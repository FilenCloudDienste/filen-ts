import type { PptLoss, PptLossKind } from "../../ppt/report"

// What a converted deck holds differently from its source, by kind, with counts and (where known) the 1-based slides.
// Nothing is dropped silently: each item is written, written in the nearest form the target has, or counted here.

export type ConversionLossKind =
	// A PowerPoint 97–2003 deck's own losses on its way to PresentationML (core/ppt/report.ts).
	| PptLossKind
	// A gradient, pattern or picture fill written in the nearest form the target holds.
	| "fill"
	// A dash pattern or a compound line the target has no form for.
	| "line"
	// A shape's effect the target has no form for (a glow, a reflection, an inner shadow), left out, or a scaled or skewed
	// shadow written plain.
	| "effect"
	// An outline the target has no preset for, drawn as its nearest.
	| "geometry"
	// A paragraph's outline level the target holds only on a bulleted paragraph, written without it.
	| "outlineLevel"
	// Text written in a nearer form: vertical text, line-breaking rules, spacing, bullet size or a multi-character bullet.
	| "text"
	// A list numbering the target has no form for (Hindi vowels, Arabic abjad…), written as its nearest.
	| "numbering"
	// A table style written as the cells' own properties.
	| "tableStyle"
	// A chart not carried.
	| "chart"
	// A chart carried with less than it holds (a number format, a trend line, a secondary axis…).
	| "chartDetail"
	// A field the target has no type for (a page count, the file name), written as the text it shows.
	| "field"
	// A SmartArt diagram written as a group of its shapes (its data kept only in .pptx targets).
	| "smartArt"
	// Ink not carried.
	| "ink"
	// A shape the target could not hold.
	| "shape"
	// A slide background written in a nearer form.
	| "background"
	// A slide size the target cannot hold, written as the nearest it can (the content keeps its place).
	| "slideSize"
	// Slide show settings the target has no form for.
	| "showSettings"
	// A package signature, which a new file cannot keep.
	| "signature"
	// A write-reservation password, which a new file does not keep.
	| "writeReservation"
	// A medium's trim, fade or bookmarks: OpenDocument has no form for them.
	| "mediaTiming"
	// An animation a medium's bookmark starts, started on a click of the medium instead (OpenDocument has no bookmarks).
	| "bookmarkTrigger"
	// A reply to a comment, written as a comment of its own at its thread's place (OpenDocument annotations have no
	// threads).
	| "commentReply"
	// A comment's resolved or closed state, left out (OpenDocument annotations have none).
	| "commentState"
	// The slides' sections, left out (OpenDocument has no sections).
	| "section"
	// A font embedded in the deck, left out of the copy.
	| "embeddedFont"
	// A document property the target has no place for (a category, a content status, a property of a binary type).
	| "properties"

export interface ConversionLoss {
	readonly kind: ConversionLossKind
	readonly count: number
	readonly slides?: readonly number[]
}

// Losses gathered by kind.
export class ConversionReport {
	private readonly counts = new Map<ConversionLossKind, { count: number; slides: Set<number> }>()

	note(kind: ConversionLossKind, count = 1, slides: readonly number[] = []): void {
		if (count <= 0) return

		let entry = this.counts.get(kind)

		if (entry === undefined) {
			entry = { count: 0, slides: new Set() }
			this.counts.set(kind, entry)
		}

		entry.count += count

		for (const slide of slides) entry.slides.add(slide)
	}

	addPpt(losses: readonly PptLoss[]): void {
		for (const loss of losses) this.note(loss.kind, loss.count, loss.slides ?? [])
	}

	losses(): ConversionLoss[] {
		return [...this.counts]
			.map(([kind, entry]) => ({
				kind,
				count: entry.count,
				...(entry.slides.size === 0 ? {} : { slides: [...entry.slides].sort((a, b) => a - b) })
			}))
			.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
	}
}
