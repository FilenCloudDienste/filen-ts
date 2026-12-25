import { describe, expect, it } from "vitest"
import { mathInk, mathLayout, type MathItem, type MathLayout } from "../core/docx/layout/math"
import { ommlToMathTree, type MathElement } from "../core/math/index"
import { encodeUtf8, parseXml } from "../core/xml/index"

// Stretchy fences, bars and group characters, growing n-ary operators and m:borderBox frames as layout reserves
// and the PDF painter draws them (the browser's MathML stretches and frames them on screen).

const M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
const SIZE = 20
const AXIS = 0.25 * SIZE

function layout(body: string): MathLayout {
	const document = parseXml(encodeUtf8(`<root xmlns:m="${M}" xmlns:w="${W}"><m:oMath>${body}</m:oMath></root>`))
	let node = 0

	while (node < document.count && document.localName(node) !== "oMath") node++

	const tree = ommlToMathTree(document, node)

	if (tree === undefined) throw new Error("No math")

	return layoutTree(tree)
}

function layoutTree(tree: MathElement): MathLayout {
	return mathLayout(tree, SIZE, false, (text, size) => [...text].length * size * 0.5)
}

const r = (value: string): string => `<m:r><m:t>${value}</m:t></m:r>`
const matrix = (rows: number): string =>
	`<m:m>${Array.from({ length: rows }, () => `<m:mr><m:e>${r("a")}</m:e><m:e>${r("b")}</m:e></m:mr>`).join("")}</m:m>`
const strokes = (items: readonly MathItem[]) => items.filter(item => item.kind === "stroke")
const rules = (items: readonly MathItem[]) => items.filter(item => item.kind === "rule")
const texts = (items: readonly MathItem[]) => items.filter(item => item.kind === "text")

// The tokens reading `value`, in drawing order.
function tokens({ items }: MathLayout, value: string) {
	const found = texts(items).filter(item => item.text === value)

	if (found.length === 0) throw new Error(`No ${value}`)

	return found
}

function placed(from: MathLayout, value: string) {
	const found = tokens(from, value)[0]

	if (found === undefined) throw new Error(`No ${value}`)

	return found
}

function extent(points: readonly number[]): { top: number; bottom: number; left: number; right: number } {
	const ys = points.filter((_value, k) => k % 2 === 1)
	const xs = points.filter((_value, k) => k % 2 === 0)

	return { top: Math.min(...ys), bottom: Math.max(...ys), left: Math.min(...xs), right: Math.max(...xs) }
}

describe("math layout: stretchy operators", () => {
	it("stretches the parentheses of a delimiter to span a matrix", () => {
		const plain = layout(matrix(4))
		const fenced = layout(`<m:d><m:e>${matrix(4)}</m:e></m:d>`)

		// Both fences are drawn as strokes covering the matrix, symmetric about the math axis.
		const fences = strokes(fenced.items)

		expect(fences).toHaveLength(2)

		for (const fence of fences) {
			if (fence.kind !== "stroke") throw new Error("not a stroke")

			const { top, bottom } = extent(fence.points)

			expect(top).toBeLessThanOrEqual(-plain.box.ascent + 0.001)
			expect(bottom).toBeGreaterThanOrEqual(plain.box.descent - 0.001)
			expect((top + bottom) / 2).toBeCloseTo(-AXIS)
		}

		expect(texts(fenced.items).some(item => item.kind === "text" && (item.text === "(" || item.text === ")"))).toBe(false)
		expect(fenced.box.ascent).toBeGreaterThanOrEqual(plain.box.ascent)
		expect(fenced.box.descent).toBeGreaterThanOrEqual(plain.box.descent)
	})

	it("keeps fences at text size around text, and when growing is off", () => {
		const small = layout(`<m:d><m:e>${r("x")}</m:e></m:d>`)
		const fixed = layout(`<m:d><m:dPr><m:grow m:val="0"/></m:dPr><m:e>${matrix(4)}</m:e></m:d>`)

		expect(strokes(small.items)).toHaveLength(0)
		expect(texts(small.items).map(item => (item.kind === "text" ? item.text : ""))).toEqual(["(", "x", ")"])
		expect(strokes(fixed.items)).toHaveLength(0)
	})

	it("stretches a separator with the fences", () => {
		const fenced = layout(`<m:d><m:e>${matrix(3)}</m:e><m:e>${matrix(3)}</m:e></m:d>`)

		expect(strokes(fenced.items)).toHaveLength(3)
	})

	it("scales a growing n-ary operator's glyph to its body", () => {
		const nary = layout(
			`<m:nary><m:naryPr><m:chr m:val="∫"/><m:grow m:val="1"/></m:naryPr><m:sub/><m:sup/><m:e>${matrix(4)}</m:e></m:nary>`
		)
		const sign = texts(nary.items).find(item => item.kind === "text" && item.text === "∫")

		if (sign?.kind !== "text") throw new Error("no sign")

		expect(sign.scaleY ?? 1).toBeGreaterThan(1)
		expect(sign.scaleX).toBeUndefined()
	})

	it("draws a bar over the whole of its base", () => {
		const base = layout(r("abcdef"))
		const barred = layout(`<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${r("abcdef")}</m:e></m:bar>`)
		const bars = rules(barred.items)

		expect(bars).toHaveLength(1)
		expect(bars[0]?.kind === "rule" ? bars[0].width : 0).toBeCloseTo(base.box.width)
		expect(texts(barred.items).some(item => item.kind === "text" && item.text === "‾")).toBe(false)
		expect(barred.box.ascent).toBeGreaterThan(base.box.ascent)
	})

	it("draws a group character brace under the whole of its base", () => {
		const base = layout(r("abcdef"))
		const grouped = layout(`<m:groupChr><m:e>${r("abcdef")}</m:e></m:groupChr>`)
		const brace = strokes(grouped.items)[0]

		if (brace?.kind !== "stroke") throw new Error("no brace")

		const { top, left, right } = extent(brace.points)

		expect(right - left).toBeCloseTo(base.box.width)
		expect(top).toBeGreaterThan(base.box.descent - 0.001)
		expect(grouped.box.descent).toBeGreaterThan(base.box.descent)
	})
})

