import { EditorState, NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { rgba } from "../core/drawingml/index"
import { openPptx } from "../core/pptx/package"
import { DEFAULT_PRESENTATION_BUDGETS } from "../core/presentation/budget"
import { insertEquation, selectedEquation } from "../core/presentation/edit/commands/text"
import { insertEquationOp } from "../core/presentation/edit/commands/insert"
import { ContentScaler } from "../core/presentation/edit/apply/designScale"
import { withLevelStyles } from "../core/presentation/edit/levelStyle"
import type { DeckOp } from "../core/presentation/edit/ops"
import { bodyEquation, canonicalOmml, declaredOmml, latexEquation, ommlLatex, withEquation, type MathRun } from "../core/presentation/math"
import type { Deck, ShapeNode, SlideNode, SlideRef, TextBody } from "../core/presentation/model"
import { drawableElement } from "../core/presentation/render/resolve"
import { layoutBody, type TextEnvironment } from "../core/presentation/text/body"
import { MATH_OBJECT } from "../core/presentation/text/page"
import { resolveBody, type BodyContext } from "../core/presentation/text/resolve"
import { bodyToDoc, docToBody, presentationTextSchema } from "../core/presentation/text/schema"
import { drawingReader } from "../core/drawingml/reader"
import { zipParts } from "../core/templates/zip"
import { MeasureCache } from "../core/text/index"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { clip, clipParts } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { clipPartNames, pasteShapesOp } from "../core/presentation/edit/clip"
import { driveSession } from "./odpWriteDrive"
import { designDeckParts } from "./presentationDesignFixtures"
import { partsOf } from "./pptxWriteFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// Equations in slide text (a14:m): read as equation runs (not their Fallback picture), laid out and drawn from their
// math, edited and inserted as LaTeX, and written as PowerPoint writes them: the shape in an a14 Choice, a Fallback
// with the equation's characters.

const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"

const RUN = (text: string, color?: string): string =>
	`<m:r><a:rPr lang="en-US" i="1">${color === undefined ? "" : `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`}<a:latin typeface="Cambria Math"/></a:rPr><m:t>${text}</m:t></m:r>`

// x = 1/2 in red, as PowerPoint writes an equation text box (its Fallback a filled box standing for the picture).
const EQUATION_SHAPE =
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14">` +
	'<p:sp><p:nvSpPr><p:cNvPr id="40" name="TextBox 39"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
	'<p:spPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="3000000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
	'<p:txBody><a:bodyPr wrap="none"><a:spAutoFit/></a:bodyPr><a:lstStyle/><a:p>' +
	`<a14:m><m:oMathPara xmlns:m="${MATH}"><m:oMathParaPr><m:jc m:val="centerGroup"/></m:oMathParaPr><m:oMath>` +
	RUN("x", "FF0000") +
	RUN("=") +
	`<m:f><m:fPr><m:ctrlPr><a:rPr lang="en-US" i="1"><a:latin typeface="Cambria Math"/></a:rPr></m:ctrlPr></m:fPr><m:num>${RUN("1")}</m:num><m:den>${RUN("2")}</m:den></m:f>` +
	'</m:oMath></m:oMathPara></a14:m><a:endParaRPr lang="en-US" dirty="0"/></a:p></p:txBody></p:sp></mc:Choice>' +
	'<mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="40" name="TextBox 39"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
	'<p:spPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="3000000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill></p:spPr>' +
	'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"><a:noFill/></a:rPr><a:t>FALLBACK</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>'

async function deck(): Promise<Uint8Array> {
	return zipParts(
		designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
			name === "ppt/slides/slide1.xml" ? [name, markup.replace("</p:spTree>", `${EQUATION_SHAPE}</p:spTree>`)] : [name, markup]
		)
	)
}

async function opened(bytes: Uint8Array): Promise<Deck> {
	const result = await openPptx(bytesSource(bytes))

	if (result.kind !== "opened") throw new Error(result.reason)

	await result.parts.parseAll()

	return result.deck
}

function slideOf(deck: Deck): SlideNode {
	return deck.nodes.get(deck.slides[0] as SlideRef) as SlideNode
}

