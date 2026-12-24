import { SHEET_MAX_EDIT_CELLS, type SheetId, type SheetLocale } from "../protocol"
import { textFieldNumber, textFieldText } from "../csv/csvView"
import { defineSheetFeature, type SheetCommandContext, type SheetHandled } from "../registry"
import { textFeature, type TextSheetDocument } from "../text"
import { autoFillWrites, entryCells, fillPlan, seriesWrites, type FillWrites } from "./fill"
import { fillListsOf, fillSeries, seriesLine, type FillCalendar, type FillSourceCell } from "./series"
import { dateSerial, MAX_SERIAL_1900, serialDate, type DateParts } from "../numfmt/date"
import { inGrid } from "../data/tools"
import { flashWrites } from "./flash"

// Fill over a text file: each target takes its source's text as it is, or a number or text of its own. A field that
// reads as a plain number in the session's locale is a number, written back with the locale's decimal point (where
// that is U+066B, which the locale also reads as ".", the one the target's source field used) and an integer's zero
// padding (007, 008 give 009); a text file has no dates, so a series by dates counts in 1900-system serials.

const ARABIC_POINT = "\u066b"
// An integer written with leading zeros, its digits captured.
const PADDED = /^[-+]?(0\d+)$/

function read(document: TextSheetDocument, locale: SheetLocale | undefined, row: number, col: number): FillSourceCell {
	const text = document.text(row, col)

	if (text === "") return { kind: "empty" }

	const value = textFieldNumber(text, locale)

	if (value === null) return { kind: "text", text }

	const width = PADDED.exec(text)?.[1]?.length

	return width === undefined ? { kind: "number", value, temporal: "none" } : { kind: "number", value, temporal: "none", width }
}

// `text`, a number as written, its digits padded with zeros to `width` where it is an integer.
function padded(text: string, width: number): string {
	const digits = text.startsWith("-") ? text.slice(1) : text

	return /^\d+$/.test(digits) ? `${text.slice(0, text.length - digits.length)}${digits.padStart(width, "0")}` : text
}

const parts: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

const SERIALS: FillCalendar = {
	date: serial => ({ ...serialDate(serial, false, parts) }),
	serial: (year, month, day) => dateSerial(year, month, day, false),
	maxSerial: MAX_SERIAL_1900
}

// Writes a fill's targets as text.
function writeTexts(
	context: SheetCommandContext<TextSheetDocument>,
	sheet: SheetId,
	writes: FillWrites | "tooLarge" | null
): SheetHandled | Promise<SheetHandled> {
	if (writes === null) return null
	if (writes === "tooLarge") return { refused: { reason: "tooLarge" } }

	const set = textFeature.commands?.["cells.set"]
	const decimal = context.doc.settings.locale?.decimal ?? "."
	// A field written with "." keeps it, so a "." source never comes back with a point other programs do not read.
	const point = (i: number): string =>
		decimal === ARABIC_POINT && !context.doc.text(writes.sourceRows[i] ?? 0, writes.sourceCols[i] ?? 0).includes(ARABIC_POINT)
			? "."
			: decimal
	const inputs = writes.values.map((value, i) =>
		value.kind === "copy"
			? context.doc.text(writes.sourceRows[i] ?? 0, writes.sourceCols[i] ?? 0)
			: value.kind === "number"
				? // A field holds the text itself: round off a series' binary residue (0.1 + 0.1 * 2) as General would show it.
					// An integer carries none, and rounding it would cut a 16-digit one.
					padded(
						textFieldText(Number.isInteger(value.value) ? value.value : Number(value.value.toPrecision(15)), point(i)),
						value.width ?? 0
					)
				: value.text
	)

	if (writes.values.some(value => value.kind === "number" && !Number.isFinite(value.value))) return { refused: { reason: "tooLarge" } }

	return set === undefined
		? { refused: { reason: "unsupported" } }
		: set.run(context, { type: "cells.set", sheet, cells: { rows: writes.rows, cols: Uint16Array.from(writes.cols), inputs } })
}

