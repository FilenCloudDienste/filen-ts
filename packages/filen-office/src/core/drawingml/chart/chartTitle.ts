import type { TextBodyProps, TextParagraph } from "../displayList"
import { proportionalWidth } from "./axes"
import { estimateHeight, labelBody } from "./builder"
import { mayExceed, mustExceed, textWidth, wrappedLineCount } from "./faceWidth"

// A chart title's box (px) and how its text is laid out in it.
export interface TitleFit {
	readonly width: number
	readonly height: number
	// Lines the text takes.
	readonly lines: number
	readonly body: TextBodyProps
	// Estimated (px), of its widest line as written.
	readonly textWidth: number
}

interface WrittenLine {
	text: string
	// Estimated (px), each run in its own face.
	width: number
	// The largest run size of its paragraph.
	readonly size: number
	// The most any of its runs is wider than proportionalWidth, at least 1.
	wider: number
}

// The lines the paragraphs have written.
function writtenLines(paragraphs: readonly TextParagraph[], fallbackSize: number): WrittenLine[] {
	const out: WrittenLine[] = []

	for (const paragraph of paragraphs) {
		let size = paragraph.runs.length === 0 ? paragraph.endSize : 0

		for (const run of paragraph.runs) size = Math.max(size, run.size)

		size ||= fallbackSize

		const blank = (): WrittenLine => ({ text: "", width: 0, size, wider: 1 })
		let line = blank()

		for (const run of paragraph.runs) {
			if (run.lineBreak) {
				out.push(line)
				line = blank()
			} else if (run.text !== "") {
				const text = run.caps === "all" ? run.text.toUpperCase() : run.text
				const width = textWidth(text, run.size, run.font, run.bold)

				line.text += text
				line.width += width
				line.wider = Math.max(line.wider, width / proportionalWidth(text, run.size) || 1)
			}
		}

		out.push(line)
	}

	return out
}

// Fits a title to `room` px across: as written where its lines fit, else wrapped, as Office wraps it, at most `tallest`
// px high. A turned title is never wrapped.
export function fitTitle(
	paragraphs: readonly TextParagraph[],
	fallbackSize: number,
	rotation: number,
	room: number,
	tallest: number
): TitleFit {
	const lines = writtenLines(paragraphs, fallbackSize)
	const wrap = rotation === 0 && lines.some(line => mayExceed(line.width, room))
	let widest = 0
	let height = 0
	let count = 0

	for (const line of lines) {
		const wrapped = wrap && mayExceed(line.width, room) ? wrappedLineCount(line.text, line.size, line.wider, room) : 1

		widest = Math.max(widest, line.width)
		height += estimateHeight(line.size, wrapped)
		count += wrapped
	}

	const body = labelBody("t", rotation)

	if (!wrap) return { width: Math.min(room, widest + 8), height, lines: count, body, textWidth: widest }

	const limit = Math.max(estimateHeight(lines[0]?.size ?? fallbackSize), tallest)

	return {
		width: room,
		height: Math.min(limit, height),
		lines: count,
		body: { ...body, wrap: true, ...(height > limit ? { verticalOverflow: "ellipsis" as const } : {}) },
		textWidth: widest
	}
}

// Where a title placed by hand at `x` starts in a chart `chartWidth` px wide: further left where it would pass the
// chart's right edge. Its width is an estimate, so one that may just fit stays.
export function placedTitleX(fit: TitleFit, x: number, chartWidth: number): number {
	const passes = fit.body.wrap || (fit.body.rotation === 0 && mustExceed(fit.textWidth, chartWidth - x))

	return passes ? Math.min(x, chartWidth - fit.width) : x
}
