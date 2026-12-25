import { describe, expect, it } from "vitest"
import { mathText } from "../core/docx/pdf/math"
import { ommlToMathTree } from "../core/math/index"
import { encodeUtf8, parseXml } from "../core/xml/index"

const M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

function text(body: string): string {
	const document = parseXml(encodeUtf8(`<root xmlns:m="${M}" xmlns:w="${W}"><m:oMath>${body}</m:oMath></root>`))
	let node = 0

	while (node < document.count && document.localName(node) !== "oMath") node++

	const tree = ommlToMathTree(document, node)

	if (tree === undefined) throw new Error("No math")

	return mathText(tree)
}

const r = (value: string): string => `<m:r><m:t>${value}</m:t></m:r>`
const normal = (value: string): string => `<m:r><m:rPr><m:nor/></m:rPr><m:t>${value}</m:t></m:r>`

describe("mathText", () => {
	it("keeps the degree of an nth root", () => {
		expect(text(`<m:rad><m:deg>${r("3")}</m:deg><m:e>${r("x")}</m:e></m:rad>`)).toBe("√(3&x)")
	})

	it("writes a root with a hidden degree as a square root", () => {
		expect(text(`<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg>${r("3")}</m:deg><m:e>${r("x")}</m:e></m:rad>`)).toBe("√(x)")
	})

	it("separates the limits of an n-ary operator drawn above and below", () => {
		const nary = (limits: string): string =>
			`<m:nary><m:naryPr><m:chr m:val="∑"/><m:limLoc m:val="undOvr"/></m:naryPr>${limits}<m:e>${r("i")}</m:e></m:nary>`

		expect(text(nary(`<m:sub>${r("i=1")}</m:sub><m:sup>${r("n")}</m:sup>`))).toBe("∑_(i=1)^(n)i")
		expect(text(nary(`<m:sub>${r("i=1")}</m:sub>`))).toBe("∑_(i=1)i")
		expect(text(nary(`<m:sup>${r("n")}</m:sup>`))).toBe("∑^(n)i")
	})

	it("leaves accents, bars and group characters as plain text", () => {
		expect(text(`<m:acc><m:accPr><m:chr m:val="̃"/></m:accPr><m:e>${r("x")}</m:e></m:acc>`)).toBe("x~")
		expect(text(`<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${r("x")}</m:e></m:bar>`)).toBe("x‾")
		expect(text(`<m:groupChr><m:e>${r("x")}</m:e></m:groupChr>`)).toBe("x⏟")
	})

	it("keeps a script of several tokens together, and leaves a single token bare", () => {
		const sup = (base: string, script: string): string => `<m:sSup><m:e>${base}</m:e><m:sup>${script}</m:sup></m:sSup>`
		const half = `<m:f><m:num>${r("x")}</m:num><m:den>${r("2")}</m:den></m:f>`

		expect(text(sup(r("x"), r("2")))).toBe("x^2")
		expect(text(sup(r("x"), r("10")))).toBe("x^10")
		expect(text(sup(r("x"), r("n+1")))).toBe("x^(n+1)")
		expect(text(sup(r("x"), r("n")) + r("+1"))).toBe("x^n+1")
		expect(text(sup(r("e"), r("-") + half))).toBe("e^(-(x)/(2))")
		expect(text(`<m:sSub><m:e>${r("a")}</m:e><m:sub>${r("i,j")}</m:sub></m:sSub>`)).toBe("a_(i,j)")
		expect(text(`<m:sSubSup><m:e>${r("a")}</m:e><m:sub>${r("i")}</m:sub><m:sup>${r("n+1")}</m:sup></m:sSubSup>`)).toBe("a_i^(n+1)")
	})

	it("keeps a script's compound base together, without a second pair around a fenced one", () => {
		const squared = (base: string): string => `<m:sSup><m:e>${base}</m:e><m:sup>${r("2")}</m:sup></m:sSup>`

		expect(text(squared(r("a+b")))).toBe("(a+b)^2")
		expect(text(squared(`<m:f><m:num>${r("x")}</m:num><m:den>${r("y")}</m:den></m:f>`))).toBe("((x)/(y))^2")
		expect(text(squared(`<m:d><m:e>${r("a+b")}</m:e></m:d>`))).toBe("(a+b)^2")
		expect(text(squared(r("(a+b)")))).toBe("(a+b)^2")
		expect(text(squared(r("(a)(b)")))).toBe("((a)(b))^2")
		expect(text(squared(`<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${r("x")}</m:e></m:rad>`))).toBe("√(x)^2")
	})

	it("reads a run of normal text as one thing only where nothing in it could be taken for the rest of the row", () => {
		const sup = (base: string, script: string): string => `<m:sSup><m:e>${base}</m:e><m:sup>${script}</m:sup></m:sSup>`
		const sub = (base: string, script: string): string => `<m:sSub><m:e>${base}</m:e><m:sub>${script}</m:sub></m:sSub>`

		expect(text(sup(r("x"), normal("n+1")))).toBe("x^(n+1)")
		expect(text(sup(normal("a+b"), r("2")))).toBe("(a+b)^2")
		expect(text(sub(r("x"), normal("in air")) + r("+1"))).toBe("x_(in air)+1")
		expect(text(sup(r("x"), normal("max")))).toBe("x^max")
		expect(text(sub(r("v"), normal("größe2")))).toBe("v_größe2")
		expect(text(sup(normal("Na"), normal("+")))).toBe("Na^+")
		expect(text(sub(normal("NaCl"), normal("(aq)")))).toBe("NaCl_(aq)")
		expect(text(sup(normal("(a)(b)"), r("2")))).toBe("((a)(b))^2")
	})

	it("leaves out an empty script", () => {
		expect(text(`<m:sSup><m:e>${r("x")}</m:e><m:sup/></m:sSup>`)).toBe("x")
		expect(text(`<m:sSubSup><m:e>${r("x")}</m:e><m:sub/><m:sup>${r("2")}</m:sup></m:sSubSup>`)).toBe("x^2")
	})

	it("sets the scripts before a base apart from what precedes them", () => {
		const pre = (sub: string, sup: string): string => `<m:sPre><m:sub>${sub}</m:sub><m:sup>${sup}</m:sup><m:e>${r("C")}</m:e></m:sPre>`

		expect(text(pre(r("6"), r("14")))).toBe("(_6^14)C")
		expect(text(pre(r("n-1"), ""))).toBe("(_(n-1))C")
		expect(text(pre("", ""))).toBe("C")
	})

	it("keeps the value and the condition of a case apart", () => {
		const cases = (...rows: string[]): string =>
			`<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr><m:e><m:eqArr>${rows.map(row => `<m:e>${row}</m:e>`).join("")}</m:eqArr></m:e></m:d>`

		expect(text(cases(r("1&amp;x&gt;0"), r("0&amp;x&lt;0")))).toBe("{1 x>0; 0 x<0")
		expect(text(cases(r("x&amp;x≥0"), r("−x&amp;x&lt;0")))).toBe("{x x≥0; −x x<0")
		expect(text(cases(r("1&amp;") + normal("if ") + r("x&gt;0"), r("0&amp;") + normal("otherwise")))).toBe("{1 if x>0; 0 otherwise")
		expect(text(cases(r("1&amp;−1&lt;x&lt;1")))).toBe("{1 −1<x<1")
	})

	it("separates a matrix's cells and rows, and an equation's lines", () => {
		const matrix = (...rows: string[][]): string =>
			`<m:d><m:e><m:m>${rows.map(cells => `<m:mr>${cells.map(cell => `<m:e>${cell}</m:e>`).join("")}</m:mr>`).join("")}</m:m></m:e></m:d>`
		const column = (align: string): string => `<m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="${align}"/></m:mcPr></m:mc>`
		const lines = (...rows: string[]): string => `<m:eqArr>${rows.map(row => `<m:e>${row}</m:e>`).join("")}</m:eqArr>`

		expect(text(matrix([r("1"), r("2")], [r("3"), r("4")]))).toBe("(1 2; 3 4)")
		expect(text(matrix([r("1"), ""], ["", ""], ["", r("4")]))).toBe("(1; 4)")
		expect(
			text(matrix([r("1"), r("2")]).replace("<m:m>", `<m:m><m:mPr><m:mcs>${column("right")}${column("left")}</m:mcs></m:mPr>`))
		).toBe("(1 2)")
		expect(text(lines(r("x=1"), r("y=2")))).toBe("x=1; y=2")
		// Alignment points part a line, not columns: it reads on at an operator.
		expect(text(lines(r("x&amp;=1"), r("y&amp;=2")))).toBe("x=1; y=2")
		expect(text(lines(r("10&amp;x+&amp;3&amp;y=2"), r("&amp;x=4")))).toBe("10 x+3 y=2; x=4")
		expect(text(`${r("x&amp;=1")}<m:r><w:br/></m:r>${r("&amp;=2")}`)).toBe("x=1; =2")
		expect(text(lines(r("a+&amp;b"), r("c&amp;≤d")))).toBe("a+b; c≤d")
		expect(text(lines(r("x&amp;=") + matrix([r("1"), r("2")])))).toBe("x=(1 2)")
	})
})