describe("math layout: border box", () => {
	it("frames its content with four lines and padding", () => {
		const base = layout(r("x"))
		const boxed = layout(`<m:borderBox><m:e>${r("x")}</m:e></m:borderBox>`)
		const lines = rules(boxed.items)

		expect(lines).toHaveLength(4)
		expect(boxed.box.width).toBeGreaterThan(base.box.width)
		expect(boxed.box.ascent).toBeGreaterThan(base.box.ascent)
		expect(boxed.box.descent).toBeGreaterThan(base.box.descent)

		// The lines lie on the box's edges.
		for (const line of lines) {
			if (line.kind !== "rule") continue

			expect(line.x).toBeGreaterThanOrEqual(0)
			expect(line.x + line.width).toBeLessThanOrEqual(boxed.box.width + 0.001)
			expect(line.y).toBeGreaterThanOrEqual(-boxed.box.ascent - 0.001)
			expect(line.y + line.height).toBeLessThanOrEqual(boxed.box.descent + 0.001)
		}
	})

	it("leaves out hidden sides and draws strikes", () => {
		const boxed = layout(
			`<m:borderBox><m:borderBoxPr><m:hideTop m:val="1"/><m:hideLeft m:val="1"/><m:strikeH m:val="1"/><m:strikeBLTR m:val="1"/></m:borderBoxPr><m:e>${r("x")}</m:e></m:borderBox>`
		)

		// Bottom, right and the horizontal strike; the diagonal as a stroke.
		expect(rules(boxed.items)).toHaveLength(3)
		expect(strokes(boxed.items)).toHaveLength(1)
	})

	it("adds nothing for a border box with every side hidden", () => {
		const base = layout(r("x"))
		const hidden = layout(
			`<m:borderBox><m:borderBoxPr><m:hideTop m:val="1"/><m:hideBot m:val="1"/><m:hideLeft m:val="1"/><m:hideRight m:val="1"/></m:borderBoxPr><m:e>${r("x")}</m:e></m:borderBox>`
		)

		expect(hidden.box).toEqual(base.box)
	})
})

describe("math layout: tables", () => {
	it("aligns the cells of a column as the column states", () => {
		const table = layout(
			'<m:m><m:mPr><m:mcs><m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="left"/></m:mcPr></m:mc>' +
				'<m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="right"/></m:mcPr></m:mc><m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="center"/></m:mcPr></m:mc></m:mcs></m:mPr>' +
				`<m:mr>${`<m:e>${r("a")}</m:e>`.repeat(3)}</m:mr><m:mr>${`<m:e>${r("bbbbb")}</m:e>`.repeat(3)}</m:mr></m:m>`
		)
		const extents = (glyph: string): (readonly [number, number])[] => {
			const columns: [number, number][] = []

			for (const item of texts(table.items)) {
				if (item.kind !== "text" || !item.text.startsWith(glyph)) continue

				const last = columns[columns.length - 1]

				// Letters of one cell follow each other without a gap.
				if (last !== undefined && Math.abs(last[1] - item.x) < 0.001) last[1] = item.x + item.width
				else columns.push([item.x, item.x + item.width])
			}

			return columns
		}
		const [narrow, wide] = [extents("a"), extents("b")]

		expect(narrow).toHaveLength(3)
		expect(wide).toHaveLength(3)
		expect(narrow[0]?.[0]).toBeCloseTo(wide[0]?.[0] ?? Number.NaN)
		expect(narrow[1]?.[1]).toBeCloseTo(wide[1]?.[1] ?? Number.NaN)
		expect((narrow[2]?.[0] ?? 0) + (narrow[2]?.[1] ?? 0)).toBeCloseTo((wide[2]?.[0] ?? 0) + (wide[2]?.[1] ?? 0))
	})
})

