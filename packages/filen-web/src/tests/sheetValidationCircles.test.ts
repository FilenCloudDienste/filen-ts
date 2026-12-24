// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type {
	SheetAbortSignal,
	SheetAxisLayout,
	SheetInvalidCells,
	SheetInvalidResume,
	SheetLayout,
	SheetRange,
	SheetSessionApi
} from "@filen/office/core/sheet"
import {
	createGridAxis,
	DEFAULT_THEME,
	gridView,
	paintScene,
	type GridCanvas,
	type GridPaintScene,
	type GridRect,
	type SheetGridModel,
	type SheetGridState
} from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { useSheetConditional } from "@/features/spreadsheet/data/cfExtension"
import { CIRCLE_COLOR, circlesLayer } from "@/features/spreadsheet/data/dvCircles"
import type { SheetRibbonCommands } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetRibbonActions } from "@/features/spreadsheet/toolbar/sheetToolbar"
import { ribbonShape, useRibbonRelay } from "@/features/spreadsheet/toolbar/ribbonRelay"

const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }))

vi.mock("sonner", () => ({ toast }))

// Circle invalid data: the circles drawn around the cells the session marks (those off screen or hidden skipped), and
// the ribbon's commands reaching the toolbar through the relay.

// `clips`: the rectangle each stroke was clipped to, with the circles in it (where each starts).
function recorder(): {
	canvas: GridCanvas
	moves: { x: number; y: number }[]
	strokes: number
	clips: { clip: GridRect | null; starts: { x: number; y: number }[] }[]
} {
	const moves: { x: number; y: number }[] = []
	const clips: { clip: GridRect | null; starts: { x: number; y: number }[] }[] = []
	const state = { strokes: 0 }
	const saved: (GridRect | null)[] = []
	let clip: GridRect | null = null
	let rects: GridRect[] = []
	let starts: { x: number; y: number }[] = []
	const canvas = {
		fillStyle: "",
		strokeStyle: "",
		lineWidth: 1,
		font: "",
		textAlign: "left",
		textBaseline: "top",
		beginPath: () => {
			rects = []
			starts = []
		},
		clip: () => {
			clip = rects[0] ?? null
		},
		clearRect: () => undefined,
		createPattern: () => null,
		fillRect: () => undefined,
		fillText: () => undefined,
		lineTo: () => undefined,
		measureText: () => ({ width: 0 }),
		moveTo: (x: number, y: number) => {
			moves.push({ x, y })
			starts.push({ x, y })
		},
		rect: (x: number, y: number, width: number, height: number) => {
			rects.push({ x, y, width, height })
		},
		restore: () => {
			clip = saved.pop() ?? null
		},
		rotate: () => undefined,
		save: () => {
			saved.push(clip)
		},
		setLineDash: () => undefined,
		setTransform: () => undefined,
		stroke: () => {
			state.strokes++
			// A path still holding the clip's rectangle would draw it.
			if (rects.length > 0) throw new Error("A rectangle was stroked")

			clips.push({ clip, starts })
		},
		translate: () => undefined
	} satisfies GridCanvas

	return {
		canvas,
		moves,
		clips,
		get strokes() {
			return state.strokes
		}
	}
}

function axisLayout(defaultSize: number): SheetAxisLayout {
	return {
		defaultSize,
		indices: new Uint32Array(0),
		sizes: new Float32Array(0),
		styles: new Uint32Array(0),
		flags: new Uint16Array(0)
	}
}

// A sheet without headings of 20 by 60 px cells, 400 by 200 px of it on show.
function sheetScene({
	pane = null,
	split = null,
	merges = [],
	top = 0,
	left = 0
}: {
	pane?: SheetLayout["pane"]
	split?: SheetLayout["split"]
	merges?: SheetRange[]
	top?: number
	left?: number
}): GridPaintScene {
	const layout: SheetLayout = {
		sheet: 1,
		version: 1,
		rowCount: 100,
		colCount: 50,
		rows: axisLayout(20),
		cols: axisLayout(60),
		merges: new Uint32Array(0),
		pane,
		split,
		zoom: 100,
		gridLines: true,
		headings: false,
		rightToLeft: false,
		protection: null
	}
	const axes = { rows: createGridAxis(layout.rows, 100, 1), cols: createGridAxis(layout.cols, 50, 1), scale: 1 }

	return paintScene({
		model: { merges: () => merges } as unknown as SheetGridModel,
		sheet: 1,
		layout,
		view: gridView(axes, layout, { top, left }, 400, 200),
		theme: DEFAULT_THEME,
		scale: 1,
		pixelRatio: 1,
		rightToLeft: false
	})
}

