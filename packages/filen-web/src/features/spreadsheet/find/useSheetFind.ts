import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { SheetId, SheetQueryRequest, SheetRange } from "@filen/office/core/sheet"
import { selectionContains, singleCell, type SheetGridHandle, type SheetGridSnapshot } from "@filen/office/react/sheet"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { closeSheetFind } from "@/features/spreadsheet/find/findState"
import { SHEET_FIND_LIMIT, matchAt, matchNear, walkOrder, type SheetFindCell } from "@/features/spreadsheet/find/sheetFind.logic"

// Find and Replace on the grid, as the find bar drives it (DocxFindField's controls): the session finds (in its
// worker), from the active cell on as Excel's Find Next goes, and the bar keeps the matches and steps through them,
// selecting each match's cell. Past the most one find lists, the matches are a window from the cell it stands on:
// stepping off either end finds the next window from there. The matches are found again when the file changes, the
// options change or (searching one sheet) the sheet does.
//
// The bar shows the search last asked for, answered or not: until its answer comes, another query's matches are not
// shown (nor stepped through or replaced), while the same query's stay up.

export interface SheetFindOptions {
	readonly wholeCell: boolean
	readonly lookIn: SheetQueryRequest<"find">["lookIn"]
	readonly within: "sheet" | "workbook"
	// Excel's "Search: By Columns".
	readonly byColumns: boolean
	// Excel's "Choose Format From Cell": the format taken from a cell when chosen (its key, from the find.format query),
	// and the cell it was taken from; an empty search then finds every cell of it.
	readonly format: { readonly cell: SheetFindCell; readonly key: string } | null
}

// Where a find goes from: a cell, and the match to stand on: the first at it or after it, or the last before it.
interface FindStart {
	readonly cell: SheetFindCell
	readonly start: "at" | "after" | "before"
}

// A search asked for. A newer one makes its answer stale.
interface Search {
	readonly query: string
	readonly caseSensitive: boolean
	// The selection searched (one of several cells, as Excel searches it), or none: the whole sheet or workbook.
	readonly within: readonly SheetRange[] | undefined
	// Whether its answer selects the match it stands on, and where it goes from (by default the active cell).
	readonly jump: boolean
	readonly from: FindStart | undefined
	// The sheet shown, what to search, and the version the grid held, when it was sent.
	readonly sheet: SheetId | null
	readonly key: string
	readonly version: number
}

interface Found {
	// The search these answer.
	readonly search: Search
	readonly cells: Uint32Array
	readonly more: boolean
	readonly active: number
	// The session version the matches reflect.
	readonly version: number
}

const NO_SEARCH: Search = {
	query: "",
	caseSensitive: false,
	within: undefined,
	jump: false,
	from: undefined,
	sheet: null,
	key: "",
	version: -1
}

const NONE: Found = { search: NO_SEARCH, cells: new Uint32Array(0), more: false, active: -1, version: -1 }

function sameText(a: Search, b: Search): boolean {
	return a.query === b.query && a.caseSensitive === b.caseSensitive
}

// What finding reads of the grid (the selection at the time of a find, from the model).
export const FIND_FIELDS = ["sheet", "sheets", "state"] as const

type FindFields = (typeof FIND_FIELDS)[number]