describe("math layout: colours", () => {
	const red = (value: string): string => `<m:r><w:rPr><w:color w:val="ff0000"/></w:rPr><m:t>${value}</m:t></m:r>`

	it("keeps each token's colour, and gives none to the others and to a fraction's bar", () => {
		const fraction = layout(`<m:f><m:num>${red("a=1")}</m:num><m:den>${r("b")}</m:den></m:f>`)

		for (const value of ["a", "=", "1"]) expect(placed(fraction, value).color).toBe("FF0000")

		expect(placed(fraction, "b")).not.toHaveProperty("color")
		expect(rules(fraction.items)).toHaveLength(1)
		expect(rules(fraction.items)[0]).not.toHaveProperty("color")
	})

	it("keeps a stretched operator's colour on its strokes and rules", () => {
		const marked = (text: string): MathElement => ({
			tag: "math",
			children: [
				{
					tag: "munder",
					children: [
						{ tag: "mi", children: ["abcdef"] },
						{ tag: "mo", attributes: { stretchy: true, color: "00FF00" }, children: [text] }
					]
				}
			]
		})

		expect(strokes(layoutTree(marked("⏟")).items).map(item => item.color)).toEqual(["00FF00"])
		expect(rules(layoutTree(marked("_")).items).map(item => item.color)).toEqual(["00FF00"])
	})
})

describe("math layout: accents", () => {
	const accent = (character: string, base: string): string =>
		`<m:acc><m:accPr><m:chr m:val="${character}"/></m:accPr><m:e>${base}</m:e></m:acc>`

	it("gives an accent drawn as an arrow no operator spacing", () => {
		for (const character of ["\u20d6", "\u20d7", "\u20e1"]) {
			const vector = layout(accent(character, r("x")))

			expect(vector.box.width).toBeCloseTo(SIZE / 2)
			expect(placed(vector, "x").x).toBeCloseTo(0)
		}
	})

	it("keeps the spacing of an operator under an accent, and of those in a row over a base", () => {
		const plain = layout(r("="))

		expect(plain.box.width).toBeGreaterThan(SIZE / 2)
		expect(layout(accent("\u20d7", r("="))).box.width).toBeCloseTo(plain.box.width)

		const over = layoutTree({
			tag: "math",
			children: [
				{
					tag: "mover",
					attributes: { accent: true },
					children: [
						{ tag: "mi", children: ["x"] },
						{ tag: "mrow", children: [{ tag: "mo", children: ["="] }] }
					]
				}
			]
		})

		expect(over.box.width).toBeCloseTo(plain.box.width)
	})
})

describe("math layout: column alignment", () => {
	const justified = (justification: string): string =>
		`<m:m><m:mPr><m:mcs><m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="${justification}"/></m:mcPr></m:mc></m:mcs></m:mPr>` +
		`<m:mr><m:e>${r("a")}</m:e></m:mr><m:mr><m:e>${r("bcdefg")}</m:e></m:mr></m:m>`

	it("lines an equation array up at its alignment points", () => {
		const array = layout(`<m:eqArr><m:e>${r("x&amp;=1")}</m:e><m:e>${r("yyyy+x&amp;=22222")}</m:e></m:eqArr>`)
		const [first, second] = tokens(array, "=")
		const [short, long] = tokens(array, "x")

		if (first === undefined || second === undefined || short === undefined || long === undefined) throw new Error("Two lines")

		expect(first.x).toBeCloseTo(second.x)
		expect(short.x + short.width).toBeCloseTo(long.x + long.width)
	})

	it("sets a matrix column to its side, centred without one", () => {
		const starts = (justification: string): number[] => {
			const { box, items } = layout(justified(justification))
			const single = texts(items).find(item => item.text === "a")

			return single === undefined ? [] : [single.x, box.width - single.width]
		}
		const [left] = starts("left")
		const [right, slack] = starts("right")
		const [center, whole] = starts("center")

		expect(left).toBeCloseTo(0)
		expect(right).toBeCloseTo(slack ?? Number.NaN)
		expect(center).toBeCloseTo((whole ?? Number.NaN) / 2)
	})
})