// Where each pane's circles start, by the pane's clip.
function circledIn(scene: GridPaintScene, cells: readonly (readonly [number, number])[]) {
	const record = recorder()

	circlesLayer(Uint32Array.from(cells.flat())).paint(record.canvas, scene)

	return record.clips
}

describe("validation circles", () => {
	it("draws none for a cell scrolled behind the frozen rows or columns", () => {
		const scene = sheetScene({ pane: { firstRow: 0, firstCol: 0, rows: 2, cols: 1, topRow: 2, leftCol: 1 }, top: 40, left: 60 })

		// Row 3 and column 1 are behind the frozen ones; (0, 0), (0, 3) and (5, 3) show.
		expect(
			circledIn(scene, [
				[3, 3],
				[3, 0],
				[0, 1],
				[5, 1],
				[0, 0],
				[0, 3],
				[5, 3]
			])
		).toEqual([
			{ clip: { x: 0, y: 0, width: 60, height: 40 }, starts: [{ x: 63, y: 10 }] },
			{ clip: { x: 60, y: 0, width: 340, height: 40 }, starts: [{ x: 183, y: 10 }] },
			{ clip: { x: 60, y: 40, width: 340, height: 160 }, starts: [{ x: 183, y: 70 }] }
		])
	})

	it("circles a merge that starts off screen, and one across the frozen edge, where it is drawn", () => {
		const above: SheetRange = { startRow: 2, startCol: 1, endRow: 5, endCol: 1 }
		const pane = { firstRow: 0, firstCol: 0, rows: 1, cols: 0, topRow: 1, leftCol: 0 }

		// Rows 3 to 5 of it show, below the frozen row.
		expect(circledIn(sheetScene({ pane, merges: [above], top: 40 }), [[2, 1]])).toEqual([
			{ clip: { x: 0, y: 20, width: 400, height: 180 }, starts: [{ x: 123, y: 40 }] }
		])

		const across: SheetRange = { startRow: 0, startCol: 1, endRow: 2, endCol: 1 }
		const both = [
			{ clip: { x: 0, y: 0, width: 400, height: 20 }, starts: [{ x: 123, y: 30 }] },
			{ clip: { x: 0, y: 20, width: 400, height: 180 }, starts: [{ x: 123, y: 30 }] }
		]

		expect(circledIn(sheetScene({ pane, merges: [across] }), [[0, 1]])).toEqual(both)
		// Scrolled past, only its frozen part is left.
		expect(circledIn(sheetScene({ pane, merges: [across], top: 40 }), [[0, 1]])).toEqual(both.slice(0, 1))
	})

	it("circles a cell in each of a split window's panes showing it", () => {
		const scene = sheetScene({ split: { x: 0, y: 100, firstRow: 0, firstCol: 0, topRow: 0, leftCol: 0 } })

		expect(circledIn(scene, [[2, 1]])).toEqual([
			{ clip: { x: 0, y: 0, width: 400, height: 100 }, starts: [{ x: 123, y: 50 }] },
			{ clip: { x: 0, y: 100, width: 400, height: 100 }, starts: [{ x: 123, y: 150 }] }
		])
	})

	it("circles each marked cell on screen and skips hidden and off-screen ones", () => {
		const boxes = new Map<string, GridRect | null>([
			["0,0", { x: 0, y: 0, width: 100, height: 20 }],
			["1,0", null],
			["5000,0", { x: 0, y: 100_000, width: 100, height: 20 }],
			["2,3", { x: 300, y: 40, width: 60, height: 20 }]
		])
		const layer = circlesLayer(Uint32Array.from([0, 0, 1, 0, 5000, 0, 2, 3]))
		const record = recorder()
		const segment = { first: 0, last: 29, start: 0, end: 600, lead: false }
		const scene = {
			scale: 1,
			view: { width: 800, height: 600 },
			model: { merges: () => [] },
			panes: [{ rows: segment, cols: { ...segment, end: 800 }, clip: { x: 0, y: 0, width: 800, height: 600 } }],
			cellBox: (row: number, col: number) => boxes.get(`${String(row)},${String(col)}`) ?? null
		}

		layer.paint(record.canvas, scene as unknown as Parameters<typeof layer.paint>[1])

		expect(layer.stage).toBe("chrome")
		expect(record.canvas.strokeStyle).toBe(CIRCLE_COLOR)
		// One ellipse per cell shown, each started at its right edge past the cell's.
		expect(record.moves).toEqual([
			{ x: 103, y: 10 },
			{ x: 363, y: 50 }
		])
		expect(record.strokes).toBe(1)
	})

	it("passes Circle invalid data, What-If and the formula tools through the ribbon relay", () => {
		let circled = 0
		let traced = 0
		let cleared = 0
		const commands: SheetRibbonCommands = {
			validationCircles: {
				circle: () => {
					circled++
				},
				clear: () => {
					cleared++
				}
			},
			whatIf: { run: () => undefined, scenarios: true, dataTable: false },
			formulaTools: {
				insertFunction: undefined,
				tracePrecedents: () => {
					traced++
				},
				traceDependents: undefined,
				removeArrows: undefined,
				errorChecking: undefined,
				arrowsShown: false
			},
			pageBreakPreview: { shown: false, toggle: () => undefined }
		}
		const actions = { commands } as unknown as SheetRibbonActions
		const { result } = renderHook(() => useRibbonRelay(actions))
		const relayed = result.current.commands

		relayed.validationCircles?.circle()
		relayed.validationCircles?.clear?.()
		relayed.formulaTools?.tracePrecedents?.()

		expect([circled, cleared, traced]).toEqual([1, 1, 1])
		expect(relayed.formulaTools?.insertFunction).toBeUndefined()
		expect(relayed.whatIf?.scenarios).toBe(true)
		expect(relayed.pageBreakPreview?.shown).toBe(false)
		// A change the ribbon shows gives it new actions.
		expect(ribbonShape(commands)).not.toBe(
			ribbonShape({ ...commands, validationCircles: { circle: () => undefined, clear: undefined } })
		)
		expect(ribbonShape(commands)).not.toBe(ribbonShape({ ...commands, pageBreakPreview: { shown: true, toggle: () => undefined } }))
	})
})