function equationShapeOf(deck: Deck): ShapeNode {
	const shape = slideOf(deck).shapes.find(each => each.name === "TextBox 39")

	if (shape === undefined) throw new Error("no equation shape")

	return shape
}

async function slideXml(bytes: Uint8Array | undefined): Promise<string> {
	return new TextDecoder().decode((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))
}

const CONTEXT: BodyContext = {
	listStyles: [],
	bodyPr: [],
	fonts: { color: color => (color.kind === "srgb" ? rgba(color.rgb, 1) : rgba("000000", 1)), typeface: typeface => typeface }
}

function environment(): TextEnvironment {
	const font = testFont()

	return {
		fonts: { resolve: request => ({ ...font, weight: request.bold ? 700 : 400, italic: request.italic }) },
		cache: new MeasureCache(new FakeMeasurer())
	}
}

function equation(latex: string, display: boolean, replacing?: MathRun): MathRun {
	const read = latexEquation(latex, display, replacing)

	if (!read.ok) throw new Error(JSON.stringify(read.error))

	return read.run
}

describe("equations as LaTeX", () => {
	it("makes an equation run in the form it reads back as, and gives its LaTeX back", () => {
		const run = equation("x=\\frac{1}{2}", true)

		expect(run.omml.startsWith("<m:oMathPara")).toBe(true)
		expect(canonicalOmml(run.omml)).toBe(run.omml)
		expect(run.text).toBe("x=(1)/(2)")
		expect(run.rPr).toEqual({})
		expect(ommlLatex(run.omml)).toMatchObject({ latex: "x=\\frac{1}{2}", lossy: false, display: true })
		expect(equation("a^2", false).omml.startsWith("<m:oMath>")).toBe(true)
	})

	it("reports what it cannot read, and nothing for empty input", () => {
		expect(latexEquation("\\frac{1}", true)).toMatchObject({ ok: false, error: { code: "missingArgument" } })
		expect(latexEquation("   ", true)).toEqual({ ok: false, error: null })
	})

	it("keeps the run properties of the equation an edit replaces", async () => {
		const before = bodyEquation(equationShapeOf(await opened(await deck())).text as TextBody)?.equation as MathRun
		const after = equation("y", true, before)

		expect(after.rPr).toBe(before.rPr)
		expect(after.omml).toContain('<a:srgbClr val="FF0000"/>')
		expect(canonicalOmml(after.omml)).toBe(after.omml)
	})
})