export function useSheetFind({
	grid,
	gridRef,
	canEdit,
	options
}: {
	grid: GridFields<FindFields>
	gridRef: RefObject<SheetGridHandle | null>
	canEdit: boolean
	options: SheetFindOptions
}): DocxFindControls {
	const { t } = useTranslation("preview")
	const { model } = grid
	const [found, setFound] = useState<Found>(NONE)
	const [asked, setAsked] = useState<Search>(NO_SEARCH)
	// The same, for what runs between renders.
	const latest = useRef<Search>(NO_SEARCH)
	const scope: SheetQueryRequest<"find">["scope"] = options.within === "workbook" ? "workbook" : { sheet: grid.sheet }
	const format = options.format?.key
	const key = `${options.within}:${options.lookIn}:${String(options.wholeCell)}:${String(options.byColumns)}:${
		options.within === "sheet" ? String(grid.sheet) : ""
	}:${format ?? ""}`
	const order = grid.sheets.map(sheet => sheet.id)
	// Whether the selection is more than one cell (a merge is one): what a sheet search searches, as in Excel.
	const several = ({ selection, layout }: SheetGridSnapshot): boolean =>
		!singleCell(selection, layout === null ? [] : model.merges(layout))

	const go = (cell: SheetFindCell): void => {
		const show = (): void => {
			gridRef.current?.goTo({ row: cell.row, col: cell.col })
		}
		const snapshot = model.getSnapshot()

		// Searching a selection keeps it: the active cell moves inside it.
		if (cell.sheet === snapshot.sheet && several(snapshot) && selectionContains(snapshot.selection, cell.row, cell.col)) {
			model.select({ ...snapshot.selection, active: { row: cell.row, col: cell.col } })
			gridRef.current?.reveal({ row: cell.row, col: cell.col })

			return
		}

		if (cell.sheet === snapshot.sheet) {
			show()

			return
		}

		void model.commitEditing(null).then(done => {
			if (done) {
				model.setSheet(cell.sheet)
				show()
				// The sheet's view is laid out in the next frame: its cell is brought into view then.
				requestAnimationFrame(show)
			}
		})
	}

	const ask = (search: Search): void => {
		latest.current = search
		setAsked(search)
	}

	const clear = (): void => {
		ask(NO_SEARCH)
		setFound(NONE)
	}

	// Finds `query` from `from` (by default at the active cell), and `jump` selects the match it stands on.
	const run = (
		query: string,
		caseSensitive: boolean,
		within: readonly SheetRange[] | undefined,
		jump: boolean,
		from?: FindStart
	): void => {
		// A format alone is a search: every cell of that format.
		if (query === "" && format === undefined) {
			clear()

			return
		}

		const snapshot = model.getSnapshot()
		const search: Search = { query, caseSensitive, within, jump, from, sheet: snapshot.sheet, key, version: snapshot.state.version }

		ask(search)

		const { cell, start } = from ?? {
			cell: { sheet: snapshot.sheet, row: snapshot.selection.active.row, col: snapshot.selection.active.col },
			start: "at"
		}

		model.session
			.query("find", {
				scope,
				...(within !== undefined && options.within === "sheet" && { within }),
				text: query,
				matchCase: caseSensitive,
				wholeCell: options.wholeCell,
				lookIn: options.lookIn,
				byColumns: options.byColumns,
				...(format !== undefined && { format }),
				from: cell,
				start,
				limit: SHEET_FIND_LIMIT
			})
			.then(
				result => {
					if (latest.current !== search) {
						return
					}

					const total = Math.floor(result.cells.length / 3)
					// The first match the walk found, or (before `cell`) the last.
					const at = start === "before" ? total - 1 : 0
					// Every match listed: in walk order from the start, as the count numbers them.
					const whole = result.more ? null : walkOrder(result.cells, order, options.byColumns)
					const cells = whole?.cells ?? result.cells
					const active = total === 0 ? -1 : whole === null ? at : (at - whole.shift + total) % total

					setFound({ search, cells, more: result.more, active, version: result.version })

					const match = matchAt(cells, active)

					if (jump && match !== null) {
						go(match)
					}
				},
				() => {
					if (latest.current === search) {
						setFound({ ...NONE, search })
					}
				}
			)
	}

	// Found again when the file changed under the matches, or what to search did (a format cleared with no text
	// clears its matches): the search last asked for, which goes on to its match where it was not answered yet.
	useEffect(() => {
		const search = latest.current

		if (
			(search === NO_SEARCH && format === undefined) ||
			(search.key === key && Math.max(search.version, found.version) >= grid.state.version)
		) {
			return
		}

		// Another sheet is searched within its own selection, not the one searched before.
		const snapshot = model.getSnapshot()
		const { sheet, selection } = snapshot
		const within =
			search.sheet === sheet ? search.within : options.within === "sheet" && several(snapshot) ? selection.ranges : undefined
		const unanswered = found.search !== search
		// Nor is it searched from a cell of that one.
		const from = unanswered && (options.within === "workbook" || search.from?.cell.sheet === sheet) ? search.from : undefined

		run(search.query, search.caseSensitive, within, unanswered && search.jump, from)
	})

	// The matches of another query are not those of the one asked for.
	const shown = sameText(found.search, asked)
	const count = shown ? Math.floor(found.cells.length / 3) : 0

	return {
		query: asked.query,
		caseSensitive: asked.caseSensitive,
		count,
		capped: shown && found.more,
		pending: !shown,
		active: shown ? found.active : -1,
		search: (query, caseSensitive) => {
			const snapshot = model.getSnapshot()

			run(query, caseSensitive, options.within === "sheet" && several(snapshot) ? snapshot.selection.ranges : undefined, true)
		},
		step: direction => {
			if (count === 0) {
				return
			}

			// Excel's Find Next goes from the active cell: on a match, to the one beside it; elsewhere (moved away, or
			// the match edited away), to the nearest the step's way. Past either end of a window, or away from its
			// matches, the next window from the active cell.
			const snapshot = model.getSnapshot()
			const here = { sheet: snapshot.sheet, row: snapshot.selection.active.row, col: snapshot.selection.active.col }
			const current = matchAt(found.cells, found.active)
			const on = current !== null && current.sheet === here.sheet && current.row === here.row && current.col === here.col
			const next = on ? found.active + direction : found.more ? -1 : matchNear(found.cells, order, here, direction, options.byColumns)

			if (found.more && (next < 0 || next >= count)) {
				run(asked.query, asked.caseSensitive, asked.within, true, { cell: here, start: direction > 0 ? "after" : "before" })

				return
			}

			const active = (next + count) % count
			const cell = matchAt(found.cells, active)

			setFound({ ...found, active })

			if (cell !== null) {
				go(cell)
			}
		},
		close: () => {
			clear()
			closeSheetFind(model)
			gridRef.current?.focus()
		},
		replace: {
			// Replace rewrites typed cell contents: matches found in notes or comments are not what it would change.
			disabled: !canEdit || options.lookIn === "notes" || options.lookIn === "comments",
			one: replacement => {
				const cell = shown ? matchAt(found.cells, found.active) : null

				if (cell === null) {
					return
				}

				const { query, caseSensitive, within } = found.search

				void model.intent()
				void model
					.command({
						type: "find.replace",
						scope,
						text: query,
						replacement,
						matchCase: caseSensitive,
						wholeCell: options.wholeCell,
						cells: Uint32Array.of(cell.sheet, cell.row, cell.col),
						...(within !== undefined && { within }),
						...(format !== undefined && { format })
					})
					.then(() => {
						const search = latest.current

						// On to the next match, unless another search was asked for meanwhile. No key: the effect above sends
						// it, with the options as they are by then.
						if (search !== NO_SEARCH && sameText(search, found.search)) {
							ask({ ...search, jump: true, from: { cell, start: "after" }, key: "" })
						}
					})
			},
			all: replacement => {
				if (count === 0) {
					return
				}

				const { query, caseSensitive, within } = found.search

				void model.intent()
				void model
					.command({
						type: "find.replace",
						scope,
						text: query,
						replacement,
						matchCase: caseSensitive,
						wholeCell: options.wholeCell,
						...(within !== undefined && { within }),
						...(format !== undefined && { format })
					})
					.then(result => {
						// A refusal is reported by the grid, and what is left to find is found again with the change.
						if (result.ok && result.replaced !== undefined) {
							toast.success(t("previewOfficeReplacedCount", { count: result.replaced }))
						}
					})
			}
		}
	}
}