// One validation.invalid query the session was asked, answered by the test.
interface Asked {
	readonly sheet: number
	readonly resume: SheetInvalidResume | undefined
	readonly signal: SheetAbortSignal | undefined
	resolve(found: SheetInvalidCells): void
	reject(): void
}

function circling() {
	const asked: Asked[] = []
	const session = {
		query: (name: string, request: { sheet: number; resume?: SheetInvalidResume }, options?: { signal?: SheetAbortSignal }) => {
			if (name !== "validation.invalid") return Promise.resolve(null)

			return new Promise((resolve, reject) => {
				asked.push({
					sheet: request.sheet,
					resume: request.resume,
					signal: options?.signal,
					resolve,
					reject: () => {
						reject(new Error("failed"))
					}
				})
			})
		}
	} as unknown as SheetSessionApi
	const model = { kind: "xlsx" } as unknown as SheetGridModel
	const hook = renderHook(
		({ sheet, edits }: { sheet: number; edits: number }) =>
			useSheetConditional({
				grid: {
					sheet,
					edits,
					selection: { active: { row: 0, col: 0 }, ranges: [] },
					editing: null
				} as unknown as SheetGridState,
				model,
				gridRef: { current: null },
				session,
				canEdit: true,
				text: false,
				run: () => undefined
			}),
		{ initialProps: { sheet: 1, edits: 0 } }
	)

	return { asked, hook }
}

async function answer(
	query: Asked | undefined,
	cells: number[],
	more = false,
	resume: SheetInvalidResume | null = null,
	unfinished = false
): Promise<void> {
	await act(async () => {
		query?.resolve({ cells: Uint32Array.from(cells), more, unfinished, resume })
		await Promise.resolve()
	})
}