describe("pptx equations", () => {
	it("reads PowerPoint's equation shape as an editable shape holding an equation run", async () => {
		const shape = equationShapeOf(await opened(await deck()))
		const run = shape.text?.paragraphs[0]?.runs[0]

		expect(shape.kind).toBe("sp")
		expect(shape.lock).toBeUndefined()
		expect(run).toMatchObject({ kind: "math", text: "x=(1)/(2)", rPr: { i: true } })
		expect(run?.kind === "math" && run.rPr.fill).toMatchObject({ kind: "solid" })
		expect(run?.kind === "math" ? ommlLatex(run.omml) : undefined).toMatchObject({ latex: "x=\\frac{1}{2}", display: true })
	})

	it("draws the Choice, not the Fallback's picture", () => {
		const document = parseXml(
			encodeUtf8(
				`<p:spTree xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${EQUATION_SHAPE}</p:spTree>`
			)
		)
		const reader = drawingReader(document)
		const alternate = document.firstChildElement(document.documentElement())
		const drawn = drawableElement(reader, alternate)

		expect(document.localName(drawn)).toBe("sp")
		expect(document.localName(document.parent(drawn))).toBe("Choice")

		const choiceShape = drawn

		expect(drawableElement(reader, choiceShape)).toBe(choiceShape)
	})

	it("reads an equation in its own mc:AlternateContent inside a paragraph", async () => {
		const math = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14"><a14:m><m:oMath xmlns:m="${MATH}">${RUN("y")}</m:oMath></a14:m></mc:Choice><mc:Fallback><a:r><a:t>y</a:t></a:r></mc:Fallback></mc:AlternateContent>`
		const bytes = await zipParts(
			designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
				name === "ppt/slides/slide1.xml"
					? [
							name,
							markup.replace(
								"</p:spTree>",
								`<p:sp><p:nvSpPr><p:cNvPr id="41" name="Inline"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Then </a:t></a:r>${math}</a:p></p:txBody></p:sp></p:spTree>`
							)
						]
					: [name, markup]
			)
		)
		const shape = slideOf(await opened(bytes)).shapes.find(each => each.name === "Inline")

		expect(shape?.text?.paragraphs[0]?.runs.map(run => run.kind)).toEqual(["r", "math"])
		expect(shape?.text?.paragraphs[0]?.runs[1]).toMatchObject({ kind: "math", text: "y" })
	})

	it("proves an unedited equation shape and writes an edited one as PowerPoint does, its old Fallback gone", async () => {
		const d = await driveSession(await deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shape = equationShapeOf(d.session.deck)

		expect(shape.lock).toBeUndefined()

		const body = shape.text as TextBody
		const at = bodyEquation(body)

		if (at === undefined) throw new Error("no equation")

		const edited = equation("x=\\frac{1}{3}", true, at.equation)

		expect(
			await d.command({
				family: "text",
				kind: "setText",
				target: { slide, id: shape.id },
				body: withEquation(body, at, edited)
			} as DeckOp)
		).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = await slideXml(saved.bytes)

		expect(xml).not.toContain("FALLBACK")
		expect(xml).toMatch(/<mc:AlternateContent xmlns:mc="[^"]+"><mc:Choice xmlns:a14="[^"]+" Requires="a14"><p:sp>/u)
		expect(xml).toContain("<m:t>3</m:t>")
		expect(xml).toMatch(/<mc:Fallback><p:sp>.*<a:t>x=\(1\)\/\(3\)<\/a:t>.*<\/p:sp><\/mc:Fallback>/u)
		// One equation, in the Choice only.
		expect(xml.split("<a14:m").length).toBe(2)

		const reread = equationShapeOf(await opened(saved.bytes as Uint8Array))

		expect(reread.lock).toBeUndefined()
		expect(reread.text?.paragraphs[0]?.runs[0]).toMatchObject({
			kind: "math",
			text: "x=(1)/(3)",
			omml: edited.omml,
			rPr: at.equation.rPr
		})
	})

	it("keeps an unedited equation shape's bytes when another shape changes", async () => {
		const d = await driveSession(await deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const other = slideOf(d.session.deck).shapes.find(each => each.ph?.idx === 1)
		const plain: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Other", rPr: {} }] }] }

		expect(
			await d.command({ family: "text", kind: "setText", target: { slide, id: other?.id ?? 0 }, body: plain } as DeckOp)
		).toMatchObject({
			ok: true
		})

		const xml = await slideXml((await d.save()).bytes)

		expect(xml).toContain(EQUATION_SHAPE)
	})

	it("inserts an equation in a text box of its own", async () => {
		const d = await driveSession(await deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const run = equation("\\sqrt{2}", true)

		expect(await d.command(insertEquationOp(d.session.deck, slide, 0, run))).toMatchObject({ ok: true })

		const saved = await d.save()
		const xml = await slideXml(saved.bytes)

		expect(xml.split("<a14:m").length).toBe(3)
		expect(xml).toMatch(/<mc:Fallback><p:sp>(?:(?!<\/mc:Fallback>).)*<a:t>√\(2\)<\/a:t>/u)

		const shapes = slideOf(await opened(saved.bytes as Uint8Array)).shapes.filter(
			each => each.text?.paragraphs.some(paragraph => paragraph.runs.some(run => run.kind === "math")) === true
		)

		expect(shapes.map(shape => shape.text?.paragraphs[0]?.runs[0])).toContainEqual(
			expect.objectContaining({ kind: "math", text: "√(2)" })
		)
	})

	it("writes an equation typed into other text as an a14 Choice of its own", async () => {
		const d = await driveSession(await deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const other = slideOf(d.session.deck).shapes.find(each => each.ph?.idx === 1)
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Area ", rPr: {} }, equation("\\pi r^2", false)] }]
		}

		expect(await d.command({ family: "text", kind: "setText", target: { slide, id: other?.id ?? 0 }, body } as DeckOp)).toMatchObject({
			ok: true
		})

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = await slideXml(saved.bytes)

		expect(xml).toMatch(
			/<a:t>Area <\/a:t><\/a:r><mc:AlternateContent xmlns:mc="[^"]+"><mc:Choice xmlns:a14="[^"]+" Requires="a14"><a14:m/u
		)

		const runs = slideOf(await opened(saved.bytes as Uint8Array)).shapes.find(each => each.ph?.idx === 1)?.text?.paragraphs[0]?.runs

		expect(runs?.map(run => run.kind)).toEqual(["r", "math"])
	})
})

describe("equation copies and Word run properties", () => {
	it("writes a duplicated equation shape in an a14 Choice of its own, its Fallback the equation's characters", async () => {
		const d = await driveSession(await deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shape = equationShapeOf(d.session.deck)

		expect(
			await d.command({ family: "shape", kind: "duplicate", slide, shapes: [shape.id], dx: 0, dy: 100_000 } as DeckOp)
		).toMatchObject({
			ok: true
		})

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = await slideXml(saved.bytes)

		// The source's wrapper and the copy's, each with its equation in the Choice and none bare.
		expect(xml.split("<a14:m").length).toBe(3)
		expect(xml.split(/<mc:AlternateContent[^>]*><mc:Choice[^>]*Requires="a14"><p:sp[ >]/u).length).toBe(3)
		expect(xml).not.toMatch(/<\/mc:AlternateContent><p:sp/u)

		const copies = slideOf(await opened(saved.bytes as Uint8Array)).shapes.filter(each => each.name === "TextBox 39")

		expect(copies).toHaveLength(2)
		expect(copies.map(each => each.text?.paragraphs[0]?.runs[0]?.kind)).toEqual(["math", "math"])
	})

	it("copies an equation shape with its wrapper, pasted into the same deck and into another", async () => {
		for (const sameDeck of [true, false]) {
			const from = await driveSession(await deck(), "pptx")
			const slide = from.session.deck.slides[0] as SlideRef

			await review(from.context, slide)

			const made = await clip(from.context, { kind: "shapes", slide, shapes: [equationShapeOf(from.session.deck).id] })

			if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

			const raw = new TextDecoder().decode(made.clip.shapes[0]?.raw)

			expect(raw.startsWith("<mc:AlternateContent")).toBe(true)

			const into = sameDeck ? from : await driveSession(await deck(), "pptx")
			const target = into.session.deck.slides[0] as SlideRef
			const parts = sameDeck ? undefined : await clipParts(from.context, clipPartNames(made.clip))

			if (parts !== undefined && !parts.ok) throw new Error(parts.refusal)

			const op = pasteShapesOp(made.clip, {
				slide: target,
				boxes: [],
				sameDeck,
				format: "pptx",
				...(parts === undefined ? {} : { parts: new Map(parts.parts.map(part => [part.name, part] as const)) })
			})

			if (typeof op === "string") throw new Error(op)

			expect(await into.command(op)).toMatchObject({ ok: true })

			const saved = await into.save()

			expect(saved.result.kind).toBe("written")

			const xml = await slideXml(saved.bytes)

			expect(xml.split(/<mc:Choice[^>]*Requires="a14"><p:sp[ >]/u).length).toBe(3)
			expect(xml).not.toMatch(/<\/mc:AlternateContent><p:sp/u)
			expect(
				slideOf(await opened(saved.bytes as Uint8Array))
					.shapes.filter(each => each.name === "TextBox 39")
					.map(each => each.text?.paragraphs[0]?.runs[0]?.kind)
			).toEqual(["math", "math"])
		}
	})

	it("saves an equation holding WordprocessingML run properties after its run moves", async () => {
		const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
		const math = `<a14:m><m:oMath xmlns:m="${MATH}"><m:r><w:rPr xmlns:w="${W}"><w:i/></w:rPr><m:t>z</m:t></m:r></m:oMath></a14:m>`
		const bytes = await zipParts(
			designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
				name === "ppt/slides/slide1.xml"
					? [
							name,
							markup.replace(
								"</p:spTree>",
								`<p:sp><p:nvSpPr><p:cNvPr id="41" name="Inline"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14">${math}</mc:Choice><mc:Fallback><a:r><a:t>z</a:t></a:r></mc:Fallback></mc:AlternateContent></a:p></p:txBody></p:sp></p:spTree>`
							)
						]
					: [name, markup]
			)
		)
		const d = await driveSession(bytes, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shape = slideOf(d.session.deck).shapes.find(each => each.name === "Inline")
		const body = shape?.text as TextBody
		const paragraph = body.paragraphs[0]

		if (shape === undefined || paragraph === undefined) throw new Error("no inline equation")

		expect(paragraph.runs[0]?.kind).toBe("math")

		const moved: TextBody = {
			...body,
			paragraphs: [{ ...paragraph, runs: [{ kind: "r", text: "Then ", rPr: {} }, ...paragraph.runs] }]
		}

		expect(await d.command({ family: "text", kind: "setText", target: { slide, id: shape.id }, body: moved } as DeckOp)).toMatchObject({
			ok: true
		})

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const runs = slideOf(await opened(saved.bytes as Uint8Array)).shapes.find(each => each.name === "Inline")?.text?.paragraphs[0]?.runs

		expect(runs?.map(run => run.kind)).toEqual(["r", "math"])
		expect(runs?.[1]?.kind === "math" ? runs[1].omml : "").toContain("<w:rPr><w:i/></w:rPr>")
	})
})

describe("equation layout", () => {
	it("lays an equation out as a box drawn from its math, a paragraph of one equation centred", () => {
		const run = equation("x=\\frac{1}{2}", true)
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ ...run, rPr: { sz: 2400 } }] }] }
		const page = layoutBody(resolveBody(body, CONTEXT), { width: 600, height: 400 }, environment()).page

		expect(page.page.objectCount).toBe(1)
		expect(page.page.objectKinds[0]).toBe(MATH_OBJECT)
		expect(page.maths).toHaveLength(1)
		expect(page.maths?.[0]).toMatchObject({ size: 32, color: "000000", display: true })

		const [x = 0, , width = 0, height = 0] = page.page.objectFloats.subarray(0, 4)

		expect(width).toBeGreaterThan(0)
		// A fraction is taller than a line of its size.
		expect(height).toBeGreaterThan(32)
		expect(x + width / 2).toBeCloseTo(300, 0)
	})

	it("lays inline equations out in their line's text", () => {
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Area ", rPr: {} }, equation("\\pi r^2", false)] }]
		}
		const page = layoutBody(resolveBody(body, CONTEXT), { width: 600, height: 400 }, environment()).page
		const [x = 0] = page.page.objectFloats.subarray(0, 4)

		expect(page.page.objectKinds[0]).toBe(MATH_OBJECT)
		expect(x).toBeGreaterThan(0)
		expect(page.maths?.[0]?.display).toBe(false)
	})

	it("draws an equation in stacked vertical text", () => {
		const body: TextBody = {
			bodyPr: { vertical: "wordArtVert" },
			paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "ab", rPr: {} }, equation("x^2", false)] }]
		}
		const page = layoutBody(resolveBody(body, CONTEXT), { width: 600, height: 400 }, environment()).page
		const [x = 0, y = 0, width = 0, height = 0] = page.page.objectFloats.subarray(0, 4)

		expect(page.page.objectCount).toBe(1)
		expect(page.page.objectKinds[0]).toBe(MATH_OBJECT)
		expect(page.maths).toHaveLength(1)
		expect(width).toBeGreaterThan(0)
		expect(height).toBeGreaterThan(0)
		// Below the two stacked letters, inside the box.
		expect(y).toBeGreaterThan(0)
		expect(x).toBeGreaterThanOrEqual(0)
	})
})

