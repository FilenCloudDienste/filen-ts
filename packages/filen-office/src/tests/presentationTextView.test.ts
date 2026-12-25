import { TextSelection } from "prosemirror-state"
import { afterEach, describe, expect, it, vi } from "vitest"
import { rgba } from "../core/drawingml/index"
import { toggleRunFlag } from "../core/presentation/edit/commands/text"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type ShapeRef, type TextBody } from "../core/presentation/model"
import type { TextSeed } from "../core/presentation/output"
import { layoutBody } from "../core/presentation/text/body"
import { resolveBody, type BodyContext } from "../core/presentation/text/resolve"
import { bodyToDoc, docToBody } from "../core/presentation/text/schema"
import { transferableLayout } from "../core/presentation/text/transfer"
import { LINE_FLOATS, MeasureCache } from "../core/text/index"
import type { CommandResult, PresentationSessionApi } from "../dom/presentation/protocol"
import { COMMIT_IDLE_MS, TextEditController } from "../react/presentation/edit/text/controller"
import { LayoutMap } from "../react/presentation/edit/text/layoutMap"
import { FakeMeasurer, testFont } from "./textFixtures"

// The editor's view of a body over the worker's layout: document positions map to laid-out offsets past the bullet
// marker and through atoms; carets, selections and clicks land where the worker placed the glyphs; the controller
// lays out every change, commits setText after 150 ms idle and before anything else, coalesces typing into one burst,
// and takes undo from the worker (reseeding the view only when the step touched its body).

