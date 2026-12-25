import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { mathmlFormula } from "../core/math/mathml"
import { formulaMathml } from "../core/odp/write/emit/formula"
import { freshOdp, type FreshOdp } from "../core/odp/write/fresh"
import { openOdp } from "../core/odp/read/document"
import { openPptx } from "../core/pptx/package"
import { insertEquationOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import { bodyEquation, equationCharacters, equationText, latexEquation, withEquation, type MathRun } from "../core/presentation/math"
import type { Deck, ShapeNode, SlideRef, TextBody } from "../core/presentation/model"
import { zipParts } from "../core/templates/zip"
import { encodeUtf8, parseXml } from "../core/xml/index"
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
		expect(read('<mover accent="true"><mi>v</mi><mo>→</mo></mover>')).toMatch(/<m:acc><m:accPr><m:chr m:val="→"\/>/u)
		expect(
			read(
				"<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>"
			)
		).toMatch(/<m:m>(?:<m:mPr>.*<\/m:mPr>)?<m:mr><m:e>/u)
		expect(read('<mi mathvariant="bold">v</mi>')).toContain('<m:sty m:val="b"/>')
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
		for (const latex of ["x=\\frac{1}{2}", "\\sum_{i=1}^{n} i^2", "\\sqrt[3]{a+b}", "\\left(a,b\\right)", "\\sin x", "\\hat{v}"]) {
			const run = equation(latex)
			const written = formulaMathml(run) as string
			const read = mathml(written) as string

			expect(equationText(read)).toBe(run.text)
			// Written again from what it reads as: the same object.
			expect(formulaMathml({ ...run, omml: read })).toBe(written)
		}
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

	it("converts a PowerPoint equation text box into a formula object", async () => {
		const fresh = await convertedEquationBox("")

		const parts = new Map(fresh.parts.map(part => [part.name, new TextDecoder().decode(part.bytes as Uint8Array)]))

		expect(parts.get("content.xml")).toMatch(/<draw:frame[^>]*draw:name="TextBox 39"[^>]*><draw:object xlink:href="\.\/Object 1"/u)
		expect(parts.get("Object 1/content.xml")).toContain('<mstyle mathsize="24pt"><mi>x</mi></mstyle>')
		expect(parts.get("META-INF/manifest.xml")).toContain(`manifest:full-path="Object 1/" manifest:media-type="${FORMULA_TYPE}"`)
		expect(fresh.report.approximated["run kept as its characters: an equation"]).toBeUndefined()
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

// A PowerPoint text box holding the equation "x" alone (`xfrm` its a:xfrm attributes), converted to ODP.
async function convertedEquationBox(xfrm: string): Promise<FreshOdp> {
	const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"
	const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"
	const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
	const shape =
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14">` +
		'<p:sp><p:nvSpPr><p:cNvPr id="40" name="TextBox 39"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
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
