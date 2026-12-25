import type { TextParagraph } from "../displayList"
import { estimateHeight, estimateWidth } from "./builder"

// Estimated size (px) of a chart or axis title's paragraphs, each line at its own runs' sizes.

export function paragraphsHeight(paragraphs: readonly TextParagraph[], fallbackSize: number): number {
	let height = 0

	for (const paragraph of paragraphs) {
		let size = paragraph.runs.length === 0 ? paragraph.endSize : 0
		let lines = 1

		for (const run of paragraph.runs) {
			size = Math.max(size, run.size)

			if (run.lineBreak) lines++
		}

		height += estimateHeight(size || fallbackSize, lines)
	}

	return height
}

export function paragraphsWidth(paragraphs: readonly TextParagraph[]): number {
	let widest = 0

	for (const paragraph of paragraphs) {
		let line = 0

		for (const run of paragraph.runs) {
			if (run.lineBreak) {
				widest = Math.max(widest, line)
				line = 0
			} else {
				line += estimateWidth(run.text, run.size)
			}
		}

		widest = Math.max(widest, line)
	}

	return widest
}
