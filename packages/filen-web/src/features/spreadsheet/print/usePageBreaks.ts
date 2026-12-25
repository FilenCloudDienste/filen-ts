import { useEffect, useState } from "react"
import type { SheetAxisLayout, SheetId, SheetLayout, SheetRange } from "@filen/office/core/sheet"
import { DEFAULT_PAGE_SETUP, type SheetPageSetup } from "@filen/office/core/sheet/print"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { printedNotes, printedObjects, printRanges } from "@filen/office/react/sheet/print"
import { pageBreakLines, type PageBreakLines } from "@/features/spreadsheet/print/pageBreaks"
import { log } from "@/lib/log"

interface PageBreakRequest {
	readonly session: SheetGridModel["session"]
	readonly sheet: SheetId
	readonly layout: SheetLayout
}

// What the pages are cut from; of the layout, only the columns (and the rows, when the file gives none of its own).
interface PageBreakInputs {
	readonly layout: SheetLayout
	readonly setup: SheetPageSetup
	readonly ranges: readonly SheetRange[]
	readonly rows: SheetAxisLayout
}

// As layOutPrint cuts its pages: the same used range, objects, shown notes and row heights.
async function readInputs({ session, sheet, layout }: PageBreakRequest): Promise<PageBreakInputs> {
	const [settings, rows] = await Promise.all([session.query("print.settings", { sheet }), session.query("print.rows", { sheet })])
	const { setup, used } = settings ?? { setup: DEFAULT_PAGE_SETUP, used: null }
	const notes = setup.cellComments === "asDisplayed" ? await session.query("print.notes", { sheet }) : []
	const ranges = printRanges(
		setup.printArea ?? (used === null ? [] : [used]),
		used,
		printedObjects(layout, setup),
		printedNotes(notes, setup),
		layout,
		rows ?? layout.rows
	)

	return { layout, setup, ranges, rows: rows ?? layout.rows }
}

function sameNumbers(a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): boolean {
	if (a === undefined || b === undefined || a.length !== b.length) return a === b

	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false

	return true
}

// Styles aside: the pages do not depend on them.
function sameSizes(a: SheetAxisLayout, b: SheetAxisLayout): boolean {
	return (
		a === b ||
		(a.defaultSize === b.defaultSize &&
			sameNumbers(a.indices, b.indices) &&
			sameNumbers(a.sizes, b.sizes) &&
			sameNumbers(a.flags, b.flags) &&
			sameNumbers(a.counts, b.counts))
	)
}

function sameInputs(a: PageBreakInputs, b: PageBreakInputs): boolean {
	return (
		a.layout.sheet === b.layout.sheet &&
		JSON.stringify([a.setup, a.ranges]) === JSON.stringify([b.setup, b.ranges]) &&
		sameSizes(a.layout.cols, b.layout.cols) &&
		sameSizes(a.rows, b.rows)
	)
}

// Reads the lines of the sheet last asked for (null: none) and shows them. One read at a time: what is asked for during
// one waits for it to settle, only the last of it. Inputs that come back the same show the same lines again.
function pageBreakReader(show: (lines: PageBreakLines) => void): (request: PageBreakRequest | null) => void {
	let wanted: PageBreakRequest | null = null
	let reading = false
	let held: { readonly inputs: PageBreakInputs; readonly lines: PageBreakLines } | null = null

	const next = (): void => {
		const request = wanted

		if (reading || request === null) return

		reading = true

		void readInputs(request)
			.then(inputs => {
				if (wanted !== request) return

				if (held === null || !sameInputs(held.inputs, inputs)) {
					held = { inputs, lines: pageBreakLines(request.sheet, inputs.layout, inputs.setup, inputs.ranges, inputs.rows) }
				}

				show(held.lines)
			})
			.catch((error: unknown) => {
				log.warn("preview", "spreadsheet page breaks failed", error)
			})
			.finally(() => {
				reading = false

				if (wanted === request) wanted = null

				next()
			})
	}

	return request => {
		wanted = request

		if (request === null) held = null

		next()
	}
}

// Page Break Preview's lines, read while `enabled` (the used range is found over every cell) and again whenever the
// layout or, by `edits`, the cells change; null until read. The last ones stand while the next are read.
export function usePageBreaks(
	model: Pick<SheetGridModel, "session">,
	sheet: SheetId,
	layout: SheetLayout | null,
	edits: number,
	enabled: boolean
): PageBreakLines | null {
	const [held, setHeld] = useState<PageBreakLines | null>(null)
	const [read] = useState(() => pageBreakReader(setHeld))

	useEffect(() => {
		read(enabled && layout?.sheet === sheet ? { session: model.session, sheet, layout } : null)
	}, [enabled, edits, layout, model, read, sheet])

	useEffect(
		() => () => {
			read(null)
		},
		[read]
	)

	return enabled && held?.sheet === sheet ? held : null
}
