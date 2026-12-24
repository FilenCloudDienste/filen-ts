import type { PDFObject } from "mupdf"
import { at, ref } from "../fields"

// The chosen options of a list box, highlighted in the appearance MuPDF generates (it lists the options in one colour):
// a rectangle behind each chosen option's lines, inside the box's clip and before its text. Only a stream of the two
// shapes MuPDF writes is changed, and only where each line is known to belong to its option.

// The colour of a chosen option's lines.
const HIGHLIGHT = "0.600006 0.756866 0.854904 rg"
const NUMBER = String.raw`-?(?:\d+\.?\d*|\.\d+)`
// The box's clip, then the text: in standard faces, or laid out with fallback faces (y down from the box's height).
const CLIP = new RegExp(String.raw`(${NUMBER}) ${NUMBER} (${NUMBER}) ${NUMBER} re\nW\nn\n(?=BT\n|1 0 0 -1 -?0 ${NUMBER} cm\nq\n)`, "u")
const LAID_OUT = new RegExp(String.raw`^1 0 0 -1 -?0 (${NUMBER}) cm\nq\n${NUMBER} (${NUMBER}) (${NUMBER}) (${NUMBER}) re\nW n\n`, "u")
const MOVE = new RegExp(`^${NUMBER} (${NUMBER}) Td$`, "u")
const PLACE = new RegExp(String.raw`^1 0 0 -1 ${NUMBER} (${NUMBER}) Tm$`, "u")
const FONT = new RegExp(String.raw`^/\S+ (${NUMBER}) Tf$`, "u")
const SHOWN = /^\((.*)\) Tj$/su
// In a Chinese, Japanese or Korean face: four digits per character, five for one past U+FFFF.
const SHOWN_WIDE = /^<([0-9a-f]*)> Tj$/u
const COLOR = /^(?:\S+ g|\S+ \S+ \S+ rg|\S+ \S+ \S+ \S+ k)$/u
const BREAK = /\r\n?|\n/u
// Of a line in a standard face: how far it reaches below its baseline.
const DESCENT = 0.22
// Laid-out text: the line's height and its baseline's distance from the line's top, per font size.
const LINE_HEIGHT = 1.2
const ASCENT = 0.9

// A text's length as its characters shown are counted.
function shownLength(text: string): number {
	return Array.from(text).reduce((length, character) => length + (character.length > 1 ? 5 / 4 : 1), 0)
}

interface Span {
	readonly bottom: number
	readonly height: number
}

// Text in standard faces: one move per line, an option too long for the box broken into several. An option's lines are
// those that show its characters.
function plainSpans(body: string, labels: readonly string[], chosen: ReadonlySet<number>): Span[] {
	const lines: { readonly y: number; shown: number }[] = []
	let y = 0

	for (const operator of body.slice("BT\n".length).split("\n")) {
		if (operator === "ET") break

		const move = MOVE.exec(operator)
		const shown = SHOWN.exec(operator)
		const wide = SHOWN_WIDE.exec(operator)
		const last = lines.at(-1)

		if (move !== null) {
			const by = Number(move[1])

			y += by
			// The next run of the same line.
			if (by !== 0) lines.push({ y, shown: 0 })
		} else if (shown !== null && last !== undefined) last.shown += (shown[1] ?? "").replace(/\\(?:[0-7]{1,3}|.)/gsu, "x").length
		else if (wide !== null && last !== undefined) last.shown += (wide[1] ?? "").length / 4
		else if (!FONT.test(operator) && !COLOR.test(operator)) return []
	}

	const top = lines[0]?.y ?? 0
	const advance = top - (lines[1]?.y ?? top)
	const spans: Span[] = []
	let line = 1

	for (const [index, label] of labels.entries()) {
		const first = line

		for (const part of label.split(BREAK)) {
			let left = shownLength(part)

			do left -= lines[line++]?.shown ?? 0
			while (left > 0 && line < lines.length)

			if (left !== 0) return []
		}

		if (chosen.has(index)) spans.push({ bottom: top - (line - 1 + DESCENT) * advance, height: (line - first) * advance })
	}

	return spans
}

// Laid-out text: glyph ids, so what a line shows is unknown, and lines past the box are left out. Options are one line
// each when the lines drawn are as many, or when those before are too short to be broken (no glyph wider than the size).
function laidOutSpans(body: string, labels: readonly string[], chosen: ReadonlySet<number>): Span[] {
	const frame = LAID_OUT.exec(body)
	const operators = body.split("\n")
	const size = Number(FONT.exec(operators.find(operator => FONT.test(operator)) ?? "")?.[1] ?? 0)

	if (frame === null || !(size > 0)) return []

	const [height, top, width, room] = frame.slice(1).map(Number) as [number, number, number, number]
	const advance = LINE_HEIGHT * size
	let y = 0
	let last = 0

	for (const operator of operators) {
		const place = PLACE.exec(operator)
		const move = MOVE.exec(operator)

		if (place !== null) y = Number(place[1])
		else if (move !== null) y += Number(move[1])

		last = Math.max(last, y)
	}

	const drawn = Math.round((last - top - ASCENT * size) / advance) + 1
	const all = last + advance <= top + room && drawn === labels.findLastIndex(label => label.trim() !== "") + 1
	const spans: Span[] = []

	for (const [index, label] of labels.entries()) {
		if (BREAK.test(label) || (!all && label.length * size > width)) break
		if (chosen.has(index)) spans.push({ bottom: height - top - (index + 1) * advance, height: advance })
	}

	return spans
}

// Highlights the options at `chosen` (indices into `labels`) in the just generated appearance of a list box's widget.
export function highlightOptions(widget: PDFObject, labels: readonly string[], chosen: readonly number[]): void {
	const normal = ref(widget, "AP", "N")

	if (chosen.length === 0 || !normal.isStream()) return

	const bytes = normal.readStream().asUint8Array().slice()
	// One character per byte, so indices are the bytes' own.
	const stream = new TextDecoder("latin1").decode(bytes)
	const clip = CLIP.exec(stream)

	if (clip === null) return

	const start = clip.index + clip[0].length
	const body = stream.slice(start)
	// The options are listed from the box's top index on.
	const topIndex = at(widget, "TI")
	const top = topIndex.isNumber() ? Math.max(0, topIndex.asNumber()) : 0
	const rows = new Set(chosen.map(index => index - top))
	const listed = labels.slice(top)
	const spans = body.startsWith("BT") ? plainSpans(body, listed, rows) : laidOutSpans(body, listed, rows)

	if (spans.length === 0) return

	const rectangles = spans.map(span => `${clip[1] ?? "0"} ${span.bottom.toFixed(3)} ${clip[2] ?? "0"} ${span.height.toFixed(3)} re\n`)
	const highlight = new TextEncoder().encode(`q\n${HIGHLIGHT}\n${rectangles.join("")}f\nQ\n`)
	const out = new Uint8Array(bytes.length + highlight.length)

	out.set(bytes.subarray(0, start))
	out.set(highlight, start)
	out.set(bytes.subarray(start), start + highlight.length)
	normal.writeStream(out)
}