describe("equations in the text editor", () => {
	it("inserts an equation at the caret and edits the one selected", () => {
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "ab", rPr: {} }] }] }
		const { doc, origins } = bodyToDoc(body)
		let state = EditorState.create({ doc, schema: presentationTextSchema, selection: TextSelection.create(doc, 2) })
		const first = equation("x", false)

		insertEquation(first)(state, tr => {
			state = state.apply(tr)
		})

		expect(docToBody(state.doc, body, origins).paragraphs[0]?.runs.map(run => run.kind)).toEqual(["r", "math", "r"])
		expect(selectedEquation(state)).toBeUndefined()

		state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, 2)))

		expect(selectedEquation(state)).toEqual(first)

		const second = equation("y^2", false, first)

		insertEquation(second)(state, tr => {
			state = state.apply(tr)
		})

		const runs = docToBody(state.doc, body, origins).paragraphs[0]?.runs

		expect(runs?.map(run => run.kind)).toEqual(["r", "math", "r"])
		expect(runs?.[1]).toEqual(second)
	})

	it("edits an equation selected as text (shift+arrow) or a caret in an equation's own paragraph, keeping its run properties", async () => {
		const source = bodyEquation(equationShapeOf(await opened(await deck())).text as TextBody)?.equation as MathRun
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: {}, runs: [{ kind: "r", text: "a", rPr: {} }, source, { kind: "r", text: "b", rPr: {} }] },
				{ pPr: {}, runs: [source] }
			]
		}
		const { doc, origins } = bodyToDoc(body)
		// The equation and nothing else, selected as text: a, then the equation at 2.
		let state = EditorState.create({ doc, schema: presentationTextSchema, selection: TextSelection.create(doc, 2, 3) })

		expect(selectedEquation(state)).toEqual(source)
		// Selected with a letter beside it: no equation to edit.
		expect(selectedEquation(state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 3))))).toBeUndefined()
		// A caret beside an equation in other text: a new one goes in.
		expect(selectedEquation(state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3))))).toBeUndefined()

		const edited = equation("y", true, selectedEquation(state))

		insertEquation(edited)(state, tr => {
			state = state.apply(tr)
		})

		let runs = docToBody(state.doc, body, origins).paragraphs[0]?.runs

		expect(runs?.map(run => run.kind)).toEqual(["r", "math", "r"])
		expect(runs?.[1]).toEqual(edited)
		expect(edited.rPr).toBe(source.rPr)

		// A caret in the second paragraph, which is the equation alone.
		const second = state.doc.child(0).nodeSize + 1

		state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, second + 1)))

		expect(selectedEquation(state)).toEqual(source)

		insertEquation(edited)(state, tr => {
			state = state.apply(tr)
		})

		runs = docToBody(state.doc, body, origins).paragraphs[1]?.runs

		expect(runs).toEqual([edited])
	})
})