describe("Circle invalid data in the sheet", () => {
	it("reads again after an edit and on another sheet, dropping a stale read, until cleared", async () => {
		toast.info.mockClear()

		const { asked, hook } = circling()

		expect(asked).toHaveLength(0)
		expect(hook.result.current.grid?.layers).toBeUndefined()

		act(() => {
			hook.result.current.ribbon?.validationCircles?.circle()
		})
		expect(asked.map(query => query.sheet)).toEqual([1])
		await answer(asked[0], [0, 0, 2, 3])
		expect(hook.result.current.grid?.layers).toHaveLength(1)
		expect(toast.info).not.toHaveBeenCalled()

		// An edit reads again; another edit before the answer aborts the read it no longer wants.
		hook.rerender({ sheet: 1, edits: 1 })
		hook.rerender({ sheet: 1, edits: 2 })
		expect(asked).toHaveLength(3)
		expect(asked[1]?.signal?.aborted).toBe(true)
		expect(asked[2]?.signal?.aborted).toBe(false)
		await answer(asked[1], [5, 5])
		await answer(asked[2], [])
		// Nothing left to circle, and only an asked read says so.
		expect(hook.result.current.grid?.layers).toBeUndefined()
		expect(toast.info).not.toHaveBeenCalled()

		hook.rerender({ sheet: 2, edits: 2 })
		expect(asked[3]?.sheet).toBe(2)

		// Clearing aborts the read under way and drops the circles.
		act(() => {
			hook.result.current.ribbon?.validationCircles?.clear?.()
		})
		expect(asked[3]?.signal?.aborted).toBe(true)
		await answer(asked[3], [1, 1])
		expect(hook.result.current.grid?.layers).toBeUndefined()
		expect(hook.result.current.ribbon?.validationCircles?.clear).toBeUndefined()
		expect(asked).toHaveLength(4)
		hook.unmount()
	})

	it("says when nothing or not everything is circled, or the check failed", async () => {
		toast.info.mockClear()
		toast.error.mockClear()

		const { asked, hook } = circling()
		const circle = (): void => {
			act(() => {
				hook.result.current.ribbon?.validationCircles?.circle()
			})
		}

		circle()
		await answer(asked[0], [])
		expect(toast.info).toHaveBeenLastCalledWith(preview.previewSheetNoInvalidData, { id: "sheetInvalidData" })

		circle()
		await answer(asked[1], [0, 0, 0, 1], true)
		expect(toast.info).toHaveBeenLastCalledWith(preview.previewSheetInvalidDataMore.replace("{{limit}}", "2"), {
			id: "sheetInvalidData"
		})

		circle()
		await act(async () => {
			asked[2]?.reject()
			await Promise.resolve()
		})
		expect(toast.error).toHaveBeenCalledWith(preview.previewSheetInvalidDataFailed, { id: "sheetInvalidData" })

		// A check that stopped short of the sheet's end says so, whether or not it circled any cell.
		circle()
		await answer(asked[3], [], false, null, true)
		expect(toast.info).toHaveBeenLastCalledWith(preview.previewSheetInvalidDataUnfinished, { id: "sheetInvalidData" })

		circle()
		await answer(asked[4], [0, 0], false, null, true)
		expect(toast.info).toHaveBeenLastCalledWith(preview.previewSheetInvalidDataUnfinished, { id: "sheetInvalidData" })

		// Unmounted, the read under way is aborted.
		circle()
		hook.unmount()
		expect(asked[5]?.signal?.aborted).toBe(true)
	})

	it("asks again when a read stopped for a call queued behind it, keeping the circles shown until then", async () => {
		toast.info.mockClear()

		const { asked, hook } = circling()

		act(() => {
			hook.result.current.ribbon?.validationCircles?.circle()
		})
		await answer(asked[0], [0, 0])
		expect(hook.result.current.grid?.layers).toHaveLength(1)

		// An entry's check was queued behind the read: it stops with what it had and is asked again from where it
		// stopped, with no edit.
		act(() => {
			hook.result.current.ribbon?.validationCircles?.circle()
		})
		expect(asked[1]?.resume).toBeUndefined()

		const resume: SheetInvalidResume = { sheet: 1, version: 4, rule: 0, range: 2, row: 7, col: 3, cells: new Uint32Array(0) }

		await answer(asked[1], [], false, resume)
		expect(asked).toHaveLength(3)
		expect(asked[2]?.resume).toBe(resume)
		expect(asked[2]?.signal?.aborted).toBe(false)
		expect(hook.result.current.grid?.layers).toHaveLength(1)
		expect(toast.info).not.toHaveBeenCalled()

		await answer(asked[2], [])
		expect(hook.result.current.grid?.layers).toBeUndefined()
		expect(toast.info).toHaveBeenLastCalledWith(preview.previewSheetNoInvalidData, { id: "sheetInvalidData" })
		hook.unmount()
	})
})
