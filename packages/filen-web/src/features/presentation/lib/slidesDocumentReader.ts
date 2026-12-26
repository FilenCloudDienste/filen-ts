import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import type { UnitReader } from "@/lib/activeDocument"
import { DocumentTextBuilder, unitRange } from "@/lib/documentText"

// For the assistant, like the labels: a slide left out would shift the numbers of the units after it.
const UNREADABLE_SLIDE = "(This slide could not be read.)"

// A deck's slides for a reader (activeDocument.ts): each slide's text and speaker notes through the session's
// read-only "text" request (no edit state), cut in the worker at the characters asked for.
export function slidesDocumentReader(session: Pick<PresentationSessionApi, "text">, slides: number): UnitReader {
	return {
		units: () => Promise.resolve(slides),
		text: async (range, signal, maxChars) => {
			const builder = new DocumentTextBuilder(maxChars)
			const span = unitRange(range, slides)

			if (span === null) {
				return builder.result()
			}

			signal.throwIfAborted()

			const read = await session.text(span.from - 1, span.to - 1, maxChars)

			signal.throwIfAborted()

			for (const slide of read.slides) {
				const written = slide.notes.length === 0 ? slide.text : `${slide.text}\n\nNotes:\n${slide.notes}`
				const text = slide.unreadable === true ? UNREADABLE_SLIDE : written

				if (!builder.add(`slide ${String(slide.index + 1)}`, text)) {
					break
				}
			}

			if (read.truncated) {
				builder.truncate()
			}

			return builder.result()
		}
	}
}