describe("equation markup and formatting", () => {
	it("declares a prefix the equation's root does not bind already, never twice", () => {
		const omml = canonicalOmml(
			'<m:oMath><m:r><w:rPr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/><m:t>x</m:t></m:r><m:r><x:y xmlns:x="urn:x"><w:z xmlns:w="urn:other"/></x:y><m:t>y</m:t></m:r></m:oMath>'
		) as string
		const declared = declaredOmml(omml)

		expect(declared.match(/\sxmlns:w=/gu)).toHaveLength(1)
		expect(declared.match(/\sxmlns:m=/gu)).toHaveLength(1)
		expect(() => parseXml(encodeUtf8(declared))).not.toThrow()
		expect(declaredOmml("<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>")).toBe(
			'<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath>'
		)
	})

	it("reads an equation nested past what its conversion takes as content kept, the slide still read", { timeout: 60_000 }, async () => {
		const nested = `<m:oMath>${"<m:box><m:e>".repeat(5000)}${RUN("x")}${"</m:e></m:box>".repeat(5000)}</m:oMath>`
		const bytes = await zipParts(
			designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
				name === "ppt/slides/slide1.xml"
					? [name, markup.replace("</p:spTree>", `${EQUATION_SHAPE.replace(/<m:oMath>.*<\/m:oMath>/su, nested)}</p:spTree>`)]
					: [name, markup]
			)
		)

		// A reading allowed that deep (the default budget refuses the part before any equation is read).
		const result = await openPptx(bytesSource(bytes), { budgets: { ...DEFAULT_PRESENTATION_BUDGETS, elementDepth: 20_000 } })

		if (result.kind !== "opened") throw new Error(result.reason)

		await result.parts.parseAll()

		expect(equationShapeOf(result.deck).text?.paragraphs[0]?.runs[0]?.kind).toBe("opaque")
	})

	it("gives a new equation the run properties where it is typed, as its a:rPr and its run's", () => {
		const rPr = { sz: 4000, fill: { kind: "solid" as const, color: { kind: "srgb" as const, rgb: "00AA00" } } }
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "ab", rPr }] }] }
		const { doc, origins } = bodyToDoc(body)
		let state = EditorState.create({ doc, schema: presentationTextSchema, selection: TextSelection.create(doc, 2) })

		insertEquation(equation("x", false))(state, tr => {
			state = state.apply(tr)
		})

		const run = docToBody(state.doc, body, origins).paragraphs[0]?.runs[1] as MathRun

		expect(run).toMatchObject({ kind: "math", text: "x", rPr })
		expect(run.omml).toMatch(/<a:rPr sz="4000"><a:solidFill><a:srgbClr val="00AA00"\/><\/a:solidFill><\/a:rPr>/u)
		expect(canonicalOmml(run.omml)).toBe(run.omml)

		// An equation edited in place keeps its own properties, not the caret's.
		state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, 2)))

		const replacing = selectedEquation(state) as MathRun
		const edited = equation("y", false, replacing)

		insertEquation(edited)(state, tr => {
			state = state.apply(tr)
		})

		expect(docToBody(state.doc, body, origins).paragraphs[0]?.runs[1]).toEqual(edited)
	})
})

