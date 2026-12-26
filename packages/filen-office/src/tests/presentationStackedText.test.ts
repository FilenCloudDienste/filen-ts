import { describe, expect, it } from "vitest"
import { rgba } from "../core/drawingml/index"
import { emitPptx } from "../core/pptx/write/emit"
import { findShape } from "../core/presentation/edit/changes"
import { insertTextBoxOp } from "../core/presentation/edit/commands/insert"
import type { Paragraph, RunProps, TextBody, Xfrm } from "../core/presentation/model"
import { fillsColumns, layoutBody, type BodyLayout, type LayoutOptions } from "../core/presentation/text/body"
import { resolveBody, type BodyContext } from "../core/presentation/text/resolve"
import { bodyToDoc, docToBody } from "../core/presentation/text/schema"
import { transferableLayout } from "../core/presentation/text/transfer"
import {
	FRAGMENT_INTS,
	FragmentFlag,
	FragmentInt,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt,
	MeasureCache
} from "../core/text/index"
import { layoutShapeText, type TextServices } from "../dom/presentation/engine/text"
import { LayoutMap } from "../react/presentation/edit/text/layoutMap"
import { buildPptx } from "./pptxFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// Stacked slide text (wordArtVert, wordArtVertRtl): a paragraph breaks into columns of the box's height by its stacked
// characters (an em each), and each column is aligned along the box's height.