describe("math layout: prescripts", () => {
	const prescripted = (sub: string, sup: string): MathLayout =>
		layout(`<m:sPre><m:sub>${sub}</m:sub><m:sup>${sup}</m:sup><m:e>${r("C")}</m:e></m:sPre>`)

	it("sets the prescripts before the base, right-aligned, at the heights of a base's scripts", () => {
		for (const [sub, sup] of [
			["6", "14"],
			["123", "4"]
		] as const) {
			const isotope = prescripted(r(sub), r(sup))
			const scripted = layout(`<m:sSubSup><m:e>${r("C")}</m:e><m:sub>${r(sub)}</m:sub><m:sup>${r(sup)}</m:sup></m:sSubSup>`)
			const below = placed(isotope, sub)
			const above = placed(isotope, sup)
			const base = placed(isotope, "C")

			expect(below.x + below.width).toBeCloseTo(above.x + above.width)
			expect(below.x + below.width).toBeLessThanOrEqual(base.x)
			expect(Math.min(below.x, above.x)).toBeCloseTo(0)
			expect(base.x + base.width).toBeCloseTo(isotope.box.width)
			expect(below.y).toBeCloseTo(placed(scripted, sub).y)
			expect(above.y).toBeCloseTo(placed(scripted, sup).y)
			expect(above.y).toBeLessThan(0)
			expect(below.y).toBeGreaterThan(0)
			expect(isotope.box).toEqual(scripted.box)
		}
	})

	it("keeps an empty prescript's place", () => {
		const raised = prescripted("", r("14"))
		const lowered = prescripted(r("6"), "")

		expect(placed(raised, "14").y).toBeLessThan(0)
		expect(placed(raised, "14").x).toBeCloseTo(0)
		expect(placed(lowered, "6").y).toBeGreaterThan(0)
		expect(placed(lowered, "6").x).toBeCloseTo(0)
	})

	it("sets pairs of postscripts and prescripts in reading order around the base", () => {
		const token = (value: string): MathElement => ({ tag: "mn", children: [value] })
		const both = layoutTree({
			tag: "math",
			children: [
				{
					tag: "mmultiscripts",
					children: [
						{ tag: "mi", children: ["C"] },
						...["1", "2", "3", "4"].map(token),
						{ tag: "mprescripts", children: [] },
						...["5", "6", "7", "8"].map(token)
					]
				}
			]
		})
		const at = (value: string): number => placed(both, value).x

		expect(at("5")).toBeCloseTo(at("6"))
		expect(at("5")).toBeLessThan(at("7"))
		expect(at("7")).toBeCloseTo(at("8"))
		expect(at("7")).toBeLessThan(at("C"))
		expect(at("C")).toBeLessThan(at("1"))
		expect(at("1")).toBeCloseTo(at("2"))
		expect(at("1")).toBeLessThan(at("3"))
		expect(at("3")).toBeCloseTo(at("4"))
	})
})

describe("math layout: phantoms", () => {
	const phantom = (flags: readonly string[], content: string): string =>
		`<m:phant><m:phantPr>${flags.map(flag => `<m:${flag} m:val="1"/>`).join("")}</m:phantPr><m:e>${content}</m:e></m:phant>`

	it("takes no width for a zero-width phantom, drawing it", () => {
		const overlapped = layout(phantom(["zeroWid"], r("abc")) + r("Z"))

		expect(overlapped.box.width).toBeCloseTo(SIZE / 2)
		expect(placed(overlapped, "Z").x).toBeCloseTo(0)
		expect(texts(overlapped.items).length).toBeGreaterThan(1)
	})

	it("takes no height above or below the baseline for a smash, and its own extent elsewhere", () => {
		const content = matrix(3)
		const plain = layout(content)

		expect(layout(phantom(["zeroAsc"], content)).box).toEqual({ ...plain.box, ascent: 0 })
		expect(layout(phantom(["zeroDesc"], content)).box).toEqual({ ...plain.box, descent: 0 })
		expect(layout(phantom([], content)).box).toEqual(plain.box)
	})

	it("keeps fences at text size around a smashed body", () => {
		const fenced = layout(`<m:d><m:e>${phantom(["zeroAsc", "zeroDesc"], matrix(4))}${r("x")}</m:e></m:d>`)

		expect(strokes(fenced.items)).toHaveLength(0)
	})
})

describe("math layout: ink", () => {
	it("covers what a phantom's zero extents leave outside the box", () => {
		const plain = layout(matrix(3))
		const smashed = layout(
			`<m:phant><m:phantPr><m:zeroWid m:val="1"/><m:zeroAsc m:val="1"/><m:zeroDesc m:val="1"/></m:phantPr><m:e>${matrix(3)}</m:e></m:phant>`
		)

		expect(smashed.box).toEqual({ width: 0, ascent: 0, descent: 0 })

		const ink = mathInk(smashed)

		expect(ink.width).toBeCloseTo(plain.box.width)
		expect(ink.ascent).toBeCloseTo(plain.box.ascent)
		expect(ink.descent).toBeCloseTo(plain.box.descent)
	})
})