const CONTEXT: BodyContext = { listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } }
const ENV = { fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
const BOX = { width: 400, height: 300 }
const SHAPE: ShapeRef = { slide: slideRef(3), id: 2 }

function laid(body: TextBody) {
	const result = layoutBody(resolveBody(body, CONTEXT), BOX, ENV)

	return { page: result.page, layout: transferableLayout(result) }
}

function seedOf(body: TextBody, revision = 1): TextSeed {
	const { page, layout } = laid(body)

	return {
		shape: SHAPE,
		revision,
		body,
		chain: [],
		resolved: body.paragraphs.map(paragraph => ({
			pPr: paragraph.pPr,
			runs: paragraph.runs.map(run => (run.kind === "opaque" ? {} : run.rPr))
		})),
		page,
		layout,
		matrix: [1, 0, 0, 1, 10, 20]
	}
}

function plain(...paragraphs: string[]): TextBody {
	return { bodyPr: {}, paragraphs: paragraphs.map(text => ({ pPr: {}, runs: [{ kind: "r", text, rPr: { sz: 1800 } }] })) }
}

function mapOf(body: TextBody): LayoutMap {
	const { doc, origins } = bodyToDoc(body)

	return new LayoutMap(doc, docToBody(doc, body, origins), laid(body).layout, new MeasureCache(new FakeMeasurer()))
}

describe("presentation text editor layout map", () => {
	it("maps document positions past a bullet marker and through fields and breaks", () => {
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: { bullet: { kind: "char", char: "•" }, marL: 342900, indent: -342900 },
					runs: [
						{ kind: "r", text: "ab", rPr: {} },
						{ kind: "fld", type: "unknownField", id: "{1}", text: "XYZ", rPr: {} },
						{ kind: "br", rPr: {} },
						{ kind: "r", text: "cd", rPr: {} }
					]
				}
			]
		}
		const map = mapOf(body)
		const text = map.texts[0] ?? ""
		const prefix = text.length - "abXYZ".length - 1 - 2

		expect(prefix).toBeGreaterThan(0)
		// pos 1: the paragraph's start, after the marker.
		expect(map.toLayout(1)).toEqual({ paragraph: 0, offset: prefix })
		expect(map.toLayout(3)).toEqual({ paragraph: 0, offset: prefix + 2 })
		// After the field (one position) its whole text.
		expect(map.toLayout(4)).toEqual({ paragraph: 0, offset: prefix + 5 })
		expect(map.toLayout(5)).toEqual({ paragraph: 0, offset: prefix + 6 })
		expect(map.toLayout(7)).toEqual({ paragraph: 0, offset: prefix + 8 })
		// Back: inside the field goes to its nearer edge; inside the marker to the start.
		expect(map.toDoc(0, prefix + 3)).toBe(3)
		expect(map.toDoc(0, prefix + 4)).toBe(4)
		expect(map.toDoc(0, 0)).toBe(1)
	})

	it("puts carets where the worker's fragments end and finds positions by point", () => {
		const map = mapOf(plain("Hello world", "Second"))
		const start = map.caret(1)
		const end = map.caret(12)
		const second = map.caret(14)

		expect(start?.x).toBeCloseTo(0, 3)
		expect(end?.x ?? 0).toBeGreaterThan(start?.x ?? 0)
		expect(second?.top ?? 0).toBeGreaterThan(start?.top ?? 0)

		// A click at a caret's x on its line finds that position again.
		for (const pos of [1, 4, 7, 12, 14, 18]) {
			const box = map.caret(pos)

			expect(map.posAt(box?.x ?? 0, (box?.top ?? 0) + (box?.height ?? 0) / 2)).toBe(pos)
		}
	})

	it("moves by lines at the goal x, to line edges, and draws a selection box per line", () => {
		const map = mapOf(plain("One", "Two words", "Three"))
		const down = map.lineMove(2, 1, map.caret(2)?.x ?? 0)

		expect(down).toBe(7)
		expect(map.lineMove(1, -1, 0)).toBeUndefined()
		expect(map.lineEdge(8, "end")).toBe(15)
		expect(map.lineEdge(12, "start")).toBe(6)
		expect(map.selection(2, 9)).toHaveLength(2)
		expect(map.selection(4, 4)).toEqual([])
	})

	it("draws the selection of text of the other direction over that text", () => {
		const right = (text: string, rtl: boolean): TextBody => ({
			bodyPr: {},
			paragraphs: [
				{ pPr: { rtl }, runs: [{ kind: "r", text, rPr: { sz: 1200 } }] },
				{ pPr: { rtl }, runs: [] },
				{ pPr: {}, runs: [{ kind: "r", text: "end", rPr: { sz: 1200 } }] }
			]
		})
		const size = 16
		const map = mapOf(right("aaa \u05d0\u05d1\u05d2 \u05d3\u05d4\u05d5 aaa  ", false))
		const left = map.caret(1)?.x ?? Number.NaN
		const word = 3 * 0.5 * size
		const space = 0.25 * size
		// On the page: "aaa ", then the two words from right to left, then " aaa".
		const at = left + word + space
		const boxes = (from: number, to: number, on = map): { x: number; width: number }[] =>
			on.selection(from, to).map(({ x, width }) => ({ x, width }))
		const near = (x: number, width: number): unknown => ({ x: expect.closeTo(x, 3), width: expect.closeTo(width, 3) })

		expect(boxes(1, 5)).toEqual([near(left, word + space)])
		expect(boxes(5, 8)).toEqual([near(at + word + space, word)])
		expect(boxes(9, 12)).toEqual([near(at, word)])
		expect(boxes(6, 8)).toEqual([near(at + word + space, (word * 2) / 3)])
		// The spaces at the line's end, and a paragraph's end after them.
		expect(boxes(16, 18).reduce((sum, box) => sum + box.width, 0)).toBeCloseTo(2 * space, 3)

		const height = map.selection(5, 8)[0]?.height ?? 0
		const all = boxes(1, 20)

		expect(all.reduce((sum, box) => sum + box.width, 0)).toBeCloseTo(4 * word + 5 * space + height * 0.25, 3)

		// Right to left, a paragraph's end is at its left, an empty one's too.
		const back = mapOf(right("\u05d0\u05d1\u05d2 2024 \u05d3\u05d4\u05d5", true))
		const start = back.caret(1)?.x ?? Number.NaN
		const line = 2 * word + 2 * space + 4 * 0.5 * size
		const empty = back.caret(15)?.x ?? Number.NaN

		expect(boxes(5, 9, back)).toEqual([near(start - word - space - 4 * 0.5 * size, 4 * 0.5 * size)])
		expect(Math.min(...boxes(1, 15, back).map(box => box.x))).toBeCloseTo(start - line - height * 0.25, 3)
		expect(boxes(15, 17, back)).toHaveLength(1)
		expect((boxes(15, 17, back)[0]?.x ?? 0) + (boxes(15, 17, back)[0]?.width ?? 0)).toBeCloseTo(empty, 3)
	})

	it("keeps the spaces before a line break in reach of carets, clicks, line moves and selections", () => {
		const broken = (before: string, algn: "l" | "ctr" = "l"): LayoutMap =>
			mapOf({
				bodyPr: {},
				paragraphs: [
					{
						pPr: { algn },
						runs: [
							{ kind: "r", text: before, rPr: { sz: 1200 } },
							{ kind: "br", rPr: { sz: 1200 } },
							{ kind: "r", text: "cd", rPr: { sz: 1200 } }
						]
					}
				]
			})
		const x = (map: LayoutMap, pos: number): number => map.caret(pos)?.x ?? Number.NaN

		for (const algn of ["l", "ctr"] as const) {
			const map = broken("ab    ", algn)
			const left = x(map, 1)

			// The text stands as "cd" under it does.
			expect(left).toBeCloseTo(x(map, 8), 3)
			expect([3, 4, 5, 6, 7].map(pos => x(map, pos) - left)).toEqual([16, 20, 24, 28, 32].map(v => expect.closeTo(v, 3)))
			expect([20, 28, 32, 200].map(along => map.posAt(left + along, 5))).toEqual([4, 6, 7, 7])
			expect(map.lineMove(10, -1, left + 28)).toBe(6)
			expect(map.lineMove(10, -1, left + 200)).toBe(7)
			expect(map.lineEdge(1, "end")).toBe(7)
			expect(map.selection(1, 7)).toMatchObject([{ x: expect.closeTo(left, 3), width: expect.closeTo(32, 3) }])
			expect(map.selection(1, 8)[0]?.width).toBeCloseTo(32, 3)
		}

		// Spaces alone.
		const spaces = broken("   ")

		expect([1, 2, 3, 4].map(pos => x(spaces, pos))).toEqual([0, 4, 8, 12].map(v => expect.closeTo(v, 3)))
		expect(spaces.posAt(8, 5)).toBe(3)
		expect(spaces.selection(1, 4)[0]?.width).toBeCloseTo(12, 3)
		expect(spaces.echo(4, "a")?.caret.x).toBeCloseTo(20, 3)
	})

	it("has a caret in the right column at every position of stacked text", () => {
		type Runs = TextBody["paragraphs"][number]["runs"]

		const rPr = { sz: 1200 }
		const r = (text: string): Runs[number] => ({ kind: "r", text, rPr })
		const br: Runs[number] = { kind: "br", rPr }
		const size = 16

		for (const vertical of ["wordArtVert", "wordArtVertRtl"] as const) {
			const stacked = (...paragraphs: Runs[]): LayoutMap =>
				mapOf({ bodyPr: { vertical }, paragraphs: paragraphs.map(runs => ({ pPr: {}, runs, endRPr: rPr })) })
			// Each caret's column (counted from the first one) and its row in it.
			const places = (map: LayoutMap, positions: readonly number[]): (readonly [number, number])[] => {
				const pitch = 1.2 * size
				const first = map.caret(1)?.x ?? Number.NaN

				return positions.map(pos => {
					const caret = map.caret(pos)

					return [
						Math.round((((caret?.x ?? Number.NaN) - first) * (vertical === "wordArtVert" ? 1 : -1)) / pitch) + 0,
						Math.round((caret?.top ?? Number.NaN) / size)
					]
				})
			}

			expect(stacked([]).caret(1)).toMatchObject({ top: 0, height: size })

			// Empty paragraphs in the middle and at the end.
			const empties = stacked([r("a")], [], [r("b")], [])

			expect(places(empties, [1, 4, 6, 9])).toEqual([
				[0, 0],
				[1, 0],
				[2, 0],
				[3, 0]
			])
			expect(empties.caret(2)?.top).toBe(0)
			expect(empties.lineMove(4, 1, 0)).toBeGreaterThanOrEqual(6)
			expect(empties.lineMove(4, -1, 0)).toBeLessThanOrEqual(2)

			for (const pos of [4, 9]) {
				const caret = empties.caret(pos)

				expect(empties.posAt(caret?.x ?? 0, size / 2)).toBe(pos)
			}

			// A break ends its column: the caret before it stays by the text, the one after it starts the next.
			for (const map of [stacked([r("a"), br]), stacked([r("a"), br, r("b")])]) {
				const [before, after] = [map.caret(2), map.caret(3)]
				const start = map.caret(1)

				expect((before?.x ?? 0) - (start?.x ?? 0)).toBeCloseTo(size / 2, 3)
				expect(before?.top).toBe(0)
				expect(places(map, [3])).toEqual([[1, 0]])
				expect(after?.height).toBe(size)
				expect(map.lineEdge(1, "end")).toBe(2)
			}

			// Breaks alone: a column each.
			expect(places(stacked([br, br]), [1, 2, 3])).toEqual([
				[0, 0],
				[1, 0],
				[2, 0]
			])

			// A click beside a character above the break's row goes after that character.
			const two = stacked([r("ab"), br, r("c")])
			const top = two.caret(1)

			expect(two.posAt((top?.x ?? 0) + size / 2 + 1, size / 2)).toBe(2)
		}
	})

	it("runs the caret down a stacked column through the spaces ending a paragraph and through right-to-left text", () => {
		type Runs = TextBody["paragraphs"][number]["runs"]

		const size = 16
		const r = (text: string, sz = 1200): Runs[number] => ({ kind: "r", text, rPr: { sz } })
		const br: Runs[number] = { kind: "br", rPr: { sz: 1200 } }
		const next = { pPr: {}, runs: [r("c")] }

		for (const vertical of ["wordArtVert", "wordArtVertRtl"] as const) {
			const stacked = (runs: Runs, rtl = false): LayoutMap =>
				mapOf({ bodyPr: { vertical }, paragraphs: [{ pPr: { rtl }, runs, endRPr: { sz: 1200 } }, next] })
			// The rows of the carets from `from` on, which all stand within a character of the column's centre.
			const rows = (map: LayoutMap, from: number, to: number): number[] => {
				const centre = vertical === "wordArtVert" ? 0.6 * size : BOX.width - 0.6 * size

				return Array.from({ length: to - from + 1 }, (_, i) => {
					const caret = map.caret(from + i)

					expect(Math.abs((caret?.x ?? Number.NaN) - centre)).toBeLessThan(size / 4 + 0.01)

					return Math.round(((caret?.top ?? Number.NaN) / size) * 100) / 100
				})
			}

			const spaced = stacked([r("ab   ")])

			expect(rows(spaced, 1, 6)).toEqual([0, 1, 2, 3, 4, 4])
			expect(spaced.selection(1, 6).every(box => box.width < size / 2 + 0.01)).toBe(true)
			expect(spaced.lineEdge(5, "end")).toBe(6)
			expect(rows(stacked([r("   ")]), 1, 4)).toEqual([0, 1, 2, 2])

			// Right to left: from the column's top too, every run after the one before it.
			expect(rows(stacked([], true), 1, 1)).toEqual([0])
			expect(rows(stacked([r("\u05d0\u05d1  ")], true), 1, 5)).toEqual([0, 1, 2, 3, 3])
			expect(rows(stacked([r("\u05d0\u05d1 "), r("12"), r(" \u05d2  "), br], true), 1, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 8])
		}
	})

	it("Home from after a trailing space goes to the line's start", () => {
		const map = mapOf(plain("Agenda "))
		const end = 1 + "Agenda ".length

		expect(map.lineEdge(end, "start")).toBe(1)
		expect(map.lineEdge(1, "end")).toBe(end)
	})

	it("puts the caret of an empty centred or right-aligned paragraph where its alignment puts text", () => {
		const empty = (algn: "l" | "ctr" | "r"): number =>
			mapOf({ bodyPr: {}, paragraphs: [{ pPr: { algn }, runs: [] }] }).caret(1)?.x ?? Number.NaN
		const left = empty("l")
		const right = empty("r")

		expect(right - left).toBeGreaterThan(BOX.width / 2)
		expect(empty("ctr")).toBeCloseTo((left + right) / 2, 3)
	})

	it("starts a wrapped line's caret at the wrap, not at the end of the line before", () => {
		const long = "word ".repeat(40).trim()
		const map = mapOf(plain(long))
		const first = map.caret(1)
		const lines = map.layout.lineCount

		expect(lines).toBeGreaterThan(1)

		const wrapEnd = map.layout.lineInts[3] ?? 0
		const atWrap = map.caret(1 + wrapEnd)

		expect(atWrap?.top ?? 0).toBeGreaterThan(first?.top ?? 0)
		expect(atWrap?.x).toBeCloseTo(0, 3)
	})

	// A wrap at a space, between ideographs, between emoji and after a hyphen.
	it.each([
		["words", "word ".repeat(40).trim()],
		["ideographs", "\u6f22\u5b57".repeat(40)],
		["emoji", "\u{1f600}".repeat(60)],
		["hyphens", "aaaaaaa-".repeat(20)]
	])("keeps a caret put at the end of a wrapped line on that line (%s)", (kind, text) => {
		const map = mapOf(plain(text))
		const wrap = map.layout.lineInts[3] ?? 0
		const tops = Array.from({ length: map.layout.lineCount }, (_, line) => map.layout.lineFloats[line * LINE_FLOATS] ?? Number.NaN)
		const middle = (tops[1] ?? 0) / 2
		const far = BOX.width - 1

		expect(map.layout.lineCount).toBeGreaterThan(3)

		// A click right of the first line, and one at the second line's start: the same place in the text, each on its line.
		const clicked = map.posAt(far, middle)

		expect(clicked).toBe(1 + wrap)
		expect(map.endsLine(clicked, map.lineAt(far, middle))).toBe(true)
		expect(map.caret(clicked, true)?.top).toBe(tops[0])
		expect(map.caret(clicked, true)?.x ?? 0).toBeGreaterThan(BOX.width / 2)

		const below = map.posAt(0, middle + (tops[1] ?? 0))

		expect(below).toBe(clicked)
		expect(map.endsLine(below, map.lineAt(0, middle + (tops[1] ?? 0)))).toBe(false)

		// End, twice, then Home.
		const end = map.lineEdge(3, "end")

		expect(end).toBe(kind === "words" ? wrap : 1 + wrap)
		expect(map.caret(end, true)?.top).toBe(tops[0])
		expect(map.lineEdge(end, "end", true)).toBe(end)
		expect(map.lineEdge(end, "start", true)).toBe(1)

		// Up from the third line's end, then down again: a line each, never inside a character.
		let pos = map.lineEdge(map.posAt(3, (tops[2] ?? 0) + 1), "end")
		let before = true

		for (const [direction, line] of [
			[-1, 1],
			[-1, 0],
			[1, 1],
			[1, 2]
		] as const) {
			const next = map.lineMove(pos, direction, far, before) ?? Number.NaN

			before = map.endsLine(next, map.lineAtPos(pos, before) + direction)
			pos = next
			expect(map.caret(pos, before)?.top).toBe(tops[line])
			expect(text.slice(0, pos - 1).isWellFormed()).toBe(true)
		}
	})

	it("puts a caret past a line broken at a space where End does, before the space", () => {
		const map = mapOf(plain("word ".repeat(40).trim()))
		const wrap = map.layout.lineInts[3] ?? 0
		const top = (map.layout.lineFloats[LINE_FLOATS] ?? 0) / 2
		const far = BOX.width - 1
		const second = map.lineEdge(1 + wrap, "end")

		expect(map.lineEdge(1, "end")).toBe(wrap)
		expect(map.lineMove(second, -1, far)).toBe(wrap)
		expect(map.lineMove(wrap, 1, far)).toBe(second)
		expect(map.posAt(far, top, true)).toBe(wrap)
		// A range reaches the line's end, its space included.
		expect(map.posAt(far, top)).toBe(1 + wrap)
	})

	it("puts a click right of a line ended by a manual break, and a line move onto it, before the break", () => {
		const map = mapOf({
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "Hello", rPr: { sz: 1800 } },
						{ kind: "br", rPr: { sz: 1800 } },
						{ kind: "r", text: "A longer world", rPr: { sz: 1800 } }
					]
				}
			]
		})
		const clicked = map.posAt(BOX.width - 1, 1)

		expect(clicked).toBe(6)
		expect(map.endsLine(clicked, 0)).toBe(false)
		expect(map.caret(clicked)?.top).toBe(map.caret(1)?.top)
		expect(map.lineMove(21, -1, map.caret(21)?.x ?? 0)).toBe(6)
		expect(map.lineEdge(6, "end")).toBe(6)
	})
})

