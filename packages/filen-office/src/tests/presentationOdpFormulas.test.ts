import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { MATH_FRAME_NOTATIONS } from "../core/math/index"
import { LATEX_ACCENTS } from "../core/math/latex"
import { mathmlFormula } from "../core/math/mathml"
import { formulaMathml } from "../core/odp/write/emit/formula"
import { freshOdp, type FreshOdp } from "../core/odp/write/fresh"
import { flattenOdp, unflattenOdp } from "../core/odp/flat"
import { openOdp } from "../core/odp/read/document"
import { openPptx } from "../core/pptx/package"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { insertEquationOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import {
	bodyEquation,
	equationCharacters,
	equationText,
	latexEquation,
	ommlLatex,
	ommlMathTree,
	withEquation,
	type MathRun
} from "../core/presentation/math"
import type { Deck, ShapeNode, SlideRef, TextBody } from "../core/presentation/model"
import { zipParts } from "../core/templates/zip"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { odpBytes, openOdpFixture, page, slideOf } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { designDeckParts } from "./presentationDesignFixtures"
import { partsOf } from "./pptxWriteFixtures"

// Formula objects in OpenDocument presentations (Impress's Insert ▸ Object ▸ Formula): read from their MathML as
// equation text boxes, edited and inserted as equations, and written back as formula objects of their own.

const MATHML = "http://www.w3.org/1998/Math/MathML"
const FORMULA_TYPE = "application/vnd.oasis.opendocument.formula"

// x = 1/2 + √y, as LibreOffice Math writes it (a semantics wrapper and its StarMath annotation).
const FORMULA =
	`<?xml version="1.0" encoding="UTF-8"?><math xmlns="${MATHML}" display="block"><semantics><mrow><mi>x</mi><mo stretchy="false">=</mo>` +
	"<mrow><mfrac><mn>1</mn><mn>2</mn></mfrac><mo>+</mo><msqrt><mi>y</mi></msqrt></mrow></mrow>" +
	'<annotation encoding="StarMath 5.0">x = {1} over {2} + sqrt{y}</annotation></semantics></math>'

const SETTINGS =
	'<?xml version="1.0" encoding="UTF-8"?><office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"><office:settings><config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="BaseFontHeight" config:type="short">20</config:config-item></config:config-item-set></office:settings></office:document-settings>'

const FRAME =
	'<draw:frame draw:name="Formula" svg:x="2cm" svg:y="3cm" svg:width="6cm" svg:height="2cm">' +
	'<draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>' +
	'<draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>'

function deckBytes(frames = FRAME, extra = ""): Uint8Array {
	return odpBytes({
		body: page(`${frames}${extra}`),
		extra: [
			{ name: "Object 1/content.xml", data: encodeUtf8(FORMULA), mediaType: "text/xml" },
			{ name: "Object 1/settings.xml", data: encodeUtf8(SETTINGS), mediaType: "text/xml" },
			{
				name: "ObjectReplacements/Object 1",
				data: new Uint8Array([1, 2, 3]),
				mediaType: "application/x-openoffice-gdimetafile;windows_formatname=&quot;GDIMetaFile&quot;"
			}
		],
		manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"/>`
	})
}

function formulaShape(shapes: readonly ShapeNode[]): ShapeNode {
	const shape = shapes.find(each => each.text?.paragraphs.some(paragraph => paragraph.runs.some(run => run.kind === "math")) === true)

	if (shape === undefined) throw new Error("no formula shape")

	return shape
}

function equationOf(shape: ShapeNode): MathRun {
	const at = bodyEquation(shape.text as TextBody)

	if (at === undefined) throw new Error("no equation")

	return at.equation
}

function equation(latex: string, replacing?: MathRun): MathRun {
	const read = latexEquation(latex, true, replacing)

	if (!read.ok) throw new Error(JSON.stringify(read.error))

	return read.run
}

function mathml(markup: string): string | undefined {
	return mathmlFormula(parseXml(encodeUtf8(markup)))?.omml
}

function latexOf(omml: string): string {
	return ommlLatex(omml).latex
}

async function savedContent(bytes: Uint8Array | undefined): Promise<{ readonly content: string; readonly parts: Map<string, Uint8Array> }> {
	const parts = await partsOf(bytes as Uint8Array)

	return { content: new TextDecoder().decode(parts.get("content.xml")), parts }
}

describe("MathML formulas as equations", () => {
	it("reads LibreOffice's MathML as an equation, its annotation left out", () => {
		const omml = mathml(FORMULA) as string

		expect(omml.startsWith("<m:oMathPara>")).toBe(true)
		expect(omml).toContain("<m:f>")
		expect(omml).toContain("<m:rad>")
		expect(omml).not.toContain("StarMath")
		expect(equationText(omml)).toBe("x=(1)/(2)+√(y)")
	})

	it("reads n-ary operators with their body, functions, fences, scripts, accents and tables", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""

		expect(
			read(
				"<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msup><mi>i</mi><mn>2</mn></msup>"
			)
		).toMatch(
			/<m:nary><m:naryPr><m:chr m:val="∑"\/><m:limLoc m:val="undOvr"\/><\/m:naryPr><m:sub>.*<\/m:sub><m:sup>.*<\/m:sup><m:e><m:sSup>/u
		)
		expect(read("<mi>sin</mi><mo>⁡</mo><mi>x</mi>")).toMatch(/<m:func><m:fName><m:r><m:rPr><m:sty m:val="p"\/><\/m:rPr><m:t>sin<\/m:t>/u)
		expect(
			read(
				'<mo fence="true" form="prefix">(</mo><mi>a</mi><mo separator="true">,</mo><mi>b</mi><mo fence="true" form="postfix">)</mo>'
			)
		).toMatch(/<m:d><m:dPr><m:sepChr m:val=","\/><\/m:dPr><m:e>.*<\/m:e><m:e>.*<\/m:e><\/m:d>/u)
		expect(read("<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>")).toContain("<m:sSubSup>")
		expect(read('<mover accent="true"><mi>v</mi><mo>→</mo></mover>')).toMatch(/<m:acc><m:accPr><m:chr m:val="\u20d7"\/>/u)
		expect(
			read(
				"<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>"
			)
		).toMatch(/<m:m>(?:<m:mPr>.*<\/m:mPr>)?<m:mr><m:e>/u)
		expect(read('<mi mathvariant="bold">v</mi>')).toContain('<m:sty m:val="b"/>')
	})

	it("reads an ampersand as text, which a math run would hold as an alignment point", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""

		for (const inner of ["<mi>A</mi><mo>&amp;</mo><mi>B</mi>", "<mi>A&amp;B</mi>"]) {
			expect(read(inner)).toContain("<m:r><m:rPr><m:nor/></m:rPr><m:t>&amp;</m:t></m:r>")
			expect(equationText(read(inner)).replace(/\s/gu, "")).toBe("A&B")
		}

		expect(latexOf(read("<mi>A</mi><mi>&amp;</mi><mi>B</mi>"))).toBe("A\\&B")
	})

	it("reads fences and operators of several characters as runs, an Office Math character being one", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""
		const chars = /m:(?:chr|begChr|endChr|sepChr) m:val="([^"]*)"/gu
		const longest = (omml: string): number => Math.max(0, ...[...omml.matchAll(chars)].map(match => [...(match[1] ?? "")].length))

		const fenced = read('<mfenced open="((((" close="]]"><mi>a</mi><mi>b</mi></mfenced>')

		expect(fenced).not.toContain("<m:d>")
		expect(fenced).toContain("<m:t>((((</m:t>")
		expect(fenced).toContain("<m:t>,</m:t>")
		expect(read('<mfenced open="[" close="]"><mi>a</mi></mfenced>')).toMatch(/<m:d><m:dPr><m:begChr m:val="\["\/>/u)

		const limit = read('<munder><mo largeop="true">lim</mo><mrow><mi>n</mi><mo>→</mo><mn>0</mn></mrow></munder><mi>x</mi>')

		expect(limit).not.toContain("<m:nary>")
		expect(limit).toContain("<m:limLow>")

		const row = read('<mo fence="true" form="prefix">((</mo><mi>a</mi><mo fence="true" form="postfix">)</mo>')

		expect(row).not.toContain("<m:d>")
		expect(read('<mo fence="true">(</mo><mi>a</mi><mo separator="true">;;</mo><mi>b</mi><mo fence="true">)</mo>')).not.toContain(
			"<m:d>"
		)

		for (const omml of [fenced, limit, row]) expect(longest(omml)).toBeLessThanOrEqual(1)
	})

	it("refuses what is no MathML, or nested past its bounds", () => {
		expect(mathml('<math xmlns="urn:other"><mi>x</mi></math>')).toBeUndefined()
		expect(mathml(`<math xmlns="${MATHML}"><mrow/></math>`)).toBeUndefined()
		expect(mathml(`<math xmlns="${MATHML}">${"<mrow>".repeat(200)}<mi>x</mi>${"</mrow>".repeat(200)}</math>`)).toBeUndefined()
	})

	it("writes an equation's MathML that reads back as the same equation", () => {
		for (const latex of [
			"x=\\frac{1}{2}",
			"\\sum_{i=1}^{n} i^2",
			"\\sum_i\\sum_j a",
			"\\sqrt[3]{a+b}",
			"\\left(a,b\\right)",
			"\\left.a\\right|",
			"\\left\\{\\frac{a}{b}\\right.",
			"\\begin{matrix}\\left(\\frac{a}{b}\\right)&c\\end{matrix}",
			"\\sin x",
			"\\hat{v}",
			"x\\text{ if }y>0"
		]) {
			const run = equation(latex)
			const written = formulaMathml(run) as string
			const read = mathml(written) as string

			expect(equationText(read)).toBe(run.text)
			// Written again from what it reads as: the same object.
			expect(formulaMathml({ ...run, omml: read })).toBe(written)
		}
	})

	it("gives text its edge spaces back, its no-break spaces inside kept", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""

		expect(read("<mi>x</mi><mtext>\u00a0\u00a0if\u00a0so\u00a0</mtext><mi>y</mi>")).toContain(
			'<m:t xml:space="preserve">  if\u00a0so </m:t>'
		)
		// Spaces and line breaks of the markup are none of the text.
		expect(read("<mtext>\n\t if \r\n so </mtext>")).toContain("<m:t>if so</m:t>")
		expect(latexOf(mathml(formulaMathml(equation("x\\text{ if }y>0")) as string) as string)).toBe("x\\text{ if }y>0")
	})

	it("nests large operators that follow each other in one row", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""
		const sum = (index: string): string => `<munder><mo>∑</mo><mi>${index}</mi></munder>`

		expect(read(`${sum("i")}${sum("j")}<mi>a</mi><mo>+</mo><mi>b</mi>`)).toBe(
			read(`${sum("i")}<mrow>${sum("j")}<mi>a</mi></mrow><mo>+</mo><mi>b</mi>`)
		)
		expect(latexOf(read(`${sum("i")}${sum("j")}${sum("k")}<mi>a</mi>`))).toBe("\\sum\\limits_i{\\sum\\limits_j{\\sum\\limits_k a}}")
		expect(read("<mo>∫</mo><mo>∫</mo><mi>f</mi>").match(/<m:nary>/gu)).toHaveLength(2)
		expect(read("<mo>∫</mo><mo>∫</mo>")).toMatch(/<m:nary>(?:(?!<\/m:nary>).)*<m:nary>.*<m:e\/><\/m:nary><\/m:e><\/m:nary>/u)
		// The operand is a fenced pair or a function as a whole.
		expect(read('<mo>∑</mo><mo form="prefix">(</mo><mi>a</mi><mo form="postfix">)</mo><mi>b</mi>')).toMatch(
			/<m:nary>.*<m:e><m:d><m:e>.*<\/m:e><\/m:d><\/m:e><\/m:nary><m:r><m:t>b<\/m:t><\/m:r>/u
		)
		expect(read("<mo>∑</mo><mi>sin</mi><mo>\u2061</mo><mi>x</mi>")).toMatch(/<m:nary>.*<m:e><m:func>.*<\/m:func><\/m:e><\/m:nary>/u)
		// So is the argument of a function, itself with operators and functions.
		const argument = `<mi>ln</mi><mo>\u2061</mo>${sum("i")}<mi>a</mi><mo>+</mo><mi>b</mi>`

		expect(latexOf(read(argument))).toBe("\\ln{\\sum\\limits_i a}+b")
		expect(latexOf(read(`${sum("j")}${argument}`))).toBe("\\sum\\limits_j{\\ln{\\sum\\limits_i a}}+b")
		expect(latexOf(read("<mi>ln</mi><mo>\u2061</mo><mi>sin</mi><mo>\u2061</mo><mi>x</mi>"))).toBe("\\ln{\\sin x}")
	})

	it("reads rows of more operators or fences than an equation nests", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""
		const operators = read(`${"<mo>∫</mo>".repeat(5000)}<mi>f</mi>`)
		const functions = read(`${"<mi>ln</mi><mo>\u2061</mo><mo>∫</mo>".repeat(5000)}<mi>f</mi>`)
		const fences = read(`${'<mo form="prefix">(</mo>'.repeat(5000)}<mi>f</mi>${'<mo form="postfix">)</mo>'.repeat(5000)}`)

		expect(operators.match(/∫/gu)).toHaveLength(5000)
		expect(operators).toContain("<m:t>f</m:t>")
		expect(functions.match(/∫/gu)).toHaveLength(5000)
		expect(functions).toContain("<m:t>f</m:t>")
		expect(fences).toContain("<m:t>f</m:t>")
		expect(fences.match(/<m:t>\(<\/m:t>/gu)?.length ?? 0).toBeGreaterThan(4900)
	})

	it("pairs fences by depth, one delimiter each", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""
		const open = '<mo fence="true" form="prefix">(</mo>'
		const close = '<mo fence="true" form="postfix">)</mo>'
		const comma = '<mo separator="true">,</mo>'
		const half = "<mfrac><mn>1</mn><mn>2</mn></mfrac>"

		expect(read(`${open}<mi>x</mi>${close}${open}${half}${close}`)).toBe(
			read(`<mrow>${open}<mi>x</mi>${close}</mrow><mrow>${open}${half}${close}</mrow>`)
		)
		// A separator splits its own pair only.
		expect(read(`${open}<mi>f</mi>${open}<mi>a</mi>${comma}<mi>b</mi>${close}${comma}<mi>c</mi>${close}`)).toBe(
			read(`${open}<mrow><mi>f</mi><mrow>${open}<mi>a</mi>${comma}<mi>b</mi>${close}</mrow></mrow>${comma}<mi>c</mi>${close}`)
		)
		// A sign in front is no fence.
		expect(read(`${open}<mo form="prefix">−</mo><mi>x</mi>${close}`).match(/<m:d>/gu)).toHaveLength(1)
		// Pairs that do not stretch are characters of their row.
		expect(
			read('<mi>f</mi><mo form="prefix" stretchy="false">(</mo><mi>x</mi><mo form="postfix" stretchy="false">)</mo>')
		).not.toContain("<m:d>")
		expect(read('<mo fence="true">|</mo><mi>a</mi><mo fence="true">|</mo>')).toContain(
			'<m:d><m:dPr><m:begChr m:val="|"/><m:endChr m:val="|"/></m:dPr>'
		)
	})

	it("keeps every separator of a fenced row, splitting it at those like the first", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}">${inner}</math>`) ?? ""
		const separator = (character: string): string => `<mo separator="true">${character}</mo>`
		const inner = `<mi>x</mi>${separator(";")}<mi>a</mi>${separator(",")}<mi>b</mi>${separator(";")}<mi>c</mi>`
		const pair = `<mo form="prefix">(</mo>${inner}<mo form="postfix">)</mo>`

		expect(latexOf(read(`<mi>f</mi>${pair}`))).toBe("f\\left(x;a,b;c\\right)")
		expect(latexOf(read(`<mrow>${pair}</mrow>`))).toBe("\\left(x;a,b;c\\right)")
		expect(latexOf(read(`<mo form="prefix">{</mo>${inner}`))).toBe("\\left\\{x;a,b;c\\right.")
		// A list of separators, its last one repeating.
		expect(latexOf(read('<mfenced separators="; , ;"><mi>x</mi><mi>a</mi><mi>b</mi><mi>c</mi></mfenced>'))).toBe(
			"\\left(x;a,b;c\\right)"
		)
		expect(latexOf(read('<mfenced separators=";,"><mi>x</mi><mi>a</mi><mi>b</mi><mi>c</mi></mfenced>'))).toBe("\\left(x;a,b,c\\right)")
		expect(read(`<mfenced>${"<mi>x</mi>".repeat(3)}</mfenced>`).match(/<m:e>/gu)).toHaveLength(3)
	})

	it("reads a fence on one side as a delimiter without the other", () => {
		const read = (inner: string): string => mathml(`<math xmlns="${MATHML}"><mrow>${inner}</mrow></math>`) ?? ""
		const run = equation("f=\\begin{cases}1&x \\\\ 0&y\\end{cases}")
		const cases = mathml(formulaMathml(run) as string) as string

		expect(cases).toMatch(/<m:d><m:dPr><m:begChr m:val="\{"\/><m:endChr m:val=""\/><\/m:dPr><m:e><m:m>.*<\/m:m><\/m:e><\/m:d>/u)
		expect(equationText(cases)).toBe(run.text)

		// Without a fence attribute, as the operator dictionary has it.
		expect(read('<mo stretchy="true" form="prefix">{</mo><mfrac><mi>a</mi><mi>b</mi></mfrac>')).toContain('<m:begChr m:val="{"/>')

		// The side without a fence as an empty operator that states only its form.
		const fences = (inner: string): string[] =>
			[...read(inner).matchAll(/<m:(?:beg|end)Chr m:val="([^"]*)"\/>/gu)].map(match => match[1] ?? "")
		const quotient = "<mi>a</mi><mo>/</mo><mi>b</mi>"

		expect(fences(`<mo stretchy="true" form="prefix">{</mo>${quotient}<mo stretchy="true" form="postfix"></mo>`)).toEqual(["{", ""])
		expect(fences(`<mo form="prefix"/>${quotient}<mo form="postfix">|</mo>`)).toEqual(["", "|"])
		expect(fences(`<mi>f</mi><mo>=</mo><mo form="prefix">{</mo>${quotient}<mo form="postfix"/>`)).toEqual(["{", ""])
		// An operator that is no fence's partner.
		expect(fences(`<mo form="prefix">{</mo>${quotient}`)).toEqual(["{", ""])
		expect(fences('<mi>a</mi><mo>→</mo><mi>b</mi><mo form="postfix">|</mo>')).toEqual(["", "|"])

		for (const inner of [
			`<mo form="prefix"/>${quotient}`,
			'<mo form="prefix" stretchy="false">[</mo><mn>0</mn>',
			'<mo form="prefix">−</mo><mi>x</mi>',
			"<mo>(</mo><mi>x</mi>",
			// The other fence is there, its form not stated.
			'<mo fence="true" form="prefix">(</mo><mi>x</mi><mo fence="true">)</mo><mi>y</mi>',
			// The other fence is the base of a script.
			'<mo fence="true" form="prefix">(</mo><mi>x</mi><msup><mo fence="true" form="postfix">)</mo><mn>2</mn></msup><mo>+</mo><mi>y</mi>',
			'<msub><mo fence="true" form="prefix">|</mo><mi>i</mi></msub><mi>x</mi><mo fence="true" form="postfix">|</mo>',
			'<mo fence="true" form="prefix">{{</mo><mi>x</mi>',
			'<mo fence="true" form="prefix">{</mo><mi>x</mi><mo separator="true">;;</mo><mi>y</mi>'
		])
			expect(read(inner)).not.toContain("<m:d>")
	})

	it("keeps the alignment of a table's columns", () => {
		const read = (table: string): string => mathml(`<math xmlns="${MATHML}">${table}</math>`) ?? ""
		const columns = (table: string): string[] =>
			[...read(table).matchAll(/<m:count m:val="(\d+)"\/><m:mcJc m:val="(\w+)"\/>/gu)].map(
				match => `${match[1] ?? ""} ${match[2] ?? ""}`
			)
		const row = (...cells: string[]): string => `<mtr>${cells.map(cell => `<mtd${cell}><mi>a</mi></mtd>`).join("")}</mtr>`
		const left = ' columnalign="left"'
		const right = ' columnalign="right"'

		expect(columns(`<mtable>${row("", "")}</mtable>`)).toEqual(["2 center"])
		expect(columns(`<mtable>${row(right, left, left)}</mtable>`)).toEqual(["1 right", "2 left"])
		// The first cell of the column that states one; a row's and a table's list, the last value repeating.
		expect(columns(`<mtable>${row("", "")}${row("", left)}${row("", right)}</mtable>`)).toEqual(["1 center", "1 left"])
		expect(columns(`<mtable columnalign="left"><mtr columnalign="right center"><mtd/><mtd/><mtd${left}/></mtr></mtable>`)).toEqual([
			"1 right",
			"1 center",
			"1 left"
		])
		expect(columns(`<mtable columnalign=" right  left ">${row("", "", "")}</mtable>`)).toEqual(["1 right", "2 left"])
		expect(columns(`<mtable columnalign="decimalpoint">${row("")}</mtable>`)).toEqual(["1 center"])
		// A label is no column.
		expect(columns('<mtable columnalign="right left"><mlabeledtr><mtd><mn>1</mn></mtd><mtd/><mtd/></mlabeledtr></mtable>')).toEqual([
			"1 right",
			"1 left"
		])
		// A count goes to 64.
		expect(columns(`<mtable columnalign="left">${row(...Array.from({ length: 70 }, () => ""))}</mtable>`)).toEqual([
			"64 left",
			"6 left"
		])

		const cases = formulaMathml(equation("\\begin{cases}1&x \\\\ 0&yy\\end{cases}")) as string

		expect(formulaMathml({ ...equation("x"), omml: mathml(cases) as string })).toBe(cases)
	})

	it("reads an enclosure's lines and strikes", () => {
		const read = (notation: string): string => mathml(`<math xmlns="${MATHML}"><menclose${notation}><mi>x</mi></menclose></math>`) ?? ""
		const box = "<m:borderBox><m:e><m:r><m:t>x</m:t></m:r></m:e></m:borderBox>"
		const frame = (notation: string): number | undefined => {
			const enclosed = ommlMathTree(read(` notation="${notation}"`))?.children[0]

			return typeof enclosed === "object" ? enclosed.attributes?.frame : undefined
		}

		for (const [bit, notation] of MATH_FRAME_NOTATIONS) expect(frame(notation)).toBe(bit)

		expect(frame("box updiagonalstrike")).toBe(15 | 64)
		expect(frame(" left\n downdiagonalstrike ")).toBe(4 | 128)
		expect(read(' notation="left horizontalstrike"')).toContain(
			'<m:borderBoxPr><m:hideTop m:val="1"/><m:hideBot m:val="1"/><m:hideRight m:val="1"/><m:strikeH m:val="1"/></m:borderBoxPr>'
		)

		for (const notation of ["", ' notation=""', ' notation="box"', ' notation="longdiv"', ' notation="top right bottom left"'])
			expect(read(notation)).toContain(box)
	})

	it("reads lines split at alignment points back as the same characters, set out as a matrix's cells", () => {
		for (const latex of [
			"\\begin{cases}x&x>0\\\\-x&x<0\\end{cases}",
			"\\begin{cases}1&\\text{if }x>0\\\\0&\\text{otherwise}\\end{cases}",
			"\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}"
		]) {
			const run = equation(latex)
			const read = mathml(formulaMathml(run) as string) as string

			expect(equationCharacters(equationText(read))).toBe(equationCharacters(run.text))
		}

		expect(equationCharacters("x^(n+1)")).toBe("x^n+1")
		expect(equationCharacters("x=1; y=2")).not.toBe(equationCharacters("x=1; y=3"))
	})
})