const CONTEXT: BodyContext = { listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } }
const ENV = { fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
const BOX = { width: 100, height: 200 }
// 12 pt: 16 px cells in columns 19.2 px apart.
const EM = 16
const PITCH = 1.2 * EM
const SMALL: RunProps = { sz: 1200 }
const STACKED = ["wordArtVert", "wordArtVertRtl"] as const
const PX = 9525

type Runs = Paragraph["runs"]

const r = (text: string, rPr: RunProps = SMALL): Runs[number] => ({ kind: "r", text, rPr })
const br: Runs[number] = { kind: "br", rPr: SMALL }

function bodyOf(runs: Runs, pPr: Paragraph["pPr"] = {}, bodyPr: TextBody["bodyPr"] = {}): TextBody {
	return { bodyPr: { vertical: "wordArtVert", ...bodyPr }, paragraphs: [{ pPr, runs, endRPr: SMALL }] }
}

function lay(body: TextBody, box = BOX, options: LayoutOptions = {}): BodyLayout {
	return layoutBody(resolveBody(body, CONTEXT), box, ENV, options)
}

interface Column {
	// The column's place, counted from the box's start edge.
	readonly at: number
	readonly text: string
	readonly top: number
	readonly bottom: number
}

// The columns drawn, in text order: their characters without the spaces hanging at their ends.
function columnsOf(result: Pick<BodyLayout, "page">, box = BOX, vertical: (typeof STACKED)[number] = "wordArtVert"): Column[] {
	const page = result.page.page
	const out: Column[] = []

	for (let line = 0; line < page.lineCount; line++) {
		if (((page.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.HANGING) !== 0) continue

		const float = (at: number): number => page.lineFloats[line * LINE_FLOATS + at] ?? 0
		const text = (page.sourceTexts[page.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0] ?? "").slice(
			page.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0,
			page.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0
		)
		const centre = float(LineFloat.X) + float(LineFloat.WIDTH) / 2
		const at = Math.floor((vertical === "wordArtVert" ? centre : box.width - centre) / PITCH)
		const last = out.at(-1)
		const top = float(LineFloat.TOP)
		const bottom = top + float(LineFloat.HEIGHT)

		if (last?.at === at) out[out.length - 1] = { ...last, text: last.text + text, bottom }
		else out.push({ at, text, top, bottom })
	}

	return out
}

describe("columns of stacked slide text", () => {
	it("breaks at words into columns of the box's height, by the characters' cells", () => {
		for (const vertical of STACKED) {
			const result = lay(bodyOf([r("the quick brown fox jumps over")], {}, { vertical }))

			// 12 cells fit 200 px; the space a column breaks at hangs.
			expect(columnsOf(result, BOX, vertical)).toEqual([
				{ at: 0, text: "the quick", top: 0, bottom: 9 * EM },
				{ at: 1, text: "brown fox", top: 0, bottom: 9 * EM },
				{ at: 2, text: "jumps over", top: 0, bottom: 10 * EM }
			])
			expect(result.height).toBeCloseTo(3 * PITCH, 3)
			expect(result.overflow).toBe(false)
		}
	})

	it("cuts a word only when it is longer than a column", () => {
		const text = (value: string): string[] => columnsOf(lay(bodyOf([r(value)]))).map(column => column.text)

		expect(text("to abcdefghijkl")).toEqual(["to", "abcdefghijkl"])
		expect(text("abcdefghijklmno")).toEqual(["abcdefghijkl", "mno"])
		expect(text("日本語日本語日本語日本語日本")).toEqual(["日本語日本語日本語日本語", "日本"])
	})

	it("cuts nothing else from a run's drawn width: spacing, narrow letters and capitals take a cell each", () => {
		const text = (value: string, rPr: RunProps): string[] =>
			columnsOf(lay(bodyOf([r(value, { ...SMALL, ...rPr })]))).map(column => column.text)

		expect(text("iiiiii llllll", { spc: 600 })).toEqual(["iiiiii", "llllll"])
		expect(text("mmmmm mmmmmm", {})).toEqual(["mmmmm mmmmmm"])

		for (const cap of ["all", "small"] as const) expect(text("ßßßßß ßßßßßß", { cap })).toEqual(["ßßßßß ßßßßßß"])
	})

	it("draws capitals and small capitals as such", () => {
		const flags = (cap: "all" | "small"): number[] => {
			const page = lay(bodyOf([r("Ab", { ...SMALL, cap })])).page.page

			return Array.from(
				{ length: page.fragmentCount },
				(_, k) => (page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & (FragmentFlag.CAPS | FragmentFlag.SMALL_CAPS)
			)
		}

		expect(flags("all")).toEqual([FragmentFlag.CAPS, FragmentFlag.CAPS])
		expect(flags("small")).toEqual([0, FragmentFlag.SMALL_CAPS])
	})

	it("shows the hyphen of a soft hyphen a column breaks at in that character's cell", () => {
		const page = lay(bodyOf([r("abcdefgh\u00adijklmnop")])).page.page
		const hyphens: string[] = []

		for (let k = 0; k < page.fragmentCount; k++) {
			if (((page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & FragmentFlag.HYPHEN) === 0) continue

			hyphens.push(
				(page.sourceTexts[0] ?? "").slice(
					page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_START],
					page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_END]
				)
			)
		}

		expect(hyphens).toEqual(["\u00ad"])
	})

	it("aligns each column along the box's height by its own characters", () => {
		const tops = (pPr: Paragraph["pPr"], text = "abcdefg abcd  xyzxyzxyz", bodyPr: TextBody["bodyPr"] = {}): number[] =>
			columnsOf(lay(bodyOf([r(text)], pPr, bodyPr))).map(column => Math.round(column.top * 100) / 100)

		expect(tops({ algn: "l" })).toEqual([0, 0])
		// 12 and 9 cells.
		expect(tops({ algn: "ctr" })).toEqual([(200 - 12 * EM) / 2, (200 - 9 * EM) / 2])
		expect(tops({ algn: "r" })).toEqual([200 - 12 * EM, 200 - 9 * EM])

		// The justify family keeps the start edge and the cells.
		for (const algn of ["just", "justLow", "dist", "thaiDist"] as const) {
			expect(columnsOf(lay(bodyOf([r("the quick brown fox")], { algn })))).toEqual([
				{ at: 0, text: "the quick", top: 0, bottom: 9 * EM },
				{ at: 1, text: "brown fox", top: 0, bottom: 9 * EM }
			])
		}

		// Upright text has no right-to-left order: the sides stay.
		expect(tops({ algn: "l", rtl: true }, "אבגד")).toEqual([0])
		expect(tops({ algn: "r", rtl: true }, "אבגד")).toEqual([200 - 4 * EM])
	})

	it("reads runs from the top in text order whichever way the paragraph and its runs go", () => {
		const B: RunProps = { ...SMALL, b: true }
		const lines: readonly Runs[] = [
			[r("אב"), r("גד", B), r("הו")],
			[r("אב"), r("12", B), r("cd"), r("הו", B)],
			[r("ab"), r("גד", B), r("הו")]
		]

		for (const vertical of STACKED)
			for (const rtl of [true, false])
				for (const wrap of [true, false])
					for (const runs of lines) {
						const page = lay(bodyOf(runs, { rtl, marL: 20 * PX }, { vertical, wrap })).page.page
						const cells = Array.from({ length: page.lineCount }, (_, line) => [
							page.lineInts[line * LINE_INTS + LineInt.TEXT_START],
							page.lineFloats[line * LINE_FLOATS + LineFloat.TOP]
						])

						expect(cells).toEqual(
							Array.from(runs.map(run => ("text" in run ? run.text : "")).join(""), (_, k) => [k, 20 + k * EM])
						)
					}
	})

	it("keeps one aligned column per line without wrapping", () => {
		const text = "abcdefghij klmnopqrst"
		const column = (pPr: Paragraph["pPr"], runs: Runs = [r(text)]): number[] =>
			columnsOf(lay(bodyOf(runs, pPr, { wrap: false }))).map(({ top }) => Math.round(top * 100) / 100)

		expect(column({})).toEqual([0])
		// Centred text overhangs both ends.
		expect(column({ algn: "ctr" })).toEqual([(200 - 21 * EM) / 2])
		expect(column({ algn: "r" })).toEqual([200 - 21 * EM])
		expect(column({ algn: "ctr" }, [r("ab"), br, r("abcd")])).toEqual([100 - EM, 100 - 2 * EM])
		expect(column({ algn: "just", rtl: true }, [r("ab")])).toEqual([0])
	})

	it("aligns lines without wrapping in the body column they stand in", () => {
		const lines = (["ab", "cd", "ef", "gh"] as const).flatMap((text, k) => (k === 0 ? [r(text)] : [br, r(text)]))
		const starts = (algn: "l" | "ctr" | "r", vertical: "wordArtVert" | "horz", rtl = false): number[] => {
			const box = vertical === "horz" ? { width: 200, height: 60 } : { width: 60, height: 200 }
			const { layout } = lay(bodyOf(lines, { algn, rtl }, { vertical, wrap: false, columns: 2 }), box)

			return Array.from({ length: layout.lineCount }, (_, line) => {
				const x = layout.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0
				const width = layout.lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0

				return Math.round(algn === "l" ? x : algn === "r" ? x + width : x + width / 2)
			})
		}

		// Three lines fit the first column, 100 px wide.
		for (const vertical of ["wordArtVert", "horz"] as const)
			for (const rtl of [false, true]) {
				expect(starts("l", vertical, rtl)).toEqual([0, 0, 0, 100])
				expect(starts("ctr", vertical, rtl)).toEqual([50, 50, 50, 150])
				expect(starts("r", vertical, rtl)).toEqual([100, 100, 100, 200])
			}
	})

	it("takes the indents off the column", () => {
		expect(columnsOf(lay(bodyOf([r("ab cd ef gh")], { marL: 40 * PX, indent: -20 * PX, marR: 60 * PX })))).toEqual([
			{ at: 0, text: "ab cd", top: 20, bottom: 20 + 5 * EM },
			{ at: 1, text: "ef gh", top: 40, bottom: 40 + 5 * EM }
		])
	})

	it("places the text after a bullet by the bullet's cell", () => {
		const first = (indent: number): string[] =>
			columnsOf(lay(bodyOf([r("a")], { bullet: { kind: "char", char: "•" }, marL: 40 * PX, indent: -indent * PX }))).map(
				column => `${column.text}@${String(column.top)}-${String(column.bottom)}`
			)

		// A tab to marL where the bullet's cell leaves room for it, else the text right under the bullet.
		expect(first(24)).toEqual([`•a@16-${String(40 + EM)}`])
		expect(first(12)).toEqual([`•a@28-${String(28 + 2 * EM)}`])
	})

	it("keeps line breaks, and centres the block with anchorCtr once", () => {
		const runs = [r("ab"), br, r("cdef")]
		const tops = (anchorCenter: boolean, algn: "l" | "ctr"): number[] =>
			columnsOf(lay(bodyOf(runs, { algn }, { anchorCenter }))).map(column => column.top)

		expect(tops(true, "l")).toEqual([(200 - 4 * EM) / 2, (200 - 4 * EM) / 2])
		expect(tops(true, "ctr")).toEqual([(200 - 2 * EM) / 2, (200 - 4 * EM) / 2])
		expect(tops(false, "ctr")).toEqual(tops(true, "ctr"))
	})

	it("anchors the columns across the box and tells when they run past it", () => {
		const anchored = columnsOf(lay(bodyOf([r("the quick brown fox")], {}, { anchor: "b" }), { width: 4 * PITCH, height: 200 }))

		expect(anchored.map(column => column.at)).toEqual([2, 3])
		expect(lay(bodyOf([r("the quick brown fox jumps over")]), { width: 50, height: 200 }).overflow).toBe(true)
	})

	it("shrinks text on overflow until its columns fit", () => {
		const box = { width: 40, height: 100 }
		const body = bodyOf([r("the quick brown fox jumps over")], {}, { autofit: "normal" })
		const shrunk = lay(body, box, { shrinkOnLayout: true })

		expect(lay(body, box).height).toBeGreaterThan(box.width)
		expect(shrunk.scale).toBeLessThan(1)
		expect(shrunk.height).toBeLessThanOrEqual(box.width * 1.045)
	})

	it("breaks before an equation that is taller than what is left of the column", () => {
		const omml =
			'<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>aaaaaaaaaaaaaaaaaaaaaaaa</m:t></m:r></m:oMath>'
		const equation: Runs[number] = { kind: "math", omml, text: "", rPr: SMALL }
		const centre = (box: { width: number; height: number }): number => {
			const [x = 0, , width = 0] = lay(bodyOf([r("ab "), equation]), box).page.page.objectFloats

			return (x + width / 2) / PITCH
		}

		// Far wider than the column is long, but a line high.
		expect(centre({ width: 400, height: 100 })).toBeLessThan(1)
		expect(centre({ width: 400, height: 3 * EM + 4 })).toBeGreaterThan(1)
	})
})

describe("a stacked shape sized to its text", () => {
	const LINE = { width: 268.8, height: 28.8 }
	const sized = (runs: Runs, box = LINE, pPr: Paragraph["pPr"] = {}, bodyPr: TextBody["bodyPr"] = {}): string[] =>
		columnsOf(lay(bodyOf(runs, pPr, { autofit: "shape", ...bodyPr }), box), box).map(
			column => `${column.text}@${String(Math.round(column.top))}`
		)

	it("stacks a line as far as the shape is wide where its height was never sized for it", () => {
		expect(sized([r("Hello")])).toEqual(["Hello@0"])
		expect(sized([r("Hello you")])).toEqual(["Hello you@0"])
		expect(sized([r("日本語")])).toEqual(["日本語@0"])
		// 16 cells.
		expect(sized([r("the quick brown fox jumps over")])).toEqual(["the quick brown@0", "fox jumps over@0"])
		expect(sized([r("Hello")], LINE, { algn: "r" })).toEqual(["Hello@0"])
		expect(sized([r("Hello")], LINE, { marL: 20 * PX, marR: 10 * PX })).toEqual(["Hello@20"])
	})

	it("never cuts a word", () => {
		expect(sized([r("Hello you")], { width: 40, height: 28.8 })).toEqual(["Hello@0", "you@0"])
		// The bold part is the word's too.
		expect(sized([r("Hel"), r("lo", { ...SMALL, b: true }), r(" you")], { width: 40, height: 28.8 })).toEqual(["Hello@0", "you@0"])
		expect(sized([r("Hello you")], { width: 40, height: 28.8 }, { indent: 16 * PX })).toEqual(["Hello@16", "you@0"])
	})

	it("keeps the column length of a shape its text fits or that is not sized to it", () => {
		expect(sized([r("the quick brown fox")], { width: 60, height: 200 })).toEqual(["the quick@0", "brown fox@0"])
		expect(sized([r("Hello")], LINE, {}, { autofit: "none" })).toEqual(["H@0", "e@0", "l@0", "l@0", "o@0"])
		expect(sized([r("Hello you")], LINE, {}, { wrap: false })).toEqual(["Hello you@0"])
	})

	it("wraps at the shape's own height where the text fits the shape so, however wide the shape is", () => {
		const cases: readonly (readonly [string, number, number])[] = [
			["one two six ten all day may one two six", 300, 100],
			["quarterly sales figures for the year by region", 400, 250],
			["日本語日本語日本語日本語日本語日本語", 300, 200],
			["日本語日本語日本語日本語日本語日本語日本語日本語", 200, 120],
			["one two three four five six", 288, 144]
		]

		for (const [text, width, height] of cases)
			for (const algn of ["l", "ctr", "r"] as const) {
				const columns = (autofit: "shape" | "none"): Column[] =>
					columnsOf(lay(bodyOf([r(text, { sz: 1800 })], { algn }, { autofit }), { width, height }), { width, height })

				expect(columns("shape")).toEqual(columns("none"))
				expect(Math.max(...columns("shape").map(column => column.bottom))).toBeLessThanOrEqual(height)
			}
	})

	it("holds a whole line at sizes whose cells are no binary fractions of a px", () => {
		for (const sz of [1000, 1100, 1400, 1600, 2000, 2800, 4000])
			for (const text of ["日本", "日本語", "ab cd", "to be or not"]) {
				const box = { width: 700, height: (1.2 * sz) / 75 }
				const { layout } = lay(bodyOf([r(text, { sz })], {}, { autofit: "shape" }), box)

				expect([sz, text, layout.lineCount]).toEqual([sz, text, 1])
			}
	})

	it("holds the line it was sized for though its height was rounded", () => {
		for (const short of [0.00001, 0.01, 0.4]) {
			expect(sized([r("one two")], { width: 268.8, height: 7 * EM - short })).toEqual(["one two@0"])
			expect(sized([r("one two")], { width: 7 * EM - short, height: 28.8 })).toEqual(["one two@0"])
		}

		expect(sized([r("one two")], { width: 268.8, height: 7 * EM - 1 })).toEqual(["one@0", "two@0"])
	})

	it("counts a bullet inside the hanging indent once", () => {
		const bulleted = (text: string, bullet: NonNullable<Paragraph["pPr"]["bullet"]>, hang: number): BodyLayout =>
			lay(bodyOf([r(text)], { bullet, marL: hang * PX, indent: -hang * PX }, { autofit: "shape" }), LINE)

		expect(bulleted("Hello", { kind: "char", char: "•" }, 40).page.page.height).toBeCloseTo(40 + 5 * EM, 3)
		expect(bulleted("Hello", { kind: "autoNum", scheme: "arabicPeriod" }, 40).page.page.height).toBeCloseTo(40 + 5 * EM, 3)
		// A box as long as the marker, its tab and the word grows with what is typed.
		expect(
			fillsColumns(
				resolveBody(
					bodyOf([r("Hello")], { bullet: { kind: "char", char: "•" }, marL: 40 * PX, indent: -40 * PX }, { autofit: "shape" }),
					CONTEXT
				),
				{ width: 268.8, height: 40 + 5 * EM },
				ENV,
				{}
			)
		).toBe(true)
		// Wider than its indent: the text follows it.
		expect(bulleted("Hello", { kind: "char", char: "•" }, 12).page.page.height).toBeCloseTo(6 * EM, 3)
	})

	it("lengthens the columns of a higher shape for its longest word alone", () => {
		expect(sized([r("Hello you")], { width: 268.8, height: 60 })).toEqual(["Hello@0", "you@0"])
	})

	it("counts every body column", () => {
		const box = { width: 268.8, height: 28.8 }
		const { page } = lay(bodyOf([r("Hello")], {}, { autofit: "shape", columns: 2, columnSpacing: 10 }), box)

		expect(page.page.height).toBeCloseTo(2 * 5 * EM + 10, 3)
	})
})

describe("a stacked text box in the edit step", () => {
	const SHAPE = 3
	const INSET = 9.6

	function services(): { text: TextServices } {
		return {
			text: {
				shapeText: (session, shape) => {
					const node = findShape(session.deck.nodes.get(shape.slide)?.shapes ?? [], shape.id)?.shape
					const wide = (node?.xfrm?.cx ?? 0) / PX - 2 * INSET
					const high = (node?.xfrm?.cy ?? 0) / PX - INSET

					return Promise.resolve({
						kind: "shapeText",
						context: CONTEXT,
						// Turned as the render turns the body the shape holds.
						box: node?.text?.bodyPr.vertical === "vert" ? { width: high, height: wide } : { width: wide, height: high },
						environment: ENV,
						prepare: () => Promise.resolve(),
						options: {},
						refit: true,
						revision: 1
					})
				}
			}
		}
	}

	async function inserted(): Promise<{
		readonly type: (text: string, vertical: NonNullable<TextBody["bodyPr"]["vertical"]>) => Promise<{ xfrm: Xfrm; columns: Column[] }>
		// The columns drawn while typing, before the text is committed.
		readonly live: (text: string) => Promise<string[]>
		// Gives the text box a height, px.
		readonly resize: (height: number) => Promise<Xfrm>
		readonly undo: () => Promise<Xfrm>
	}> {
		const h = await editHarness(buildPptx({ slides: [{ shapes: "" }] }), { emit: emitPptx } as never, services())
		const slide = await h.slide(0)
		const target = { slide: slide.ref, id: SHAPE }
		const xfrmOf = (): Xfrm => ({ ...(shapeById(slide.shapes, SHAPE)?.xfrm as Xfrm) })
		const typed = (text: string, vertical?: TextBody["bodyPr"]["vertical"]): TextBody => {
			const held = shapeById(slide.shapes, SHAPE)?.text?.bodyPr ?? {}

			return {
				bodyPr: { ...held, ...(vertical === undefined ? {} : { vertical }) },
				paragraphs: [{ pPr: {}, runs: [r(text, { sz: 1800 })] }]
			}
		}

		expect((await h.command(insertTextBoxOp(h.session.deck, slide.ref, SHAPE))).ok).toBe(true)

		return {
			type: async (text, vertical) => {
				const body = typed(text, vertical)

				expect((await h.command({ family: "text", kind: "setText", target, body })).ok).toBe(true)

				const xfrm = xfrmOf()
				const box = { width: xfrm.cx / PX - 2 * INSET, height: xfrm.cy / PX - INSET }

				return { xfrm, columns: columnsOf(lay(body, box), box) }
			},
			live: async text => {
				const laid = await layoutShapeText(h.session, target, typed(text), h.context.slicing)

				return columnsOf(laid).map(column => column.text)
			},
			resize: async height => {
				const xfrm = { ...xfrmOf(), cy: Math.round((height + INSET) * PX) }

				expect((await h.command({ family: "shape", kind: "setXfrm", target, xfrm })).ok).toBe(true)

				return xfrmOf()
			},
			undo: async () => {
				expect((await h.undo()).ok).toBe(true)

				return xfrmOf()
			}
		}
	}

	it("makes an inserted text box as long as its stacked text, from its top edge", async () => {
		for (const vertical of STACKED) {
			const box = await inserted()
			const { xfrm: before } = await box.type("Hello", "horz")
			const { xfrm: after } = await box.type("Hello", vertical)

			expect(after).toEqual({ ...before, cy: before.cy + Math.round((5 * 24 - (before.cy / PX - INSET)) * PX) })
			expect(await box.undo()).toEqual(before)
		}
	})

	it("grows with what is typed, and is a line high again once it reads across", async () => {
		const box = await inserted()
		const { xfrm: line } = await box.type("", "horz")
		const lengths: number[] = []

		for (const text of ["日", "日本", "日本語", "日本"]) {
			const { xfrm, columns } = await box.type(text, "wordArtVert")

			expect([xfrm.x, xfrm.y, xfrm.cx]).toEqual([line.x, line.y, line.cx])
			expect(columns.map(column => [column.text, Math.round(column.top)])).toEqual([[text, 0]])
			lengths.push(Math.round(xfrm.cy / PX - INSET))
		}

		// The column keeps its length as text is deleted.
		expect(lengths).toEqual([29, 48, 72, 72])
		expect((await box.type("日本", "horz")).xfrm).toEqual({ ...line, cy: Math.round((1.2 * 24 + INSET) * PX) })
	})

	it("draws the text being typed in the columns it commits with", async () => {
		const box = await inserted()

		await box.type("日", "wordArtVert")

		for (const text of ["日本", "日本語", "日本語日本語"]) {
			expect(await box.live(text)).toEqual([text])
			expect((await box.type(text, "wordArtVert")).columns.map(column => column.text)).toEqual([text])
		}
	})

	it("grows a one-column box no longer than it is wide", async () => {
		const box = await inserted()
		const { xfrm: line } = await box.type("日", "wordArtVert")
		const cells = Math.floor((line.cx / PX - 2 * INSET) / 24)
		const { xfrm, columns } = await box.type("日".repeat(cells + 2), "wordArtVert")

		expect(columns.map(column => column.text.length)).toEqual([cells, 2])
		expect(xfrm.cy / PX - INSET).toBeCloseTo(line.cx / PX - 2 * INSET, 1)
	})

	it("keeps the height a box was given while its text fits it", async () => {
		const box = await inserted()

		await box.type("one two six ten", "wordArtVert")

		const given = await box.resize(100)

		expect(await box.live("one two six ten a")).toEqual(["one", "two", "six", "ten", "a"])

		for (const text of ["one two six ten a", "one two six ten all day", "one", "one two"]) {
			const { xfrm, columns } = await box.type(text, "wordArtVert")

			expect(xfrm).toEqual(given)
			expect(Math.max(...columns.map(column => column.bottom))).toBeLessThanOrEqual(100)
		}

		// A word longer than the box still makes it higher.
		expect((await box.type("one twelve", "wordArtVert")).xfrm.cy / PX - INSET).toBeCloseTo(6 * 24, 1)
	})

	it("reads the length of a shape whose text was turned from its height", async () => {
		const box = await inserted()
		const { xfrm: turned } = await box.type("ab", "vert")
		const { xfrm } = await box.type("ab", "wordArtVert")

		expect([xfrm.x, xfrm.y, xfrm.cx]).toEqual([turned.x, turned.y, turned.cx])
		expect(xfrm.cy / PX - INSET).toBeCloseTo(2 * 24, 1)
	})
})

describe("caret map of stacked text in several columns", () => {
	const mapOf = (body: TextBody): LayoutMap => {
		const { doc, origins } = bodyToDoc(body)

		return new LayoutMap(doc, docToBody(doc, body, origins), transferableLayout(lay(body)), new MeasureCache(new FakeMeasurer()))
	}

	it("puts carets, clicks and selections in the character's own column", () => {
		for (const vertical of STACKED) {
			const map = mapOf(bodyOf([r("the quick brown fox")], { algn: "ctr" }, { vertical }))
			const start = (200 - 9 * EM) / 2
			const columnOf = (pos: number): number => {
				const x = map.caret(pos)?.x ?? Number.NaN

				return Math.floor((vertical === "wordArtVert" ? x : BOX.width - x) / PITCH)
			}

			// "the quick" [1, 10), its space, then "brown fox" from 11.
			expect([1, 9, 10, 11, 19].map(columnOf)).toEqual([0, 0, 0, 1, 1])
			expect([1, 9, 11, 19].map(pos => map.caret(pos)?.top)).toEqual([start, start + 8 * EM, start, start + 8 * EM])

			for (const pos of [1, 5, 9, 11, 15, 19]) {
				const caret = map.caret(pos)

				expect(map.posAt(caret?.x ?? 0, (caret?.top ?? 0) + EM / 2)).toBe(pos)
			}

			expect(map.selection(8, 13)).toHaveLength(5)
			expect(map.lineMove(11, -1, map.caret(11)?.x ?? 0)).toBeLessThanOrEqual(11)
			expect(map.lineEdge(12, "start")).toBe(12)
		}
	})
})