// The equation's runs at sizes of their own (x at 40 pt, = at 20 pt, 1 without a size, 2 at 10.01 pt), its fraction's
// control character at 30 pt.
const SIZED_RUN = (text: string, sz: string): string => RUN(text).replace('lang="en-US"', `lang="en-US"${sz === "" ? "" : ` sz="${sz}"`}`)
const SIZED_MATH =
	`<a14:m><m:oMath xmlns:m="${MATH}">${SIZED_RUN("x", "4000")}${SIZED_RUN("=", "2000")}` +
	'<m:f><m:fPr><m:ctrlPr><a:rPr lang="en-US" sz="3000"/></m:ctrlPr></m:fPr>' +
	`<m:num>${SIZED_RUN("1", "")}</m:num><m:den>${SIZED_RUN("2", "1001")}</m:den></m:f></m:oMath></a14:m>`
const SOURCE_SIZES = [4000, 2000, 3000, 1001]
const SCALED_SIZES = [3000, 1500, 2250, 751]
const SIZED_SHAPE = EQUATION_SHAPE.replace(
	/<a14:m>.*?<\/a14:m>/su,
	`<a:r><a:rPr lang="en-US" sz="4000"/><a:t>Let </a:t></a:r>${SIZED_MATH}`
)
// The shape in a group: PowerPoint's AlternateContent around it is then no equation shape's, and is kept as written.
const GROUPED_SHAPE = SIZED_SHAPE.replace(
	/<p:sp>.*?<\/p:sp>/gsu,
	shape =>
		'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="39" name="Group 38"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="3000000" cy="800000"/>' +
		`<a:chOff x="1000000" y="1000000"/><a:chExt cx="3000000" cy="800000"/></a:xfrm></p:grpSpPr>${shape}</p:grpSp>`
)
// 16:9 to 4:3.
const to4x3 = (): DeckOp => ({ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, type: "screen4x3", scale: "ensureFit" })