describe("odp formula objects", () => {
	it("reads a formula frame as a text box holding its equation, at the formula's base size", async () => {
		const opened = await openOdpFixture({
			body: page(FRAME),
			extra: [
				{ name: "Object 1/content.xml", data: encodeUtf8(FORMULA), mediaType: "text/xml" },
				{ name: "Object 1/settings.xml", data: encodeUtf8(SETTINGS), mediaType: "text/xml" }
			],
			manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"/>`
		})
		const shape = formulaShape((await slideOf(opened, 0)).shapes)

		expect(shape).toMatchObject({ kind: "sp", txBox: true, name: "Formula" })
		expect(shape.frame).toBeUndefined()
		expect(shape.text?.paragraphs[0]?.pPr.algn).toBe("ctr")
		expect(equationOf(shape)).toMatchObject({ kind: "math", text: "x=(1)/(2)+√(y)", rPr: { sz: 2000 } })
	})

	it("keeps an object that is no formula an object", async () => {
		const opened = await openOdpFixture({
			body: page(FRAME),
			extra: [{ name: "Object 1/content.xml", data: encodeUtf8(FORMULA), mediaType: "text/xml" }],
			manifestEntries: '<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.sun.xml.math"/>'
		})

		expect((await slideOf(opened, 0)).shapes[0]?.frame?.kind).toBe("ole")
	})

	it("proves an unedited formula, keeps its bytes when another shape changes, and writes an edited one as a new object", async () => {
		const other =
			'<draw:frame draw:name="Other" svg:x="2cm" svg:y="8cm" svg:width="6cm" svg:height="2cm"><draw:text-box><text:p>a</text:p></draw:text-box></draw:frame>'
		const d = await driveSession(deckBytes(FRAME, other), "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shapes = d.session.deck.nodes.get(slide)?.shapes ?? []
		const shape = formulaShape(shapes)
		const box = shapes.find(each => each.name === "Other")

		expect(shape.lock).toBeUndefined()
		expect(
			await d.command({
				family: "text",
				kind: "setText",
				target: { slide, id: box?.id ?? 0 },
				body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "b", rPr: {} }] }] }
			} as DeckOp)
		).toMatchObject({ ok: true })

		const kept = await d.save()

		expect(kept.result.kind).toBe("written")
		expect((await savedContent(kept.bytes)).content).toContain(FRAME)

		const body = shape.text as TextBody
		const at = bodyEquation(body)

		if (at === undefined) throw new Error("no equation")

		const edited = equation("x=\\frac{1}{3}", at.equation)

		// The formula's size, held on its run, outlives the edit.
		expect(edited.rPr).toEqual(at.equation.rPr)

		expect(
			await d.command({
				family: "text",
				kind: "setText",
				target: { slide, id: shape.id },
				body: withEquation(body, at, edited)
			} as DeckOp)
		).toMatchObject({
			ok: true
		})

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const { content, parts } = await savedContent(saved.bytes)
		const object = /<draw:frame draw:name="Formula"[^>]*><draw:object xlink:href="\.\/(Object \d+)"/u.exec(content)?.[1]

		expect(object).toBeDefined()
		expect(object).not.toBe("Object 1")
		// The stale replacement picture is gone with the object it stood for.
		expect(content).not.toMatch(/draw:name="Formula"(?:(?!<\/draw:frame>).)*<draw:image/u)
		const written = new TextDecoder().decode(parts.get(`${object as string}/content.xml`))

		expect(written).toContain("<mn>3</mn>")
		expect(written).toContain('mathsize="20pt"')
		expect(new TextDecoder().decode(parts.get("META-INF/manifest.xml"))).toContain(
			`manifest:full-path="${object as string}/" manifest:media-type="${FORMULA_TYPE}"`
		)

		const reopened = await openOdp(bytesSource(saved.bytes as Uint8Array))

		if (reopened.kind !== "opened") throw new Error(reopened.reason)

		expect(equationOf(formulaShape((await slideOf(reopened, 0)).shapes))).toMatchObject({ text: "x=(1)/(3)", rPr: { sz: 2000 } })

		// Saved again with the page touched: the equation reads as it was written, so its object stays.
		expect(
			await d.command({
				family: "text",
				kind: "setText",
				target: { slide, id: box?.id ?? 0 },
				body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "c", rPr: {} }] }] }
			} as DeckOp)
		).toMatchObject({ ok: true })

		const again = await d.save()

		expect(again.result.kind).toBe("written")
		expect((await savedContent(again.bytes)).content).toContain(`<draw:object xlink:href="./${object as string}"`)
	})

	it("inserts an equation as a formula object of its own", async () => {
		const d = await driveSession(deckBytes(""), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const run = equation("\\sqrt{2}")

		expect(await d.command(insertEquationOp(d.session.deck, slide, 0, run))).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const { content, parts } = await savedContent(saved.bytes)
		const object = /<draw:frame[^>]*><draw:object xlink:href="\.\/(Object \d+)"/u.exec(content)?.[1] as string

		expect(new TextDecoder().decode(parts.get(`${object}/content.xml`))).toMatch(
			/<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block">.*<msqrt>/u
		)

		const reopened = await openOdp(bytesSource(saved.bytes as Uint8Array))

		if (reopened.kind !== "opened") throw new Error(reopened.reason)

		expect(equationOf(formulaShape((await slideOf(reopened, 0)).shapes)).text).toBe("√(2)")
	})

	it("saves an equation with spaces around its text", async () => {
		const d = await driveSession(deckBytes(""), "odp")
		const slide = d.session.deck.slides[0] as SlideRef
		const run = equation("x\\text{ if }y>0")

		expect(await d.command(insertEquationOp(d.session.deck, slide, 0, run))).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const reopened = await openOdp(bytesSource(saved.bytes as Uint8Array))

		if (reopened.kind !== "opened") throw new Error(reopened.reason)

		const read = equationOf(formulaShape((await slideOf(reopened, 0)).shapes))

		expect(read.text).toBe(run.text)
		expect(latexOf(read.omml)).toBe("x\\text{ if }y>0")
	})

	it("saves on and on after a save moved, deleted or put back what stands around an equation, packaged and flat", async () => {
		const box = (name: string, y: number): string =>
			`<draw:frame draw:name="${name}" svg:x="2cm" svg:y="${String(y)}cm" svg:width="6cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
		const sized = FORMULA.replace("<mrow><mi>x", '<mstyle mathsize="20pt"><mrow><mi>x').replace(
			"</mrow><annotation",
			"</mrow></mstyle><annotation"
		)
		const formula = FRAME.replace(/<draw:image[^>]*\/>/u, "")
		const packaged = odpBytes({
			body: page(`${box("A", 0)}${formula}${box("B", 6)}`),
			extra: [{ name: "Object 1/content.xml", data: encodeUtf8(sized), mediaType: "text/xml" }],
			manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"/>`
		})

		for (const flat of [false, true]) {
			const start = async () => {
				const d = await driveSession(flat ? await flattenOdp(packaged) : packaged)
				const slide = d.session.deck.slides[0] as SlideRef
				const shapes = async (): Promise<readonly ShapeNode[]> => (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
				const ids = new Map((await shapes()).map(shape => [shape.name, shape.id]))
				const id = (name: string): number => ids.get(name) ?? 0
				const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
				// The names of the saved file's shapes, the equation read as one.
				const save = async (): Promise<readonly string[]> => {
					const { result, bytes } = await d.save()

					expect(result).toMatchObject({ kind: "written" })

					const opened = await openOdp(bytesSource(flat ? await unflattenOdp(bytes as Uint8Array) : (bytes as Uint8Array)))

					if (opened.kind !== "opened") throw new Error(opened.reason)

					const saved = (await slideOf(opened, 0)).shapes

					for (const shape of saved) if (shape.name === "Formula") expect(equationOf(shape).text).toBe("x=(1)/(2)+√(y)")

					return saved.filter(shape => shape.hidden !== true).map(shape => shape.name)
				}

				return { d, slide, id, run, save }
			}

			const deleted = await start()

			await deleted.run({ family: "shape", kind: "delete", slide: deleted.slide, shapes: [deleted.id("A")] })
			expect(await deleted.save()).toEqual(["Formula", "B"])
			await deleted.run({ family: "shape", kind: "setHidden", slide: deleted.slide, shapes: [deleted.id("B")], hidden: true })
			expect(await deleted.save()).toEqual(["Formula"])
			await deleted.d.undo()
			await deleted.d.undo()
			expect(await deleted.save()).toEqual(["A", "Formula", "B"])

			const moved = await start()

			await moved.run({ family: "shape", kind: "zOrder", slide: moved.slide, shapes: [moved.id("Formula")], to: "front" })
			expect(await moved.save()).toEqual(["A", "B", "Formula"])
			await moved.run({ family: "shape", kind: "setHidden", slide: moved.slide, shapes: [moved.id("A")], hidden: true })
			expect(await moved.save()).toEqual(["B", "Formula"])

			for (const shared of [false, true]) {
				const back = await start()

				// A copy of the page names the same object: it stays in the package.
				if (shared) await back.run({ family: "slide", kind: "duplicate", slide: back.slide })

				await back.run({ family: "shape", kind: "delete", slide: back.slide, shapes: [back.id("Formula")] })
				expect(await back.save()).toEqual(["A", "B"])
				await back.d.undo()
				expect(await back.save()).toEqual(["A", "Formula", "B"])
				await back.run({ family: "shape", kind: "setHidden", slide: back.slide, shapes: [back.id("A")], hidden: true })
				expect(await back.save()).toEqual(["Formula", "B"])
			}

			const whole = await start()

			await whole.run({ family: "slide", kind: "duplicate", slide: whole.slide })
			await whole.save()
			await whole.run({ family: "slide", kind: "delete", slides: [whole.slide] })
			await whole.save()
			await whole.d.undo()
			expect(await whole.save()).toEqual(["A", "Formula", "B"])

			// An equation of the session's own, behind a chart.
			const own = await start()
			const cells = sampleChartCells({ categories: ["A", "B"], series: ["North"] })

			await own.run(insertChartOp(own.d.session.deck, own.slide, 0, "column", cells))
			await own.run(insertEquationOp(own.d.session.deck, own.slide, 0, equation("\\sqrt{2}")))

			const added = own.d.session.deck.nodes.get(own.slide)?.shapes.at(-1)?.id ?? 0

			await own.run({ family: "shape", kind: "zOrder", slide: own.slide, shapes: [added], to: "back" })
			expect(await own.save()).toHaveLength(5)
			await own.run({ family: "shape", kind: "setHidden", slide: own.slide, shapes: [own.id("A")], hidden: true })
			expect(await own.save()).toHaveLength(4)
		}
	})

	it("puts a formula typed over back as its object once that was saved", async () => {
		const bytes = deckBytes()
		const d = await driveSession(bytes, "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shape = formulaShape(d.session.deck.nodes.get(slide)?.shapes ?? [])
		const typed: DeckOp = {
			family: "text",
			kind: "setText",
			target: { slide, id: shape.id },
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Typed", rPr: {} }] }] }
		}
		const save = async (): Promise<Uint8Array | undefined> => {
			const { result, bytes: saved } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			return saved
		}
		const before = await savedContent(bytes)

		expect(await d.command(typed)).toMatchObject({ ok: true })
		expect((await savedContent(await save())).content).toContain("Typed")

		for (const step of ["undo", "redo", "undo"] as const) {
			expect(await d[step]()).toMatchObject({ ok: true })

			const { content, parts } = await savedContent(await save())

			if (step === "redo") continue

			expect(content).toBe(before.content)
			expect(parts.get("Object 1/content.xml")).toEqual(before.parts.get("Object 1/content.xml"))
		}
	})

	it("saves an equation flipped, alone or with its group, as a formula that holds the turn", async () => {
		for (const grouped of [false, true])
			for (const flip of ["flipH", "flipV"] as const) {
				const d = await driveSession(
					odpBytes({
						body: page(
							'<draw:rect draw:name="R" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"/>' +
								'<draw:rect draw:name="S" svg:x="1cm" svg:y="4cm" svg:width="4cm" svg:height="2cm"/>'
						)
					})
				)
				const slide = d.session.deck.slides[0] as SlideRef
				const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
				const top = (): ShapeNode => d.session.deck.nodes.get(slide)?.shapes.at(-1) as ShapeNode

				await odpParts(d.session.deck)?.slide(slide)
				await run(insertEquationOp(d.session.deck, slide, 0, equation("\\sqrt{2}")))
				if (grouped) await run({ family: "shape", kind: "group", slide, shapes: [shapeAt(d.session.deck, slide, 1), top().id] })

				const xfrm = top().xfrm as NonNullable<ShapeNode["xfrm"]>

				await run({ family: "shape", kind: "setXfrm", target: { slide, id: top().id }, xfrm: { ...xfrm, [flip]: true } })

				const { result, bytes } = await d.save()

				expect(result).toMatchObject({ kind: "written" })

				const opened = await openOdp(bytesSource(bytes as Uint8Array))

				if (opened.kind !== "opened") throw new Error(opened.reason)

				const last = (await slideOf(opened, 0)).shapes.at(-1) as ShapeNode
				const saved = grouped ? (last.children?.at(-1) as ShapeNode) : last

				expect(equationOf(saved).text).toBe("√(2)")
				expect(saved.xfrm?.rot).toBe(flip === "flipV" ? 10_800_000 : 0)
				await run({ family: "shape", kind: "setHidden", slide, shapes: [top().id], hidden: true })
				expect((await d.save()).result).toMatchObject({ kind: "written" })
			}
	})

	it("saves inserted equations of lines split at alignment points", async () => {
		for (const latex of [
			"|x|=\\begin{cases}x&x\\ge 0\\\\-x&x<0\\end{cases}",
			"\\begin{cases}1&\\text{if }x>0\\\\0&\\text{otherwise}\\end{cases}"
		]) {
			const d = await driveSession(deckBytes(""), "odp")
			const op = insertEquationOp(d.session.deck, d.session.deck.slides[0] as SlideRef, 0, equation(latex))

			expect(await d.command(op)).toMatchObject({ ok: true })
			expect((await d.save()).result.kind).toBe("written")
		}
	})

	it("saves inserted equations with accents and bars, each still shown over its base", async () => {
		for (const [latex, characters] of [
			["\\bar{x}+1", "x‾+1"],
			["\\overline{xy}", "xy‾"],
			["\\underline{x}", "x_"],
			["\\hat{x}\\tilde{y}\\vec{z}", "x^y~z→"],
			["\\dot{x}\\ddot{y}\\dddot{z}", "x˙y¨z\u20db"],
			["\\check{x}\\breve{y}\\acute{z}\\grave{v}\\mathring{w}", "xˇy˘z´v`w˚"],
			["\\overbrace{x}\\underbrace{y}", "x⏞y⏟"]
		] as const) {
			const d = await driveSession(deckBytes(""), "odp")
			const op = insertEquationOp(d.session.deck, d.session.deck.slides[0] as SlideRef, 0, equation(latex))

			expect(await d.command(op)).toMatchObject({ ok: true })

			const saved = await d.save()

			expect(saved.result.kind, latex).toBe("written")

			const back = await driveSession(saved.bytes as Uint8Array, "odp")
			const slide = back.session.deck.slides[0] as SlideRef

			await review(back.context, slide)
			expect(equationOf(formulaShape(back.session.deck.nodes.get(slide)?.shapes ?? [])).text).toBe(characters)
		}
	})

	it("gives every accent back as its command, drawn as before", () => {
		for (const name of LATEX_ACCENTS.keys()) {
			// A macron over a base reads as a bar.
			if (name === "bar") continue

			const run = equation(`\\${name}{x}`)
			const read = mathml(formulaMathml(run) as string) as string

			expect(ommlLatex(read), name).toEqual(ommlLatex(run.omml))
			expect(ommlLatex(read).lossy, name).toBe(false)
			expect(ommlLatex(read).latex, name).toBe(`\\${name.replace(/^wide/u, "")}{x}`)
			expect(ommlMathTree(read), name).toEqual(ommlMathTree(run.omml))
		}
	})

	it("saves beside a formula of spacing accents, and an equation holding them as its accent characters", async () => {
		const accents = [..."~→˙¨ˇ˘´`˚^˝←↔˜ˆ"]
		const formula = `<math xmlns="${MATHML}"><semantics><mrow>${accents
			.map(accent => `<mover accent="true"><mi>x</mi><mo stretchy="false">${accent}</mo></mover>`)
			.join("")}<mo>&amp;</mo><mi>y</mi></mrow></semantics></math>`
		const bytes = odpBytes({
			body: page(FRAME),
			extra: [{ name: "Object 1/content.xml", data: encodeUtf8(formula), mediaType: "text/xml" }],
			manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"/>`
		})
		const d = await driveSession(bytes, "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)
		expect(formulaShape(d.session.deck.nodes.get(slide)?.shapes ?? []).lock).toBeUndefined()

		// As an earlier version carried them out of an ODP deck.
		const omml = `<m:oMathPara><m:oMath>${accents
			.map(accent => `<m:acc><m:accPr><m:chr m:val="${accent}"/></m:accPr><m:e><m:r><m:t>x</m:t></m:r></m:e></m:acc>`)
			.join("")}</m:oMath></m:oMathPara>`

		expect(
			await d.command(insertEquationOp(d.session.deck, slide, 0, { kind: "math", omml, text: equationText(omml), rPr: {} }))
		).toMatchObject({ ok: true })

		const { result, bytes: saved } = await d.save()

		expect(result).toMatchObject({ kind: "written" })
		expect((await savedContent(saved)).content).toContain(FRAME)
	})

	it("converts a PowerPoint equation text box into a formula object", async () => {
		const fresh = await convertedEquationBox("")

		const parts = new Map(fresh.parts.map(part => [part.name, new TextDecoder().decode(part.bytes as Uint8Array)]))

		expect(parts.get("content.xml")).toMatch(/<draw:frame[^>]*draw:name="TextBox 39"[^>]*><draw:object xlink:href="\.\/Object 1"/u)
		expect(parts.get("Object 1/content.xml")).toContain('<mstyle mathsize="24pt"><mi>x</mi></mstyle>')
		expect(parts.get("META-INF/manifest.xml")).toContain(`manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"`)
		expect(fresh.report.approximated["run kept as its characters: an equation"]).toBeUndefined()
	})

	it("keeps the decorative mark of a converted equation text box", async () => {
		const fresh = await convertedEquationBox("", DECORATIVE)
		const content = new TextDecoder().decode(fresh.parts.find(part => part.name === "content.xml")?.bytes as Uint8Array)
		const style = /<draw:frame[^>]*draw:name="TextBox 39"[^>]*draw:style-name="([^"]*)"[^>]*><draw:object/u.exec(content)?.[1]

		expect(content).toMatch(
			new RegExp(`<style:style[^>]* style:name="${style ?? "none"}"[^>]*><style:graphic-properties[^>]* loext:decorative="true"`, "u")
		)
	})

	it("converts a flipped PowerPoint equation text box into its text, a formula frame holding no flip", async () => {
		const fresh = await convertedEquationBox(' flipH="1"')
		const content = new TextDecoder().decode(fresh.parts.find(part => part.name === "content.xml")?.bytes as Uint8Array)

		expect(content).not.toContain("<draw:object")
		expect(content).toMatch(/draw:name="TextBox 39"(?:(?!<\/draw:frame>|<\/draw:custom-shape>).)*>x</u)
		expect(fresh.parts.some(part => part.name.startsWith("Object "))).toBe(false)
		expect(fresh.report.approximated["run kept as its characters: an equation"]).toBe(1)
	})
})

