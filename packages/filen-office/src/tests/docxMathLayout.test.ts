import { describe, expect, it } from "vitest"
import { mathLayout, type MathItem, type MathLayout } from "../core/docx/layout/math"
import { ommlToMathTree } from "../core/math/index"
import { encodeUtf8, parseXml } from "../core/xml/index"

// Stretchy fences, bars and group characters, growing n-ary operators and m:borderBox frames as layout reserves
// and the PDF painter draws them (the browser's MathML stretches and frames them on screen).

const M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
const SIZE = 20
const AXIS = 0.25 * SIZE

function layout(body: string): MathLayout {
	const document = parseXml(encodeUtf8(`<root xmlns:m="${M}"><m:oMath>${body}</m:oMath></root>`))
	let node = 0

	while (node < document.count && document.localName(node) !== "oMath") node++

	const tree = ommlToMathTree(document, node)

	if (tree === undefined) throw new Error("No math")

	return mathLayout(tree, SIZE, false, (text, size) => [...text].length * size * 0.5)
}

const r = (value: string): string => `<m:r><m:t>${value}</m:t></m:r>`
const matrix = (rows: number): string =>
	`<m:m>${Array.from({ length: rows }, () => `<m:mr><m:e>${r("a")}</m:e><m:e>${r("b")}</m:e></m:mr>`).join("")}</m:m>`
const strokes = (items: readonly MathItem[]) => items.filter(item => item.kind === "stroke")
const rules = (items: readonly MathItem[]) => items.filter(item => item.kind === "rule")
const texts = (items: readonly MathItem[]) => items.filter(item => item.kind === "text")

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