interface FakeSession {
	readonly api: PresentationSessionApi
	readonly ops: DeckOp[]
	readonly layouts: TextBody[]
	// The most layouts asked for and not yet answered at once.
	maxInFlight: number
	undoSeed: TextSeed | undefined
}

function fakeSession(): FakeSession {
	const ops: DeckOp[] = []
	const layouts: TextBody[] = []
	let revision = 1
	let inFlight = 0
	const fake: FakeSession = {
		ops,
		layouts,
		maxInFlight: 0,
		undoSeed: undefined,
		api: {
			layoutText: (_shape: ShapeRef, body: TextBody) => {
				layouts.push(body)
				inFlight++
				fake.maxInFlight = Math.max(fake.maxInFlight, inFlight)

				return Promise.resolve({ ...laid(body), revision }).then(answer => {
					inFlight--

					return answer
				})
			},
			command: (op: DeckOp): Promise<CommandResult> => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ++revision, dirty: true })
			},
			undo: (open?: ShapeRef): Promise<CommandResult> => {
				ops.push({ family: "text", kind: "setAutofitResult", target: open ?? SHAPE })

				return Promise.resolve({
					ok: true,
					revision: ++revision,
					dirty: false,
					...(fake.undoSeed === undefined ? {} : { seed: fake.undoSeed })
				})
			},
			textSeed: () => Promise.resolve(seedOf(plain("x")))
		} as unknown as PresentationSessionApi
	}

	return fake
}