const shapeAt = (deck: Deck, slide: SlideRef, at: number): number => deck.nodes.get(slide)?.shapes[at]?.id ?? 0

const DECORATIVE =
	'<a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst>'

// A PowerPoint text box holding the equation "x" alone (`xfrm` its a:xfrm attributes, `inside` its p:cNvPr's content),
// converted to ODP.
async function convertedEquationBox(xfrm: string, inside = ""): Promise<FreshOdp> {
	const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"
	const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"
	const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
	const cNvPr = `<p:cNvPr id="40" name="TextBox 39"${inside === "" ? "/>" : `>${inside}</p:cNvPr>`}`
	const shape =
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14">` +
		`<p:sp><p:nvSpPr>${cNvPr}<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
		`<p:spPr><a:xfrm${xfrm}><a:off x="1000000" y="1000000"/><a:ext cx="3000000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
		`<p:txBody><a:bodyPr wrap="none"><a:spAutoFit/></a:bodyPr><a:lstStyle/><a:p><a14:m><m:oMathPara xmlns:m="${MATH}"><m:oMath>` +
		'<m:r><a:rPr lang="en-US" sz="2400" i="1"/><m:t>x</m:t></m:r></m:oMath></m:oMathPara></a14:m></a:p></p:txBody></p:sp></mc:Choice>' +
		'<mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="40" name="TextBox 39"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>'
	const bytes = await zipParts(
		designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
			name === "ppt/slides/slide1.xml" ? [name, markup.replace("</p:spTree>", `${shape}</p:spTree>`)] : [name, markup]
		)
	)
	const opened = await openPptx(bytesSource(bytes))

	if (opened.kind !== "opened") throw new Error(opened.reason)

	await opened.parts.parseAll()

	const fresh = await freshOdp(opened.deck as Deck, { theme: () => undefined, picture: () => Promise.resolve(undefined) })

	if ("reason" in fresh) throw new Error(fresh.reason)

	return fresh
}
