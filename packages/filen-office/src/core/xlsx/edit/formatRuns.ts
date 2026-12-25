import type { SheetFormatPatch } from "../../sheet/protocol"
import type { XlsxFont, XlsxRichRun } from "../model/types"
import type { XlsxDocument } from "./document"

// The fonts of rich text whose cell is formatted. A run's font is its own (ECMA-376 Part 1 §18.4.7), so what an edit
// gives the cell's font the runs take too, as in Excel. An OpenDocument span takes from its cell what it does not set
// (ODF 1.3 Part 3 §16.2): there its own value goes.

type FontKey = keyof XlsxFont

// What changes as one: a font's name with what tells of that name.
const PARTS: readonly (readonly [FontKey, ...FontKey[]])[] = [
	["name", "family", "charset", "scheme"],
	["size"],
	["bold"],
	["italic"],
	["strike"],
	["underline"],
	["vertAlign"],
	["color"],
	["outline"],
	["shadow"],
	["condense"],
	["extend"]
]

const PATCHED = [
	["font", "name"],
	["size", "size"],
	["bold", "bold"],
	["italic", "italic"],
	["strike", "strike"],
	["underline", "underline"],
	["script", "vertAlign"],
	["color", "color"]
] as const

// The parts of a font a patch gives, whatever the cell's was.
export function patchedParts(patch: SheetFormatPatch): ReadonlySet<FontKey> {
	return new Set(PATCHED.filter(([key]) => patch[key] !== undefined).map(([, part]) => part))
}

// A font's value, "" for none and for an effect that is off.
function valueOf(font: XlsxFont, key: FontKey): string {
	const value = font[key]

	if (value === undefined || value === false || value === "none" || value === "baseline") return ""

	return typeof value === "object" && value.auto === true ? "" : JSON.stringify(value)
}

function differs(a: XlsxFont, b: XlsxFont, part: readonly FontKey[]): boolean {
	return part.some(key => valueOf(a, key) !== valueOf(b, key))
}

// Neighbours in one font as one run, as a document written with them reads back.
export function joinedRuns(runs: readonly XlsxRichRun[]): XlsxRichRun[] {
	const out: XlsxRichRun[] = []

	for (const run of runs) {
		const last = out[out.length - 1]

		if (last !== undefined && JSON.stringify(last.font) === JSON.stringify(run.font))
			out[out.length - 1] = { ...last, text: last.text + run.text }
		else out.push(run)
	}

	return out
}

// Runs as an OpenDocument cell's paragraphs hold them: a line end is where one paragraph ends and the next begins, which
// carries no look of its own (text:p, ODF 1.3 Part 3 §5.1.3), so the line ends a run starts with go to the run before it
// (those before any text to the cell's own, no span's); neighbours in one font are one span, a run of no text is none.
export function paragraphRuns(runs: readonly XlsxRichRun[]): XlsxRichRun[] {
	const out: XlsxRichRun[] = []

	for (const run of runs) {
		const previous = out[out.length - 1]
		// A run's text may hold a line end as Excel's escape of it (decodeXstring).
		const breaks = /^(?:\n|_x000A_)*/i.exec(run.text)?.[0].length ?? 0

		if (breaks > 0) {
			const ends = run.text.slice(0, breaks)

			if (previous === undefined) out.push({ text: ends, font: null })
			else out[out.length - 1] = { ...previous, text: previous.text + ends }
		}

		if (breaks < run.text.length) out.push(breaks === 0 ? run : { ...run, text: run.text.slice(breaks) })
	}

	return joinedRuns(out)
}

export class RunPatcher {
	private readonly document: XlsxDocument
	private readonly given: ReadonlySet<FontKey>
	private readonly done = new Map<string, number>()

	// `given`: the parts the runs take even where the cell's font has them already.
	constructor(document: XlsxDocument, given: ReadonlySet<FontKey>) {
		this.document = document
		this.given = given
	}

	// The shared string a cell holding `index` holds once its format `before` became `after`: `index` where no run
	// changes, else one appended.
	string(index: number, before: number, after: number): number {
		const { sharedStrings, styles, changes } = this.document.workbook
		const from = styles.cellXfs[before]?.fontId ?? 0
		const to = styles.cellXfs[after]?.fontId ?? 0

		if ((from === to && this.given.size === 0) || !sharedStrings.isRich(index)) return index

		const key = `${String(index)}:${String(from)}:${String(to)}`
		let next = this.done.get(key)

		if (next === undefined) {
			// A font the workbook lacks shows as the first one, which a format made from it names.
			const old = styles.fonts[from] ?? styles.fonts[0] ?? {}
			const cell = styles.fonts[to] ?? styles.fonts[0] ?? {}
			const parts = PARTS.filter(part => this.given.has(part[0]) || differs(old, cell, part))
			const runs = sharedStrings.runs(index) ?? []
			const patched = runs.map(run => this.run(run, cell, parts))

			next = index

			if (patched.some((run, k) => run !== runs[k])) {
				next = sharedStrings.append(sharedStrings.text(index), joinedRuns(patched))
				changes.sharedStringsAppended()
			}

			this.done.set(key, next)
		}

		return next
	}

	private run(run: XlsxRichRun, cell: XlsxFont, parts: readonly (readonly FontKey[])[]): XlsxRichRun {
		const own = run.font

		// The cell's font.
		if (own === null) return run

		const spans = this.document.workbook.format === "ods"
		const changed = parts.filter(part => (spans ? part.some(key => own[key] !== undefined) : differs(own, cell, part)))

		if (changed.length === 0) return run

		const keys = changed.flat()
		const font = Object.fromEntries([
			...Object.entries(own).filter(([key]) => !keys.includes(key as FontKey)),
			...(spans ? [] : keys.filter(key => cell[key] !== undefined).map(key => [key, cell[key]] as const))
		]) as XlsxFont

		return { ...run, font: Object.keys(font).length === 0 ? null : font }
	}
}