function deckWith(shape: string): Promise<Uint8Array> {
	return zipParts(
		designDeckParts(["obj"]).map(([name, markup]): [string, string] =>
			name === "ppt/slides/slide1.xml" ? [name, markup.replace("</p:spTree>", `${shape}</p:spTree>`)] : [name, markup]
		)
	)
}

function sizesOf(omml: string): number[] {
	return [...omml.matchAll(/\bsz="(\d+)"/gu)].map(match => Number(match[1]))
}

function sizedRunOf(deck: Deck): MathRun {
	const shape = slideOf(deck)
		.shapes.flatMap(each => [each, ...(each.children ?? [])])
		.find(each => each.name === "TextBox 39")

	return shape?.text?.paragraphs[0]?.runs.find(run => run.kind === "math") as MathRun
}

describe("a scaled slide size change", () => {
	it.each([
		["an equation shape", SIZED_SHAPE, undefined],
		["a group kept in mc:AlternateContent", GROUPED_SHAPE, "alternateContent"]
	] as const)(
		"scales every size of the equation in %s, saved at once, and undo after the save puts them back",
		async (_, shape, lock) => {
			const bytes = await deckWith(shape)
			const d = await driveSession(bytes, "pptx")

			await review(d.context, d.session.deck.slides[0] as SlideRef)

			expect(slideOf(d.session.deck).shapes.at(-1)?.lock).toBe(lock)

			const source = sizedRunOf(d.session.deck)

			expect(source.rPr.sz).toBe(4000)
			expect(sizesOf(source.omml)).toEqual(SOURCE_SIZES)
			expect((await d.command(to4x3())).ok).toBe(true)
			expect(sizedRunOf(d.session.deck).rPr.sz).toBe(3000)
			expect(sizesOf(sizedRunOf(d.session.deck).omml)).toEqual(SCALED_SIZES)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(sizesOf(/<m:oMath\b.*<\/m:oMath>/su.exec(await slideXml(saved.bytes))?.[0] ?? "")).toEqual(SCALED_SIZES)

			const read = sizedRunOf(await opened(saved.bytes as Uint8Array))

			expect(read.rPr.sz).toBe(3000)
			expect(read.omml).toBe(sizedRunOf(d.session.deck).omml)

			expect((await d.undo()).ok).toBe(true)
			expect(sizedRunOf(d.session.deck).omml).toBe(source.omml)
			expect(sizedRunOf(d.session.deck).rPr).toEqual(source.rPr)

			const back = await d.save()

			expect(back.result.kind).toBe("written")
			expect(sizedRunOf(await opened(back.bytes as Uint8Array)).omml).toBe(source.omml)
		}
	)

	it("changes only DrawingML sizes, keeps an equation without one as the same string, and restores each run in order", () => {
		const plain = '<m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>sz=&quot;4000&quot;</m:t></m:r></m:oMath>'
		const mixed =
			'<m:oMath xmlns:a="urn:a"><m:r><m:rPr sz="4000"/><w:rPr sz="4000"/><a:rPr sz="4000" spc="4000"/><m:t>x</m:t></m:r>' +
			'<m:r><a:rPr sz="big"/><m:t>y</m:t></m:r></m:oMath>'
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [plain, mixed, plain].map((omml, index) => ({
						kind: "math",
						omml,
						text: "x",
						rPr: index === 1 ? { sz: 4000 } : {}
					}))
				}
			]
		}
		const scaler = new ContentScaler(0.5)
		const scaled = scaler.body(body)
		const ommls = (from: TextBody): string[] => (from.paragraphs[0]?.runs ?? []).map(run => (run.kind === "math" ? run.omml : ""))

		expect(ommls(scaled)).toEqual([plain, mixed.replace('<a:rPr sz="4000"', '<a:rPr sz="2000"'), plain])
		expect(new ContentScaler(undefined, scaler.values).body(scaled)).toEqual(body)
	})
})

describe("an equation in a layout's or master's placeholder", () => {
	it("keeps its own run properties when its level's formatting moves to the list style", async () => {
		const d = await driveSession(await deckWith(SIZED_SHAPE), "pptx")
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef

		await review(d.context, deck.slides[0] as SlideRef)

		const math = sizedRunOf(deck)

		const body: TextBody = {
			bodyPr: {},
			paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Let ", rPr: { lang: "en-US", sz: 4000 } }, math] }]
		}

		expect(withLevelStyles(body)).toMatchObject({
			lstStyle: { levels: [{ defRPr: { sz: 4000 } }] },
			paragraphs: [{ runs: [{ rPr: { lang: "en-US" } }, math] }]
		})

		const target = deck.nodes.get(master)?.shapes.find(shape => shape.ph?.type === "title")

		expect((await d.command({ family: "text", kind: "setText", target: { slide: master, id: target?.id ?? 0 }, body })).ok).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
	})
})