export const textFillFeature = defineSheetFeature<TextSheetDocument>({
	id: "fill",
	commands: {
		"fill.auto": {
			info: { write: true },
			run: async (context, command) => {
				const handled = await writeTexts(
					context,
					command.sheet,
					autoFillWrites(
						command.source,
						command.target,
						command.mode,
						(row, col) => read(context.doc, context.doc.settings.locale, row, col),
						(cells, mode, backward) =>
							fillSeries(
								cells,
								mode,
								backward,
								undefined,
								fillListsOf(context.doc.settings.locale?.numFmt, context.doc.settings.fillLists)
							)
					)
				)

				if (handled !== null && !("refused" in handled))
					context.changes.select(command.sheet, {
						activeRow: command.source.startRow,
						activeCol: command.source.startCol,
						ranges: [command.target]
					})

				return handled
			}
		},
		"fill.series": {
			info: { write: true },
			run: (context, command) => {
				const locale = context.doc.settings.locale
				const stop = command.options.stop === null ? null : textFieldNumber(command.options.stop.trim(), locale)

				if (command.options.stop !== null && stop === null) return { refused: { reason: "unsupported", detail: "stop" } }

				const options = { ...command.options, stop }

				return writeTexts(
					context,
					command.sheet,
					seriesWrites(
						command.range,
						command.orientation,
						(row, col) => read(context.doc, locale, row, col),
						cells => seriesLine(cells, options, SERIALS, fillListsOf(locale?.numFmt, context.doc.settings.fillLists))
					)
				)
			}
		},
		"fill.flash": {
			info: { write: true },
			run: (context, command) => {
				const { sheet, range, col } = command

				if (!inGrid(range)) return { refused: { reason: "tooLarge" } }
				if (col < range.startCol || col > range.endCol) return { refused: { reason: "unsupported", detail: "flashColumn" } }

				const last = Math.min(range.endRow, context.doc.rows.length - 1)

				if ((last - range.startRow + 1) * (range.endCol - range.startCol + 1) > SHEET_MAX_EDIT_CELLS)
					return { refused: { reason: "tooLarge" } }

				const writes =
					last < range.startRow ? null : flashWrites({ ...range, endRow: last }, col, (row, at) => context.doc.text(row, at))

				if (writes === null) return { refused: { reason: "noPattern" } }

				const set = textFeature.commands?.["cells.set"]

				return set === undefined
					? { refused: { reason: "unsupported" } }
					: set.run(context, {
							type: "cells.set",
							sheet,
							cells: {
								rows: Uint32Array.from(writes.rows),
								cols: new Uint16Array(writes.rows.length).fill(col),
								inputs: writes.texts
							}
						})
			}
		},
		"fill.copy": {
			info: { write: true },
			run: (context, command) => {
				const plan = fillPlan(command.ranges, command.direction)

				if (plan === null) return null
				if (plan === "tooLarge") return { refused: { reason: "tooLarge" } }

				const inputs = Array.from(plan.rows, (_, i) => context.doc.text(plan.sourceRows[i] ?? 0, plan.sourceCols[i] ?? 0))
				const set = textFeature.commands?.["cells.set"]

				return set === undefined
					? { refused: { reason: "unsupported" } }
					: set.run(context, {
							type: "cells.set",
							sheet: command.sheet,
							cells: { rows: plan.rows, cols: Uint16Array.from(plan.cols), inputs }
						})
			}
		},
		"fill.entry": {
			info: { write: true },
			run: (context, command) => {
				// A text file merges nothing.
				const cells = entryCells(command.ranges, new Uint32Array(0), command.entry, command.from)
				const set = textFeature.commands?.["cells.set"]

				if (cells === null) return null
				if (cells === "tooLarge") return { refused: { reason: "tooLarge" } }

				return set === undefined
					? { refused: { reason: "unsupported" } }
					: set.run(context, { type: "cells.set", sheet: command.sheet, cells })
			}
		}
	}
})
