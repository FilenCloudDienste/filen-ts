import { Relationships, sliceClock } from "../../../core/opc/index"
import { readFill } from "../../../core/pptx/read/drawing"
import { partReader } from "../../../core/pptx/read/xml"
import {
	duplicateTitles,
	MAX_ACCESSIBILITY_ISSUES,
	slideAccessibility,
	type AccessibilityIssue,
	type AccessibilityReading,
	type AccessibilityReport
} from "../../../core/presentation/accessibility"
import { DeckTally } from "../../../core/presentation/budget"
import { PresentationError, type Deck, type SlideRef } from "../../../core/presentation/model"
import type { AccessibilityCapability, CallContext } from "../engine"
import { pptxParts } from "./open/pptx"
import { SlideReads } from "./slideReads"
import { viewParts } from "./view"

// Check Accessibility over the whole deck (core/presentation/accessibility.ts), slide by slide in deck order, parsing
// the slides not parsed yet as find does (one that cannot be read is passed over and the report says so, slideReads.ts)
// and yielding to the scheduler between slides once its slice is used. A shape's fill is read from its source markup (a
// pptx part as opened or last saved); one it cannot read leaves its text's contrast unchecked.

function readingOf(deck: Deck): AccessibilityReading {
	const parts = viewParts(deck)
	const pptx = pptxParts(deck)

	return {
		document: part => pptx?.document(part),
		theme: part => parts?.theme(part),
		// `src` names the fill element itself (the resolver's source group).
		sourceFill: src => {
			if (pptx === undefined || src.format !== "pptx" || src.epoch !== pptx.epoch) return undefined

			const document = pptx.document(src.part)

			if (document === undefined || src.node <= 0 || src.node >= document.count) return undefined

			const reader = partReader(document)

			// Only a solid fill or none is read: a picture fill (which names the part's relationships) is unknown anyway.
			if (reader.local(src.node) === "noFill") return "none"
			if (reader.local(src.node) !== "solidFill") return undefined

			return readFill(
				{
					reader,
					part: src.part,
					epoch: src.epoch,
					relationships: new Relationships([]),
					tally: new DeckTally(),
					action: () => undefined
				},
				src.node
			)
		}
	}
}

export async function deckAccessibility(context: CallContext): Promise<AccessibilityReport> {
	const deck = context.session.deck
	const reads = new SlideReads(context.session, viewParts(deck))
	const reading = readingOf(deck)
	const clock = sliceClock(context.slicing)
	const issues: AccessibilityIssue[] = []
	const titles: { slide: SlideRef; index: number; title: string }[] = []
	const report = (): AccessibilityReport => ({
		issues: issues.length > MAX_ACCESSIBILITY_ISSUES ? issues.slice(0, MAX_ACCESSIBILITY_ISSUES) : issues,
		capped: issues.length > MAX_ACCESSIBILITY_ISSUES,
		...(reads.refused ? { unreadable: true } : {})
	})

	for (const [index, ref] of deck.slides.entries()) {
		if (context.signal.aborted) throw new PresentationError("aborted", "accessibility")
		if (clock.due) await clock.pause()

		const node = await reads.node(ref, clock)

		if (node === undefined) continue

		const slide = slideAccessibility(deck, node, index, reading)

		issues.push(...slide.issues)

		if (slide.title !== undefined) titles.push({ slide: ref, index, title: slide.title })
		if (issues.length > MAX_ACCESSIBILITY_ISSUES) return report()
	}

	reads.settle()
	issues.push(...duplicateTitles(titles))

	return report()
}

export const accessibilityCapability: AccessibilityCapability = {
	accessibility: context => deckAccessibility(context)
}