function settle(): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, 0)
	})
}

describe("presentation text editor controller", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it("lays out each change and commits one setText after 150 ms idle", async () => {
		vi.useFakeTimers()

		const fake = fakeSession()
		const controller = new TextEditController(fake.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		controller.dispatch(controller.state.tr.insertText("B", 2), true)
		await vi.advanceTimersByTimeAsync(COMMIT_IDLE_MS - 10)

		expect(fake.ops).toEqual([])
		// At most one layout in flight: the second change went after the first answered.
		expect(fake.maxInFlight).toBe(1)

		await vi.advanceTimersByTimeAsync(20)

		expect(fake.ops).toHaveLength(1)
		expect(fake.ops[0]).toMatchObject({
			family: "text",
			kind: "setText",
			target: SHAPE,
			body: { paragraphs: [{ runs: [{ text: "ABTitle" }] }] }
		})
		expect(fake.layouts.at(-1)?.paragraphs[0]?.runs).toEqual([{ kind: "r", text: "ABTitle", rPr: { sz: 1800 } }])
	})

	it("typing runs share a burst; a formatting change commits the typing first and is a step of its own", async () => {
		const fake = fakeSession()
		const controller = new TextEditController(fake.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("A", 1), true)
		await controller.flush()
		controller.dispatch(controller.state.tr.insertText("B", 2), true)
		controller.setSelection(1, 3)
		controller.run(toggleRunFlag("b"))
		await controller.flush()
		controller.dispatch(controller.state.tr.insertText("C", 8), true)
		await controller.flush()

		const bursts = fake.ops.map(op => (op.family === "text" && op.kind === "setText" ? op.burst : undefined))

		expect(bursts).toHaveLength(4)
		expect(bursts[0]).toBe(bursts[1])
		expect(bursts[2]).not.toBe(bursts[1])
		expect(bursts[3]).not.toBe(bursts[2])
	})

	it("undo in the body sends the pending text first, then the worker's undo with the body open, and reseeds", async () => {
		const fake = fakeSession()
		const controller = new TextEditController(fake.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("New", 1), true)
		fake.undoSeed = seedOf(plain("Title"), 9)

		await controller.step("undo")

		expect(fake.ops.map(op => op.kind)).toEqual(["setText", "setAutofitResult"])
		expect(controller.state.doc.textContent).toBe("Title")
		// The reseeded state is clean: nothing more to send.
		await controller.flush()
		expect(fake.ops).toHaveLength(2)
	})

	it("keeps the caret at a wrapped line's end until the text or the caret changes", async () => {
		const fake = fakeSession()
		const controller = new TextEditController(fake.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)
		const seen: boolean[] = []

		// Told with the selection: what draws on the change sees it.
		controller.subscribe(() => seen.push(controller.beforeWrap))
		controller.setSelection(3, 3, true)
		expect(seen).toEqual([true])

		// The same place selected again (the view reading its own selection back).
		controller.dispatch(controller.state.tr.setSelection(controller.state.selection))
		expect(controller.beforeWrap).toBe(true)

		controller.setSelection(3)
		expect(controller.beforeWrap).toBe(false)

		controller.setSelection(3, 3, true)
		controller.dispatch(controller.state.tr.setSelection(TextSelection.create(controller.state.doc, 4)))
		expect(controller.beforeWrap).toBe(false)

		controller.setSelection(3, 3, true)
		controller.dispatch(controller.state.tr.insertText("x", 5), true)
		expect(controller.state.selection.head).toBe(3)
		expect(controller.beforeWrap).toBe(false)

		controller.setSelection(3, 3, true)
		controller.reseed(seedOf(plain("Title")))
		expect(controller.beforeWrap).toBe(false)
		await controller.close()
	})

	it("an undo that did not touch the body leaves the view as it is", async () => {
		const fake = fakeSession()
		const controller = new TextEditController(fake.api, seedOf(plain("Title")), new MeasureCache(new FakeMeasurer()), () => undefined)

		controller.dispatch(controller.state.tr.insertText("X", 1), true)
		await controller.flush()
		await controller.step("undo")
		await settle()

		expect(controller.state.doc.textContent).toBe("XTitle")
	})
})
